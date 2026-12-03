/**
 * 咪咕评论类型与归一化
 *
 * 上游：`u.musicapp.migu.cn/MIGUM3.0/user/comment/stack/v1.0`（2026-11 实测）。
 * 同一响应同时携带 `hotComments`（热评页）与 `comments`（最新页）：
 * - 热评翻页用 `hotCommentStart` 偏移量（0、pageSize、2×pageSize …）；
 * - 最新翻页用 `commentId` 游标（上页最后一条 commentId，首页传 0）。
 * 总数语义（实测晴天恒定）：`commentNums` = 歌曲评论总数（两 tab 共用、跨页稳定）；
 * `cfgHotCount` = 热评池大小，逐次请求波动（1694→1684），仅作参考不可当 total。
 */

import type { MusicCommentItem, MusicCommentPage } from "@shared/types/comment";

/** 咪咕评论用户 */
export interface MgCommentUser {
  userType?: string;
  userId?: string;
  nickName?: string;
  bigIcon?: string;
  middleIcon?: string;
  smallIcon?: string;
  auditingIcon?: string | boolean;
}

/** 咪咕评论计数集合（仅 thumbNum 是点赞数，其余为播放/分享/订购等运营计数） */
export interface MgOpNumItem {
  thumbNum?: number;
  thumbNumDesc?: string;
  commentNum?: number;
  [key: string]: number | string | undefined;
}

/** 咪咕一级评论 */
export interface MgCommentItem {
  commentId?: string;
  commentInfo?: string;
  /** 形如 `2026-11-30 07:44`，无秒无时区 */
  commentTime?: string;
  commentType?: string;
  resourceType?: string;
  targetResourceId?: string;
  targetResourceType?: string;
  opNumItem?: MgOpNumItem;
  user?: MgCommentUser;
  replyComments?: MgReplyItem[];
  replyTotalCount?: number;
  recommended?: boolean;
}

/** 咪咕楼中楼回复（结构与一级评论不同：replyId/replyInfo/replyTime，无 opNumItem） */
export interface MgReplyItem {
  replyId?: string;
  replyInfo?: string;
  replyTime?: string;
  commentType?: string;
  user?: MgCommentUser;
  /** 被回复的用户（评论内回复某人时存在） */
  targetUser?: MgCommentUser;
  targetComment?: string;
}

/** 咪咕评论 stack 响应 */
export interface MgCommentStackResponse {
  code?: string;
  info?: string;
  data?: {
    /** 歌曲评论总数（跨页稳定；上游实测为字符串数字） */
    commentNums?: number | string;
    comments?: MgCommentItem[];
    hotComments?: MgCommentItem[];
    /** 热评池大小（波动参考值） */
    cfgHotCount?: number;
    /** 热评下一游标（形如 `id_id`，仅首页出现） */
    hotCommentNextIndex?: string;
    targetInfo?: {
      resourceId?: string;
      resourceType?: string;
      title?: string;
      subTitle?: string;
      pic?: string;
    };
  };
}

/** 评论查询参数（与 shared/types/comment CommentTab 对齐） */
export type MgCommentTab = "hot" | "new";

const optionalString = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  return text || undefined;
};

/**
 * 解析咪咕评论时间（`yyyy-MM-dd HH:mm`，官方按中国时区发布）→ 毫秒时间戳
 */
export const parseMgCommentTime = (value: string | undefined): number | undefined => {
  if (!value) return undefined;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(value.trim());
  if (!m) return undefined;
  const [, y, mo, d, h, mi, s] = m;
  const timestamp = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h) - 8,
    Number(mi),
    s ? Number(s) : 0,
  );
  return Number.isFinite(timestamp) ? timestamp : undefined;
};

/** 选头像：big > middle > small（auditingIcon 为布尔审核标记，跳过） */
const pickMgAvatar = (user: MgCommentUser | undefined): string | undefined => {
  if (!user) return undefined;
  const candidates = [user.bigIcon, user.middleIcon, user.smallIcon];
  for (const candidate of candidates) {
    const url = optionalString(candidate);
    if (url) return url;
  }
  return undefined;
};

/** 归一化咪咕回复项 */
export const normalizeMgReply = (raw: MgReplyItem): MusicCommentItem | null => {
  const id = optionalString(raw.replyId);
  const text = optionalString(raw.replyInfo);
  if (!id || !text) return null;

  const item: MusicCommentItem = {
    id,
    userName: optionalString(raw.user?.nickName) ?? "",
    text,
  };
  const userId = optionalString(raw.user?.userId);
  if (userId) item.userId = userId;
  const avatar = pickMgAvatar(raw.user);
  if (avatar) item.avatar = avatar;
  const time = parseMgCommentTime(raw.replyTime);
  if (time !== undefined) item.time = time;
  return item;
};

/** 归一化咪咕一级评论 */
export const normalizeMgComment = (raw: MgCommentItem): MusicCommentItem | null => {
  const id = optionalString(raw.commentId);
  const text = optionalString(raw.commentInfo);
  if (!id || !text) return null;

  const item: MusicCommentItem = {
    id,
    userName: optionalString(raw.user?.nickName) ?? "",
    text,
  };
  const userId = optionalString(raw.user?.userId);
  if (userId) item.userId = userId;
  const avatar = pickMgAvatar(raw.user);
  if (avatar) item.avatar = avatar;
  const time = parseMgCommentTime(raw.commentTime);
  if (time !== undefined) item.time = time;
  if (typeof raw.opNumItem?.thumbNum === "number") item.likedCount = raw.opNumItem.thumbNum;
  if (typeof raw.replyTotalCount === "number") item.replyTotal = raw.replyTotalCount;
  const reply = (raw.replyComments ?? [])
    .map(normalizeMgReply)
    .filter((replyItem): replyItem is MusicCommentItem => replyItem !== null);
  if (reply.length) item.reply = reply;
  if (typeof raw.replyTotalCount === "number" && reply.length < raw.replyTotalCount)
    item.hasMoreReply = true;
  return item;
};

/**
 * 评论 total 语义（实测 2026-11）：
 * - `commentNums` = 歌曲评论总数（跨页恒定，热评/最新共用，上游为字符串数字）；
 * - `cfgHotCount` = 热评池大小，逐请求小幅波动（1694→1684），是热评 tab 唯一真实的
 *   总量口径；缺失或 0 时回退 commentNums。
 */
export const resolveMgCommentTotal = (tab: MgCommentTab, raw: MgCommentStackResponse): number => {
  const nums = Number(raw.data?.commentNums ?? 0);
  if (tab === "hot") {
    const hot = Number(raw.data?.cfgHotCount ?? 0);
    if (Number.isFinite(hot) && hot > 0) return hot;
  }
  return Number.isFinite(nums) && nums > 0 ? nums : 0;
};

/**
 * 归一化咪咕评论分页
 * @param raw - 上游 stack 响应
 * @param tab - hot 取 hotComments；new 取 comments
 * @param page - 页码（热评/最新均按请求页传）
 * @param limit - 每页条数
 * @param nextCursor - 满页时由调用方生成的翻页游标
 */
export const normalizeMgCommentPage = (
  raw: MgCommentStackResponse,
  tab: MgCommentTab,
  page: number,
  limit: number,
  nextCursor?: string,
): MusicCommentPage => {
  const rawList = tab === "hot" ? (raw.data?.hotComments ?? []) : (raw.data?.comments ?? []);
  const list = rawList
    .map(normalizeMgComment)
    .filter((item): item is MusicCommentItem => item !== null);
  return {
    list,
    total: resolveMgCommentTotal(tab, raw) || list.length,
    page,
    limit,
    ...(nextCursor ? { nextCursor } : {}),
  };
};
