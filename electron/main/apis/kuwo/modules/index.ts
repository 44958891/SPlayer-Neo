/**
 * 酷我模块注册表
 */

import type { KWModule } from "../core/types";

import search from "./search";
import songUrl from "./song_url";
import { album, artist, cover, playlist, userInfo } from "./collections";
import { comment } from "./comment";
import { mv_comments, mv_info, mv_search, mv_url } from "./mv";

export const modules: Record<string, KWModule> = {
  search,
  album,
  artist,
  playlist,
  cover,
  user_info: userInfo,
  song_url: songUrl,
  comment: (params) => comment(params as Parameters<typeof comment>[0]),
  mv_search: (params) => mv_search(params),
  mv_info: (params) => mv_info(params),
  mv_url: (params) => mv_url(params),
  mv_comments: (params) => mv_comments(params),
};
