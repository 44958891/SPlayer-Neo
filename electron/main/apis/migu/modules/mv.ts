/**
 * 咪咕 MV 模块：搜索 / 详情 / 取链 / 评论
 *
 * 资源身份为 contentId（数字 MV id，独立于歌曲，不写入音频播放队列）。
 * 端点与实测结论见 out/mv-multiplatform/kuwo-migu/EVIDENCE.md；评论/取链不缓存（index NON_CACHEABLE）。
 */

import type { MusicCommentPage } from "@shared/types/comment";
import type { MvInfo, MvPlayback, MvStream } from "@shared/types/mv";
import type { MgImgItem } from "@shared/utils/migu/config";
import { MG_MV_PLAY_BASE, MG_MV_RESOURCE_URL, MG_MV_SEARCH_URL } from "../core/config";
import { MiguRequestError, mgRequest } from "../core/request";
import { fetchMgCommentPage } from "./comment";

/** MV 专属评论身份：stack 接口按 resourceType=D 区分 MV 与歌曲（2） */
const MV_COMMENT_RESOURCE_TYPE = "D";

/** MV 搜索条目（bmw/search/video/v1.0 返回，字段为官方原样） */
export interface MgMvSearchVideo {
  contentId?: string;
  copyrightId?: string;
  title?: string;
  /** 关联歌曲 id（搜索接口提供，MV→歌曲单向） */
  songId?: string;
  /** 毫秒（该接口已实测为毫秒口径） */
  duration?: number;
  showImg?: string;
  /** 歌手列表（官方将 MV 歌手放在 user 段） */
  user?: Array<{ nickName?: string; videoUserId?: string }>;
  rateFormats?: Array<{ formatType?: string; formatDesc?: string }>;
  isVip?: number;
  resourceType?: string;
}

/** MV 搜索响应 */
export interface MgMvSearchResponse {
  code?: string;
  info?: string;
  data?: { items?: Array<{ video?: MgMvSearchVideo }>; hasNext?: boolean };
}

/** MV 详情条目（resourceinfo.do resourceType=D 返回，字段为官方原样） */
export interface MgMvResource {
  contentId?: string;
  copyrightId?: string;
  songId?: string;
  songName?: string;
  /** 歌手名（多人时官方以分隔符拼接，展示前需拆分） */
  singer?: string;
  singerId?: string;
  imgs?: MgImgItem[];
  /** MV 时长，"HH:MM:SS" 或 "MM:SS" */
  migumvDuration?: string;
  opNumItem?: { playNum?: number; commentNum?: number };
  rateFormats?: Array<{ formatType?: string; size?: string; url?: string }>;
}

/** MV 详情响应 */
export interface MgMvResourceResponse {
  code?: string;
  info?: string;
  resource?: MgMvResource[];
}

/**
 * 解析 MV 时长字符串（"HH:MM:SS" / "MM:SS"）→ 毫秒
 * @param value - migumvDuration 原始字符串
 * @returns 毫秒数，无法解析返回 undefined
 */
export const parseMgMvDurationMs = (value: string | undefined): number | undefined => {
  if (!value) return undefined;
  const parts = value.split(":").map(Number);
  if (!parts.length || parts.some((n) => !Number.isFinite(n) || n < 0)) return undefined;
  return parts.reduce((total, part) => total * 60 + part, 0) * 1000;
};

/**
 * 拆分详情接口的歌手串（与歌曲链路一致按分隔符拆多人）
 * @param singer - 歌手原始串
 */
const splitMgArtists = (singer: string): string[] =>
  singer
    .split(/[&、/,;]+/)
    .map((name) => name.trim())
    .filter(Boolean);

/**
 * 搜索条目 → MvInfo
 * @param video - bmw/search/video 搜索条目
 * @returns 缺 contentId/title 返回 null（调用方过滤）
 */
export const transformMgMvSearchVideo = (video: MgMvSearchVideo | undefined): MvInfo | null => {
  const vid = video?.contentId?.trim();
  const title = video?.title?.trim();
  if (!video || !vid || !title) return null;
  const artists = (video.user ?? [])
    .filter((user) => !!user.nickName?.trim())
    .map((user) => ({
      ...(user.videoUserId ? { id: user.videoUserId } : {}),
      name: user.nickName!.trim(),
    }));
  const info: MvInfo = {
    source: "migu",
    vid,
    title,
    artists,
    // 该平台 MV 专属评论身份已实测（commentNums 与 MV 自身 commentNum 一致）
    commentsSupported: true,
  };
  if (video.showImg) info.cover = video.showImg;
  if (video.duration && video.duration > 0) info.durationMs = video.duration;
  return info;
};

/**
 * 详情条目 → MvInfo（冷启动按 contentId 直查，无搜索缓存依赖）
 * @param vid - 请求时的 contentId，回包缺失时兜底
 * @param raw - resourceinfo.do 单条
 * @returns 缺 songName（不存在/已下架）返回 null
 */
export const transformMvInfo = (vid: string, raw: MgMvResource | undefined): MvInfo | null => {
  const title = raw?.songName?.trim();
  if (!title) return null;
  const singerNames = splitMgArtists(raw?.singer ?? "");
  const singerIds = (raw?.singerId ?? "").split(",").map((id) => id.trim());
  const artists = singerNames.map((name, index) => ({
    // 官方 singerId 与 singer 同序逗号分隔，数量不齐时不猜映射
    ...(singerIds.length === singerNames.length && singerIds[index]
      ? { id: singerIds[index] }
      : {}),
    name,
  }));
  const info: MvInfo = {
    source: "migu",
    vid: raw?.contentId?.trim() || vid,
    title,
    artists,
    commentsSupported: true,
  };
  // imgs 与歌曲封面同构：03 大图优先，02 兜底
  const cover =
    raw?.imgs?.find((item) => item.imgSizeType === "03")?.img ??
    raw?.imgs?.find((item) => item.imgSizeType === "02")?.img;
  if (cover) info.cover = cover;
  const durationMs = parseMgMvDurationMs(raw?.migumvDuration);
  if (durationMs) info.durationMs = durationMs;
  const playNum = Number(raw?.opNumItem?.playNum ?? 0);
  if (playNum > 0) info.playCount = playNum;
  return info;
};

/**
 * 解析档位地址为可播 http(s) 直链
 *
 * 兼容绝对地址、协议相对（//host/…）与站内相对路径（按 CDN 前缀解析）；
 * 其他协议（ftp: 等任意 scheme）与解析失败一律拒绝
 * @param url - rateFormats 原始地址
 * @returns http(s) 直链，非法返回 null
 */
const resolveMvUrl = (url: string): string | null => {
  try {
    const resolved = new URL(url, MG_MV_PLAY_BASE);
    return resolved.protocol === "http:" || resolved.protocol === "https:"
      ? resolved.toString()
      : null;
  } catch {
    return null;
  }
};

/**
 * 详情条目 → MvPlayback
 *
 * 保持上游低档在前顺序（PQ→HQ→SQ），按 id 去重、空 id/非法地址过滤；
 * 体积仅透传上游合法数值，不猜尺寸与宽高
 * @param vid - 请求时的 contentId
 * @param raw - resourceinfo.do 单条
 * @returns 无任何可用档位返回 null，由调用方决定空 streams 形态
 */
export const transformMvPlayback = (
  vid: string,
  raw: MgMvResource | undefined,
): MvPlayback | null => {
  const streams: MvStream[] = [];
  const seen = new Set<string>();
  for (const format of raw?.rateFormats ?? []) {
    const id = format.formatType?.trim();
    if (!id || seen.has(id)) continue;
    const url = format.url ? resolveMvUrl(format.url) : null;
    if (!url) continue;
    seen.add(id);
    const size = Number(format.size ?? 0);
    streams.push({
      id,
      label: id,
      url,
      format: "mp4",
      ...(Number.isFinite(size) && size > 0 ? { sizeBytes: size } : {}),
    });
  }
  if (!streams.length) return null;
  return { source: "migu", vid, streams };
};

/** 解析并校验 vid 参数，缺失返回空串 */
const requireVid = (params: Record<string, unknown>): string => String(params.vid ?? "").trim();

/** 校验业务码非 000000 时抛真实错误 */
const assertOk = (code: string | undefined, info: string | undefined): void => {
  if (code !== "000000") throw new MiguRequestError(code ?? "unknown", info ?? "unknown");
};

/**
 * MV 搜索：mv_search({keywords, page, limit}) → MvInfo[]
 * @param params - keywords 必填；page 从 1 起；limit 截断单页结果
 */
export const mv_search = async (params: Record<string, unknown> = {}): Promise<MvInfo[]> => {
  const keywords = String(params.keywords ?? "").trim();
  if (!keywords) return [];
  const page = Math.max(1, Math.floor(Number(params.page ?? 1)) || 1);
  const limit = Math.min(Math.max(1, Math.floor(Number(params.limit ?? 20)) || 20), 30);
  const url = `${MG_MV_SEARCH_URL}?pageNo=${page}&text=${encodeURIComponent(keywords)}&typeOrder=0`;
  const raw = await mgRequest<MgMvSearchResponse>(url);
  assertOk(raw.code, raw.info);
  const list = (raw.data?.items ?? [])
    .map((item) => transformMgMvSearchVideo(item?.video))
    .filter((info): info is MvInfo => info !== null);
  return list.slice(0, limit);
};

/**
 * MV 详情：mv_info({vid}) → MvInfo（resourceinfo.do 冷启动直查）
 * @param params - vid 为 MV contentId
 */
export const mv_info: (params: Record<string, unknown>) => Promise<MvInfo> = async (params) => {
  const vid = requireVid(params);
  if (!vid) throw new MiguRequestError("400", "vid required");
  const raw = await mgRequest<MgMvResourceResponse>(buildResourceUrl(vid));
  assertOk(raw.code, raw.info);
  const info = transformMvInfo(vid, raw.resource?.[0]);
  if (!info) throw new Error("MV 不存在或已下架");
  return info;
};

/**
 * MV 取链：mv_url({vid}) → MvPlayback（无可用档位时 streams 为空数组）
 * @param params - vid 为 MV contentId
 */
export const mv_url: (params: Record<string, unknown>) => Promise<MvPlayback> = async (params) => {
  const vid = requireVid(params);
  if (!vid) throw new MiguRequestError("400", "vid required");
  const raw = await mgRequest<MgMvResourceResponse>(buildResourceUrl(vid));
  assertOk(raw.code, raw.info);
  return transformMvPlayback(vid, raw.resource?.[0]) ?? { source: "migu", vid, streams: [] };
};

/**
 * MV 评论：mv_comments({vid,type,page,limit,cursor}) → MusicCommentPage
 * 身份为 resourceType=D + contentId，翻页游标语义与歌曲评论一致
 * @param params - vid 为 MV contentId，其余与歌曲评论一致
 */
export const mv_comments: (params: Record<string, unknown>) => Promise<MusicCommentPage> = async (
  params,
) => {
  const vid = requireVid(params);
  if (!vid) throw new MiguRequestError("400", "vid required");
  return fetchMgCommentPage(
    {
      id: vid,
      type: params.type === "new" ? "new" : "hot",
      page: Number(params.page),
      limit: Number(params.limit),
      cursor: String(params.cursor ?? ""),
    },
    MV_COMMENT_RESOURCE_TYPE,
  );
};

/**
 * 拼接 MV 详情/取链共用的 resourceinfo 地址
 * @param vid - MV contentId
 */
const buildResourceUrl = (vid: string): string =>
  `${MG_MV_RESOURCE_URL}?resourceId=${encodeURIComponent(vid)}&resourceType=D&needSimple=01`;
