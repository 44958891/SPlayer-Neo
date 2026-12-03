import type { MvFavorite, MvInfo, MvReference } from "@shared/types/mv";
import { isPlatform } from "@shared/types/platform";
import { getDb } from "./index";

/** sqlite 原始行 */
interface MvFavoriteRow {
  source: string;
  vid: string;
  title: string;
  artists: string;
  cover: string | null;
  description: string | null;
  duration_ms: number | null;
  publish_time: number | null;
  play_count: number | null;
  created_at: number;
}

/** MV vid 长度上限 */
const MAX_VID_LENGTH = 128;
/** MV 标题长度上限 */
const MAX_TITLE_LENGTH = 200;
/** 封面 URL 长度上限 */
const MAX_COVER_LENGTH = 2048;
/** MV 简介长度上限 */
const MAX_DESCRIPTION_LENGTH = 2000;
/** 歌手数量上限 */
const MAX_ARTISTS = 20;
/** 歌手名单个名字长度上限 */
const MAX_ARTIST_NAME_LENGTH = 100;

/** 可落库的 MV 元数据（含来源平台） */
interface NormalizedMvInfo {
  source: MvReference["source"];
  vid: string;
  title: string;
  artists: { id?: string; name: string }[];
  cover: string | null;
  description: string | null;
  durationMs: number | null;
  publishTime: number | null;
  playCount: number | null;
}

/**
 * 校验可选正整数：仅接受正整数或未提供，避免 NaN/负数/小数落库
 * @param value - renderer 传入的可选数值
 * @returns 规整后的整数，未提供返回 null
 */
const normalizePositiveInt = (value: unknown): number | null => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
    throw new Error("MV 信息无效");
  }
  return value;
};

/**
 * 校验封面 URL，错误信息不携带原始值；空串或纯空白视为未提供
 * @param cover - renderer 传入的封面
 * @returns 可落库的封面 URL，未提供时返回 null
 */
const normalizeCover = (cover: unknown): string | null => {
  if (cover === undefined || cover === null) return null;
  if (typeof cover !== "string") throw new Error("MV 封面无效");
  const trimmed = cover.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_COVER_LENGTH) throw new Error("MV 封面无效");
  let protocol = "";
  try {
    protocol = new URL(trimmed).protocol;
  } catch {
    // 非法 URL 一律拒绝
  }
  if (protocol !== "http:" && protocol !== "https:") throw new Error("MV 封面无效");
  return trimmed;
};

/**
 * 校验歌手列表：最多 MAX_ARTISTS 个，每项名字非空且不超长
 * @param artists - renderer 传入的歌手数组
 * @returns 规整后的歌手数组
 */
const normalizeArtists = (artists: unknown): { id?: string; name: string }[] => {
  if (artists === undefined || artists === null) return [];
  if (!Array.isArray(artists) || artists.length > MAX_ARTISTS) throw new Error("MV 信息无效");
  return artists.map((artist) => {
    if (!artist || typeof artist !== "object") throw new Error("MV 信息无效");
    const name = typeof artist.name === "string" ? artist.name.trim() : "";
    if (!name || name.length > MAX_ARTIST_NAME_LENGTH) throw new Error("MV 信息无效");
    const id = typeof artist.id === "string" && artist.id.trim() ? artist.id.trim() : undefined;
    return id ? { id, name } : { name };
  });
};

/**
 * 校验并规整 MV 引用（来源平台 + vid），来源必须是现有 5 平台之一
 * @param reference - renderer 传入的 MV 身份
 * @returns 规整后的引用
 */
const normalizeReference = (reference: MvReference): MvReference => {
  if (!reference || typeof reference !== "object") throw new Error("MV 身份无效");
  const source = reference.source;
  if (!isPlatform(source)) throw new Error("MV 平台无效");
  const vid = typeof reference.vid === "string" ? reference.vid.trim() : "";
  if (!vid || vid.length > MAX_VID_LENGTH) throw new Error("MV ID 无效");
  return { source, vid };
};

/**
 * 校验并规整 MV 收藏输入，错误信息不携带原始值
 * @param info - renderer 传入的 MV 元信息
 * @returns 规整后的字段
 */
const normalizeInfo = (info: MvInfo): NormalizedMvInfo => {
  if (!info || typeof info !== "object") throw new Error("MV 信息无效");
  const { source, vid } = normalizeReference(info);
  const title = typeof info.title === "string" ? info.title.trim() : "";
  if (!title || title.length > MAX_TITLE_LENGTH) throw new Error("MV 标题无效");
  let description: string | null = null;
  if (info.description !== undefined && info.description !== null) {
    if (typeof info.description !== "string" || info.description.length > MAX_DESCRIPTION_LENGTH) {
      throw new Error("MV 信息无效");
    }
    const trimmed = info.description.trim();
    description = trimmed || null;
  }
  return {
    source,
    vid,
    title,
    artists: normalizeArtists(info.artists),
    cover: normalizeCover(info.cover),
    description,
    durationMs: normalizePositiveInt(info.durationMs),
    publishTime: normalizePositiveInt(info.publishTime),
    playCount: normalizePositiveInt(info.playCount),
  };
};

/**
 * 转换数据库收藏行；source 由复合主键保证必为合法平台
 * @param row - 数据库查询结果
 * @returns renderer 可用的收藏记录
 */
const toFavorite = (row: MvFavoriteRow): MvFavorite => ({
  source: row.source as MvFavorite["source"],
  vid: row.vid,
  title: row.title,
  artists: JSON.parse(row.artists) as { id?: string; name: string }[],
  cover: row.cover ?? undefined,
  description: row.description ?? undefined,
  durationMs: row.duration_ms ?? undefined,
  publishTime: row.publish_time ?? undefined,
  playCount: row.play_count ?? undefined,
  createdAt: row.created_at,
});

/**
 * 获取全部 MV 收藏，按收藏时间倒序，同时间按 source + vid 排序保证确定性
 * @returns 收藏列表
 */
export const listMvFavorites = (): MvFavorite[] => {
  const rows = getDb()
    .prepare(
      `SELECT source, vid, title, artists, cover, description, duration_ms, publish_time, play_count, created_at
       FROM mv_favorites
       ORDER BY created_at DESC, source, vid`,
    )
    .all() as MvFavoriteRow[];
  return rows.map(toFavorite);
};

/**
 * 收藏 MV，按 (source, vid) 复合键 upsert：同平台重复收藏刷新展示元数据并保留首次收藏时间，
 * 不同平台同 vid 互不影响
 * @param info - MV 元信息，携带来源平台
 * @returns 收藏后的记录
 */
export const addMvFavorite = (info: MvInfo): MvFavorite => {
  const meta = normalizeInfo(info);
  const database = getDb();
  database
    .prepare(
      `INSERT INTO mv_favorites (source, vid, title, artists, cover, description, duration_ms, publish_time, play_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(source, vid)
       DO UPDATE SET
         title = excluded.title,
         artists = excluded.artists,
         cover = excluded.cover,
         description = excluded.description,
         duration_ms = excluded.duration_ms,
         publish_time = excluded.publish_time,
         play_count = excluded.play_count`,
    )
    .run(
      meta.source,
      meta.vid,
      meta.title,
      JSON.stringify(meta.artists),
      meta.cover,
      meta.description,
      meta.durationMs,
      meta.publishTime,
      meta.playCount,
      Date.now(),
    );
  const row = database
    .prepare(
      `SELECT source, vid, title, artists, cover, description, duration_ms, publish_time, play_count, created_at
       FROM mv_favorites
       WHERE source = ? AND vid = ?`,
    )
    .get(meta.source, meta.vid) as MvFavoriteRow;
  return toFavorite(row);
};

/**
 * 取消收藏 MV，仅按 (source, vid) 复合键删除，不影响其他平台或同平台其他收藏
 * @param reference - MV 身份（来源平台 + vid）
 */
export const removeMvFavorite = (reference: MvReference): void => {
  const { source, vid } = normalizeReference(reference);
  getDb().prepare("DELETE FROM mv_favorites WHERE source = ? AND vid = ?").run(source, vid);
};
