/**
 * 酷狗官方头像 source：歌手搜索（type=9）、歌手详情（/kmr/v3/author + audio_group）核对、known 直取
 *
 * 头像仅取官方图床（*.kugou.com singerimg），统一升级到 480px；
 * 身份核对以歌手名下曲目（audio_name/album_name/timelength）与专辑名证据为准；
 * 传输/业务失败抛带 kugou 归属的 ArtistAvatarNetworkError，真实空结果不视为失败。
 */

import type { ArtistAvatarCandidate, KnownArtistIdentity } from "@shared/types/artistAvatar";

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

/** 对齐 callKugou(name, params) 的注入边界 */
export type KugouApi = (name: string, params: Record<string, unknown>) => Promise<unknown>;

/** 酷狗歌手搜索行的收窄结果 */
export interface KugouArtistRow {
  id: string;
  name: string;
  cover: string;
  albumCount: number;
}

/** 酷狗歌手详情的收窄结果 */
interface KugouDetail {
  name: string;
  avatar: string;
  tracks: PlatformTrack[];
  albumNames: string[];
}

/** 收窄酷狗歌手搜索行 */
const parseKgRow = (row: unknown): KugouArtistRow | null => {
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

/** 收窄酷狗曲目条目（duration 已是 ms） */
const parseKgSong = (song: unknown): PlatformTrack => {
  const record = asRecord(song);
  return {
    name: asText(record?.name),
    album: asText(record?.album) || undefined,
    duration: asNumber(record?.duration),
  };
};

/** 收窄酷狗歌手详情响应体（业务码由调用方校验） */
const parseKgDetail = (body: unknown): KugouDetail => {
  const record = asRecord(body) ?? {};
  const artist = asRecord(record.artist);
  return {
    name: asText(artist?.name),
    avatar: asText(artist?.avatar) || asText(artist?.cover),
    tracks: asArray(record.songs)
      .map(parseKgSong)
      .filter((track) => track.name),
    albumNames: asArray(record.albums)
      .map((album) => asText(asRecord(album)?.name))
      .filter(Boolean),
  };
};

/**
 * 酷狗头像升级到 480px：singerimg.kugou.com/uploadpic/softhead/{size}/ 路径段替换；
 * 非 480 模板（极旧条目）保持原 URL，下载层仍按魔数校验兜底
 * @param raw - 原始头像 URL（未知来源安全收窄）
 * @returns https 直链
 */
export const kugouAvatarFromCover = (raw: unknown): string =>
  httpsUrl(raw).replace(
    /(singerimg\.kugou\.com\/uploadpic\/softhead\/)(?:\d+|\{size\})\//,
    "$1480/",
  );

/** 酷狗歌手搜索，业务码非 200 抛 ArtistAvatarNetworkError，空数组是真实无候选 */
export const kugouSearchOnce =
  (api: KugouApi) =>
  async (keyword: string): Promise<KugouArtistRow[]> => {
    let body: unknown;
    try {
      body = await api("search", { keywords: keyword, type: 9, limit: SEARCH_LIMIT });
    } catch (err) {
      throw new ArtistAvatarNetworkError(
        `kugou artist search failed: ${String(err)}`,
        "kugou",
        "search",
      );
    }
    const record = asRecord(body);
    if (record?.code !== 200) {
      throw new ArtistAvatarNetworkError(
        `kugou artist search unavailable (code ${asText(record?.code) || "unknown"})`,
        "kugou",
        "search",
      );
    }
    const artists = record?.artists;
    if (!Array.isArray(artists))
      throw new ArtistAvatarNetworkError("kugou artist search malformed body", "kugou", "search");
    return artists.map(parseKgRow).filter((row): row is KugouArtistRow => row !== null);
  };

/** 酷狗搜索行映射为候选 */
export const kugouMapRow = (row: KugouArtistRow): MappedCandidate => ({
  candidate: {
    id: row.id,
    platform: "kugou",
    name: row.name,
    avatar: kugouAvatarFromCover(row.cover),
  },
  albumCount: row.albumCount,
});

/**
 * 酷狗详情核对：歌手名下曲目与专辑名作为平台侧证据
 * 业务码非 200 或传输失败抛 ArtistAvatarNetworkError
 */
export const verifyKugou =
  (api: KugouApi) =>
  async (box: CandidateBox, evidence: EvidenceInput): Promise<VerifiedBox> => {
    let body: unknown;
    try {
      body = await api("artist", { id: box.candidate.id });
    } catch (err) {
      throw new ArtistAvatarNetworkError(
        `kugou artist detail failed (${box.candidate.id}): ${String(err)}`,
        "kugou",
        "detail",
      );
    }
    if (asRecord(body)?.code !== 200) {
      throw new ArtistAvatarNetworkError(
        `kugou artist detail unavailable (${box.candidate.id})`,
        "kugou",
        "detail",
      );
    }
    const detail = parseKgDetail(body);
    const { hits, solid } = evidence.hasEvidence
      ? trackEvidence(evidence.tracks, detail.tracks)
      : MISS;
    const albumHit = evidence.hasEvidence
      ? albumEvidence(evidence.albums, detail.albumNames)
      : false;
    return {
      ...box,
      hits,
      solid,
      confirmed: hits > 0 || albumHit,
      candidate: {
        ...box.candidate,
        avatar: box.candidate.avatar || kugouAvatarFromCover(detail.avatar),
        representativeTracks: detail.tracks.slice(0, 5),
      },
    };
  };

/**
 * known 酷狗身份直取：按 AuthorId 读歌手详情
 * code 200 但歌手不存在（详情无名）返回 null，交由调用方回落按名搜索
 */
export const resolveKnownKugou = async (
  api: KugouApi,
  known: KnownArtistIdentity,
): Promise<ArtistAvatarCandidate | null> => {
  let body: unknown;
  try {
    body = await api("artist", { id: known.id });
  } catch (err) {
    throw new ArtistAvatarNetworkError(
      `kugou artist detail failed (${known.id}): ${String(err)}`,
      "kugou",
      "resolve",
    );
  }
  if (asRecord(body)?.code !== 200) {
    throw new ArtistAvatarNetworkError(
      `kugou artist detail unavailable (${known.id})`,
      "kugou",
      "resolve",
    );
  }
  const detail = parseKgDetail(body);
  if (!detail.name) return null;
  return {
    id: known.id,
    platform: "kugou",
    name: detail.name,
    avatar: kugouAvatarFromCover(detail.avatar),
  };
};
