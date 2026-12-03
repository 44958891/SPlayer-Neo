/**
 * 咪咕评论模块
 *
 * 上游 `u.musicapp.migu.cn/MIGUM3.0/user/comment/stack/v1.0`（2026-11 实测可用）：
 * - `queryType=1` 单请求同时回热评页（hotComments）与最新页（comments）；
 * - 最新翻页：`commentId` 游标 = 上页最后一条 commentId（首页 0），实测严格按时间倒序零重叠；
 * - 热评翻页：`hotCommentStart` 偏移量。实测服务端每请求固定回 15 条窗口（pageSize 对
 *   热评不生效）且排名随请求波动 —— 游标按实际消费条数推进，`limit` 返回实际页大小，
 *   偏移越过热评池（≈cfgHotCount）时上游返回空页自然终止；
 * - `resourceId` 实测接受搜索接口的 `id`（songId）与 `contentId`（等价，上游内部归一），
 *   `copyrightId` 无效（code 000000 但数据全空，勿用）；
 * - total：hot 用 cfgHotCount（热评池，逐请求小幅波动 1694→1684），new 用 commentNums
 *   （歌曲评论总数，跨页恒定）；
 * - 上游失败（HTTP 非 200 / code 非 000000）抛真实错误，不回空数组假成功。
 */

import type { MusicCommentPage } from "@shared/types/comment";
import { type MgCommentStackResponse, normalizeMgCommentPage } from "@shared/utils/migu/comment";
import { MG_COMMENT_URL } from "../core/config";
import { MiguRequestError, mgRequest } from "../core/request";

export interface MgCommentParams {
  /** 歌曲 id（搜索结果 id / songId，或 contentId） */
  id?: string;
  /** 页码，从 1 开始（无 cursor 时热评页据此推导偏移） */
  page?: number;
  /** 每页条数（1-50；热评上游固定回 15 条窗口，实际页大小以返回为准） */
  limit?: number;
  /** hot=热门评论 new=最新评论 */
  type?: "hot" | "new";
  /** 翻页游标：hot=hotCommentStart 偏移量；new=上页最后一条 commentId */
  cursor?: string;
}

const RESOURCE_TYPE_SONG = 2;
const PLATFORM_TYPE_APP = 1;
const QUERY_TYPE_STACK = 1;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

/**
 * 解析正整数参数
 * @param value - 原始值（unknown）
 * @param fallback - 非法/越下界时的回退值
 * @param max - 上界
 * @returns 1..max 内的整数，或 fallback
 */
const toInt = (value: unknown, fallback: number, max: number): number => {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(n, max);
};

/**
 * 拼接评论 stack 请求地址
 * @param id - 歌曲 id（songId / contentId）
 * @param pageSize - 每页条数（对热评上游不生效，固定回 15 条窗口）
 * @param hotCommentStart - 热评偏移量（最新 tab 恒传 0）
 * @param commentId - 最新翻页游标：上页最后一条 commentId，首页传 "0"
 * @param resourceType - 评论资源类型，歌曲=2（默认）；MV="D"（2026-12 实测 MV 专属身份）
 * @returns 完整 GET 地址
 */
export const buildMgCommentUrl = (
  id: string,
  pageSize: number,
  hotCommentStart: number,
  commentId: string,
  resourceType: number | string = RESOURCE_TYPE_SONG,
): string =>
  `${MG_COMMENT_URL}?resourceId=${encodeURIComponent(id)}&resourceType=${resourceType}` +
  `&pageSize=${pageSize}&hotCommentStart=${hotCommentStart}` +
  `&platformType=${PLATFORM_TYPE_APP}&commentId=${encodeURIComponent(commentId)}` +
  `&queryType=${QUERY_TYPE_STACK}`;

/**
 * 按 stack 通道拉取统一评论分页（歌曲与 MV 共用，仅 resourceType 不同）
 *
 * 热评：游标 = 上页偏移 + 实际消费条数（上游窗口小于请求 limit 时按窗口步进，不跳条）；
 * hasMore 基于 cfgHotCount 判断，越过热评池后上游回空页终止。
 * 最新：游标 = 上页最后一条 commentId，满页才置 hasMore/nextCursor。
 * @param params - 评论参数
 * @param resourceType - stack 接口的资源类型：歌曲=2；MV="D"
 * @returns 统一评论分页
 */
export const fetchMgCommentPage = async (
  params: MgCommentParams,
  resourceType: number | string,
): Promise<MusicCommentPage> => {
  const id = (params.id ?? "").trim();
  if (!id) throw new MiguRequestError("400", "comment requires resource id");
  const tab = params.type === "hot" ? "hot" : "new";
  const limit = toInt(params.limit, DEFAULT_LIMIT, MAX_LIMIT);
  const page = toInt(params.page, 1, Number.MAX_SAFE_INTEGER);

  let nextCursor: string | undefined;
  let hasMore: boolean;
  let effectiveLimit = limit;
  let raw: MgCommentStackResponse;
  if (tab === "hot") {
    // 热评：游标为 hotCommentStart 偏移量，缺省按页码推导
    const cursorOffset = Math.floor(Number(params.cursor));
    const start =
      Number.isFinite(cursorOffset) && params.cursor !== undefined && params.cursor !== ""
        ? Math.max(0, cursorOffset)
        : (page - 1) * effectiveLimit;
    const url = buildMgCommentUrl(id, limit, start, "0", resourceType);
    raw = await mgRequest<MgCommentStackResponse>(url);
    if (raw.code !== "000000") throw new MiguRequestError(raw.code ?? "", raw.info ?? "unknown");
    const fetched = raw.data?.hotComments ?? [];
    if (fetched.length === 0) {
      // 越过热评池（上游空页）→ 终止
      hasMore = false;
    } else {
      // 上游固定窗口（实测 15）：实际页大小以窗口为准，游标按消费条数推进，不跳条
      effectiveLimit = Math.min(limit, fetched.length);
      const hotPool = Number(raw.data?.cfgHotCount ?? 0);
      hasMore = Number.isFinite(hotPool) && hotPool > 0 ? start + fetched.length < hotPool : true;
      nextCursor = String(start + fetched.length);
      if (fetched.length > limit) {
        raw = {
          ...raw,
          data: raw.data ? { ...raw.data, hotComments: fetched.slice(0, limit) } : raw.data,
        };
      }
    }
  } else {
    // 最新：游标为上页最后一条 commentId，首页 0
    const cursorId = (params.cursor ?? "").trim();
    const url = buildMgCommentUrl(
      id,
      limit,
      0,
      /^\d+$/.test(cursorId) ? cursorId : "0",
      resourceType,
    );
    raw = await mgRequest<MgCommentStackResponse>(url);
    if (raw.code !== "000000") throw new MiguRequestError(raw.code ?? "", raw.info ?? "unknown");
    const fetched = raw.data?.comments ?? [];
    hasMore = fetched.length >= limit;
    if (hasMore) {
      const lastId = fetched[fetched.length - 1]?.commentId;
      if (lastId) nextCursor = String(lastId);
    }
  }
  const result = normalizeMgCommentPage(raw, tab, page, effectiveLimit, nextCursor);
  return { ...result, hasMore };
};

/**
 * 获取歌曲评论（统一 MusicCommentPage：list/total/page/limit/nextCursor?/hasMore）
 * @param params - 评论参数
 */
export const comment = async (params: MgCommentParams = {}): Promise<MusicCommentPage> =>
  fetchMgCommentPage(params, RESOURCE_TYPE_SONG);
