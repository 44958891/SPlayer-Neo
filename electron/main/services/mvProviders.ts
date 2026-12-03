/**
 * 中央 MV 服务（跨平台统一入口）
 *
 * 按 MvReference.source 路由到对应平台 dispatcher（callNetease / callQQMusic / callKugou /
 * callKuwo / callMigu），统一模块名 mv_info / mv_url / mv_search / mv_comments；
 * 网易取 res.body，其余平台直接取返回对象
 *
 * 入参校验 source / vid / keywords / page / limit；平台返回的身份字段（source/vid）
 * 一旦携带必须与请求一致，错配直接拒绝，缺失才按请求规范化补齐；流地址仅接受 http(s)；
 * 上游错误统一脱敏（截去可能带签名地址的 URL 与调用栈），不向外透出原始消息
 * 缓存不在此层叠加：各平台 dispatcher 已带详情/搜索短 TTL 缓存，取链与评论保持实时
 */

import { callNetease } from "@main/apis/netease";
import { callQQMusic } from "@main/apis/qqmusic";
import { callKugou } from "@main/apis/kugou";
import { callKuwo } from "@main/apis/kuwo";
import { callMigu } from "@main/apis/migu";
import { isPlatform } from "@shared/types/platform";
import type { Platform } from "@shared/types/platform";
import type { MusicCommentPage } from "@shared/types/comment";
import type { MvCommentQuery, MvInfo, MvPlayback, MvReference, MvStream } from "@shared/types/mv";

/** 各平台统一登记的 MV 模块名 */
const MV_MODULES = {
  info: "mv_info",
  url: "mv_url",
  search: "mv_search",
  comments: "mv_comments",
} as const;

/** MV ID / vid 长度上限（与 mv_favorites 落库约束一致） */
const MAX_ID_LENGTH = 128;
/** 搜索关键词长度上限 */
const MAX_KEYWORDS_LENGTH = 100;
/** 页码上限（防御性 clamp） */
const MAX_PAGE = 10000;
/** 每页条数默认值与上限（与歌曲评论服务一致） */
const DEFAULT_COMMENT_LIMIT = 20;
const MAX_COMMENT_LIMIT = 50;
/** 脱敏错误保留的最大字符数 */
const SHORT_ERROR_MAX = 80;
/** 无 MV 评论能力时的固定错误文案 */
const COMMENTS_UNSUPPORTED_MESSAGE = "该平台暂不支持 MV 评论";

/**
 * mv_comments 模块可直连的平台：网易走 MV 专属评论（R_MV_5），
 * QQ 走 BizType=5 + vid（实测可用）；其余平台以 mv_info 的 commentsSupported 为准，
 * 中央绝不退回调用歌曲评论兜底（评论身份必须与 MV vid 一致）
 */
const MV_COMMENTS_DIRECT: ReadonlySet<Platform> = new Set<Platform>(["netease", "qqmusic"]);

/**
 * 按平台调用统一 MV 模块：网易经 callNetease 取 res.body，其余平台直接取返回对象
 * @param source - 目标平台
 * @param name - 统一 MV 模块名
 * @param params - 业务参数
 * @returns 平台模块的原始返回值
 */
const callPlatform = (
  source: Platform,
  name: string,
  params: Record<string, unknown>,
): Promise<unknown> => {
  if (source === "netease") return callNetease(name, params).then((res) => res.body);
  if (source === "qqmusic") return callQQMusic(name, params);
  if (source === "kugou") return callKugou(name, params);
  if (source === "kuwo") return callKuwo(name, params);
  return callMigu(name, params);
};

/** 字符串取.trim()，非字符串返回空串 */
const asTrimmedString = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/**
 * 校验并规整 MV 身份（IPC 非受控数据入口）
 * @param reference - 渲染层传入的引用
 * @returns 合法的引用
 */
const requireReference = (reference: unknown): MvReference => {
  const ref = (reference ?? {}) as Partial<MvReference>;
  if (!isPlatform(ref.source)) throw new Error("MV 身份无效");
  const rawVid = asTrimmedString(ref.vid);
  if (!rawVid || rawVid.length > MAX_ID_LENGTH) throw new Error("MV 身份无效");
  // 酷狗 MV hash 为 32 位小写 hex，深链可能携带大写；统一小写以对齐平台回包，
  // 避免平台 lower 后与请求值错配；其余平台 id 不做规则猜测，保持原值
  const vid = ref.source === "kugou" ? rawVid.toLowerCase() : rawVid;
  return { source: ref.source, vid };
};

/**
 * 校验平台返回的身份字段：source/vid 一旦携带必须与请求一致，错配直接拒绝；
 * 缺失时按请求值规范化补齐
 * @param reference - 请求引用
 * @param rawSource - 平台返回的 source
 * @param rawVid - 平台返回的 vid
 * @returns 规范化后的 vid
 */
const reconcileIdentity = (reference: MvReference, rawSource: unknown, rawVid: unknown): string => {
  if (rawSource !== undefined && rawSource !== reference.source) {
    throw new Error("MV 身份不匹配");
  }
  const vid = asTrimmedString(rawVid);
  if (vid && vid !== reference.vid) throw new Error("MV 身份不匹配");
  return vid || reference.vid;
};

/**
 * 判断是否为安全的 http(s) URL（流地址 / 封面校验）
 * @param url - 待校验值
 */
const isHttpUrl = (url: unknown): url is string => {
  if (typeof url !== "string") return false;
  try {
    const protocol = new URL(url).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
};

/**
 * 规整歌手列表：只保留名字非空字符串的条目，id 仅在非空字符串时保留
 * @param value - 平台返回的歌手数组
 */
const normalizeArtists = (value: unknown): { id?: string; name: string }[] => {
  if (!Array.isArray(value)) return [];
  return value
    .map((artist) => {
      const item = (artist ?? {}) as { id?: unknown; name?: unknown };
      const name = asTrimmedString(item.name);
      if (!name) return null;
      const id = asTrimmedString(item.id);
      return id ? { id, name } : { name };
    })
    .filter((artist): artist is { id?: string; name: string } => artist !== null);
};

/** 规整可选正整数字段，非法时返回 undefined */
const optionalPositiveInt = (value: unknown): number | undefined => {
  const num = typeof value === "number" ? value : Number(value);
  return Number.isFinite(num) && Number.isInteger(num) && num > 0 ? num : undefined;
};

/**
 * 校验并规整平台 mv_info 返回：title 必须非空，身份字段错配拒绝、缺失按请求补齐，
 * commentsSupported 布尔透传（真实能力由平台模块声明，中央不编造）
 * @param reference - 请求引用
 * @param value - 平台模块返回值
 * @returns 可用的 MvInfo
 */
const normalizeMvInfo = (reference: MvReference, value: unknown): MvInfo => {
  if (!value || typeof value !== "object") throw new Error("MV 详情无效");
  const raw = value as Partial<MvInfo>;
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title) throw new Error("MV 详情无效");
  const info: MvInfo = {
    source: reference.source,
    vid: reconcileIdentity(reference, raw.source, raw.vid),
    title,
    artists: normalizeArtists(raw.artists),
  };
  if (isHttpUrl(raw.cover)) info.cover = raw.cover;
  if (typeof raw.description === "string" && raw.description.trim()) {
    info.description = raw.description;
  }
  const durationMs = optionalPositiveInt(raw.durationMs);
  if (durationMs !== undefined) info.durationMs = durationMs;
  const publishTime = optionalPositiveInt(raw.publishTime);
  if (publishTime !== undefined) info.publishTime = publishTime;
  const playCount = optionalPositiveInt(raw.playCount);
  if (playCount !== undefined) info.playCount = playCount;
  if (typeof raw.commentsSupported === "boolean") info.commentsSupported = raw.commentsSupported;
  return info;
};

/**
 * 规整搜索结果单条候选：vid/title 齐全且 source 与请求平台一致才算有效，坏条目丢弃
 * @param source - 搜索平台
 * @param value - 平台返回的单条候选
 */
const normalizeMvCandidate = (source: Platform, value: unknown): MvInfo | null => {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<MvInfo>;
  // 候选携带明确 source 时必须与请求平台一致，错配视为脏数据丢弃，不强写身份
  if (raw.source !== undefined && raw.source !== source) return null;
  const vid = asTrimmedString(raw.vid);
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!vid || vid.length > MAX_ID_LENGTH || !title) return null;
  const info: MvInfo = { source, vid, title, artists: normalizeArtists(raw.artists) };
  if (isHttpUrl(raw.cover)) info.cover = raw.cover;
  const durationMs = optionalPositiveInt(raw.durationMs);
  if (durationMs !== undefined) info.durationMs = durationMs;
  if (typeof raw.commentsSupported === "boolean") info.commentsSupported = raw.commentsSupported;
  return info;
};

/**
 * 规整单个取流档位：地址必须 http(s)，format 仅接受 mp4/hls，id 缺失的档位
 * 无法作为下载/播放的画质键，直接丢弃（不用伪值补位）
 * @param value - 平台返回的单档位
 */
const normalizeStream = (value: unknown): MvStream | null => {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<MvStream>;
  if (!isHttpUrl(raw.url)) return null;
  if (raw.format !== "mp4" && raw.format !== "hls") return null;
  const id = asTrimmedString(raw.id);
  if (!id) return null;
  const label = asTrimmedString(raw.label) || id;
  const width = optionalPositiveInt(raw.width);
  const height = optionalPositiveInt(raw.height);
  const sizeBytes = optionalPositiveInt(raw.sizeBytes);
  return {
    id,
    label,
    url: raw.url,
    format: raw.format,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  };
};

/**
 * 校验并规整平台 mv_url 返回：身份字段错配拒绝、缺失按请求补齐，
 * streams 过滤无效档位（平台无可用档位时 streams 为空数组）
 * @param reference - 请求引用
 * @param value - 平台模块返回值
 * @returns 可用的 MvPlayback
 */
const normalizeMvPlayback = (reference: MvReference, value: unknown): MvPlayback => {
  if (!value || typeof value !== "object") throw new Error("MV 取链无效");
  const raw = value as Partial<MvPlayback>;
  const vid = reconcileIdentity(reference, raw.source, raw.vid);
  const streams: MvStream[] = [];
  if (Array.isArray(raw.streams)) {
    for (const item of raw.streams) {
      const stream = normalizeStream(item);
      if (stream) streams.push(stream);
    }
  }
  const expiresAt = optionalPositiveInt(raw.expiresAt);
  return {
    source: reference.source,
    vid,
    streams,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
};

/**
 * 校验并规整平台 mv_comments 返回：结构不完整直接拒绝（中央不做假空页）；
 * page/limit/hasMore 保留后端真实值，后端未给才回退请求值
 * @param value - 平台模块返回值
 * @param page - 请求页码
 * @param limit - 请求页大小
 * @returns 统一评论分页
 */
const normalizeCommentPage = (value: unknown, page: number, limit: number): MusicCommentPage => {
  if (!value || typeof value !== "object" || !Array.isArray((value as MusicCommentPage).list)) {
    throw new Error("MV 评论无效");
  }
  const raw = value as MusicCommentPage;
  const list = raw.list.filter(
    (item) =>
      item &&
      typeof item === "object" &&
      typeof item.id === "string" &&
      !!item.id &&
      typeof item.text === "string",
  );
  const realPage = optionalPositiveInt(raw.page);
  const realLimit = optionalPositiveInt(raw.limit);
  return {
    list,
    total: typeof raw.total === "number" && Number.isFinite(raw.total) ? raw.total : list.length,
    page: realPage ?? page,
    limit: realLimit ?? limit,
    ...(typeof raw.nextCursor === "string" && raw.nextCursor ? { nextCursor: raw.nextCursor } : {}),
    ...(typeof raw.hasMore === "boolean" ? { hasMore: raw.hasMore } : {}),
    ...(raw.reason === "no_match" ? { reason: "no_match" } : {}),
  };
};

/**
 * 压缩上游异常：截去 URL（可能带签名地址）与调用栈，只保留首段可读文案；
 * 剩余为空时使用固定文案，绝不把原始消息（如纯 signedURL）回吐给渲染层
 * @param err - 上游抛出的错误
 * @returns 脱敏后的 Error
 */
const sanitizeMvError = (err: unknown): Error => {
  const raw = (err instanceof Error ? err.message : String(err)).trim();
  const head = (raw.split(/https?:\/\/\S+|\s+at\s+/)[0] ?? "").trim();
  const text = head.slice(0, SHORT_ERROR_MAX).trim();
  return new Error(text || "MV 请求失败");
};

/** 页码规整：非法回退 1，超出上限 clamp */
const normalizePage = (value: unknown): number => {
  const num = Math.floor(Number(value));
  return Number.isFinite(num) && num > 0 ? Math.min(num, MAX_PAGE) : 1;
};

/** 页大小规整：非法回退默认值，超出上限 clamp */
const normalizeLimit = (value: unknown): number => {
  const num = Math.floor(Number(value));
  return Number.isFinite(num) && num > 0 ? Math.min(num, MAX_COMMENT_LIMIT) : DEFAULT_COMMENT_LIMIT;
};

/**
 * 获取 MV 详情：source+vid 路由到平台 mv_info
 * @param reference - MV 身份
 * @returns 统一 MvInfo（身份与请求一致）
 */
export const getMvInfo = async (reference: MvReference): Promise<MvInfo> => {
  const ref = requireReference(reference);
  try {
    return normalizeMvInfo(ref, await callPlatform(ref.source, MV_MODULES.info, { vid: ref.vid }));
  } catch (err) {
    throw sanitizeMvError(err);
  }
};

/**
 * 获取 MV 播放地址：source+vid 路由到平台 mv_url（地址短期有效，不缓存）
 * @param reference - MV 身份
 * @returns 统一 MvPlayback（仅含可用档位）
 */
export const getMvPlayback = async (reference: MvReference): Promise<MvPlayback> => {
  const ref = requireReference(reference);
  try {
    return normalizeMvPlayback(
      ref,
      await callPlatform(ref.source, MV_MODULES.url, { vid: ref.vid }),
    );
  } catch (err) {
    throw sanitizeMvError(err);
  }
};

/**
 * 跨平台 MV 搜索：按平台路由 mv_search，返回去噪后的候选列表
 * @param source - 目标平台
 * @param keywords - 搜索关键词
 * @returns 有效 MvInfo 候选（无效条目与重复 vid 丢弃，结构异常视为空结果）
 */
export const searchMvs = async (source: Platform, keywords: string): Promise<MvInfo[]> => {
  if (!isPlatform(source)) throw new Error("MV 平台无效");
  const keyword = asTrimmedString(keywords);
  if (!keyword || keyword.length > MAX_KEYWORDS_LENGTH) throw new Error("MV 搜索词无效");
  try {
    const value = await callPlatform(source, MV_MODULES.search, { keywords: keyword });
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const mvs: MvInfo[] = [];
    for (const item of value) {
      const info = normalizeMvCandidate(source, item);
      if (!info || seen.has(info.vid)) continue;
      seen.add(info.vid);
      mvs.push(info);
    }
    return mvs;
  } catch (err) {
    throw sanitizeMvError(err);
  }
};

/**
 * 获取 MV 专属评论：按平台路由 mv_comments
 *
 * 网易/QQ 的 MV 评论模块可直连；酷狗/酷我/咪咕先经详情的 commentsSupported 能力确认，
 * 未声明 true 一律显式报错，绝不退回歌曲评论兜底
 * @param query - 评论查询（携带平台与 MV 身份）
 * @returns 统一评论分页
 */
export const getMvComments = async (query: MvCommentQuery): Promise<MusicCommentPage> => {
  const ref = requireReference(query);
  const type = query?.type === "new" ? "new" : "hot";
  const page = normalizePage(query?.page);
  const limit = normalizeLimit(query?.limit);
  const cursor = typeof query?.cursor === "string" ? query.cursor : "";
  try {
    if (!MV_COMMENTS_DIRECT.has(ref.source)) {
      const info = await getMvInfo(ref);
      if (info.commentsSupported !== true) throw new Error(COMMENTS_UNSUPPORTED_MESSAGE);
    }
    const value = await callPlatform(ref.source, MV_MODULES.comments, {
      vid: ref.vid,
      type,
      page,
      limit,
      ...(cursor ? { cursor } : {}),
    });
    return normalizeCommentPage(value, page, limit);
  } catch (err) {
    throw sanitizeMvError(err);
  }
};
