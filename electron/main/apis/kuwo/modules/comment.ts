/**
 * 酷我评论模块
 *
 * 上游 `ncomment.kuwo.cn/com.s`（2026-11 实测可用，LX Music Desktop 同源）：
 * - 匿名 GET，无需 kw_token/csrf（comment.kuwo.cn 与 www.kuwo.cn/api/www 通道已 403/illegal，勿回退）；
 * - `type=get_rec_comment` 热门 / `get_comment` 最新，均按 `start` 偏移翻页；
 *   最新页页间零重叠，热评排名随请求波动（实测 20 条/页约 1 条漂移重复，属上游正常现象，
 *   页替换消费模式无需跨页去重）；计数 `hot_comments_counts` / `comments_counts` 跨页恒定回显；
 * - 上游失败（HTTP 非 200 / code 非 "200"）抛真实错误，不回空数组假成功。
 */

import {
  type KwCommentResponse,
  type KwCommentTab,
  normalizeKwCommentPage,
} from "@shared/utils/kuwo/comment";
import { KW_COMMENT_URL, KW_COMMENT_UA } from "../core/config";
import { kwRequest } from "../core/request";

export interface KwCommentParams {
  /** 歌曲 id（数字 rid，KW 本源 Track.id 直用） */
  id?: string;
  /** 页码，从 1 开始（无 cursor 时据此推导 start 偏移） */
  page?: number;
  /** 每页条数（1-50，上游实测 count=50 可用） */
  limit?: number;
  /** hot=热门评论 new=最新评论 */
  type?: KwCommentTab;
  /** 翻页游标：下一页 start 偏移量 */
  cursor?: string;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

const toInt = (value: unknown, fallback: number, max: number): number => {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
};

/**
 * 拼接评论 com.s 请求地址
 * @param id - 歌曲 id
 * @param tab - hot 用 get_rec_comment，new 用 get_comment
 * @param start - 起始偏移量
 * @param count - 每页条数
 */
export const buildKwCommentUrl = (
  id: string,
  tab: KwCommentTab,
  start: number,
  count: number,
): string =>
  `${KW_COMMENT_URL}?f=web&type=${tab === "hot" ? "get_rec_comment" : "get_comment"}` +
  `&aapiver=1&prod=kwplayer_ar_10.5.2.0&digest=15&sid=${encodeURIComponent(id)}` +
  `&start=${start}&msgflag=1&count=${count}&newver=3&uid=0`;

/**
 * 获取歌曲评论（返回统一 MusicCommentPage 形状，附加 hasMore；无评论为正常空结果）
 * @param params - 评论参数
 */
export const comment = async (params: KwCommentParams = {}): Promise<unknown> => {
  const id = (params.id ?? "").trim();
  if (!id) throw new Error("comment requires song id");
  const tab: KwCommentTab = params.type === "hot" ? "hot" : "new";
  const limit = toInt(params.limit, DEFAULT_LIMIT, MAX_LIMIT);
  const page = toInt(params.page, 1, Number.MAX_SAFE_INTEGER);
  const cursorOffset = Math.floor(Number(params.cursor));
  const start =
    Number.isFinite(cursorOffset) && params.cursor !== undefined && params.cursor !== ""
      ? Math.max(0, cursorOffset)
      : (page - 1) * limit;

  const raw = await kwRequest<KwCommentResponse>(buildKwCommentUrl(id, tab, start, limit), {
    headers: { "User-Agent": KW_COMMENT_UA },
  });
  if (raw.code !== "200") {
    throw new Error(`KW comment code ${raw.code ?? "unknown"} ${raw.result ?? ""}`.trim());
  }

  const result = normalizeKwCommentPage(raw, tab, page, limit);
  // 翻页游标即下一 start 偏移；总数未知（0）时按满页启发判断
  const consumed = start + result.list.length;
  const hasMore =
    result.total > 0
      ? consumed < result.total && result.list.length > 0
      : result.list.length >= limit;
  const nextCursor = hasMore ? String(consumed) : undefined;
  return {
    ...result,
    ...(nextCursor ? { nextCursor } : {}),
    hasMore,
  };
};

export default comment;
