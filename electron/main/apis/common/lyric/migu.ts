/**
 * 咪咕歌词匹配
 *
 * 咪咕没有可用的「按 id 取歌词」接口：歌词地址（lyricUrl）只随搜索结果一起下发，
 * 且该地址是静态 OSS 文件（UTF-8 LRC）。因此：
 *  - getByPlatformId 无解，返回 null
 *  - getByQuery 走 search_all 拿候选，挑最佳后直接抓 lyricUrl
 *
 * 宿主侧对 migu 的歌词请求因此统一走 query 路径（见 services/lyric/request.ts）。
 */

import { callMigu } from "@main/apis/migu";
import { pickBestCandidate, buildLyricSearchKeyword, type LyricCandidate } from "./utils";
import { buildFingerprint, getMatchedId, setMatchedId } from "@main/database/lyricMatchCache";
import { coreLog } from "@main/utils/logger";
import type { LyricMatchResult } from "@shared/types/lyrics";
import type { Track } from "@shared/types/player";
import type { MgSearchResponse } from "@shared/utils/migu/config";
import { mgDuration } from "@shared/utils/migu/config";

/** 抓取 OSS 上的 LRC 文本 */
const fetchLyricUrl = async (lyricUrl: string): Promise<string | null> => {
  try {
    const res = await fetch(lyricUrl, {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(10_000),
    });
    if (res.status !== 200) return null;
    // 歌词文件为 UTF-8 LRC（实测），不做转码
    const text = await res.text();
    return text.trim() ? text : null;
  } catch (err) {
    coreLog.warn("[lyric:migu] fetch lyricUrl failed:", err);
    return null;
  }
};

/** 把 lyricUrl 结果包装成统一结构 */
const toResult = (content: string): LyricMatchResult => ({
  platform: "migu",
  format: "lrc",
  content,
  translation: undefined,
  translationFormat: undefined,
  romaji: undefined,
  romajiFormat: undefined,
});

/**
 * 按 id 取歌词：咪咕没有纯 id 接口，手动匹配的 id 实为候选的 lyricUrl，
 * 与模糊匹配缓存里存的 platformId 一致；非 URL 的 id 无法取词，返回 null
 * @param id - 咪咕歌曲的 lyricUrl
 */
export const getByPlatformId = async (id: string): Promise<LyricMatchResult | null> => {
  if (!/^https?:\/\//.test(id)) return null;
  const content = await fetchLyricUrl(id);
  return content ? toResult(content) : null;
};

/**
 * 搜索歌词候选，id 用 lyricUrl 承载（手动匹配与缓存统一按 lyricUrl 索引）
 * @param keyword - 搜索关键词
 * @returns 归一化后的候选列表
 */
export const searchCandidates = async (
  keyword: string,
): Promise<LyricCandidate<{ lyricUrl: string }>[]> => {
  const body = await callMigu<MgSearchResponse>("search", {
    keywords: keyword,
    type: "song",
    limit: 25,
  });
  return (body.songResultData?.result ?? [])
    .filter((song) => song.lyricUrl)
    .map((song) => ({
      name: song.name,
      artist: (song.singers ?? []).map((artist) => artist.name).join("/"),
      album: song.albums?.[0]?.name,
      duration: mgDuration(song),
      extra: { lyricUrl: song.lyricUrl! },
    }));
};

/** 按 Track 元数据搜索：search → 挑最佳 → 抓 lyricUrl */
export const getByQuery = async (track: Track): Promise<LyricMatchResult | null> => {
  const fingerprint = buildFingerprint(track);
  const cached = getMatchedId(fingerprint, "migu");
  if (cached) {
    // 缓存存的是 lyricUrl（而非 id），直接复用可省一次搜索
    const content = await fetchLyricUrl(cached.platformId);
    if (content) return toResult(content);
  }

  const keyword = buildLyricSearchKeyword(track);
  if (!keyword) return null;

  let candidates: LyricCandidate<{ lyricUrl: string }>[];
  try {
    candidates = await searchCandidates(keyword);
  } catch (err) {
    coreLog.warn(`[lyric:migu] search("${keyword}") failed:`, err);
    return null;
  }

  const best = pickBestCandidate(candidates, track);
  coreLog.info(
    `[lyric:migu] fuzzy "${keyword}" → ${candidates.length} hits, best=${best?.name ?? "none"}`,
  );
  const lyricUrl = best?.extra.lyricUrl;
  if (!best || !lyricUrl) return null;
  const content = await fetchLyricUrl(lyricUrl);
  if (!content) return null;
  setMatchedId(fingerprint, "migu", lyricUrl);
  return toResult(content);
};
