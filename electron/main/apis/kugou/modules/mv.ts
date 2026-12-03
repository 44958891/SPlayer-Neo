/**
 * KG MV 模块：搜索 / 详情 / 多清晰度取链 / 评论
 *
 * 三接口均为 2026-12 匿名实测（证据 out/mv-multiplatform/netease-kugou/）：
 * - 搜索 mobilecdn /api/v3/search/mv：data.info[] 的 hash 即 MV 身份（vid），
 *   duration 为秒，publishdate 为北京时间 "YYYY-MM-DD HH:mm:ss"，imgurl 含 {size} 占位符
 *   （240/400/480 实测均 200，用 fillCover 填充）
 * - 详情/取链 trackermv /interface/index：key = md5(大写hash + "kugoumvcloud")，
 *   匿名可取；mvdata{sd,hd,sq,rq} 为 mp4 直链（timelength 毫秒、filesize 字节）。
 *   样例 tkhd 实测 sd=768x432 / hd=960x540 / sq=1280x720 / rq=1920x1080，
 *   宽高比因 MV 而异，故仅输出档位标签，不固定 width/height
 * - 评论：MV 专属评论端点未找到（mcomment/v1/cmtlist 为歌曲 mixsongid 通道），
 *   commentsSupported 显式 false，mv_comments 抛错而不是用歌曲评论冒充
 */

import { createHash } from "node:crypto";
import { KG_MV_SEARCH_URL, KG_MV_TRACKER_URL, decodeName, fillCover } from "../core/config";
import { kgRequest } from "../core/request";
import type { KGModule } from "../core/types";
import type { MvInfo, MvPlayback, MvStream } from "@shared/types/mv";

/** 取链档位展示顺序：从标清到超清 */
const TIER_ORDER = ["sd", "hd", "sq", "rq"] as const;

/**
 * 档位标签：使用平台原始档位名，不换算成数字清晰度
 * （样例 tkhd 实测 sd=768x432 并非 480P 线数，且不同 MV 分辨率可不同，
 *  数字标签会以样例冒全部；见 out/mv-multiplatform/netease-kugou/evidence_kugou_resolution.json）
 */
const TIER_LABELS: Readonly<Record<string, string>> = {
  sd: "SD",
  hd: "HD",
  sq: "SQ",
  rq: "RQ",
};

/** mobilecdn MV 搜索回包的单条结构 */
export interface KgMvSearchItem {
  /** MV 身份 hash（32 位小写 hex） */
  hash?: string;
  filename?: string;
  /** 演唱者，多歌手以 、,;/ 分隔 */
  singername?: string;
  /** 封面模板，含 {size} 占位符 */
  imgurl?: string;
  /** 时长，秒 */
  duration?: number;
  /** 发布时间，北京时间 "YYYY-MM-DD HH:mm:ss" */
  publishdate?: string;
  /** 简介（部分结果有） */
  intro?: string;
  /** 历史热度（非播放次数，不映射 playCount） */
  historyheat?: number;
  /** 关联专辑 id（MV 不消费） */
  album_id?: string | number;
}

/** 搜索回包 */
interface KgMvSearchBody {
  status?: number;
  errcode?: number;
  data?: {
    total?: number;
    info?: KgMvSearchItem[];
  };
}

/** trackermv 单档位结构 */
export interface KgMvTier {
  downurl?: string;
  /** 该档视频文件 hash（不消费，仅与 MV hash 区分） */
  hash?: string;
  /** 文件大小，字节 */
  filesize?: number;
  /** 时长，毫秒 */
  timelength?: number;
  bitrate?: number;
}

/** trackermv 回包 */
export interface KgMvTrackerBody {
  singer?: string;
  songname?: string;
  track?: number;
  mvdata?: Partial<Record<(typeof TIER_ORDER)[number], KgMvTier>>;
  status?: number;
  type?: number;
}

/**
 * 计算 trackermv 取链 key
 * @param hash - MV hash（32 位 hex，大小写不限）
 * @returns md5(大写hash + "kugoumvcloud") hex
 */
const trackerKey = (hash: string): string =>
  createHash("md5").update(`${hash.toUpperCase()}kugoumvcloud`).digest("hex");

/**
 * 调用 trackermv：匿名按 hash 取 MV 元信息与全档直链
 * @param hash - MV hash
 * @returns 回包；无效 hash 或下架时 songname/mvdata 为空
 */
const trackerRequest = async (hash: string): Promise<KgMvTrackerBody> => {
  const upper = hash.toUpperCase();
  const key = trackerKey(hash);
  const url = `${KG_MV_TRACKER_URL}/cmd=100&hash=${upper}&key=${key}&pid=6&ext=mp4&ismp3=0`;
  return kgRequest<KgMvTrackerBody>(url);
};

/**
 * 按分隔符拆分酷狗多歌手字段
 * @param singername - 原始歌手串（如 "五月天、周杰伦"）
 * @returns 去空后的歌手名数组
 */
const splitSingers = (singername: string | undefined): string[] =>
  (singername ?? "")
    .split(/、|,|;|\//)
    .map((name) => name.trim())
    .filter(Boolean);

/**
 * 搜索单条 → MvInfo
 * @param raw - mobilecdn 搜索条目
 * @returns 缺 hash 或 filename 返回 null
 */
export const transformMvSearchItem = (raw: KgMvSearchItem): MvInfo | null => {
  const vid = raw.hash ?? "";
  const title = decodeName(raw.filename ?? "");
  if (!vid || !title) return null;
  const info: MvInfo = {
    source: "kugou",
    vid,
    title,
    artists: splitSingers(raw.singername).map((name) => ({ name })),
    commentsSupported: false,
  };
  const cover = fillCover(raw.imgurl, 480);
  if (cover) info.cover = cover;
  if (raw.duration && raw.duration > 0) info.durationMs = raw.duration * 1000;
  if (raw.publishdate) {
    const timestamp = new Date(raw.publishdate.replace(" ", "T") + "+08:00").getTime();
    if (Number.isFinite(timestamp)) info.publishTime = timestamp;
  }
  const intro = decodeName(raw.intro ?? "");
  if (intro) info.description = intro;
  return info;
};

/**
 * trackermv 回包 → MvInfo（独立按 hash 取详情，收藏冷启动可用）
 * @param vid - 请求时的 MV hash
 * @param raw - trackermv 回包
 * @returns 缺 songname 或全档为空（不存在/已下架）返回 null
 */
export const transformTrackerInfo = (vid: string, raw: KgMvTrackerBody): MvInfo | null => {
  if (!raw.songname) return null;
  const durationMs = TIER_ORDER.map((tier) => raw.mvdata?.[tier]?.timelength).find(
    (value) => typeof value === "number" && value > 0,
  );
  return {
    source: "kugou",
    vid,
    title: decodeName(raw.songname),
    artists: splitSingers(raw.singer).map((name) => ({ name })),
    commentsSupported: false,
    ...(durationMs ? { durationMs } : {}),
  };
};

/**
 * trackermv 回包 → MvPlayback：仅保留有 downurl 的档位，按 sd→rq 排序
 * @param vid - 请求时的 MV hash
 * @param raw - trackermv 回包
 * @returns 无可用档位时 streams 为空数组
 */
export const transformTrackerPlayback = (vid: string, raw: KgMvTrackerBody): MvPlayback => {
  const streams: MvStream[] = [];
  for (const tier of TIER_ORDER) {
    const entry = raw.mvdata?.[tier];
    const url = entry?.downurl;
    if (!url) continue;
    streams.push({
      id: tier,
      label: TIER_LABELS[tier] ?? tier.toUpperCase(),
      url,
      format: "mp4",
      ...(typeof entry?.filesize === "number" && entry.filesize > 0
        ? { sizeBytes: entry.filesize }
        : {}),
    });
  }
  return { source: "kugou", vid, streams };
};

/** 校验并归一化 hash 参数（小写 hex），缺失返回空串 */
const requireHash = (params: Record<string, unknown>): string =>
  String(params.vid ?? params.hash ?? "")
    .trim()
    .toLowerCase();

/** KG MV 搜索：mv_search({keywords,page,limit}) → MvInfo[] */
export const mv_search: KGModule = async (params) => {
  const keywords = String(params.keywords ?? "").trim();
  if (!keywords) return { code: 400, message: "keywords required" };
  const page = Math.max(1, Number(params.page ?? 1));
  const limit = Math.max(1, Number(params.limit ?? 30));
  const url =
    `${KG_MV_SEARCH_URL}?keyword=${encodeURIComponent(keywords)}` +
    `&page=${page}&pagesize=${limit}&format=json`;
  const body = await kgRequest<KgMvSearchBody>(url);
  const list = (body.data?.info ?? [])
    .map(transformMvSearchItem)
    .filter((item): item is MvInfo => item !== null);
  return list;
};

/** KG MV 详情：mv_info({vid}) → MvInfo（不存在时抛错） */
export const mv_info: KGModule = async (params) => {
  const hash = requireHash(params);
  if (!hash) return { code: 400, message: "vid required" };
  const raw = await trackerRequest(hash);
  const info = transformTrackerInfo(hash, raw);
  if (!info) throw new Error("MV 不存在或已下架");
  return info;
};

/** KG MV 取链：mv_url({vid}) → MvPlayback（无可用档位时 streams 为空数组） */
export const mv_url: KGModule = async (params) => {
  const hash = requireHash(params);
  if (!hash) return { code: 400, message: "vid required" };
  const raw = await trackerRequest(hash);
  return transformTrackerPlayback(hash, raw);
};

/**
 * KG MV 评论：酷狗未提供 MV 专属评论接口（歌曲评论 mixsongid 不适用于 MV），
 * 抛错提示而非用歌曲评论冒充
 */
export const mv_comments: KGModule = async () => {
  throw new Error("酷狗暂无 MV 专属评论接口");
};
