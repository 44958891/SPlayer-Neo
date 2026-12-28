/**
 * Apple Music 纯视觉动态封面来源
 *
 * 纯文字元数据链路：Track 专辑/歌手身份 → iTunes Search 官方检索 →
 * music.apple.com 专辑页内嵌 serialized-server-data → 专辑条目
 * videoArtwork.dictionary.motionDetailSquare.video 资源入口（mvod m3u8）；
 * 两跳身份校验（iTunes 候选与曲目匹配、页面条目 id/title/歌手与候选及曲目匹配）
 * 全部通过才进入下载；HLS master 无音频 rendition 且 media playlist 无加密后
 * 全量下载 segments，组装 fMP4 交由调用方既有严格 MP4 无声校验，任一环节
 * 无法确认即返回 null 回退静态封面
 *
 * 不访问任何 Apple 账户，仅公开目录检索与公开专辑页
 */

import { getMotionCoverRecord, setMotionCoverRecord } from "@main/database/motionCoverCache";
import { motionCoverLog } from "@main/utils/logger";
import type { MotionCoverResult } from "@shared/types/motionCover";
import type { Track } from "@shared/types/player";
import { parseHlsMaster, parseHlsMedia } from "./hls";

/** Apple 链路允许下载的主机后缀（官方检索/专辑页/CDN） */
export const APPLE_HOST_SUFFIXES = [".apple.com", ".mzstatic.com"];

/** 专辑页 HTML 读取上限（地理重定向后的播放器外壳约 2.3MB） */
export const MAX_PAGE_BYTES = 4 * 1024 * 1024;

/** 检索 JSON 读取上限 */
const MAX_SEARCH_BYTES = 1024 * 1024;
/** 播放列表文本读取上限 */
const MAX_PLAYLIST_BYTES = 1024 * 1024;
/** 分段数上限 */
const MAX_SEGMENTS = 64;
/** 组装总字节上限，超过即拒绝（需低于落盘单文件上限） */
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
/** 身份检索候选尝试上限 */
const MAX_CANDIDATE_TRIES = 3;
/** 检索返回候选上限 */
const SEARCH_LIMIT = 8;

/** Apple 来源解析所需的宿主能力，由 index.ts 注入实现 */
export interface AppleResolveContext {
  /** 当前请求的中止信号 */
  signal: AbortSignal;
  /**
   * 受约束读取文本资源（https 白名单、逐跳重定向校验）
   * @param url - 目标地址
   * @param maxBytes - 字节上限
   * @returns 文本内容
   */
  textFetch: (url: string, maxBytes: number) => Promise<string>;
  /**
   * 受约束获取专辑页 HTML，并返回最终落地 URL（地理重定向后可探测店面）
   * @param url - 目标地址
   * @returns HTML 与最终地址
   */
  pageFetch: (url: string) => Promise<{ html: string; finalUrl: string }>;
  /**
   * 受约束下载二进制分段
   * @param url - 目标地址
   * @returns 分段字节；下载失败时 null
   */
  fetchBytes: (url: string) => Promise<Uint8Array | null>;
  /**
   * 校验组装结果为无声纯视频并原子落盘
   * @param data - 组装后的 fMP4 字节
   * @param sourceUrl - 来源播放列表地址（决定缓存文件名）
   * @returns cache:// 地址；无法确认无声或缓存已过期时 null
   */
  serve: (data: Uint8Array, sourceUrl: string) => Promise<string | null>;
  /**
   * 重新校验并复用已缓存文件
   * @param sourceUrl - 来源播放列表地址
   * @returns cache:// 地址；文件缺失或校验不过时 null
   */
  serveCached: (sourceUrl: string) => Promise<string | null>;
  /** 网络失败短退避记录 */
  markFailure: (recordKey: string) => void;
  /** 是否处于网络失败短退避期 */
  isBackedOff: (recordKey: string) => boolean;
  /** 缓存代际是否已过期（清空发生在解析期间） */
  isStale: () => boolean;
}

/** iTunes 检索候选专辑 */
export interface AppleAlbumCandidate {
  /** 专辑 Adam id */
  collectionId: string;
  /** 专辑名 */
  collectionName: string;
  /** 主歌手名 */
  artistName: string;
  /** 专辑页路径（含店面段，如 /us/album/{slug}/{id}） */
  albumPath: string;
}

/** 专辑页解析出的动画封面条目 */
export interface AppleAlbumEntry {
  /** 专辑名 */
  albumTitle: string | null;
  /** 专辑页歌手名列表 */
  artistNames: string[];
  /** 方形动画封面播放列表地址；无动画封面时 null */
  squareVideoUrl: string | null;
}

/**
 * 归一化身份文本：小写化并去除空白、标点与符号
 * @param text - 原始文本
 * @returns 归一化文本
 */
export const normalizeIdentity = (text: string): string =>
  text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");

/**
 * 身份匹配：归一化后相等或包含（两侧较短者至少 2 字符防误含）
 * @param left - 左侧文本
 * @param right - 右侧文本
 * @returns 是否视为同一身份
 */
export const identityMatch = (left: string, right: string): boolean => {
  const a = normalizeIdentity(left);
  const b = normalizeIdentity(right);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.includes(b) || b.includes(a)) return Math.min(a.length, b.length) >= 2;
  return false;
};

/**
 * 解析 iTunes Search 响应为专辑候选
 * @param jsonText - 检索响应 JSON 文本
 * @returns 候选列表（按响应顺序去重）；结构异常时为空数组
 */
export const parseAppleSearchResults = (jsonText: string): AppleAlbumCandidate[] => {
  let data: unknown;
  try {
    data = JSON.parse(jsonText);
  } catch {
    return [];
  }
  const results = (data as { results?: unknown })?.results;
  if (!Array.isArray(results)) return [];
  const out: AppleAlbumCandidate[] = [];
  const seen = new Set<string>();
  for (const item of results) {
    const record = item as Record<string, unknown>;
    const collectionId = String(record.collectionId ?? "");
    const collectionName = record.collectionName;
    const artistName = record.artistName;
    const viewUrl = record.collectionViewUrl;
    if (!/^\d+$/.test(collectionId) || seen.has(collectionId)) continue;
    if (typeof collectionName !== "string" || typeof artistName !== "string") continue;
    if (typeof viewUrl !== "string") continue;
    let pathname: string;
    try {
      pathname = new URL(viewUrl).pathname;
    } catch {
      continue;
    }
    if (!pathname.includes("/album/")) continue;
    seen.add(collectionId);
    out.push({ collectionId, collectionName, artistName, albumPath: pathname });
    if (out.length >= SEARCH_LIMIT) break;
  }
  return out;
};

/**
 * 候选与曲目身份匹配：歌手命中且专辑名命中
 * @param candidate - 检索候选
 * @param track - 曲目
 * @returns 是否通过身份校验
 */
export const matchAppleCandidate = (candidate: AppleAlbumCandidate, track: Track): boolean => {
  const artistOk = track.artists.some((artist) => identityMatch(artist.name, candidate.artistName));
  const albumName = track.album?.name;
  return artistOk && !!albumName && identityMatch(albumName, candidate.collectionName);
};

/**
 * 从专辑页 HTML 提取目标专辑条目与方形动画封面地址
 * @param pageHtml - 专辑页 HTML
 * @param collectionId - 专辑 Adam id
 * @returns 条目信息；页面无该专辑条目时 null
 */
export const extractAppleAlbumEntry = (
  pageHtml: string,
  collectionId: string,
): AppleAlbumEntry | null => {
  const match =
    /<script type="application\/json" id="serialized-server-data">([\s\S]*?)<\/script>/.exec(
      pageHtml,
    );
  if (!match) return null;
  let data: unknown;
  try {
    data = JSON.parse(match[1]);
  } catch {
    return null;
  }
  const sections = (data as { data?: [{ data?: { sections?: unknown } }] })?.data?.[0]?.data
    ?.sections;
  if (!Array.isArray(sections)) return null;
  for (const section of sections) {
    const items = (section as { items?: unknown })?.items;
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const record = item as Record<string, unknown> | null;
      if (!record || typeof record !== "object") continue;
      const id = typeof record.id === "string" ? record.id : "";
      const digits = /(\d+)\s*$/.exec(id)?.[1];
      if (digits !== collectionId) continue;
      const dictionary = (
        record.videoArtwork as { dictionary?: { motionDetailSquare?: { video?: unknown } } }
      )?.dictionary?.motionDetailSquare;
      return {
        albumTitle: typeof record.title === "string" ? record.title : null,
        artistNames: Array.isArray(record.subtitleLinks)
          ? (record.subtitleLinks as { title?: unknown }[])
              .filter((link) => typeof link?.title === "string")
              .map((link) => link.title as string)
          : [],
        squareVideoUrl: typeof dictionary?.video === "string" ? dictionary.video : null,
      };
    }
  }
  return null;
};

/**
 * 从记录地址（master 播放列表）重新走下载链：master 解析 → variant →
 * media playlist → 全量分段下载组装；身份已在写入记录时校验过
 * @param masterUrl - master 播放列表地址
 * @param recordKey - 曲目匹配键
 * @param ctx - 宿主能力
 * @returns 解析结果；无法确认无声或网络失败时 null
 */
const downloadFromRecord = async (
  masterUrl: string,
  recordKey: string,
  ctx: AppleResolveContext,
): Promise<MotionCoverResult | null> => {
  const masterText = await ctx.textFetch(masterUrl, MAX_PLAYLIST_BYTES);
  ctx.signal.throwIfAborted();
  const master = parseHlsMaster(masterText);
  if (!master) {
    // master 含音频 rendition 或结构不可确认：无声无法确认，负记录走短 TTL 重试
    setMotionCoverRecord(recordKey, null);
    motionCoverLog.warn(`动态封面 master 不可确认无声，拒绝：${masterUrl}`);
    return null;
  }
  const variantUrl = new URL(master.variantUri, masterUrl).href;
  const mediaText = await ctx.textFetch(variantUrl, MAX_PLAYLIST_BYTES);
  ctx.signal.throwIfAborted();
  const media = parseHlsMedia(mediaText);
  if (!media) {
    setMotionCoverRecord(recordKey, null);
    motionCoverLog.warn(`动态封面 media playlist 不可确认无声，拒绝：${variantUrl}`);
    return null;
  }
  if (media.segmentUris.length > MAX_SEGMENTS) {
    setMotionCoverRecord(recordKey, null);
    return null;
  }
  const initBytes = await ctx.fetchBytes(new URL(media.initUri, variantUrl).href);
  if (!initBytes) {
    ctx.markFailure(recordKey);
    return null;
  }
  let total = initBytes.byteLength;
  const parts: Uint8Array[] = [initBytes];
  for (const segment of media.segmentUris) {
    ctx.signal.throwIfAborted();
    const bytes = await ctx.fetchBytes(new URL(segment, variantUrl).href);
    if (!bytes) {
      ctx.markFailure(recordKey);
      return null;
    }
    total += bytes.byteLength;
    if (total > MAX_TOTAL_BYTES) {
      setMotionCoverRecord(recordKey, null);
      return null;
    }
    parts.push(bytes);
  }
  const assembled = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    assembled.set(part, offset);
    offset += part.byteLength;
  }
  ctx.signal.throwIfAborted();
  const url = await ctx.serve(assembled, masterUrl);
  if (ctx.isStale()) return null;
  if (!url) {
    // 组装结果经容器解析确认含音轨：确认无声失败，负记录
    setMotionCoverRecord(recordKey, null);
    return null;
  }
  setMotionCoverRecord(recordKey, masterUrl);
  return { url, cacheKey: recordKey, source: "apple" };
};

/**
 * 在一个候选专辑上完成页面获取
 * @param candidate - 检索候选
 * @param ctx - 宿主能力
 * @returns 页面条目；页面结构不完整时 null
 */
const resolveCandidateEntry = async (
  candidate: AppleAlbumCandidate,
  ctx: AppleResolveContext,
): Promise<AppleAlbumEntry | null> => {
  const pageUrl = `https://music.apple.com${candidate.albumPath}`;
  const first = await ctx.pageFetch(pageUrl);
  ctx.signal.throwIfAborted();
  const entry = extractAppleAlbumEntry(first.html, candidate.collectionId);
  if (entry) return entry;
  // 地理重定向后的播放器外壳不携带专辑数据：按最终落地店面重建专辑页地址重试
  const storefront = new URL(first.finalUrl).pathname.split("/")[1] ?? "";
  if (!/^[a-z]{2}(?:-[a-z]{2})?$/i.test(storefront)) return null;
  const localPath = candidate.albumPath.replace(/^\/[a-z]{2}(?:-[a-z]{2})?/i, "");
  const second = await ctx.pageFetch(`https://music.apple.com/${storefront}${localPath}`);
  ctx.signal.throwIfAborted();
  return extractAppleAlbumEntry(second.html, candidate.collectionId);
};

/**
 * 获取 Apple Music 专辑动画封面（album 维度，全部曲目共享）
 * @param track - 曲目
 * @param recordKey - 曲目匹配键（apple|{trackId}）
 * @param ctx - 宿主能力
 * @returns 解析结果；身份不可确认、无动画封面或无声无法确认时 null
 */
export const resolveAppleCover = async (
  track: Track,
  recordKey: string,
  ctx: AppleResolveContext,
): Promise<MotionCoverResult | null> => {
  // 无专辑名的曲目无法建立可靠身份，按约束保留静态且不写记录
  const albumName = track.album?.name;
  if (!albumName || !track.artists.length) return null;
  if (ctx.isBackedOff(recordKey)) return null;
  const record = getMotionCoverRecord(recordKey);
  if (record !== undefined) {
    if (record === null) return null;
    const cached = await ctx.serveCached(record);
    ctx.signal.throwIfAborted();
    if (cached) return { url: cached, cacheKey: recordKey, source: "apple" };
    // 缓存文件缺失或损坏：按记录播放列表地址重新下载
    return downloadFromRecord(record, recordKey, ctx);
  }
  const term = `${albumName} ${track.artists[0].name}`;
  const searchUrl = `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=album&limit=${SEARCH_LIMIT}`;
  let searchJson: string;
  try {
    searchJson = await ctx.textFetch(searchUrl, MAX_SEARCH_BYTES);
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    ctx.markFailure(recordKey);
    return null;
  }
  ctx.signal.throwIfAborted();
  if (ctx.isStale()) return null;
  const candidates = parseAppleSearchResults(searchJson);
  if (candidates.length === 0) {
    // 官方检索确认无该专辑：确认无动态封面
    setMotionCoverRecord(recordKey, null);
    motionCoverLog.info(`${track.title}：Apple 检索无候选专辑`);
    return null;
  }
  let identityMatched = false;
  let pageUnconfirmed = false;
  for (const candidate of candidates.slice(0, MAX_CANDIDATE_TRIES)) {
    if (!matchAppleCandidate(candidate, track)) continue;
    identityMatched = true;
    let entry: AppleAlbumEntry | null = null;
    try {
      entry = await resolveCandidateEntry(candidate, ctx);
    } catch (err) {
      if ((err as Error).name === "AbortError") throw err;
      ctx.markFailure(recordKey);
      return null;
    }
    if (!entry) {
      pageUnconfirmed = true;
      continue;
    }
    if (!entry) continue;
    // 页面条目身份复核：专辑名与检索候选一致、歌手与曲目匹配
    if (!entry.albumTitle || !identityMatch(entry.albumTitle, candidate.collectionName)) {
      pageUnconfirmed = true;
      continue;
    }
    const artistOk = entry.artistNames.some((name) =>
      track.artists.some((artist) => identityMatch(artist.name, name)),
    );
    if (!artistOk) {
      pageUnconfirmed = true;
      continue;
    }
    if (!entry.squareVideoUrl) {
      // 页面确认无方形动画封面：确认无动态封面
      setMotionCoverRecord(recordKey, null);
      motionCoverLog.info(`${track.title}：Apple 专辑无动画封面`);
      return null;
    }
    let masterUrl: URL;
    try {
      masterUrl = new URL(entry.squareVideoUrl);
    } catch {
      pageUnconfirmed = true;
      continue;
    }
    if (masterUrl.protocol !== "https:" || masterUrl.port) {
      pageUnconfirmed = true;
      continue;
    }
    if (!APPLE_HOST_SUFFIXES.some((suffix) => masterUrl.hostname.toLowerCase().endsWith(suffix))) {
      pageUnconfirmed = true;
      continue;
    }
    try {
      return await downloadFromRecord(entry.squareVideoUrl, recordKey, ctx);
    } catch (err) {
      if ((err as Error).name === "AbortError") throw err;
      ctx.markFailure(recordKey);
      return null;
    }
  }
  if (!identityMatched) {
    // 检索有结果但身份均不可确认：确认该曲目无可用动态封面
    setMotionCoverRecord(recordKey, null);
  } else if (pageUnconfirmed) {
    // 页面结构或身份存疑：不落任何数据库记录，仅内存短退避
    ctx.markFailure(recordKey);
  }
  return null;
};
