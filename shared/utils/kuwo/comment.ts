/**
 * 酷我评论类型与归一化
 *
 * 上游：`ncomment.kuwo.cn/com.s`（2026-11 实测，LX Music Desktop musicSdk/kw/comment 同源）。
 * 匿名 GET，无需 cookie/token；`type=get_rec_comment` 返回热门（hot_comments +
 * hot_comments_counts），`type=get_comment` 返回最新（comments + comments_counts），
 * 两个计数字段同一响应恒定回显，翻页用 `start` 偏移量（0、count、2×count …）。
 * 数值字段（time/like_num/u_id 等）上游为字符串或数字不定，统一 Number 强转。
 */

import type { MusicCommentItem, MusicCommentPage } from "@shared/types/comment";

/** 酷我评论项（一级评论与 child_comments 回复结构一致） */
export interface KwCommentRaw {
  id?: string | number;
  msg?: string;
  /** Unix 秒（字符串或数字） */
  time?: string | number;
  /** 点赞数（字符串或数字） */
  like_num?: string | number;
  u_id?: string | number;
  u_name?: string;
  u_pic?: string;
  /** 评论配图（URL 编码，可能为空串） */
  mpic?: string;
  /** 楼中楼回复（最多回 3 条） */
  child_comments?: KwCommentRaw[];
  /** 回复总数（无回复时字段缺失） */
  child_comment_count?: number;
}

/** 酷我评论 com.s 响应 */
export interface KwCommentResponse {
  code?: string;
  result?: string;
  /** 最新评论总数（跨页恒定回显） */
  comments_counts?: string | number;
  /** 热门评论池总数（跨页恒定回显） */
  hot_comments_counts?: string | number;
  comments?: KwCommentRaw[];
  hot_comments?: KwCommentRaw[];
  /** 请求起始偏移回显 */
  offset?: number;
}

/** 评论查询参数（与 shared/types/comment CommentTab 对齐） */
export type KwCommentTab = "hot" | "new";

const optionalString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text || undefined;
};

/** 解码评论配图 URL（上游为 encodeURIComponent 编码，畸形序列跳过解码） */
const decodeKwMpic = (value: string | undefined): string | undefined => {
  const raw = optionalString(value);
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
};

/**
 * 头像 URL 归一 http→https
 *
 * 实测（2026-11）：上游头像多数下发 http（54/59），同 URL https 均可 200
 * （img1.kuwo.cn 有 TLS 响应、thirdwx/thirdqq.qlogo.cn 双协议 200），
 * 且新评论已混发 https；评论配图 kwcdn.kuwo.cn 未验证到 https 可用，不在此升级
 * @param url - 原始头像地址
 */
const upgradeKwHttps = (url: string): string =>
  url.startsWith("http://") ? `https://${url.slice("http://".length)}` : url;

/**
 * 归一化酷我回复项
 * @param raw - 上游 child_comments 条目
 */
export const normalizeKwReply = (raw: KwCommentRaw): MusicCommentItem | null => {
  const id = optionalString(raw.id);
  const text = optionalString(raw.msg);
  if (!id || !text) return null;

  const item: MusicCommentItem = {
    id,
    userName: optionalString(raw.u_name) ?? "",
    text,
  };
  const userId = optionalString(raw.u_id);
  if (userId) item.userId = userId;
  const avatar = optionalString(raw.u_pic);
  if (avatar) item.avatar = upgradeKwHttps(avatar);
  const time = Number(raw.time);
  if (Number.isFinite(time) && time > 0) item.time = time * 1000;
  const liked = Number(raw.like_num);
  if (Number.isFinite(liked)) item.likedCount = liked;
  const image = decodeKwMpic(raw.mpic);
  if (image) item.images = [image];
  return item;
};

/**
 * 归一化酷我一级评论
 * @param raw - 上游评论条目
 */
export const normalizeKwComment = (raw: KwCommentRaw): MusicCommentItem | null => {
  const item = normalizeKwReply(raw);
  if (!item) return null;
  const reply = (raw.child_comments ?? [])
    .map(normalizeKwReply)
    .filter((replyItem): replyItem is MusicCommentItem => replyItem !== null);
  if (reply.length) item.reply = reply;
  if (typeof raw.child_comment_count === "number") {
    item.replyTotal = raw.child_comment_count;
    if (reply.length < raw.child_comment_count) item.hasMoreReply = true;
  }
  return item;
};

/** 上游计数字段统一强转（缺失或非法时返回 undefined） */
const parseKwCount = (value: string | number | undefined): number | undefined => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/**
 * 归一化酷我评论分页
 * @param raw - 上游 com.s 响应
 * @param tab - hot 取 hot_comments/hot_comments_counts；new 取 comments/comments_counts
 * @param page - 页码（按请求页传）
 * @param limit - 每页条数
 * @param nextCursor - 满页时由调用方生成的下一 start 偏移游标
 */
export const normalizeKwCommentPage = (
  raw: KwCommentResponse,
  tab: KwCommentTab,
  page: number,
  limit: number,
  nextCursor?: string,
): MusicCommentPage => {
  const rawList = tab === "hot" ? (raw.hot_comments ?? []) : (raw.comments ?? []);
  const list = rawList
    .map(normalizeKwComment)
    .filter((item): item is MusicCommentItem => item !== null);
  const total =
    parseKwCount(tab === "hot" ? raw.hot_comments_counts : raw.comments_counts) ?? list.length;
  return {
    list,
    total,
    page,
    limit,
    ...(nextCursor ? { nextCursor } : {}),
  };
};
