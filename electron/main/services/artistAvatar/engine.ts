/**
 * 歌手头像解析引擎
 *
 * - 单飞：同名解析全局合并，跨 IPC 调用有效
 * - 并发：网络解析全局信号量 2（含 match/apply 的平台请求与下载），槽位转移避免插队
 * - 队列：drain 保持 ≤2 条在途管线，其余留队可取消；每个提交项保证终态事件
 * - 策略：30d stale 先回旧图再后台重校验，7d not-found miss，网络失败 10min 短退避
 * - 竞态：写路径 revision 预占 + 事务核对，auto 结果绝不覆盖 manual
 */

import { sendToMain } from "@main/utils/broadcast";
import { getArtistTracks } from "@main/database/queries";
import { libraryLog } from "@main/utils/logger";
import type {
  ArtistAvatarCandidate,
  ArtistAvatarQueueRequest,
  ArtistAvatarRecord,
  ArtistAvatarSearchRequest,
  KnownArtistIdentity,
} from "@shared/types/artistAvatar";
import {
  artistAvatarRowToRecord,
  beginArtistAvatarRevision,
  commitArtistAvatarIfRevision,
  ensureArtistAvatarRow,
  getArtistAvatarRow,
  getArtistAvatarRows,
  normalizeArtistKey,
  setArtistAvatarLocked,
  type ArtistAvatarRow,
} from "@main/database/artistAvatar";
import {
  ALBUM_HINT_LIMIT,
  ALIAS_HINT_LIMIT,
  AVATAR_MAX_CONCURRENCY,
  AVATAR_MISS_TTL_MS,
  AVATAR_NETWORK_BACKOFF_MS,
  AVATAR_QUEUE_CAPACITY,
  AVATAR_SEMAPHORE_WAIT_CAPACITY,
  TRACK_HINT_LIMIT,
  clampHintList,
  decideAvatarAction,
} from "./policy";
import {
  AvatarNetworkError,
  abandonAvatarLease,
  commitAvatarLease,
  downloadAvatarImage,
  storeAvatarImage,
  storeLocalAvatarImage,
} from "./image";
import { avatarUrlForFileName } from "./imageMeta";
import {
  ArtistAvatarNetworkError as ProviderNetworkError,
  resolvePreferredAvatar,
  searchArtistAvatarCandidates,
} from "./providers";
import { sweepAvatarOrphans } from "./image";

/** 解析终态事件通道（仅发主窗口，歌词窗不需要） */
export const ARTIST_AVATAR_RESOLVED_CHANNEL = "library:artistAvatarResolved";

/** 信号量等待超限：调用方以缓存态返回，不挂起 */
class AvatarBusyError extends Error {}

/**
 * 全局网络解析信号量
 *
 * release 槽位转移：让出的许可直接交给等待者，active 不腾空，
 * 避免 release 与 waiter 恢复之间被新请求插队导致并发突破上限
 */
class AvatarSemaphore {
  private active = 0;
  private waiters: Array<() => void> = [];

  /** 获取许可，等待超限抛 AvatarBusyError；等待者恢复即持有转移槽位 */
  async acquire(): Promise<void> {
    if (this.active < AVATAR_MAX_CONCURRENCY) {
      this.active += 1;
      return;
    }
    if (this.waiters.length >= AVATAR_SEMAPHORE_WAIT_CAPACITY) throw new AvatarBusyError();
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  /** 释放许可：有等待者直接转移槽位，否则归还 */
  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.active -= 1;
  }
}

const semaphore = new AvatarSemaphore();

/** 进行中的解析：key → 终态 Promise，单飞合并 */
const inFlight = new Map<string, Promise<ArtistAvatarRecord | null>>();

/** 在途管线计数（drain 以此保持 ≤2 条活跃） */
let activePipelines = 0;

/** 待执行队列（提交顺序保留，可取消） */
interface QueuedAvatarItem {
  key: string;
  request: ArtistAvatarQueueRequest;
}
const pendingQueue: QueuedAvatarItem[] = [];
const queuedKeys = new Set<string>();

/**
 * 行转渲染端记录，附队列/在途 pending 标记（非终态展示用）
 * @param row - 数据库行
 * @returns 渲染端记录
 */
const toRecord = (row: ArtistAvatarRow): ArtistAvatarRecord =>
  artistAvatarRowToRecord(row, Date.now(), inFlight.has(row.key) || queuedKeys.has(row.key));

/**
 * 行转终态记录：管线返回时单飞尚未摘除 key，pending 必须显式置否
 * @param row - 数据库行
 * @returns 终态记录
 */
const toTerminalRecord = (row: ArtistAvatarRow): ArtistAvatarRecord =>
  artistAvatarRowToRecord(row, Date.now(), false);

/**
 * 读行锁定状态：走函数避免 early-return 对 manual_lock 字面量收窄引发的 TS2367
 * @param row - 数据库行
 * @returns 是否手动锁定
 */
const isLockedRow = (row: ArtistAvatarRow): boolean => row.manual_lock === 1;

/**
 * 推送解析终态（仅主窗口，歌词窗不需要）
 * @param record - 渲染端记录
 */
const emitResolved = (record: ArtistAvatarRecord): void => {
  sendToMain(ARTIST_AVATAR_RESOLVED_CHANNEL, record);
};

/**
 * 裁剪并组装 provider 搜索请求（自动解析走 auto：网易优先 QQ 兜底）
 * @param request - 队列请求
 * @returns provider 搜索请求
 */
const toSearchRequest = (request: ArtistAvatarQueueRequest): ArtistAvatarSearchRequest => ({
  name: request.name,
  aliases: clampHintList(request.aliases, ALIAS_HINT_LIMIT),
  representativeTracks: request.representativeTracks?.slice(0, TRACK_HINT_LIMIT) ?? [],
  representativeAlbums: clampHintList(request.representativeAlbums, ALBUM_HINT_LIMIT),
  limit: 8,
  sourceMode: "auto",
});

/** 合法的平台身份集合（与 provider 启用源一致） */
const KNOWN_PLATFORMS = new Set<KnownArtistIdentity["platform"]>([
  "netease",
  "qqmusic",
  "kugou",
  "kuwo",
]);

/**
 * 校验 renderer 提供的已知身份：平台必须合法且 id 为非空字母数字串
 * @param identity - 已知身份
 * @returns 合法返回身份，否则 undefined
 */
const sanitizeIdentity = (
  identity: KnownArtistIdentity | undefined,
): KnownArtistIdentity | undefined => {
  if (!identity) return undefined;
  if (!KNOWN_PLATFORMS.has(identity.platform)) return undefined;
  const id = typeof identity.id === "string" ? identity.id.trim() : "";
  if (!/^[0-9a-zA-Z]{1,64}$/.test(id)) return undefined;
  return { platform: identity.platform, id };
};

/**
 * 以 miss 收尾：revision 守卫提交 miss 标记（manual 竞态时静默放弃），回终态记录
 * @param key - 规范化歌手名
 * @param expectedRevision - 预占代次
 * @param missReason - miss 原因
 * @param nextAttemptAt - 下次允许尝试时间
 * @returns 终态记录
 */
const commitMiss = async (
  key: string,
  expectedRevision: number,
  missReason: "not-found" | "network" | "invalid",
  nextAttemptAt: number,
): Promise<ArtistAvatarRecord | null> => {
  commitArtistAvatarIfRevision(key, expectedRevision, { missReason, nextAttemptAt });
  const row = getArtistAvatarRow(key);
  return row ? toTerminalRecord(row) : null;
};

/**
 * 解析单个歌手头像（完整网络管线，持有信号量许可）
 *
 * 身份优先级：renderer preferred → 已核验行内身份（重解析不必重搜）→ 按名搜索
 *
 * @param key - 规范化歌手名
 * @param request - 队列请求
 * @param force - 忽略过期/退避强制刷新（manual 锁定仍不覆盖）
 * @returns 终态记录
 */
const runPipeline = async (
  key: string,
  request: ArtistAvatarQueueRequest,
  force: boolean,
): Promise<ArtistAvatarRecord | null> => {
  try {
    const now = Date.now();
    let row = getArtistAvatarRow(key);
    if (!row) row = ensureArtistAvatarRow(key, request.name.trim());
    if (isLockedRow(row)) return toTerminalRecord(row);
    if (!force) {
      const action = decideAvatarAction(
        {
          filename: row.filename,
          manualLock: isLockedRow(row),
          fetchedAt: row.fetched_at,
          nextAttemptAt: row.next_attempt_at,
        },
        now,
      );
      if (action === "serve" || action === "wait") return toTerminalRecord(row);
    }
    // 信号量覆盖平台请求 + 头像下载全程，保证总并发 2 的合同
    try {
      await semaphore.acquire();
    } catch {
      return null;
    }
    try {
      // 拿到许可后重读行：等待期间状态可能已变（手动锁定/他人完成）
      row = getArtistAvatarRow(key) ?? row;
      if (isLockedRow(row)) return toTerminalRecord(row);
      if (!force) {
        const action = decideAvatarAction(
          {
            filename: row.filename,
            manualLock: isLockedRow(row),
            fetchedAt: row.fetched_at,
            nextAttemptAt: row.next_attempt_at,
          },
          Date.now(),
        );
        if (action === "serve" || action === "wait") return toTerminalRecord(row);
      }
      const expected = beginArtistAvatarRevision(key);
      if (expected === null) return toTerminalRecord(row);
      try {
        const identity = sanitizeIdentity(request.preferred);
        let candidate: ArtistAvatarCandidate | null = null;
        if (identity) {
          try {
            // 酷我凭 id 无法直链，携带名字提示供回查；其余源忽略该提示
            candidate = await resolvePreferredAvatar(identity, {
              name: request.name,
              aliases: request.aliases,
            });
          } catch (error) {
            if (!(error instanceof ProviderNetworkError)) {
              libraryLog.warn(`[artist-avatar] known 直取异常 [${key}]:`, error);
            }
            candidate = null;
          }
        }
        if (!candidate) {
          // known 身份失效（歌手删除/无图）回落按名搜索
          let verifiedRequest = request;
          if (!request.representativeTracks?.length && !request.representativeAlbums?.length) {
            const tracks = getArtistTracks(request.name);
            verifiedRequest = {
              ...request,
              representativeTracks: [...tracks]
                .sort((a, b) => b.duration - a.duration)
                .slice(0, TRACK_HINT_LIMIT)
                .map((track) => ({
                  name: track.title,
                  album: track.album?.name,
                  duration: track.duration,
                })),
              representativeAlbums: [
                ...new Set(
                  tracks.map((track) => track.album?.name).filter((name): name is string => !!name),
                ),
              ].slice(0, ALBUM_HINT_LIMIT),
            };
          }
          const result = await searchArtistAvatarCandidates(toSearchRequest(verifiedRequest));
          candidate = result.resolved ?? null;
        }
        if (!candidate?.avatar) {
          return await commitMiss(key, expected, "not-found", now + AVATAR_MISS_TTL_MS);
        }
        let bytes: Buffer | null;
        try {
          bytes = await downloadAvatarImage(candidate.avatar);
        } catch (error) {
          // 网络类故障按短退避；其余异常同样不记 7d 无图
          libraryLog.warn(`[artist-avatar] 下载失败 [${key}]:`, error);
          return await commitMiss(key, expected, "network", Date.now() + AVATAR_NETWORK_BACKOFF_MS);
        }
        if (!bytes) {
          // 内容校验拒绝（非图/超限/越权源）
          return await commitMiss(key, expected, "invalid", now + AVATAR_MISS_TTL_MS);
        }
        const lease = await storeAvatarImage(candidate.platform, candidate.id, bytes);
        if (!lease) {
          return await commitMiss(key, expected, "invalid", now + AVATAR_MISS_TTL_MS);
        }
        const committed = commitArtistAvatarIfRevision(key, expected, {
          platform: candidate.platform,
          platformId: candidate.id,
          filename: lease.filename,
          source: "auto",
          manualLock: false,
          fetchedAt: now,
          missReason: null,
          nextAttemptAt: 0,
        });
        if (committed) {
          await commitAvatarLease(lease, row.filename);
        } else {
          // 下载期间被手动操作抢占，放弃 auto 结果，manual 保持
          abandonAvatarLease(lease);
        }
        const latest = getArtistAvatarRow(key);
        return latest ? toTerminalRecord(latest) : null;
      } catch (error) {
        // provider 传输/业务故障与其余异常一律短退避，绝不误记 7d 无图
        if (error instanceof ProviderNetworkError) {
          libraryLog.warn(`[artist-avatar] 平台不可用 [${key}]: ${error.message}`);
        } else {
          libraryLog.warn(`[artist-avatar] 解析异常 [${key}]:`, error);
        }
        return await commitMiss(key, expected, "network", Date.now() + AVATAR_NETWORK_BACKOFF_MS);
      }
    } finally {
      semaphore.release();
    }
  } finally {
    activePipelines -= 1;
  }
};

/**
 * 单飞合并入口：同名进行中直接复用其终态
 * @param key - 规范化歌手名
 * @param request - 队列请求
 * @param force - 强制刷新
 * @returns 终态 Promise
 */
const ensurePipeline = (
  key: string,
  request: ArtistAvatarQueueRequest,
  force: boolean,
): Promise<ArtistAvatarRecord | null> => {
  const existing = inFlight.get(key);
  if (existing) return existing;
  activePipelines += 1;
  const task = runPipeline(key, request, force)
    .catch((error): ArtistAvatarRecord | null => {
      libraryLog.warn(`[artist-avatar] 管线异常 [${key}]:`, error);
      return null;
    })
    .finally(() => {
      inFlight.delete(key);
      // direct resolve/refresh 结束也必须唤醒队列，否则 activePipelines 占满时队列饿死
      drainQueue();
    });
  inFlight.set(key, task);
  return task;
};

/**
 * 队列推进：保持 ≤2 条活跃管线，完成一条补一条；其余留队可取消
 * 每个队列项在其管线终态后必发一条事件（busy 返回 null 时以缓存态终态兜底）
 */
const drainQueue = (): void => {
  while (activePipelines < AVATAR_MAX_CONCURRENCY && pendingQueue.length) {
    const item = pendingQueue.shift()!;
    queuedKeys.delete(item.key);
    void ensurePipeline(item.key, item.request, false).then((record) => {
      if (record) {
        emitResolved(record);
      } else {
        // busy：以当前缓存态显式终态回执，前端进度不挂起
        const row = getArtistAvatarRow(item.key);
        if (row) emitResolved(toTerminalRecord(row));
      }
      drainQueue();
    });
  }
};

/**
 * 校验并规范化队列请求：名字非法返回 null
 * @param request - 原始请求
 * @returns 规范化后的请求项
 */
const normalizeQueueItem = (request: ArtistAvatarQueueRequest): QueuedAvatarItem | null => {
  if (!request || typeof request.name !== "string") return null;
  const name = request.name.trim();
  if (!name || name.length > 200) return null;
  return { key: normalizeArtistKey(name), request: { ...request, name } };
};

/**
 * 批量入队解析；每个提交项保证拿到终态事件（缓存命中/溢出跳过也发）
 * @param requests - 请求列表
 * @returns 接受入队的项数
 */
export const queueArtistAvatars = (requests: ArtistAvatarQueueRequest[]): number => {
  if (!Array.isArray(requests)) return 0;
  let accepted = 0;
  for (const raw of requests.slice(0, 200)) {
    const item = normalizeQueueItem(raw);
    if (!item) continue;
    let row = getArtistAvatarRow(item.key);
    if (!row) row = ensureArtistAvatarRow(item.key, item.request.name);
    const pending = inFlight.has(item.key) || queuedKeys.has(item.key);
    if (pending) {
      // 单条解析不一定广播，队列合并它时必须自行登记终态回执
      const task = inFlight.get(item.key);
      if (task) {
        void task.then((record) => {
          const latest = record ?? getArtistAvatarRow(item.key);
          if (latest) emitResolved("status" in latest ? latest : toTerminalRecord(latest));
        });
      }
      continue;
    }
    const action = decideAvatarAction(
      {
        filename: row.filename,
        manualLock: row.manual_lock === 1,
        fetchedAt: row.fetched_at,
        nextAttemptAt: row.next_attempt_at,
      },
      Date.now(),
    );
    if (action === "serve") {
      // 缓存命中跳过：同样发终态事件，前端进度不挂起
      emitResolved(toTerminalRecord(row));
      continue;
    }
    if (pendingQueue.length >= AVATAR_QUEUE_CAPACITY) {
      // 队列溢出：以当前缓存态立即终态回执，绝不静默丢项
      emitResolved(toTerminalRecord(row));
      continue;
    }
    pendingQueue.push(item);
    queuedKeys.add(item.key);
    accepted += 1;
  }
  drainQueue();
  return accepted;
};

/**
 * 取消队列：未开始项立即以缓存态终态回执（在途项照常完成并发事件）
 */
export const cancelArtistAvatarQueue = (): void => {
  while (pendingQueue.length) {
    const item = pendingQueue.shift()!;
    queuedKeys.delete(item.key);
    const row = getArtistAvatarRow(item.key);
    if (row) emitResolved(toTerminalRecord(row));
  }
};

/**
 * 纯缓存查询（零网络）：返回存在的记录，最多处理前 5000 个名字，分批防大列表卡顿
 * @param names - 歌手名列表
 * @returns key → 记录
 */
export const lookupArtistAvatars = (names: string[]): Record<string, ArtistAvatarRecord> => {
  if (!Array.isArray(names)) return {};
  const keys = names
    .filter((name) => typeof name === "string" && name.trim())
    .map((name) => normalizeArtistKey(name))
    .slice(0, 5000);
  const result: Record<string, ArtistAvatarRecord> = {};
  const CHUNK = 500;
  for (let start = 0; start < keys.length; start += CHUNK) {
    for (const row of getArtistAvatarRows(keys.slice(start, start + CHUNK))) {
      result[row.key] = toRecord(row);
    }
  }
  return result;
};

/**
 * 解析单个歌手头像（await 版，跳过队列）
 * @param request - 请求
 * @returns 终态记录；同名在途时合并其结果；信号量繁忙返回当前缓存态
 */
export const resolveArtistAvatar = async (
  request: ArtistAvatarQueueRequest,
): Promise<ArtistAvatarRecord | null> => {
  const item = normalizeQueueItem(request);
  if (!item) return null;
  let row = getArtistAvatarRow(item.key);
  if (!row) row = ensureArtistAvatarRow(item.key, item.request.name);
  // SWR：超期旧图立即返回（旧文件保留展示），后台重校验完成后发终态事件
  if (!isLockedRow(row)) {
    const action = decideAvatarAction(
      {
        filename: row.filename,
        manualLock: row.manual_lock === 1,
        fetchedAt: row.fetched_at,
        nextAttemptAt: row.next_attempt_at,
      },
      Date.now(),
    );
    if (action === "revalidate") {
      void ensurePipeline(item.key, item.request, false).then((record) => {
        if (record) emitResolved(record);
      });
      return toTerminalRecord(row);
    }
  }
  const record = await ensurePipeline(item.key, item.request, false);
  return record ?? toTerminalRecord(row);
};

/**
 * 强制刷新（await 终态）；manual 锁定不覆盖，直接回当前记录
 * 未建记录时先建行，携带 renderer 提供的匹配提示
 * @param name - 歌手名
 * @param request - 可选完整请求（代表曲目/known 身份等）
 * @returns 终态记录
 */
export const refreshArtistAvatar = async (
  name: string,
  request?: ArtistAvatarQueueRequest,
): Promise<ArtistAvatarRecord | null> => {
  const item = normalizeQueueItem(request ?? { name });
  if (!item) return null;
  let row = getArtistAvatarRow(item.key);
  if (!row) row = ensureArtistAvatarRow(item.key, item.request.name);
  if (row.manual_lock === 1) return toTerminalRecord(row);
  // 既有管线（可能是刚触发的 serve）先行完成，避免 force 被单飞合并吞掉
  if (inFlight.has(item.key)) await inFlight.get(item.key);
  return (await ensurePipeline(item.key, item.request, true)) ?? toTerminalRecord(row);
};

/**
 * 搜索平台候选（match 接口，供用户挑选；双源并列，总并发受信号量约束）
 * @param request - 搜索请求
 * @returns 候选列表
 */
export const matchArtistAvatarCandidates = async (
  request: ArtistAvatarSearchRequest,
): Promise<ArtistAvatarCandidate[]> => {
  const name = typeof request?.name === "string" ? request.name.trim() : "";
  if (!name) return [];
  await semaphore.acquire();
  try {
    const result = await searchArtistAvatarCandidates({
      name,
      aliases: clampHintList(request.aliases, ALIAS_HINT_LIMIT),
      representativeTracks: request.representativeTracks?.slice(0, TRACK_HINT_LIMIT) ?? [],
      representativeAlbums: clampHintList(request.representativeAlbums, ALBUM_HINT_LIMIT),
      excludeIds: Array.isArray(request.excludeIds) ? request.excludeIds.slice(0, 20) : [],
      limit: request.limit,
      // 候选挑选界面双源并列，UI 可跨平台选择
      sourceMode: "both",
    });
    return result.candidates;
  } finally {
    semaphore.release();
  }
};

/**
 * 应用平台候选并锁定（manual-candidate）
 * 头像一律由服务端按 platform+id 重取；revision 先占即令在途旧 auto 失效，
 * 不等待其完成；网络部分仍受总并发 2 约束
 * @param name - 歌手名
 * @param candidate - 候选身份（platform + id）
 * @returns 终态记录，解析失败抛错
 */
export const applyArtistAvatarCandidate = async (
  name: string,
  candidate: KnownArtistIdentity & { name?: string },
): Promise<ArtistAvatarRecord> => {
  const item = normalizeQueueItem({ name });
  if (!item) throw new Error("歌手名无效");
  const identity = sanitizeIdentity(candidate);
  if (!identity) throw new Error("候选身份无效");
  const row = ensureArtistAvatarRow(item.key, item.request.name);
  const expected = beginArtistAvatarRevision(item.key);
  if (expected === null) throw new Error("记录不存在");
  try {
    await semaphore.acquire();
    try {
      // 酷我凭 id 无法直链，携带名字提示供回查；其余源忽略该提示
      const candidateName =
        typeof candidate.name === "string" ? candidate.name.trim().slice(0, 200) : "";
      const resolved = await resolvePreferredAvatar(identity, {
        name: candidateName || item.request.name,
        aliases: candidateName ? [item.request.name] : undefined,
      });
      if (!resolved?.avatar) throw new Error("候选头像不可用");
      let bytes: Buffer;
      try {
        const downloaded = await downloadAvatarImage(resolved.avatar);
        if (!downloaded) throw new Error("候选头像无效");
        bytes = downloaded;
      } catch (error) {
        if (error instanceof AvatarNetworkError) throw error;
        throw new Error("候选头像无效");
      }
      const lease = await storeAvatarImage(identity.platform, identity.id, bytes);
      if (!lease) throw new Error("候选头像无效");
      const committed = commitArtistAvatarIfRevision(item.key, expected, {
        platform: identity.platform,
        platformId: identity.id,
        filename: lease.filename,
        source: "manual-candidate",
        manualLock: true,
        fetchedAt: Date.now(),
        missReason: null,
        nextAttemptAt: 0,
      });
      if (!committed) {
        abandonAvatarLease(lease);
        throw new Error("操作冲突，请重试");
      }
      await commitAvatarLease(lease, row.filename);
      const latest = getArtistAvatarRow(item.key)!;
      const record = toTerminalRecord(latest);
      emitResolved(record);
      return record;
    } finally {
      semaphore.release();
    }
  } catch (error) {
    // provider 传输故障按网络错误上抛，由 IPC 层映射错误码
    if (error instanceof ProviderNetworkError) {
      throw new AvatarNetworkError(error.message);
    }
    throw error;
  }
};

/** 用户取消本地图片选择 */
export class AvatarPickCanceled extends Error {}

/**
 * 选择本地图片并锁定（manual-image）：主进程 dialog + 字节校验 + 512 归一化
 * 本地操作不走网络信号量；revision 先占令在途 auto 失效
 * @param name - 歌手名
 * @returns 终态记录，取消抛 AvatarPickCanceled
 */
export const pickLocalArtistAvatar = async (name: string): Promise<ArtistAvatarRecord> => {
  const item = normalizeQueueItem({ name });
  if (!item) throw new Error("歌手名无效");
  const { dialog } = await import("electron");
  const result = await dialog.showOpenDialog({
    title: "选择歌手头像",
    properties: ["openFile"],
    filters: [{ name: "Images", extensions: ["jpg", "jpeg", "png"] }],
  });
  if (result.canceled || result.filePaths.length === 0) throw new AvatarPickCanceled();
  const filePath = result.filePaths[0];
  const { readFile, stat } = await import("node:fs/promises");
  const info = await stat(filePath);
  if (info.size > 8 * 1024 * 1024) throw new Error("图片超过 8MB 上限");
  const bytes = await readFile(filePath);
  const row = ensureArtistAvatarRow(item.key, item.request.name);
  const expected = beginArtistAvatarRevision(item.key);
  if (expected === null) throw new Error("记录不存在");
  const lease = await storeLocalAvatarImage(bytes);
  if (!lease) throw new Error("图片无效或无法解码");
  const committed = commitArtistAvatarIfRevision(item.key, expected, {
    filename: lease.filename,
    source: "manual-image",
    manualLock: true,
    platform: null,
    platformId: null,
    fetchedAt: Date.now(),
    missReason: null,
    nextAttemptAt: 0,
  });
  if (!committed) {
    abandonAvatarLease(lease);
    throw new Error("操作冲突，请重试");
  }
  await commitAvatarLease(lease, row.filename);
  const latest = getArtistAvatarRow(item.key)!;
  const record = toTerminalRecord(latest);
  emitResolved(record);
  return record;
};

/**
 * 设置手动锁定：true 锁定当前结果（无图时无效）；false 解锁回自动并后台重解析
 * @param name - 歌手名
 * @param locked - 是否锁定
 * @returns 更新后的记录
 */
export const setArtistAvatarManualLock = async (
  name: string,
  locked: boolean,
): Promise<ArtistAvatarRecord | null> => {
  const item = normalizeQueueItem({ name });
  if (!item) return null;
  const row = getArtistAvatarRow(item.key);
  if (!row) return null;
  if (locked && !row.filename) return toTerminalRecord(row);
  const updated = setArtistAvatarLocked(item.key, locked);
  if (!updated) return null;
  const record = toTerminalRecord(updated);
  emitResolved(record);
  // 解锁不立即请求：仅解除锁定，fetched_at 置 0 使记录回 stale，
  // 下一次自然解析后台重校验；明确刷新走 refreshArtistAvatar(force)
  return record;
};

/**
 * 旧接口兼容：获取歌手头像 URL（无则 null）
 * @param artistName - 歌手名
 * @returns 头像 URL 或 null
 */
export const fetchArtistAvatar = async (artistName: string): Promise<string | null> => {
  if (typeof artistName !== "string" || !artistName.trim()) return null;
  const record = await resolveArtistAvatar({ name: artistName });
  return record?.avatar ?? null;
};

/**
 * 旧接口兼容：批量预取歌手头像
 * @param artistNames - 歌手名列表
 * @returns 规范化名 → 头像 URL（仅命中的项）
 */
export const prefetchArtistAvatars = async (
  artistNames: string[],
): Promise<Record<string, string>> => {
  if (!Array.isArray(artistNames)) return {};
  const names = artistNames
    .filter((name) => typeof name === "string" && name.trim())
    .map((name) => name.trim())
    .slice(0, 500);
  const unique = new Map(names.map((name) => [normalizeArtistKey(name), name]));
  if (!unique.size) return {};
  const result: Record<string, string> = {};
  // 先收缓存命中，其余进解析队列
  const rows = getArtistAvatarRows([...unique.keys()]);
  const missNames: string[] = [];
  const rowKeys = new Set<string>();
  for (const row of rows) {
    rowKeys.add(row.key);
    if (row.filename) result[row.key] = avatarUrlForFileName(row.filename);
    else missNames.push(unique.get(row.key) ?? row.key);
  }
  for (const [key, name] of unique) {
    if (!rowKeys.has(key)) missNames.push(name);
  }
  // 未命中项排队解析并等待终态
  queueArtistAvatars(missNames.map((name) => ({ name })));
  await Promise.all(
    missNames.map(async (displayName) => {
      const key = normalizeArtistKey(displayName);
      const name = unique.get(key) ?? displayName;
      const record = await ensurePipeline(key, { name }, false);
      if (record?.avatar) result[key] = record.avatar;
    }),
  );
  return result;
};

/**
 * 引擎启动：孤儿文件一次性清扫（DB 异常自动放弃）
 */
export const initArtistAvatarEngine = (): void => {
  sweepAvatarOrphans().catch(() => {});
};
