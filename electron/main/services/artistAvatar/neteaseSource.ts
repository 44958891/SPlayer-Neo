/**
 * 网易官方头像 source：搜索（type=100）、歌手详情核对、known 直取
 *
 * 头像仅取官方 CDN（*.126.net），默认灰头像视为无头像；
 * 身份核对以 hotSongs 代表曲目/专辑证据为准，传输/业务失败抛 ArtistAvatarNetworkError。
 */

import type { ArtistAvatarCandidate, KnownArtistIdentity } from "@shared/types/artistAvatar";

import {
  ArtistAvatarNetworkError,
  NETEASE_DEFAULT_AVATAR_KEY,
  asArray,
  asNumber,
  asRecord,
  asText,
  businessOk,
  httpsUrl,
  withQueryParam,
  albumEvidence,
  trackEvidence,
  type CandidateBox,
  type EvidenceInput,
  type MappedCandidate,
  type PlatformTrack,
  type VerifiedBox,
  MISS,
} from "./match";

/** 网易模块响应的最小结构 */
export interface NeteaseResponse {
  status: number;
  body: unknown;
}

/** 对齐 callNetease(name, params) 的注入边界 */
export type NeteaseApi = (
  name: string,
  params: Record<string, unknown>,
) => Promise<NeteaseResponse>;

/** 网易歌手搜索行的收窄结果 */
export interface NeteaseArtistRow {
  id: string;
  name: string;
  picUrl: string;
  img1v1Url: string;
  aliases: string[];
  albumSize: number;
}

/** 网易歌手详情的收窄结果 */
interface NeteaseDetail {
  name: string;
  picUrl: string;
  img1v1Url: string;
  aliases: string[];
  tracks: PlatformTrack[];
}

/** 收窄网易歌手搜索行 */
const parseNcRow = (row: unknown): NeteaseArtistRow | null => {
  const record = asRecord(row);
  if (!record) return null;
  const id = asText(record.id);
  if (!id) return null;
  return {
    id,
    name: asText(record.name),
    picUrl: asText(record.picUrl),
    img1v1Url: asText(record.img1v1Url),
    aliases: asArray(record.alias).map(asText).filter(Boolean),
    albumSize: asNumber(record.albumSize) ?? 0,
  };
};

/** 收窄网易 hotSongs 条目 */
const parseNcSong = (song: unknown): PlatformTrack => {
  const record = asRecord(song);
  const album = asRecord(record?.al);
  return {
    name: asText(record?.name),
    album: asText(album?.name) || undefined,
    duration: asNumber(record?.dt),
  };
};

/** 收窄网易歌手详情响应体 */
const parseNcDetail = (body: unknown): NeteaseDetail | null => {
  const record = asRecord(body);
  const artist = asRecord(record?.artist);
  if (!artist) return null;
  return {
    name: asText(artist.name),
    picUrl: asText(artist.picUrl),
    img1v1Url: asText(artist.img1v1Url),
    aliases: asArray(artist.alias).map(asText).filter(Boolean),
    tracks: asArray(record?.hotSongs)
      .map(parseNcSong)
      .filter((track) => track.name),
  };
};

/** 网易头像直链：默认灰头像视为无头像，统一 500x500 尺寸参数 */
export const ncAvatarUrl = (raw: unknown): string => {
  const url = httpsUrl(raw);
  if (!url || url.includes(NETEASE_DEFAULT_AVATAR_KEY)) return "";
  return withQueryParam(url, "param", "500y500");
};

/** 网易歌手搜索，传输/业务失败抛 ArtistAvatarNetworkError，空结果是真实无候选 */
export const ncSearchOnce =
  (api: NeteaseApi) =>
  async (keyword: string): Promise<NeteaseArtistRow[]> => {
    let res: NeteaseResponse;
    try {
      res = await api("search", { keywords: keyword, type: 100, limit: 8 });
    } catch (err) {
      throw new ArtistAvatarNetworkError(
        `netease artist search failed: ${String(err)}`,
        "netease",
        "search",
      );
    }
    const body = asRecord(res.body);
    if (res.status !== 200 || !businessOk(body)) {
      throw new ArtistAvatarNetworkError(
        `netease artist search unavailable (http ${res.status})`,
        "netease",
        "search",
      );
    }
    const artists = asRecord(asRecord(body)?.result)?.artists;
    if (!Array.isArray(artists))
      throw new ArtistAvatarNetworkError(
        "netease artist search malformed body",
        "netease",
        "search",
      );
    return artists.map(parseNcRow).filter((row): row is NeteaseArtistRow => row !== null);
  };

/** 网易搜索行映射为候选 */
export const ncMapRow = (row: NeteaseArtistRow): MappedCandidate => ({
  candidate: {
    id: row.id,
    platform: "netease",
    name: row.name,
    avatar: ncAvatarUrl(row.img1v1Url || row.picUrl),
    aliases: row.aliases.length ? row.aliases : undefined,
  },
  albumCount: row.albumSize,
});

/**
 * 网易详情核对：hotSongs 作为平台侧代表曲目，详情别名并入候选
 * 传输/业务失败抛 ArtistAvatarNetworkError，code 200 但无歌手体按未核对处理
 */
export const verifyNc =
  (api: NeteaseApi) =>
  async (box: CandidateBox, evidence: EvidenceInput): Promise<VerifiedBox> => {
    let res: NeteaseResponse;
    try {
      res = await api("artists", { id: box.candidate.id });
    } catch (err) {
      throw new ArtistAvatarNetworkError(
        `netease artist detail failed (${box.candidate.id}): ${String(err)}`,
        "netease",
        "detail",
      );
    }
    const body = asRecord(res.body);
    if (res.status !== 200 || !businessOk(body)) {
      throw new ArtistAvatarNetworkError(
        `netease artist detail unavailable (${box.candidate.id})`,
        "netease",
        "detail",
      );
    }
    const detail = parseNcDetail(res.body);
    if (!detail) return { ...box, ...MISS };
    const { hits, solid } = evidence.hasEvidence
      ? trackEvidence(evidence.tracks, detail.tracks)
      : MISS;
    const albumHit = evidence.hasEvidence
      ? albumEvidence(
          evidence.albums,
          detail.tracks.flatMap((track) => (track.album ? [track.album] : [])),
        )
      : false;
    const mergedAliases = Array.from(
      new Set([...(box.candidate.aliases ?? []), ...detail.aliases]),
    );
    return {
      ...box,
      hits,
      solid,
      confirmed: hits > 0 || albumHit,
      candidate: {
        ...box.candidate,
        avatar: box.candidate.avatar || ncAvatarUrl(detail.img1v1Url || detail.picUrl),
        aliases: mergedAliases.length ? mergedAliases : undefined,
        representativeTracks: detail.tracks.slice(0, 5),
      },
    };
  };

/** known 网易身份直取：读歌手详情；code 200 但歌手不存在返回 null */
export const resolveKnownNc = async (
  api: NeteaseApi,
  known: KnownArtistIdentity,
): Promise<ArtistAvatarCandidate | null> => {
  let res: NeteaseResponse;
  try {
    res = await api("artists", { id: known.id });
  } catch (err) {
    throw new ArtistAvatarNetworkError(
      `netease artist detail failed (${known.id}): ${String(err)}`,
      "netease",
      "resolve",
    );
  }
  const body = asRecord(res.body);
  if (res.status !== 200 || !businessOk(body)) {
    throw new ArtistAvatarNetworkError(
      `netease artist detail unavailable (${known.id})`,
      "netease",
      "resolve",
    );
  }
  const detail = parseNcDetail(res.body);
  if (!detail) return null;
  return {
    id: known.id,
    platform: "netease",
    name: detail.name,
    avatar: ncAvatarUrl(detail.img1v1Url || detail.picUrl),
    aliases: detail.aliases.length ? detail.aliases : undefined,
  };
};
