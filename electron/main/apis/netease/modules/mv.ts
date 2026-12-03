/**
 * 网易 MV 模块：详情 / 多档取链 / 搜索 / MV 专属评论
 *
 * 四接口均为 2026-12 匿名实测（证据 out/mv-multiplatform/netease-kugou/evidence_netease*.json）：
 * - 详情 /api/mv/detail：data 内 publishTime 为 "YYYY-MM-DD" 字符串（北京时间），需解析为毫秒；
 *   duration 已是毫秒；不存在/下架时 data 为空
 * - 取链 /api/song/enhance/play/mv/url：按请求档 r=1080/720/480/240 并发取链，服务端会自动降档
 *   （如仅 480 的 MV 请求 1080 回 r=480），必须以回包 r 为准去重；url 为空或缺失的档位丢弃。
 *   样例 tkhd 实测 1080→1920x1080 / 720→1280x720 / 480→854x480 / 240→426x240，但宽高比因 MV 而异，
 *   故仅输出档位标签，不固定 width/height
 * - 搜索 /api/search/get type=1004：duration 为毫秒，无 publishTime 字段
 * - 评论 R_MV_5_{mvid} 为 MV 专属资源（歌曲是 R_SO_4 前缀），hot 取 hotComments 段；
 *   /api/comment/hot 对 MV 404，不可用
 */

import { createOption } from "../core/option";
import type { NeteaseModule } from "../core/types";
import type { MvInfo, MvPlayback, MvStream } from "@shared/types/mv";
import type { MusicCommentItem, MusicCommentPage } from "@shared/types/comment";
import { normalizeNeteaseComment } from "@main/services/comments/data";

/** 取链请求档位：从高到低并发请求，合并按回包 r 去重 */
const RESOLUTION_TIERS = [1080, 720, 480, 240] as const;

/**
 * 档位标签：映射自服务端回包 r（网易平台自身档位字段，回包即声明该档），
 * 非按样例分辨率换算；不含宽高（宽高比因 MV 而异）
 */
const TIER_LABELS: Readonly<Record<number, string>> = {
  1080: "1080P",
  720: "720P",
  480: "480P",
  240: "240P",
};

/** 详情/搜索回包的歌手结构 */
interface NeteaseMvArtist {
  id?: number;
  name?: string;
}

/** /api/mv/detail 与搜索 mvs 的消费字段（秒/毫秒见各转换函数注释） */
export interface NeteaseMvRaw {
  id?: number;
  name?: string;
  artists?: NeteaseMvArtist[];
  artistName?: string;
  cover?: string;
  desc?: string;
  briefDesc?: string;
  /** 详情接口为毫秒；搜索接口同为毫秒（14268338 实测 181000） */
  duration?: number;
  /** 详情接口为 "YYYY-MM-DD" 字符串；搜索接口无此字段 */
  publishTime?: string;
  playCount?: number;
}

/** 详情接口回包 */
interface NeteaseMvDetailBody {
  code?: number;
  data?: NeteaseMvRaw | null;
}

/** 搜索接口回包 */
interface NeteaseMvSearchBody {
  code?: number;
  result?: {
    mvs?: NeteaseMvRaw[];
  };
}

/** 取链接口单档回包 */
export interface NeteaseMvUrlData {
  /** 回包实际档位（服务端降档后为准） */
  r?: number;
  url?: string;
  /** 文件大小，字节 */
  size?: number;
}

/** 评论资源接口回包（与歌曲评论同构） */
export interface NeteaseMvCommentBody {
  total?: number;
  comments?: Record<string, unknown>[];
  hotComments?: Record<string, unknown>[];
  more?: boolean;
}

/** http 封面升级为 https（126.net 图片支持 https） */
const toHttps = (url: string | undefined): string | undefined =>
  url ? url.replace(/^http:\/\//, "https://") : undefined;

/**
 * 标准对象装入 RequestResponse.body
 * @param value - 标准 MvInfo/MvPlayback/MvInfo[]/MusicCommentPage
 * @returns body 形状（接口契约 body 为 Record；标准对象仅缺编译期索引签名，序列化后等价）
 */
const asBody = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;

/**
 * "YYYY-MM-DD"（北京时间）→ 毫秒时间戳
 * @param text - 详情接口 publishTime 原始字符串
 * @returns 非法输入返回 undefined
 */
export const parsePublishTime = (text: string | undefined): number | undefined => {
  if (!text) return undefined;
  const match = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return undefined;
  const timestamp = new Date(`${text}T00:00:00+08:00`).getTime();
  return Number.isFinite(timestamp) ? timestamp : undefined;
};

/**
 * 详情/搜索单条原始数据 → MvInfo
 * @param raw - 原始条目（详情为 data，搜索为 mvs 项）
 * @param vid - 请求时的 MV id，回包缺 id 时兜底
 * @param commentsSupported - 该平台是否已确认支持 MV 评论
 * @returns 缺 name（不存在/已下架）返回 null
 */
export const transformMvInfo = (
  raw: NeteaseMvRaw | null | undefined,
  vid: string,
  commentsSupported: boolean,
): MvInfo | null => {
  if (!raw?.name) return null;
  const mapped = (raw.artists ?? [])
    .filter((artist): artist is NeteaseMvArtist & { name: string } => !!artist.name)
    .map((artist) => ({
      ...(artist.id !== undefined ? { id: String(artist.id) } : {}),
      name: artist.name,
    }));
  // 搜索条目可能只有 artistName 字符串而无 artists 数组：回退为单歌手，不随意拆分名字
  const artists = mapped.length
    ? mapped
    : raw.artistName?.trim()
      ? [{ name: raw.artistName.trim() }]
      : [];
  const info: MvInfo = {
    source: "netease",
    vid: raw.id !== undefined ? String(raw.id) : vid,
    title: raw.name,
    artists,
    commentsSupported,
  };
  const cover = toHttps(raw.cover);
  if (cover) info.cover = cover;
  const desc = raw.desc || raw.briefDesc;
  if (desc) info.description = desc;
  if (raw.duration && raw.duration > 0) info.durationMs = raw.duration;
  const publishTime = parsePublishTime(raw.publishTime);
  if (publishTime) info.publishTime = publishTime;
  if (raw.playCount && raw.playCount > 0) info.playCount = raw.playCount;
  return info;
};

/**
 * 合并四档取链回包 → MvPlayback
 * @param vid - 请求时的 MV id
 * @param entries - 各档请求的 data 回包（顺序与 RESOLUTION_TIERS 对应）
 * @returns 以回包 r 去重后的可用档位；url 为空视为不可用
 */
export const transformMvPlayback = (
  vid: string,
  entries: (NeteaseMvUrlData | undefined)[],
): MvPlayback => {
  const seen = new Set<number>();
  const streams: MvStream[] = [];
  for (const entry of entries) {
    const url = toHttps(entry?.url);
    const r = entry?.r;
    if (!url || !r || seen.has(r)) continue;
    seen.add(r);
    streams.push({
      id: String(r),
      label: TIER_LABELS[r] ?? `${r}P`,
      url,
      format: "mp4",
      ...(typeof entry?.size === "number" && entry.size > 0 ? { sizeBytes: entry.size } : {}),
    });
  }
  return { source: "netease", vid, streams };
};

/**
 * 评论资源回包 → MusicCommentPage
 *
 * hotComments 是服务端固定热评段（2026-12 实测：请求 limit 不裁剪、恒约 15 条、不随 offset 变化），
 * 回包的 total/more 属于 new 评论分页语义，对 hot 不适用——hot 恒单页：
 * total 取热评实际长度、hasMore 恒 false，否则每页会重复同一批热评
 * @param body - R_MV_5 资源评论回包
 * @param type - hot 取固定热评段（单页），new 取 comments 段（offset 翻页）
 * @param page - 请求页码（new 透传；hot 恒为 1）
 * @param limit - 请求条数（new 透传；hot 回填热评实际长度）
 * @returns 统一评论分页；new 的 hasMore 精确保留回包 more 布尔值（含 false）
 */
export const transformMvComments = (
  body: NeteaseMvCommentBody | undefined,
  type: "hot" | "new",
  page: number,
  limit: number,
): MusicCommentPage => {
  const rawList = type === "hot" ? (body?.hotComments ?? []) : (body?.comments ?? []);
  const list: MusicCommentItem[] = rawList
    .map((item) => normalizeNeteaseComment(item as Parameters<typeof normalizeNeteaseComment>[0]))
    .filter((item): item is MusicCommentItem => item !== null);
  if (type === "hot") {
    return {
      list,
      total: list.length,
      page: 1,
      limit: list.length > 0 ? list.length : limit,
      hasMore: false,
    };
  }
  return {
    list,
    total: body?.total ?? list.length,
    page,
    limit,
    ...(typeof body?.more === "boolean" ? { hasMore: body.more } : {}),
  };
};

/** 解析并校验 vid 参数，缺失返回空串 */
const requireVid = (query: Record<string, unknown>): string =>
  String(query.vid ?? query.id ?? "").trim();

/** 网易 MV 搜索：mv_search({keywords,limit,offset}) → MvInfo[] */
export const mv_search: NeteaseModule = async (query, request) => {
  const data = {
    s: query.keywords,
    type: 1004,
    limit: query.limit ?? 30,
    offset: query.offset ?? 0,
  };
  const res = await request("/api/search/get", data, createOption(query, "weapi"));
  const mvs = (res.body as NeteaseMvSearchBody).result?.mvs ?? [];
  const list = mvs
    .map((item) => transformMvInfo(item, String(item.id ?? ""), true))
    .filter((item): item is MvInfo => item !== null);
  return { status: 200, body: asBody(list), cookie: res.cookie };
};

/** 网易 MV 详情：mv_info({vid}) → MvInfo（不存在时抛错） */
export const mv_info: NeteaseModule = async (query, request) => {
  const vid = requireVid(query);
  if (!vid) return { status: 400, body: { code: 400, message: "vid required" }, cookie: [] };
  const res = await request(
    "/api/mv/detail",
    { id: Number(vid) || vid },
    createOption(query, "weapi"),
  );
  const info = transformMvInfo((res.body as NeteaseMvDetailBody).data, vid, true);
  if (!info) throw new Error("MV 不存在或已下架");
  return { status: 200, body: asBody(info), cookie: res.cookie };
};

/** 网易 MV 取链：mv_url({vid}) → MvPlayback（四档并发，回包 r 去重；无可用档时 streams 为空数组） */
export const mv_url: NeteaseModule = async (query, request) => {
  const vid = requireVid(query);
  if (!vid) return { status: 400, body: { code: 400, message: "vid required" }, cookie: [] };
  const option = createOption(query, "weapi");
  const results = await Promise.allSettled(
    RESOLUTION_TIERS.map((r) =>
      request("/api/song/enhance/play/mv/url", { id: Number(vid) || vid, r }, option),
    ),
  );
  const entries = results.map((result) =>
    result.status === "fulfilled"
      ? (result.value.body as { data?: NeteaseMvUrlData }).data
      : undefined,
  );
  const playback = transformMvPlayback(vid, entries);
  return { status: 200, body: asBody(playback), cookie: [] };
};

/**
 * 网易 MV 评论：mv_comments({vid,type,page,limit}) → MusicCommentPage
 * 资源为 R_MV_5_{mvid}（MV 专属）；new 按 offset 翻页（cursor 参数不适用），
 * hot 为服务端固定热评段恒单页（offset 固定 0，翻页边界由 transformMvComments 归一）
 */
export const mv_comments: NeteaseModule = async (query, request) => {
  const vid = requireVid(query);
  if (!vid) return { status: 400, body: { code: 400, message: "vid required" }, cookie: [] };
  const type = query.type === "new" ? "new" : "hot";
  const page = Math.max(1, Number(query.page ?? 1));
  const limit = Math.max(1, Number(query.limit ?? 20));
  const data = {
    limit,
    offset: type === "hot" ? 0 : (page - 1) * limit,
    beforeTime: 0,
  };
  const res = await request(
    `/api/v1/resource/comments/R_MV_5_${vid}`,
    data,
    createOption(query, "weapi"),
  );
  const page2 = transformMvComments(res.body as NeteaseMvCommentBody, type, page, limit);
  return { status: 200, body: asBody(page2), cookie: res.cookie };
};
