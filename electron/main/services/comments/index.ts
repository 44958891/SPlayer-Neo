import { callNetease } from "@main/apis/netease";
import { callQQMusic } from "@main/apis/qqmusic";
import { callKugou } from "@main/apis/kugou";
import type { KGSong } from "@main/apis/kugou/core/types";
import { callKuwo } from "@main/apis/kuwo";
import { callMigu } from "@main/apis/migu";
import type { KWSong } from "@main/apis/kuwo/core/types";
import type { MgSearchResponse } from "@shared/utils/migu/config";
import { pickBestCandidate, type LyricCandidate } from "@main/apis/common/lyric/utils";
import { pluginRegistry, type PluginRuntime } from "@main/plugins/registry";
import { callMusicComment, callMusicSearch } from "@main/plugins/router";
import { pluginLog } from "@main/utils/logger";
import type { CommentSource, MusicCommentPage, MusicCommentQuery } from "@shared/types/comment";
import type { MusicSearchCandidate } from "@shared/types/plugin";
import type { Track } from "@shared/types/player";
import {
  buildCommentSources,
  normalizeNeteaseCommentPage,
  normalizeKugouCommentPage,
  normalizeQQMusicCommentPage,
  normalizeBuiltinCommentPage,
  type KugouCommentBody,
  type QQMusicCommentBody,
} from "./data";
import { matchCacheGet, matchCacheKey, matchCacheSet } from "./matchCache";

const NETEASE_SOURCE_ID = "builtin:netease";
const QQMUSIC_SOURCE_ID = "builtin:qqmusic";
const KUGOU_SOURCE_ID = "builtin:kugou";
const KUWO_SOURCE_ID = "builtin:kuwo";
const MIGU_SOURCE_ID = "builtin:migu";
const NETEASE_RESOURCE_TYPE = "R_SO_4_";

const PLATFORM_TO_PLUGIN_SOURCE: Record<string, string> = {
  netease: "wy",
  qqmusic: "tx",
  kugou: "kg",
  kuwo: "kw",
  migu: "mg",
};

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

interface ParsedPluginSource {
  pluginId: string;
  source: string;
}

const parsePluginSource = (sourceId: string): ParsedPluginSource | null => {
  if (!sourceId.startsWith("plugin:")) return null;
  const rest = sourceId.slice("plugin:".length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  return {
    pluginId: rest.slice(0, sep),
    source: rest.slice(sep + 1),
  };
};

const toKeyword = (track: Track): string =>
  `${track.title} ${track.artists.map((artist) => artist.name).join(" ")}`.trim();

const toPluginCandidate = (track: Track): MusicSearchCandidate => ({
  id: track.id,
  name: track.title,
  singer: track.artists.map((artist) => artist.name).join("/"),
  album: track.album?.name,
  durationMs: track.duration,
});

/** 未匹配到歌曲时的空页（带 reason 供 UI 区分无匹配与空评论） */
const noMatchPage = (page: number, limit: number): MusicCommentPage => ({
  list: [],
  total: 0,
  page,
  limit,
  reason: "no_match",
});

/**
 * 生成匹配缓存键
 * @param sourceId - 评论源 id
 * @param track - 当前曲目
 * @returns 缓存键字符串
 */
const matchKey = (sourceId: string, track: Track): string =>
  matchCacheKey([
    sourceId,
    track.source,
    track.id,
    track.extId ?? "",
    track.title,
    track.artists.map((artist) => artist.name).join("/"),
  ]);

/**
 * 带缓存的远端歌曲匹配：翻页复用同一匹配结果，避免每页重复搜索
 * @param sourceId - 评论源 id
 * @param track - 当前曲目
 * @param finder - 实际匹配函数（搜索 + pickBestCandidate）
 * @returns 匹配到的远端 id，null 表示已确认无匹配
 */
const cachedMatchId = async (
  sourceId: string,
  track: Track,
  finder: () => Promise<string | null>,
): Promise<string | null> => {
  const key = matchKey(sourceId, track);
  const hit = matchCacheGet(key);
  if (hit !== undefined) return hit;
  const id = await finder();
  matchCacheSet(key, id);
  return id;
};

const findPluginMatch = async (
  rt: PluginRuntime,
  source: string,
  track: Track,
): Promise<MusicSearchCandidate | null> => {
  if (PLATFORM_TO_PLUGIN_SOURCE[track.source] === source && track.id)
    return toPluginCandidate(track);
  const keyword = toKeyword(track);
  if (!keyword) return null;
  const res = await callMusicSearch(rt, { source, keyword, limit: 20 });
  const list = res?.list ?? [];
  const candidates: LyricCandidate<MusicSearchCandidate>[] = list.map((item) => ({
    name: item.name,
    artist: item.singer ?? "",
    album: item.album,
    duration: item.durationMs,
    extra: item,
  }));
  return pickBestCandidate(candidates, track)?.extra ?? null;
};

const findNeteaseId = async (track: Track): Promise<string | null> => {
  if (track.source === "netease" && track.id) return track.id;
  const keyword = toKeyword(track);
  if (!keyword) return null;
  const { status, body } = await callNetease("search", {
    keywords: keyword,
    type: 1,
    limit: 20,
  });
  if (status !== 200) return null;
  const songs = body.result?.songs ?? [];
  const candidates: LyricCandidate<{ id: string }>[] = songs.map(
    (song: {
      id: string | number;
      name?: string;
      artists?: { name: string }[];
      album?: { name?: string };
      duration?: number;
    }) => ({
      name: song.name ?? "",
      artist: (song.artists ?? []).map((artist) => artist.name).join(" / "),
      album: song.album?.name,
      duration: song.duration,
      extra: { id: String(song.id) },
    }),
  );
  return pickBestCandidate(candidates, track)?.extra.id ?? null;
};

const getNeteaseComments = async (args: MusicCommentQuery): Promise<MusicCommentPage> => {
  const id = await cachedMatchId(args.sourceId, args.track, () => findNeteaseId(args.track));
  if (!id) return noMatchPage(args.page, args.limit);

  const apiName = args.type === "hot" ? "comment_hot" : "comment_music";
  const { body } = await callNetease(apiName, {
    id,
    type: NETEASE_RESOURCE_TYPE,
    limit: args.limit,
    offset: (args.page - 1) * args.limit,
  });
  return normalizeNeteaseCommentPage(body, args.type, args.page, args.limit);
};

const findQQMusicId = async (track: Track): Promise<string | null> => {
  if (track.source === "qqmusic") {
    return track.extId || (/^\d+$/.test(track.id) ? track.id : null);
  }
  const keyword = toKeyword(track);
  if (!keyword) return null;
  const body = await callQQMusic("search", { keywords: keyword, type: 0, page: 1, limit: 20 });
  const candidates: LyricCandidate<{ id: string }>[] = (body.songs ?? []).map(
    (song: { id?: string; name?: string; artist?: string; album?: string; duration?: number }) => ({
      name: song.name ?? "",
      artist: song.artist ?? "",
      album: song.album,
      duration: song.duration,
      extra: { id: song.id ?? "" },
    }),
  );
  return pickBestCandidate(candidates, track)?.extra.id || null;
};

const getQQMusicComments = async (args: MusicCommentQuery): Promise<MusicCommentPage> => {
  const id = await cachedMatchId(args.sourceId, args.track, () => findQQMusicId(args.track));
  if (!id) return noMatchPage(args.page, args.limit);
  const body = await callQQMusic("comment", {
    id,
    type: args.type,
    page: args.page,
    limit: args.limit,
    cursor: args.cursor,
  });
  return normalizeQQMusicCommentPage(body as QQMusicCommentBody, args.page, args.limit);
};

const findKugouId = async (track: Track): Promise<string | null> => {
  if (track.source === "kugou" && track.extId) return track.extId;
  const keyword = toKeyword(track);
  if (!keyword) return null;
  const body = await callKugou<{ songs?: KGSong[] }>("search", {
    keywords: keyword,
    type: 0,
    page: 1,
    limit: 20,
  });
  const candidates: LyricCandidate<{ id: string }>[] = (body.songs ?? []).map((song) => ({
    name: song.name,
    artist: song.artist,
    album: song.album,
    duration: song.duration,
    extra: { id: song.albumAudioId ? String(song.albumAudioId) : "" },
  }));
  return pickBestCandidate(candidates, track)?.extra.id || null;
};

const getKugouComments = async (args: MusicCommentQuery): Promise<MusicCommentPage> => {
  if (args.type !== "hot") return { list: [], total: 0, page: args.page, limit: args.limit };
  const id = await cachedMatchId(args.sourceId, args.track, () => findKugouId(args.track));
  if (!id) return noMatchPage(args.page, args.limit);
  const body = await callKugou<KugouCommentBody>("comment", {
    id,
    page: args.page,
    limit: args.limit,
  });
  return normalizeKugouCommentPage(body, args.page, args.limit);
};

const findKuwoId = async (track: Track): Promise<string | null> => {
  if (track.source === "kuwo" && track.id) return track.id;
  const keyword = toKeyword(track);
  if (!keyword) return null;
  const body = await callKuwo<{ songs?: KWSong[] }>("search", {
    keywords: keyword,
    type: 0,
    page: 1,
    limit: 20,
  });
  const candidates: LyricCandidate<{ id: string }>[] = (body.songs ?? []).map((song) => ({
    name: song.name,
    artist: song.artist,
    album: song.album,
    duration: song.duration,
    extra: { id: song.id },
  }));
  return pickBestCandidate(candidates, track)?.extra.id || null;
};

const getKuwoComments = async (args: MusicCommentQuery): Promise<MusicCommentPage> => {
  const id = await cachedMatchId(args.sourceId, args.track, () => findKuwoId(args.track));
  if (!id) return noMatchPage(args.page, args.limit);
  const body = await callKuwo<unknown>("comment", {
    id,
    page: args.page,
    limit: args.limit,
    type: args.type,
    cursor: args.cursor,
  });
  return normalizeBuiltinCommentPage(body, args.page, args.limit);
};

const findMiguId = async (track: Track): Promise<string | null> => {
  if (track.source === "migu" && track.id) return track.id;
  const keyword = toKeyword(track);
  if (!keyword) return null;
  const body = await callMigu<MgSearchResponse>("search", {
    keywords: keyword,
    type: "song",
    page: 1,
    limit: 20,
  });
  const songs = body.songResultData?.result ?? [];
  const candidates: LyricCandidate<{ id: string }>[] = songs.map((song) => ({
    name: song.name,
    artist: (song.singers ?? []).map((singer) => singer.name).join(" / "),
    album: song.albums?.[0]?.name,
    extra: { id: song.id || song.contentId || "" },
  }));
  return pickBestCandidate(candidates, track)?.extra.id || null;
};

const getMiguComments = async (args: MusicCommentQuery): Promise<MusicCommentPage> => {
  const id = await cachedMatchId(args.sourceId, args.track, () => findMiguId(args.track));
  if (!id) return noMatchPage(args.page, args.limit);
  const body = await callMigu<unknown>("comment", {
    id,
    page: args.page,
    limit: args.limit,
    type: args.type,
    cursor: args.cursor,
  });
  return normalizeBuiltinCommentPage(body, args.page, args.limit);
};

const getPluginComments = async (
  parsed: ParsedPluginSource,
  args: MusicCommentQuery,
): Promise<MusicCommentPage> => {
  const rt = pluginRegistry.getRuntime(parsed.pluginId);
  if (!rt || rt.status.state !== "ready") throw new Error("plugin comment source is not ready");
  try {
    const musicInfo = await findPluginMatch(rt, parsed.source, args.track);
    if (!musicInfo) return noMatchPage(args.page, args.limit);
    return await callMusicComment(rt, {
      source: parsed.source,
      musicInfo,
      type: args.type,
      page: args.page,
      limit: args.limit,
    });
  } catch (err) {
    pluginLog.warn(
      "matchComment failed",
      parsed.pluginId,
      parsed.source,
      err instanceof Error ? err.message : String(err),
    );
    throw err;
  }
};

const normalizeQuery = (args: MusicCommentQuery): MusicCommentQuery => ({
  ...args,
  page: Math.max(1, Math.floor(Number(args.page) || 1)),
  limit: Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(args.limit) || DEFAULT_LIMIT))),
});

/**
 * 压缩上游异常：截去 URL / 调用栈等技术长尾，只保留首段可读文本
 * @param err - 上游抛出的错误
 * @returns 带短消息的 Error
 */
const shortError = (err: unknown): Error => {
  const raw = (err instanceof Error ? err.message : String(err)).trim();
  const head = (raw.split(/(?:https?:\/\/\S+|\s+at\s+)/)[0] ?? "").trim();
  const text = (head || raw).slice(0, 80);
  return new Error(text || "comment request failed");
};

/** 获取当前可用评论源 */
export const getCommentSources = (): CommentSource[] =>
  buildCommentSources(pluginRegistry.listInfo());

/** 获取歌曲评论（上游异常统一脱敏后再抛出） */
export const getMusicComments = async (args: MusicCommentQuery): Promise<MusicCommentPage> => {
  const query = normalizeQuery(args);
  const route = (): Promise<MusicCommentPage> => {
    if (query.sourceId === NETEASE_SOURCE_ID) return getNeteaseComments(query);
    if (query.sourceId === QQMUSIC_SOURCE_ID) return getQQMusicComments(query);
    if (query.sourceId === KUGOU_SOURCE_ID) return getKugouComments(query);
    if (query.sourceId === KUWO_SOURCE_ID) return getKuwoComments(query);
    if (query.sourceId === MIGU_SOURCE_ID) return getMiguComments(query);
    const parsed = parsePluginSource(query.sourceId);
    if (parsed) return getPluginComments(parsed, query);
    return Promise.reject(new Error(`unknown comment source: ${query.sourceId}`));
  };
  try {
    return await route();
  } catch (err) {
    throw shortError(err);
  }
};
