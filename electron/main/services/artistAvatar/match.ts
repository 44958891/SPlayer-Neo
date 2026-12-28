/**
 * 头像 provider 纯匹配工具（平台无关）
 *
 * 名字层级评分、代表曲目/专辑证据核对、响应安全收窄与传输错误类型。
 * 不依赖 electron 与网络，供各平台 source 模块与编排层共用；测试全部直测纯函数。
 */

import type { ArtistAvatarCandidate, ArtistAvatarTrackRef } from "@shared/types/artistAvatar";
import { normalize } from "@shared/utils/candidateMatch";

/** 子串命中时短串占长串的最低长度比 */
const NAME_CONTAIN_MIN_RATIO = 0.34;
/** 时长接近阈值（ms），作为有力佐证 */
export const DURATION_CLOSE_MS = 5000;
/** 时长矛盾阈值（ms），超过视为不同曲目 */
const DURATION_FAR_MS = 20000;
/** 每平台搜索条数 */
export const SEARCH_LIMIT = 8;
/** 网易默认灰头像的文件段，出现即视为无头像 */
export const NETEASE_DEFAULT_AVATAR_KEY = "5639395138885805";

/**
 * provider 传输层失败：网络异常、HTTP 非 200、业务码非 200 或响应结构缺失
 * 调用方应短退避重试，不得据此记「无图」；真实空结果不会抛出本错误
 * source/operation 逐源标注失败归属，聚合层保留全部单源诊断
 */
export class ArtistAvatarNetworkError extends Error {
  /** 失败源：平台标识或 aggregate（多源合并） */
  readonly source: string;
  /** 失败环节：search / detail / resolve 等 */
  readonly operation: string;

  constructor(message: string, source = "aggregate", operation = "resolve") {
    super(message);
    this.name = "ArtistAvatarNetworkError";
    this.source = source;
    this.operation = operation;
  }
}

/** unknown 安全收窄为记录 */
export const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

/** unknown 安全收窄为数组 */
export const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** unknown 安全收窄为字符串（数字 id 一并转字符串） */
export const asText = (value: unknown): string =>
  typeof value === "string"
    ? value
    : typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : "";

/** unknown 安全收窄为有限数字 */
export const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** 业务码存在且非 200 视为业务失败，HTTP 200 不代表业务成功 */
export const businessOk = (body: unknown): boolean => {
  const code = asRecord(body)?.code;
  return code === undefined || code === 200;
};

/** http 升级 https */
export const httpsUrl = (raw: unknown): string => asText(raw).replace(/^http:/, "https:");

/** 追加/覆盖单个 query 参数，避免手拼出现双 ? */
export const withQueryParam = (url: string, key: string, value: string): string => {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set(key, value);
    return parsed.toString();
  } catch {
    return url;
  }
};

/** 命中层级：0 不命中 / 1 子串模糊 / 2 别名全等 / 3 本名全等 */
export type NameTier = 0 | 1 | 2 | 3;

/** 层级取高 */
const higherTier = (left: NameTier, right: NameTier): NameTier => (left > right ? left : right);

/** 双向包含且短串占比达标 */
const containsWithRatio = (left: string, right: string): boolean => {
  if (!left || !right) return false;
  if (!left.includes(right) && !right.includes(left)) return false;
  return (
    Math.min(left.length, right.length) / Math.max(left.length, right.length) >=
    NAME_CONTAIN_MIN_RATIO
  );
};

/**
 * 查询名组（本名 + 别名）对候选名的最高命中层级
 * @param queryNames - 归一化后的查询名组，首位为本名
 * @param candidate - 候选名与平台侧别名
 * @returns 命中层级
 */
export const nameTier = (
  queryNames: string[],
  candidate: { name: string; aliases?: string[] },
): NameTier => {
  const primary = normalize(candidate.name);
  const aliasList = (candidate.aliases ?? []).map(normalize).filter(Boolean);
  let tier: NameTier = 0;
  queryNames.forEach((query, index) => {
    const queryIsPrimary = index === 0;
    if (query && query === primary) tier = higherTier(tier, queryIsPrimary ? 3 : 2);
    else if (query && aliasList.includes(query)) tier = higherTier(tier, 2);
    else if (
      query &&
      (containsWithRatio(query, primary) ||
        aliasList.some((alias) => containsWithRatio(query, alias)))
    ) {
      tier = higherTier(tier, 1);
    }
  });
  return tier;
};

/** 平台侧曲目（核对输入） */
export interface PlatformTrack {
  name: string;
  album?: string;
  duration?: number;
}

/** 去掉括注后的基准曲名（Live/Remix 等版本差异集中在括注里） */
const baseTrackName = (raw: string): string =>
  normalize(raw.replace(/[（(【[][^）)】\]]*[）)】\]]/g, " "));

/** 曲名是否带版本性标注（括注或版本关键词） */
const versionTagged = (raw: string): boolean =>
  /[（(【[]/.test(raw) || /live|remix|demo|inst\.?|伴奏|现场|版/i.test(raw);

/** 曲名匹配方式：exact 归一化全等；version 括注版本兼容；null 不匹配 */
type TrackNameMatchKind = "exact" | "version" | null;

/**
 * 代表曲名核对：仅接受归一化全等，或括注剥离后基准名全等的版本兼容（如「我知道(Live)」对「我知道」）；
 * 不做子串匹配，避免「晴天」误命中「晴天娃娃」
 * @returns 匹配方式
 */
const trackNameMatchKind = (localRaw: string, platformRaw: string): TrackNameMatchKind => {
  const local = normalize(localRaw);
  const platform = normalize(platformRaw);
  if (!local || !platform) return null;
  if (local === platform) return "exact";
  const localBase = baseTrackName(localRaw);
  if (localBase === "" || localBase !== baseTrackName(platformRaw)) return null;
  return versionTagged(localRaw) || versionTagged(platformRaw) ? "version" : null;
};

/**
 * 统计本地代表曲目在平台曲目中的命中数：曲名核对通过且专辑、时长无矛盾才计入；
 * 版本兼容名（如 Live 版）须双方时长齐全且接近才算命中，防同名不同版误配；
 * 专辑全等或时长接近视为有力佐证
 * @returns hits 命中数与 solid 有力佐证数
 */
export const trackEvidence = (
  local: ArtistAvatarTrackRef[],
  platform: PlatformTrack[],
): { hits: number; solid: number } => {
  let hits = 0;
  let solid = 0;
  const used = new Set<number>();
  for (const ref of local) {
    let matched = -1;
    platform.forEach((track, index) => {
      if (matched >= 0 || used.has(index)) return;
      const kind = trackNameMatchKind(ref.name, track.name);
      if (!kind) return;
      const refAlbum = normalize(ref.album ?? "");
      const durationClose =
        !!ref.duration &&
        !!track.duration &&
        Math.abs(ref.duration - track.duration) <= DURATION_CLOSE_MS;
      // 精选集与重发版专辑名可能不同，歌名与时长共同吻合时仍可作为歌手证据
      if (refAlbum && track.album && normalize(track.album) !== refAlbum && !durationClose) return;
      if (ref.duration && track.duration) {
        const diff = Math.abs(ref.duration - track.duration);
        if (diff > DURATION_FAR_MS) return;
        if (kind === "version" && diff > DURATION_CLOSE_MS) return;
      } else if (kind === "version") {
        return;
      }
      matched = index;
    });
    if (matched < 0) continue;
    used.add(matched);
    hits += 1;
    const track = platform[matched];
    const albumEqual =
      !!normalize(ref.album ?? "") && normalize(ref.album ?? "") === normalize(track.album ?? "");
    const durationClose =
      !!ref.duration &&
      !!track.duration &&
      Math.abs((ref.duration ?? 0) - (track.duration ?? 0)) <= DURATION_CLOSE_MS;
    if (albumEqual || durationClose) solid += 1;
  }
  return { hits, solid };
};

/** 本地代表专辑名是否命中平台专辑集合 */
export const albumEvidence = (localAlbums: string[], platformAlbumNames: string[]): boolean => {
  const pool = new Set(platformAlbumNames.map((name) => normalize(name)).filter(Boolean));
  return localAlbums.map((name) => normalize(name)).some((album) => pool.has(album));
};

/** 搜索候选附带内部评分字段 */
export interface CandidateBox {
  candidate: ArtistAvatarCandidate;
  tier: NameTier;
  albumCount: number;
}

/** 深查后的候选 */
export interface VerifiedBox extends CandidateBox {
  hits: number;
  solid: number;
  confirmed: boolean;
}

/** 深查失败时的空核对结果 */
export const MISS: Pick<VerifiedBox, "hits" | "solid" | "confirmed"> = {
  hits: 0,
  solid: 0,
  confirmed: false,
};

/** 本地证据输入 */
export interface EvidenceInput {
  tracks: ArtistAvatarTrackRef[];
  albums: string[];
  hasEvidence: boolean;
}

/** 平台搜索行到候选的映射结果 */
export interface MappedCandidate {
  candidate: ArtistAvatarCandidate;
  albumCount: number;
}
