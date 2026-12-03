/**
 * 酷我 MV 模块：搜索可用（r.s ft=video），取链/详情/评论匿名不可用（显式报错）
 *
 * 资源身份为 mvpayinfo.vid（数字 MV id，独立于歌曲 rid）。搜索条目为带 MV 的歌曲，
 * 仅输出标题/歌手/封面；时长与播放量是歌曲口径，不代表 MV，不输出。
 * commentsSupported 恒 false（com.s 评论通道仅歌曲身份，不混用）。
 * 取链/详情全通道死路实测与端点证据见 out/mv-multiplatform/kuwo-migu/EVIDENCE.md
 */

import type { MvInfo } from "@shared/types/mv";
import { KW_SEARCH_URL, decodeKwName } from "../core/config";
import { kwRequest } from "../core/request";

/** MV 搜索条目（r.s ft=video 返回，字段为大写口径） */
export interface KwMvSearchItem {
  /** MV 数字 id（无 MV 的条目为 "0"） */
  mvpayinfo?: { vid?: string; play?: string; download?: string };
  SONGNAME?: string;
  NAME?: string;
  ARTIST?: string;
  /** MV 封面（绝对 https 地址） */
  hts_MVPIC?: string;
  /** MV 封面（站内相对路径） */
  MVPIC?: string;
  /** 可用清晰度描述，如 `MP4;MP4L` */
  MVQUALITY?: string;
}

interface KwMvSearchResp {
  TOTAL?: string;
  abslist?: KwMvSearchItem[];
}

/** 有效 MV vid：非空且非 "0"（翻唱等无 MV 条目 vid 恒 "0"） */
const isValidMvVid = (vid: string | undefined | null): boolean =>
  !!vid && vid.trim() !== "" && vid.trim() !== "0";

/**
 * 搜索条目 → MvInfo
 * @param item - r.s ft=video 条目
 * @returns 缺有效 vid/标题返回 null（调用方过滤）
 */
export const transformKwMvSearchItem = (item: KwMvSearchItem | undefined): MvInfo | null => {
  const vid = item?.mvpayinfo?.vid?.trim() ?? "";
  const title = decodeKwName(item?.SONGNAME ?? item?.NAME);
  if (!isValidMvVid(vid) || !title) return null;
  const artist = decodeKwName(item?.ARTIST ?? "");
  const artists = artist
    ? artist
        .split(/[&、/,;]+/)
        .map((name) => name.trim())
        .filter(Boolean)
        .map((name) => ({ id: name, name }))
    : [];
  const info: MvInfo = {
    source: "kuwo",
    vid,
    title,
    artists,
    // 平台 MV 专属评论匿名不可用，显式 false（歌曲评论通道是歌曲身份，不得混用）
    commentsSupported: false,
  };
  if (item?.hts_MVPIC) info.cover = item.hts_MVPIC;
  return info;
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
  const url =
    `${KW_SEARCH_URL}?all=${encodeURIComponent(keywords)}` +
    `&ft=video&itemset=web_2013&client=kt&pn=${page - 1}&rn=${limit}` +
    `&rformat=json&encoding=utf8&vipver=MUSIC_9.1.1.2_W1`;
  const body = await kwRequest<KwMvSearchResp>(url);
  const list = (body.abslist ?? [])
    .map(transformKwMvSearchItem)
    .filter((info): info is MvInfo => info !== null);
  return list.slice(0, limit);
};

/**
 * MV 详情：匿名不可用
 *
 * www API 详情端点需 JS 签发的 kw_token+csrf（随机 token 实测被拒），搜索通道只能
 * 按关键词命中、无法按 vid 冷启动直查，标题回退会冒用其他曲目，故显式报错
 * @param params - vid 为 MV 数字 id
 */
export const mv_info: (params: Record<string, unknown>) => Promise<MvInfo> = async (params) => {
  const vid = String(params.vid ?? "").trim();
  if (!vid) throw new Error("vid required");
  throw new Error("酷我 MV 详情匿名不可用：www API 需 kw_token（2026-12 实测）");
};

/**
 * MV 取链：匿名不可用
 *
 * antiserver/yy-st/mobi.s 三通道实测均回音频试听（忽略 MV 前缀），www API playUrl
 * type=mv 需 kw_token，均不可作 mv_url
 * @param params - vid 为 MV 数字 id
 */
export const mv_url: (params: Record<string, unknown>) => Promise<never> = async (params) => {
  const vid = String(params.vid ?? "").trim();
  if (!vid) throw new Error("vid required");
  throw new Error("酷我 MV 取链匿名不可用：全部已知通道回音频或需 kw_token（2026-12 实测）");
};

/**
 * MV 评论：平台无可用匿名 MV 评论通道
 *
 * com.s 评论通道是歌曲身份（sid=歌曲 id），对 MV vid 无法确证专属评论身份，不混用
 * @param params - vid 为 MV 数字 id
 */
export const mv_comments: (params: Record<string, unknown>) => Promise<never> = async (params) => {
  const vid = String(params.vid ?? "").trim();
  if (!vid) throw new Error("vid required");
  throw new Error("酷我 MV 评论匿名不可用：com.s 通道仅歌曲身份（2026-12 实测）");
};
