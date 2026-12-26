/**
 * 歌单分类标签页（按 cat 拉取热门歌单，匿名可用）
 *
 * 响应：`{ code, playlists: NeteasePlaylist[], count: 分类内总数 }`
 */

import { createOption } from "../core/option";
import type { NeteaseModule } from "../core/types";

const top_playlist: NeteaseModule = (query, request) => {
  const data = {
    cat: query.cat ?? "全部",
    order: query.order ?? "hot",
    limit: query.limit ?? 30,
    offset: query.offset ?? 0,
    total: true,
  };
  return request("/api/playlist/list", data, createOption(query, "weapi"));
};

export default top_playlist;
