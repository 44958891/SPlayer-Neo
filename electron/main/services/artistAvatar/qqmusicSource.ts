/**
 * QQ 音乐官方头像 source：搜索（type=9）、歌手详情核对、known 直链构造
 *
 * 头像仅取官方 CDN（*.gtimg.cn），缺 singerPic 时按 singerMID 构造官方直链；
 * 身份核对以 singer 曲目/专辑证据为准，传输/业务失败抛 ArtistAvatarNetworkError。
 */

import type { ArtistAvatarCandidate, KnownArtistIdentity } from "@shared/types/artistAvatar";

import {
  ArtistAvatarNetworkError,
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

/** QQ 模块响应的最小结构（业务键动态，运行期收窄） */
export type QqResponse = Record<string, unknown>;

/** 对齐 callQQMusic(name, params) 的注入边界 */
export type QqApi = (name: string, params: Record<string, unknown>) => Promise<QqResponse>;

/** QQ 歌手搜索行的收窄结果 */
export interface QqArtistRow {
  id: string;
  name: string;
  cover: string;
  albumCount: number;
}

/** 收窄 QQ 歌手搜索行 */
const parseQqRow = (row: unknown): QqArtistRow | null => {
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

/** 收窄 QQ 曲目条目 */
const parseQqSong = (song: unknown): PlatformTrack => {
  const record = asRecord(song);
  return {
    name: asText(record?.name),
    album: asText(record?.album) || undefined,
    duration: asNumber(record?.duration),
  };
};

/** QQ 歌手详情的收窄结果 */
interface QqDetail {
  name: string;
  tracks: PlatformTrack[];
  albumNames: string[];
}

/** 收窄 QQ 歌手详情响应体（业务码由调用方校验） */
const parseQqDetail = (body: unknown): QqDetail => {
  const record = asRecord(body) ?? {};
  return {
    name: asText(asRecord(record.artist)?.name),
    tracks: asArray(record.songs)
      .map(parseQqSong)
      .filter((track) => track.name),
    albumNames: asArray(record.albums)
      .map((album) => asText(asRecord(album)?.name))
      .filter(Boolean),
  };
};

/** QQ 搜索返回的 singerPic 升级到 500x500 */
export const qqAvatarFromPic = (raw: unknown): string =>
  httpsUrl(raw).replace(/R(\d+)x(\d+)/, "R500x500");

/** QQ 按 singerMID 构造官方头像直链 */
export const qqAvatarFromMid = (mid: string): string =>
  `https://y.gtimg.cn/music/photo_new/T001R500x500M000${mid}.jpg`;

/** QQ 歌手搜索，业务码非 200 抛 ArtistAvatarNetworkError，空数组是真实无候选 */
export const qqSearchOnce =
  (api: QqApi) =>
  async (keyword: string): Promise<QqArtistRow[]> => {
    let body: unknown;
    try {
      body = await api("search", { keywords: keyword, type: 9, limit: 8 });
    } catch (err) {
      throw new ArtistAvatarNetworkError(
        `qq artist search failed: ${String(err)}`,
        "qqmusic",
        "search",
      );
    }
    const record = asRecord(body);
    if (record?.code !== 200) {
      throw new ArtistAvatarNetworkError(
        `qq artist search unavailable (code ${asText(record?.code) || "unknown"})`,
        "qqmusic",
        "search",
      );
    }
    const artists = record?.artists;
    if (!Array.isArray(artists))
      throw new ArtistAvatarNetworkError("qq artist search malformed body", "qqmusic", "search");
    return artists.map(parseQqRow).filter((row): row is QqArtistRow => row !== null);
  };

/** QQ 搜索行映射为候选，缺 singerPic 时按 mid 构造直链 */
export const qqMapRow = (row: QqArtistRow): MappedCandidate => ({
  candidate: {
    id: row.id,
    platform: "qqmusic",
    name: row.name,
    avatar: qqAvatarFromPic(row.cover) || qqAvatarFromMid(row.id),
  },
  albumCount: row.albumCount,
});

/**
 * QQ 详情核对：singer 曲目与专辑名作为平台侧证据
 * 业务码非 200 或传输失败抛 ArtistAvatarNetworkError
 */
export const verifyQq =
  (api: QqApi) =>
  async (box: CandidateBox, evidence: EvidenceInput): Promise<VerifiedBox> => {
    let body: unknown;
    try {
      body = await api("artist", { mid: box.candidate.id, limit: 30 });
    } catch (err) {
      throw new ArtistAvatarNetworkError(
        `qq artist detail failed (${box.candidate.id}): ${String(err)}`,
        "qqmusic",
        "detail",
      );
    }
    if (asRecord(body)?.code !== 200) {
      throw new ArtistAvatarNetworkError(
        `qq artist detail unavailable (${box.candidate.id})`,
        "qqmusic",
        "detail",
      );
    }
    const detail = parseQqDetail(body);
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
      candidate: { ...box.candidate, representativeTracks: detail.tracks.slice(0, 5) },
    };
  };

/**
 * known QQ 身份直取：按 singerMID 构造官方直链，名字获取失败不阻断直链返回
 */
export const resolveKnownQq = async (
  api: QqApi,
  known: KnownArtistIdentity,
): Promise<ArtistAvatarCandidate | null> => {
  let name = "";
  try {
    name = parseQqDetail(await api("artist", { mid: known.id, limit: 1 })).name;
  } catch {
    // 名字获取失败不阻断直链返回
  }
  return { id: known.id, platform: "qqmusic", name, avatar: qqAvatarFromMid(known.id) };
};
