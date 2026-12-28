/**
 * 酷我官方头像 source：歌手搜索（type=9）、按歌手名归集曲目证据核对、known 按名回查
 *
 * 酷我无歌手详情模块：证据链为「歌手名搜索歌曲 → 归一化歌手名单全等归属 → 代表曲目/专辑核对」；
 * 头像仅取官方图床（*.kuwo.cn star/starheads），统一升级到 500px；
 * known 身份只有 id 无直链可构造，按 hint 名字回查搜索行取图，查无返回 null；
 * 传输/业务失败抛带 kuwo 归属的 ArtistAvatarNetworkError，真实空结果不视为失败。
 */

import type { ArtistAvatarCandidate, KnownArtistIdentity } from "@shared/types/artistAvatar";
import { normalize } from "@shared/utils/candidateMatch";

import {
  ArtistAvatarNetworkError,
  SEARCH_LIMIT,
  asArray,
  asNumber,
  asRecord,
  asText,
  httpsUrl,
  albumEvidence,
  trackEvidence,
  type CandidateBox,
  type EvidenceInput,
  type MappedCandidate,
  type PlatformTrack,
  type VerifiedBox,
  MISS,
} from "./match";

/** 对齐 callKuwo(name, params) 的注入边界 */
export type KuwoApi = (name: string, params: Record<string, unknown>) => Promise<unknown>;

/** 酷我歌手搜索行的收窄结果 */
export interface KuwoArtistRow {
  id: string;
  name: string;
  cover: string;
  albumCount: number;
}

/** 酷我歌曲搜索行的收窄结果（artists 为适配层拆分后的多人列表） */
export interface KuwoSongRow {
  name: string;
  album: string;
  artistNames: string[];
  duration?: number;
}

/** 收窄酷我歌手搜索行 */
const parseKwRow = (row: unknown): KuwoArtistRow | null => {
  const record = asRecord(row);
  if (!record) return null;
  const id = asText(record.id);
  if (!id) return null;
  return {
    id,
    name: asText(record.name),
    cover: asText(record.cover),
    albumCount: asNumber(record.albumCount) ?? 0,
  };
};

/** 收窄酷我歌曲搜索行 */
const parseKwSong = (song: unknown): KuwoSongRow | null => {
  const record = asRecord(song);
  const name = asText(record?.name);
  if (!name) return null;
  const artistNames = asArray(record?.artists)
    .map((artist) => asText(asRecord(artist)?.name))
    .filter(Boolean);
  return {
    name,
    album: asText(record?.album),
    artistNames,
    duration: asNumber(record?.duration),
  };
};

/**
 * 酷我头像升级到 500px：star/starheads/{size}/ 路径段替换；
 * 无尺寸段或其他模板保持原 URL，下载层仍按魔数校验兜底
 * @param raw - 原始头像 URL（未知来源安全收窄）
 * @returns https 直链
 */
export const kuwoAvatarFromCover = (raw: unknown): string =>
  httpsUrl(raw).replace(/(kuwo\.cn\/star\/starheads\/)(?:\d+|\{size\})\//, "$1500/");

/** 酷我歌手搜索，业务码非 200 抛 ArtistAvatarNetworkError，空数组是真实无候选 */
export const kuwoSearchOnce =
  (api: KuwoApi) =>
  async (keyword: string): Promise<KuwoArtistRow[]> => {
    let body: unknown;
    try {
      body = await api("search", { keywords: keyword, type: 9, limit: SEARCH_LIMIT });
    } catch (err) {
      throw new ArtistAvatarNetworkError(
        `kuwo artist search failed: ${String(err)}`,
        "kuwo",
        "search",
      );
    }
    const record = asRecord(body);
    if (record?.code !== 200) {
      throw new ArtistAvatarNetworkError(
        `kuwo artist search unavailable (code ${asText(record?.code) || "unknown"})`,
        "kuwo",
        "search",
      );
    }
    const artists = record?.artists;
    if (!Array.isArray(artists))
      throw new ArtistAvatarNetworkError("kuwo artist search malformed body", "kuwo", "search");
    return artists.map(parseKwRow).filter((row): row is KuwoArtistRow => row !== null);
  };

/** 酷我搜索行映射为候选 */
export const kuwoMapRow = (row: KuwoArtistRow): MappedCandidate => ({
  candidate: {
    id: row.id,
    platform: "kuwo",
    name: row.name,
    avatar: kuwoAvatarFromCover(row.cover),
  },
  albumCount: row.albumCount,
});

/**
 * 按候选歌手名归集平台侧曲目：歌曲归属以拆分后的歌手名单归一化全等为准，
 * 不做子串匹配，避免「By2」误归到「2by2」名下
 */
const collectAttributedTracks = (songs: KuwoSongRow[], candidateName: string): PlatformTrack[] => {
  const target = normalize(candidateName);
  if (!target) return [];
  return songs
    .filter((song) => song.artistNames.some((name) => normalize(name) === target))
    .map((song) => ({
      name: song.name,
      album: song.album || undefined,
      duration: song.duration,
    }));
};

/**
 * 酷我详情核对：歌手名搜索歌曲 → 歌手名单全等归属 → 代表曲目/专辑核对
 * 业务码非 200 或传输失败抛 ArtistAvatarNetworkError
 */
export const verifyKuwo =
  (api: KuwoApi) =>
  async (box: CandidateBox, evidence: EvidenceInput): Promise<VerifiedBox> => {
    let body: unknown;
    try {
      body = await api("search", { keywords: box.candidate.name, type: 0, limit: 30 });
    } catch (err) {
      throw new ArtistAvatarNetworkError(
        `kuwo artist evidence search failed (${box.candidate.id}): ${String(err)}`,
        "kuwo",
        "detail",
      );
    }
    const record = asRecord(body);
    if (record?.code !== 200) {
      throw new ArtistAvatarNetworkError(
        `kuwo artist evidence search unavailable (${box.candidate.id}, code ${
          asText(record?.code) || "unknown"
        })`,
        "kuwo",
        "detail",
      );
    }
    const songs = asArray(record?.songs)
      .map(parseKwSong)
      .filter((song): song is KuwoSongRow => song !== null);
    const tracks = collectAttributedTracks(songs, box.candidate.name);
    const { hits, solid } = evidence.hasEvidence ? trackEvidence(evidence.tracks, tracks) : MISS;
    const albumHit = evidence.hasEvidence
      ? albumEvidence(
          evidence.albums,
          tracks.flatMap((track) => (track.album ? [track.album] : [])),
        )
      : false;
    return {
      ...box,
      hits,
      solid,
      confirmed: hits > 0 || albumHit,
      candidate: { ...box.candidate, representativeTracks: tracks.slice(0, 5) },
    };
  };

/** known 直取的检索提示（酷我凭 id 无法直链，需按名字回查搜索行） */
export interface KuwoKnownHint {
  name?: string;
  aliases?: string[];
}

/**
 * known 酷我身份回查：按 hint 名字搜索歌手行并匹配 id 取官方头像
 * 无 hint 名字或查无此 id 返回 null（交由调用方回落按名搜索），传输失败抛网络错误
 */
export const resolveKnownKuwo = async (
  api: KuwoApi,
  known: KnownArtistIdentity,
  hint?: KuwoKnownHint,
): Promise<ArtistAvatarCandidate | null> => {
  const keyword = [hint?.name, ...(hint?.aliases ?? [])]
    .map((name) => (typeof name === "string" ? name.trim() : ""))
    .filter(Boolean)[0];
  if (!keyword) return null;
  const rows = await kuwoSearchOnce(api)(keyword);
  const row = rows.find((candidate) => candidate.id === known.id);
  if (!row) return null;
  return {
    id: row.id,
    platform: "kuwo",
    name: row.name,
    avatar: kuwoAvatarFromCover(row.cover),
  };
};
