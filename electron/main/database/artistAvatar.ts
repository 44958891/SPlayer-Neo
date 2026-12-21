import type { ArtistAvatarRecord } from "@shared/types/artistAvatar";
import { getDb } from "./index";
import { avatarUrlForFileName } from "@main/services/artistAvatar/imageMeta";

/** 头像 30d 过期阈值：有图但超龄视为 stale，策略层据此触发后台重校验 */
export const STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

/** sqlite 原始行 */
export interface ArtistAvatarRow {
  key: string;
  name: string;
  platform: string | null;
  platform_id: string | null;
  filename: string | null;
  source: string;
  manual_lock: 0 | 1;
  revision: number;
  fetched_at: number | null;
  attempted_at: number | null;
  next_attempt_at: number;
  miss_reason: string | null;
}

/** 单次落库的增量字段（仅提供的字段会被写入） */
export interface ArtistAvatarCommit {
  platform?: string | null;
  platformId?: string | null;
  filename?: string | null;
  source?: "auto" | "manual-candidate" | "manual-image";
  manualLock?: boolean;
  fetchedAt?: number | null;
  missReason?: "not-found" | "network" | "invalid" | null;
  nextAttemptAt?: number;
}

/**
 * 规范化歌手名：trim + lower，作为库内唯一 key
 * @param name - 原始歌手名
 * @returns 规范化 key
 */
export const normalizeArtistKey = (name: string): string => name.trim().toLowerCase();

/** 行名到列名的映射，增量 SET 子句由它生成 */
const COMMIT_COLUMNS: Record<keyof ArtistAvatarCommit, string> = {
  platform: "platform",
  platformId: "platform_id",
  filename: "filename",
  source: "source",
  manualLock: "manual_lock",
  fetchedAt: "fetched_at",
  missReason: "miss_reason",
  nextAttemptAt: "next_attempt_at",
};

/**
 * 读取单个头像记录
 * @param key - 规范化歌手名
 * @returns 记录行，不存在返回 null
 */
export const getArtistAvatarRow = (key: string): ArtistAvatarRow | null => {
  return (
    (getDb().prepare("SELECT * FROM artist_avatars WHERE key = ?").get(key) as
      ArtistAvatarRow | undefined) ?? null
  );
};

/**
 * 批量读取头像记录
 * @param keys - 规范化歌手名列表
 * @returns 存在的记录行
 */
export const getArtistAvatarRows = (keys: string[]): ArtistAvatarRow[] => {
  if (keys.length === 0) return [];
  const rows: ArtistAvatarRow[] = [];
  const statement = getDb().prepare("SELECT * FROM artist_avatars WHERE key = ?");
  for (const key of keys) {
    const row = statement.get(key) as ArtistAvatarRow | undefined;
    if (row) rows.push(row);
  }
  return rows;
};

/**
 * 确保记录存在；不存在插入初始行（revision=1），存在则原样返回
 * 展示名只在首次出现时记录，后续改名不回写
 * @param key - 规范化歌手名
 * @param name - 首次出现的展示名
 * @returns 记录行
 */
export const ensureArtistAvatarRow = (key: string, name: string): ArtistAvatarRow => {
  const db = getDb();
  db.prepare(
    `INSERT OR IGNORE INTO artist_avatars (key, name, source, manual_lock, revision, next_attempt_at)
     VALUES (?, ?, 'auto', 0, 1, 0)`,
  ).run(key, name);
  return getArtistAvatarRow(key)!;
};

/**
 * 预占写代次：revision +1 并返回新值，作为下载完成后事务核对的凭据
 * manual/auto 竞态防护的基础——下载期间任何人再次预占都会使旧凭据失效
 * @param key - 规范化歌手名
 * @returns 预占后的 revision，记录不存在返回 null
 */
export const beginArtistAvatarRevision = (key: string): number | null => {
  const db = getDb();
  return db.transaction(() => {
    const row = getArtistAvatarRow(key);
    if (!row) return null;
    const next = row.revision + 1;
    db.prepare("UPDATE artist_avatars SET revision = ?, attempted_at = ? WHERE key = ?").run(
      next,
      Date.now(),
      key,
    );
    return next;
  })();
};

/**
 * 按 revision 守卫提交增量：事务内核对当前 revision 与预占值一致才写入
 * 竞态失败返回 null，调用方放弃本次结果（如下载期间被手动锁定抢占）
 * @param key - 规范化歌手名
 * @param expectedRevision - beginArtistAvatarRevision 返回的凭据
 * @param commit - 增量字段
 * @returns 提交后的记录行，竞态失败返回 null
 */
export const commitArtistAvatarIfRevision = (
  key: string,
  expectedRevision: number,
  commit: ArtistAvatarCommit,
): ArtistAvatarRow | null => {
  const db = getDb();
  return db.transaction(() => {
    const row = getArtistAvatarRow(key);
    if (!row || row.revision !== expectedRevision) return null;
    const sets: string[] = ["revision = revision + 1"];
    const values: (string | number | null)[] = [];
    for (const [field, column] of Object.entries(COMMIT_COLUMNS) as [
      keyof ArtistAvatarCommit,
      string,
    ][]) {
      const value = commit[field];
      if (value === undefined) continue;
      sets.push(`${column} = ?`);
      values.push(typeof value === "boolean" ? (value ? 1 : 0) : value);
    }
    values.push(key);
    db.prepare(`UPDATE artist_avatars SET ${sets.join(", ")} WHERE key = ?`).run(...values);
    return getArtistAvatarRow(key);
  })();
};

/**
 * 切换手动锁定：true 仅置 manual_lock，false 解锁回自动
 * 解锁保留已核验的平台身份，重解析按 id 直查详情不必重新搜索
 * @param key - 规范化歌手名
 * @param locked - 是否锁定
 * @returns 更新后的记录行，记录不存在返回 null
 */
export const setArtistAvatarLocked = (key: string, locked: boolean): ArtistAvatarRow | null => {
  const db = getDb();
  return db.transaction(() => {
    const row = getArtistAvatarRow(key);
    if (!row) return null;
    if (locked) {
      db.prepare(
        "UPDATE artist_avatars SET manual_lock = 1, revision = revision + 1 WHERE key = ?",
      ).run(key);
    } else {
      // 解锁只解除锁定：保留现图与已核验身份，fetched_at 置 0 使下次解析按 stale
      // 重校验（不立即发起网络，避免与明确 refresh 叠加产生竞态）
      db.prepare(
        "UPDATE artist_avatars SET manual_lock = 0, source = 'auto', miss_reason = NULL, fetched_at = 0, next_attempt_at = 0, revision = revision + 1 WHERE key = ?",
      ).run(key);
    }
    return getArtistAvatarRow(key);
  })();
};

/**
 * 列出全部已落图文件名，供孤儿清扫对照
 * @returns 文件名集合
 */
export const listArtistAvatarFileNames = (): Set<string> => {
  const rows = getDb()
    .prepare("SELECT filename FROM artist_avatars WHERE filename IS NOT NULL")
    .all() as { filename: string }[];
  return new Set(rows.map((r) => r.filename));
};

/**
 * 统计仍引用指定文件名的记录数（内容寻址下多个本地名可共享同一文件）
 * 替换落图后按引用计数决定是否删除旧文件，避免误删共享图
 * @param filename - 文件名
 * @returns 引用数
 */
export const countArtistAvatarFileNameRefs = (filename: string): number => {
  const row = getDb()
    .prepare("SELECT COUNT(*) AS refs FROM artist_avatars WHERE filename = ?")
    .get(filename) as { refs: number };
  return row.refs;
};

/**
 * 记录行转渲染端可见状态
 * @param row - 数据库行
 * @param now - 当前时间
 * @param pending - 是否在队列或解析中
 * @returns 渲染端记录
 */
export const artistAvatarRowToRecord = (
  row: ArtistAvatarRow,
  now: number,
  pending: boolean,
): ArtistAvatarRecord => {
  const stale = !pending && !row.manual_lock && (row.fetched_at ?? 0) <= now - STALE_AFTER_MS;
  const avatar = row.filename ? avatarUrlForFileName(row.filename) : undefined;
  return {
    key: row.key,
    name: row.name,
    avatar,
    status: pending ? "pending" : avatar ? (stale ? "stale" : "ready") : "missing",
    provider: (row.platform as ArtistAvatarRecord["provider"]) ?? undefined,
    providerId: row.platform_id ?? undefined,
    locked: row.manual_lock === 1,
    lockSource:
      row.source === "manual-candidate" || row.source === "manual-image" ? row.source : undefined,
    updatedAt: row.attempted_at ?? row.fetched_at ?? 0,
    revision: row.revision,
    missReason: avatar
      ? undefined
      : ((row.miss_reason as ArtistAvatarRecord["missReason"]) ?? undefined),
  };
};
