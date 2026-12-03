/**
 * QQ MV 模块：详情 / 多清晰度取链 / 评论
 *
 * 资源身份为 vid（独立于歌曲 mid，不写入音频播放队列）。三接口均经 2026-12 匿名实测：
 * - 详情 video.VideoDataServer.get_video_info_batch：required 字段名必须为 `name`/`cover_pic`
 *   （title/cover 会被服务端忽略），返回按 vid 为 key 的 map
 * - 取链 gosrf.Stream.MvUrlProxy.GetMvUrls：param 为 { vids, request_type: 10001 }，
 *   format 传字符串会 10006 报错且不改变返回；mp4 档位 filetype 10/20/30 匿名可得（code=0），
 *   40/50 匿名返回 code=1000 无地址（权限归属未实测），HLS 匿名无地址
 * - 评论 music.globalComment.CommentRead：BizType=5 + BizId=vid 为 MV 身份
 *   （BizType=2 是专辑，对 vid 返回 10000；旧 fcg_global_comment_h5.fcg 的 MV 评论已为空壳）
 * - 搜索无 MV 专属通道，mv_search 复用歌曲搜索（search_type=0）取 mvVid 非空项快速转候选
 */

import { qmRequest } from "../core/request";
import type { QMModule } from "../core/types";
import type { MvInfo, MvPlayback, MvStream } from "@shared/types/mv";
import type { MusicCommentPage } from "@shared/types/comment";
import { normalizeQQMusicComment } from "@main/services/comments/data";
import search from "./search";

/** 详情接口 required 字段：全部为 2026-12 实测服务端认识的字段名 */
const MV_INFO_REQUIRED = [
  "vid",
  "type",
  "sid",
  "cover_pic",
  "duration",
  "singers",
  "video_switch",
  "msg",
  "name",
  "desc",
  "playcnt",
  "pubdate",
  "isfav",
  "gmid",
] as const;

/** mp4 档位标签：2026-12 经 tkhd 像素实测（t0032kwa29w）为 640x360 / 848x476 / 1280x720；
 * 未在表内的档位（40/50 等 VIP 档）用通用标签，不臆测分辨率 */
const FILETYPE_LABELS: Readonly<Record<number, string>> = {
  10: "360P",
  20: "480P",
  30: "720P",
};

interface QmMvSinger {
  id?: number;
  mid?: string;
  name?: string;
}

/** get_video_info_batch 按 vid 为 key 的单条原始结构（秒级时间字段） */
export interface QmMvVideoInfo {
  vid?: string;
  name?: string;
  desc?: string;
  cover_pic?: string;
  duration?: number;
  pubdate?: number;
  playcnt?: number;
  /** MV 数字 id，等于歌曲 item 的 mv.id */
  sid?: number;
  singers?: QmMvSinger[];
}

/** GetMvUrls 单档位原始结构 */
export interface QmMvUrlEntry {
  /** 0 = 有地址；2000 = 无此档；1000 = 需登录/VIP */
  code?: number;
  /** 清晰度档位（10/20/30 匿名可得） */
  filetype?: number;
  fileSize?: number;
  /** 签名地址有效期，秒 */
  expire?: number;
  /** CDN host 列表（不带路径） */
  url?: string[];
  /** 完整签名地址列表，含 http/https 各一条 */
  freeflow_url?: string[];
  /** HLS 的 m3u8 完整地址 */
  m3u8?: string;
  /** 签名路径段，url 数组为 host 时可按 `host{vkey}/{cn}` 重建 */
  vkey?: string;
  /** 签名文件名 */
  cn?: string;
}

/** GetMvUrls 按 vid 为 key 的条目 */
export interface QmMvUrlsEntry {
  mp4?: QmMvUrlEntry[];
  hls?: QmMvUrlEntry[];
}

/** music.globalComment.CommentRead 评论项（与歌曲评论同构，仅声明消费字段） */
interface QmMvComment {
  Avatar?: string;
  CmId?: string;
  Content?: string;
  EncryptUin?: string;
  Location?: string;
  Nick?: string;
  Pic?: string;
  PraiseNum?: number;
  PubTime?: number;
  ReplyCnt?: number;
  RepliedComments?: QmMvComment[];
  SeqNo?: string;
  SubComments?: QmMvComment[];
}

/** CommentRead 的评论列表段 */
interface QmMvCommentList {
  Comments?: QmMvComment[];
  Total?: number;
  HasMore?: number;
}

/** CommentRead 的业务数据段 */
interface QmMvCommentData {
  CommentList?: QmMvCommentList;
}

/** http 地址升级为 https（与 QM 其他模块的头像处理一致） */
const toHttps = (url: string): string => url.replace(/^http:\/\//, "https://");

/**
 * get_video_info_batch 单条 → MvInfo
 * @param vid - 请求时的 vid，回包缺 vid 字段时兜底
 * @param raw - 按 vid 为 key 的回包单条
 * @returns 缺 name（不存在/已下架）返回 null
 */
export const transformMvInfo = (vid: string, raw: QmMvVideoInfo | undefined): MvInfo | null => {
  if (!raw?.name) return null;
  const info: MvInfo = {
    source: "qqmusic",
    vid: raw.vid || vid,
    title: raw.name,
    // QQ MV 评论（BizType=5 + vid）2026-12 实测可用，中央据此放行评论查询
    commentsSupported: true,
    artists: (raw.singers ?? [])
      .filter((singer): singer is QmMvSinger & { name: string } => !!singer.name)
      .map((singer) => ({ ...(singer.mid ? { id: singer.mid } : {}), name: singer.name })),
  };
  const cover = raw.cover_pic ? toHttps(raw.cover_pic) : "";
  if (cover) info.cover = cover;
  if (raw.desc) info.description = raw.desc;
  if (raw.duration && raw.duration > 0) info.durationMs = raw.duration * 1000;
  if (raw.pubdate && raw.pubdate > 0) info.publishTime = raw.pubdate * 1000;
  if (raw.playcnt && raw.playcnt > 0) info.playCount = raw.playcnt;
  return info;
};

/**
 * 从单档位挑一条可用地址：优先 https 完整签名地址，host 列表时按 `host{vkey}/{cn}` 重建
 * @param entry - mp4/hls 单档位原始结构
 * @returns 可用地址，无则空串
 */
const pickEntryUrl = (entry: QmMvUrlEntry): string => {
  const full = entry.freeflow_url?.find((u) => u.startsWith("https")) ?? entry.freeflow_url?.[0];
  if (full) return toHttps(full);
  const host = entry.url?.find((u) => u.endsWith("/")) ?? entry.url?.[0];
  if (host && entry.vkey && entry.cn) return toHttps(`${host}${entry.vkey}/${entry.cn}`);
  return "";
};

/**
 * GetMvUrls 单 vid 条目 → MvPlayback，仅保留 code=0 且有地址的档位
 * @param vid - 请求时的 vid
 * @param raw - 按 vid 为 key 的回包条目
 * @param nowMs - 当前时间毫秒（expiresAt 依据各档 expire 最小值推算）
 * @returns 无任何可用档位返回 null，由调用方决定空 streams 形态
 */
export const transformMvPlayback = (
  vid: string,
  raw: QmMvUrlsEntry | undefined,
  nowMs = Date.now(),
): MvPlayback | null => {
  const streams: MvStream[] = [];
  let minExpire = 0;
  const push = (entry: QmMvUrlEntry, format: MvStream["format"]): void => {
    if (entry.code !== 0) return;
    const url = (format === "hls" && entry.m3u8) || pickEntryUrl(entry);
    if (!url) return;
    const expire = entry.expire ?? 0;
    if (expire > 0 && (minExpire === 0 || expire < minExpire)) minExpire = expire;
    const filetype = entry.filetype ?? 0;
    streams.push({
      id: String(filetype),
      label: FILETYPE_LABELS[filetype] ?? `清晰度${filetype}`,
      url,
      format,
      ...(typeof entry.fileSize === "number" && entry.fileSize > 0
        ? { sizeBytes: entry.fileSize }
        : {}),
    });
  };
  for (const entry of raw?.mp4 ?? []) push(entry, "mp4");
  for (const entry of raw?.hls ?? []) push(entry, "hls");
  if (!streams.length) return null;
  return {
    // 中央服务与下载侧都要求身份字段与请求一致
    source: "qqmusic",
    vid,
    streams,
    ...(minExpire > 0 ? { expiresAt: nowMs + minExpire * 1000 } : {}),
  };
};

/**
 * CommentRead 业务数据 → MusicCommentPage，评论项转换复用服务层歌曲评论规则
 * @param data - CommentRead 的业务数据段
 * @param page - 请求页码（透传回调用方）
 * @param limit - 请求页大小（透传回调用方）
 * @returns 统一评论分页，HasMore=1 时附带末条 SeqNo 游标
 */
export const transformMvComments = (
  data: QmMvCommentData | undefined,
  page: number,
  limit: number,
): MusicCommentPage => {
  const list = data?.CommentList;
  const items = (list?.Comments ?? [])
    .map((item) => normalizeQQMusicComment(item))
    .filter((item): item is NonNullable<typeof item> => item !== null);
  const hasMore = list?.HasMore === 1;
  const lastSeqNo = list?.Comments?.at(-1)?.SeqNo ?? "";
  return {
    list: items,
    total: list?.Total ?? items.length,
    page,
    limit,
    ...(hasMore ? { hasMore: true } : {}),
    ...(hasMore && lastSeqNo ? { nextCursor: lastSeqNo } : {}),
  };
};

/** 解析并校验 vid 参数，缺失返回空串 */
const requireVid = (params: Record<string, unknown>): string => String(params.vid ?? "").trim();

/** QQ MV 详情：mv_info({vid}) → MvInfo */
export const mv_info: QMModule = async (params) => {
  const vid = requireVid(params);
  if (!vid) return { code: 400, message: "vid required" };
  const data = await qmRequest<Record<string, QmMvVideoInfo | undefined>>(
    "video.VideoDataServer",
    "get_video_info_batch",
    { vidlist: [vid], required: MV_INFO_REQUIRED },
    { session: false },
  );
  const info = transformMvInfo(vid, data?.[vid]);
  if (!info) throw new Error("MV 不存在或已下架");
  return info;
};

/** QQ MV 取链：mv_url({vid}) → MvPlayback（无可用档位时 streams 为空数组） */
export const mv_url: QMModule = async (params) => {
  const vid = requireVid(params);
  if (!vid) return { code: 400, message: "vid required" };
  const data = await qmRequest<Record<string, QmMvUrlsEntry | undefined>>(
    "gosrf.Stream.MvUrlProxy",
    "GetMvUrls",
    { vids: [vid], request_type: 10001 },
    { session: false },
  );
  return transformMvPlayback(vid, data?.[vid]) ?? { source: "qqmusic", vid, streams: [] };
};

/** mv_search 歌曲行中消费的字段（与 modules/search 的 songs 映射同构） */
interface QmSearchSongCandidate {
  mvVid?: unknown;
  name?: unknown;
  artists?: Array<{ mid?: unknown; name?: unknown }>;
  cover?: unknown;
}

/**
 * QQ MV 搜索：mv_search({keywords,page,limit}) → MvInfo 候选数组
 *
 * 直接复用已有 QQ 歌曲搜索函数（search_type=0，不经 callQQMusic 避免循环 dispatcher），
 * 取 mvVid 非空的歌曲快速转 MV 候选并按 vid 去重；候选仅含展示字段，
 * 详情/时长/封面以 mv_info 实查为准。评论身份是 vid（BizType=5），不拿专辑评论
 */
export const mv_search: QMModule = async (params) => {
  const keywords = String(params.keywords ?? "").trim();
  if (!keywords) return { code: 400, total: 0, message: "keywords required" };
  const page = Math.max(1, Number(params.page ?? 1));
  const limit = Math.min(50, Math.max(1, Number(params.limit ?? 30)));
  const res = (await search({ keywords, type: 0, page, limit })) as {
    code?: unknown;
    songs?: QmSearchSongCandidate[];
  };
  if (!res || res.code !== 200) return [];
  const seen = new Set<string>();
  const mvs: MvInfo[] = [];
  for (const song of res.songs ?? []) {
    const vid = typeof song?.mvVid === "string" ? song.mvVid.trim() : "";
    const title = typeof song?.name === "string" ? song.name.trim() : "";
    // 无 MV 的歌曲与重复 vid 直接跳过
    if (!vid || !title || seen.has(vid)) continue;
    seen.add(vid);
    const artists = (song.artists ?? [])
      .map((artist) => {
        const name = typeof artist?.name === "string" ? artist.name.trim() : "";
        if (!name) return null;
        const mid = typeof artist?.mid === "string" && artist.mid ? artist.mid : undefined;
        return mid ? { id: mid, name } : { name };
      })
      .filter((artist): artist is { id?: string; name: string } => artist !== null);
    mvs.push({
      source: "qqmusic",
      vid,
      title,
      artists,
      // QQ MV 评论（BizType=5）实测可用
      commentsSupported: true,
      ...(typeof song.cover === "string" && song.cover.startsWith("https://")
        ? { cover: song.cover }
        : {}),
    });
  }
  return mvs;
};

/** QQ MV 评论：mv_comments({vid,type,page,limit,cursor}) → MusicCommentPage */
export const mv_comments: QMModule = async (params) => {
  const vid = requireVid(params);
  if (!vid) return { code: 400, message: "vid required" };
  const type = params.type === "new" ? "new" : "hot";
  const page = Math.max(1, Number(params.page ?? 1));
  const limit = Math.max(1, Number(params.limit ?? 20));
  const cursor = String(params.cursor ?? "");
  const data = await qmRequest<QmMvCommentData>(
    "music.globalComment.CommentRead",
    type === "hot" ? "GetHotCommentList" : "GetNewCommentList",
    {
      BizType: 5,
      BizId: vid,
      LastCommentSeqNo: cursor,
      PageSize: limit,
      PageNum: page - 1,
      PicEnable: 1,
      ...(type === "hot"
        ? { HotType: 1, WithAirborne: 0 }
        : { HashTagID: "", SelfSeeEnable: 1, AudioEnable: 1 }),
    },
    { session: false },
  );
  return transformMvComments(data, page, limit);
};
