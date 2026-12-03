/**
 * 咪咕音乐 API 常量（主进程）
 *
 * 字段形状与归一化工具在 shared/utils/migu/config.ts，主/渲染两侧共用同一份。
 */

export type {
  MgImgItem,
  MgSong,
  MgAlbumItem,
  MgSingerItem,
  MgSearchResponse,
} from "@shared/utils/migu/config";
export {
  mgCover,
  mgDuration,
  mgQuality,
  mgIsVip,
  buildSearchSwitch,
} from "@shared/utils/migu/config";

/** 搜索接口基址 */
export const MG_SEARCH_URL = "https://app.c.nf.migu.cn/MIGUM2.0/v1.0/content/search_all.do";

/** MV 视频搜索接口（2026-12 匿名实测可用；v1.0 search_all.do 的 searchSwitch mv:1 无 MV 结果段） */
export const MG_MV_SEARCH_URL = "https://app.c.nf.migu.cn/bmw/search/video/v1.0";

/** MV 详情与取链接口（resourceType=D；rateFormats[].url 为站内相对路径） */
export const MG_MV_RESOURCE_URL =
  "https://c.musicapp.migu.cn/MIGUM2.0/v1.0/content/resourceinfo.do";

/** MV 相对播放地址的 CDN 前缀（2026-12 Range 实测 PQ/HQ/SQ 均 206 + video/mp4） */
export const MG_MV_PLAY_BASE = "https://freevod.nf.migu.cn";

/** 评论 stack 接口基址（2026-11 实测可用，queryType=1 同时回热评+最新） */
export const MG_COMMENT_URL = "https://u.musicapp.migu.cn/MIGUM3.0/user/comment/stack/v1.0";

/** 请求伪装头（该网关对 UA 敏感，非浏览器 UA 直接拒绝） */
export const MG_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  Referer: "https://music.migu.cn/",
};
