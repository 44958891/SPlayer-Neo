/**
 * 官方平台歌手头像 provider（beta3）
 *
 * 收藏 known 平台ID优先直取；否则网易搜索(type=100)按本地代表歌曲/专辑逐候选核对，QQ(type=9)兜底；
 * 不盲取搜索第一名，歧义时 resolved 缺省并标记 ambiguous，由调用方保留旧图/专辑兜底。
 * 身份仅按 (platform, id) 复用，别名只参与排序不合并身份；头像 URL 仅官方 CDN，下载与缓存由调用方负责。
 */

import type {
  ArtistAvatarCandidate,
  ArtistAvatarProviderResult,
  ArtistAvatarSearchRequest,
  ArtistAvatarTrackRef,
  KnownArtistIdentity,
} from "@shared/types/artistAvatar";
import { normalize } from "@shared/utils/candidateMatch";

/** 子串命中时短串占长串的最低长度比 */
const NAME_CONTAIN_MIN_RATIO = 0.34;
/** 时长接近阈值（ms），作为有力佐证 */
const DURATION_CLOSE_MS = 5000;
/** 时长矛盾阈值（ms），超过视为不同曲目 */
const DURATION_FAR_MS = 20000;
/** 每平台搜索条数 */
const SEARCH_LIMIT = 8;
/** 每平台最多深查几个候选 */
const VERIFY_BUDGET = 3;
/** 默认候选返回上限 */
const DEFAULT_CANDIDATE_LIMIT = 10;
/** 网易默认灰头像的文件段，出现即视为无头像 */
const NETEASE_DEFAULT_AVATAR_KEY = "5639395138885805";

/** 网易模块响应的最小结构 */
export interface NeteaseResponse {
  status: number;
  body: unknown;
}

/** QQ 模块响应的最小结构（业务键动态，运行期收窄） */
export type QqResponse = Record<string, unknown>;

/** 网易/QQ 模块调用的注入边界，测试传桩不触网 */
export interface ArtistAvatarApis {
  /** 对齐 callNetease(name, params) */
  netease: (name: string, params: Record<string, unknown>) => Promise<NeteaseResponse>;
  /** 对齐 callQQMusic(name, params) */
  qq: (name: string, params: Record<string, unknown>) => Promise<QqResponse>;
}

/** provider 能力集合 */
export interface ArtistAvatarProviders {
  searchArtistAvatarCandidates: (
    request: ArtistAvatarSearchRequestEx,
  ) => Promise<ArtistAvatarProviderResult>;
  resolvePreferredAvatar: (known: KnownArtistIdentity) => Promise<ArtistAvatarCandidate | null>;
}

/** 候选来源模式：auto 网易优先 QQ 仅兜底；both 两平台都搜，UI 可跨源手选 */
export type ArtistAvatarSourceMode = "auto" | "both";

/** 搜索请求扩展：shared 类型补 sourceMode 字段前由 provider 层先行兼容 */
export type ArtistAvatarSearchRequestEx = ArtistAvatarSearchRequest & {
  /** 候选来源模式，缺省 auto；both 时请求预算翻倍（深查仍每平台最多 3） */
  sourceMode?: ArtistAvatarSourceMode;
};

/**
 * provider 传输层失败：网络异常、HTTP 非 200、业务码非 200 或响应结构缺失
 * 调用方应短退避重试，不得据此记「无图」；真实空结果不会抛出本错误
 */
export class ArtistAvatarNetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtistAvatarNetworkError";
  }
}

/** unknown 安全收窄为记录 */
const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

/** unknown 安全收窄为数组 */
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** unknown 安全收窄为字符串（数字 id 一并转字符串） */
const asText = (value: unknown): string =>
  typeof value === "string"
    ? value
    : typeof value === "number" && Number.isFinite(value)
      ? String(value)
      : "";

/** unknown 安全收窄为有限数字 */
const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

/** 业务码存在且非 200 视为业务失败，HTTP 200 不代表业务成功 */
const businessOk = (body: unknown): boolean => {
  const code = asRecord(body)?.code;
  return code === undefined || code === 200;
};

/** http 升级 https */
const httpsUrl = (raw: unknown): string => asText(raw).replace(/^http:/, "https:");

/** 追加/覆盖单个 query 参数，避免手拼出现双 ? */
const withQueryParam = (url: string, key: string, value: string): string => {
  try {
    const parsed = new URL(url);
    parsed.searchParams.set(key, value);
    return parsed.toString();
  } catch {
    return url;
  }
};

/** 网易头像直链：默认灰头像视为无头像，统一 500x500 尺寸参数 */
const ncAvatarUrl = (raw: unknown): string => {
  const url = httpsUrl(raw);
  if (!url || url.includes(NETEASE_DEFAULT_AVATAR_KEY)) return "";
  return withQueryParam(url, "param", "500y500");
};

/** QQ 搜索返回的 singerPic 升级到 500x500 */
const qqAvatarFromPic = (raw: unknown): string => httpsUrl(raw).replace(/R(\d+)x(\d+)/, "R500x500");

/** QQ 按 singerMID 构造官方头像直链 */
const qqAvatarFromMid = (mid: string): string =>
  `https://y.gtimg.cn/music/photo_new/T001R500x500M000${mid}.jpg`;

/** 命中层级：0 不命中 / 1 子串模糊 / 2 别名全等 / 3 本名全等 */
type NameTier = 0 | 1 | 2 | 3;

/** 层级取高 */
const higherTier = (left: NameTier, right: NameTier): NameTier => (left > right ? left : right);

/** 双向包含且短串占比达标 */
const containsWithRatio = (left: string, right: string): boolean => {
  if (!left || !right) return false;
  if (!left.includes(right) && !right.includes(left)) return false;
  return (
    Math.min(left.length, right.length) / Math.max(left.length, right.length) >=
    NAME_CONTAIN_MIN_RATIO
  );
};

/**
 * 查询名组（本名 + 别名）对候选名的最高命中层级
 * @param queryNames - 归一化后的查询名组，首位为本名
 * @param candidate - 候选名与平台侧别名
 * @returns 命中层级
 */
const nameTier = (
  queryNames: string[],
  candidate: { name: string; aliases?: string[] },
): NameTier => {
  const primary = normalize(candidate.name);
  const aliasList = (candidate.aliases ?? []).map(normalize).filter(Boolean);
  let tier: NameTier = 0;
  queryNames.forEach((query, index) => {
    const queryIsPrimary = index === 0;
    if (query && query === primary) tier = higherTier(tier, queryIsPrimary ? 3 : 2);
    else if (query && aliasList.includes(query)) tier = higherTier(tier, 2);
    else if (
      query &&
      (containsWithRatio(query, primary) ||
        aliasList.some((alias) => containsWithRatio(query, alias)))
    ) {
      tier = higherTier(tier, 1);
    }
  });
  return tier;
};

/** 平台侧曲目（核对输入） */
interface PlatformTrack {
  name: string;
  album?: string;
  duration?: number;
}

/** 去掉括注后的基准曲名（Live/Remix 等版本差异集中在括注里） */
const baseTrackName = (raw: string): string =>
  normalize(raw.replace(/[（(【[][^）)】\]]*[）)】\]]/g, " "));

/** 曲名是否带版本性标注（括注或版本关键词） */
const versionTagged = (raw: string): boolean =>
  /[（(【[]/.test(raw) || /live|remix|demo|inst\.?|伴奏|现场|版/i.test(raw);

/** 曲名匹配方式：exact 归一化全等；version 括注版本兼容；null 不匹配 */
type TrackNameMatchKind = "exact" | "version" | null;

/**
 * 代表曲名核对：仅接受归一化全等，或括注剥离后基准名全等的版本兼容（如「我知道(Live)」对「我知道」）；
 * 不做子串匹配，避免「晴天」误命中「晴天娃娃」
 * @returns 匹配方式
 */
const trackNameMatchKind = (localRaw: string, platformRaw: string): TrackNameMatchKind => {
  const local = normalize(localRaw);
  const platform = normalize(platformRaw);
  if (!local || !platform) return null;
  if (local === platform) return "exact";
  const localBase = baseTrackName(localRaw);
  if (localBase === "" || localBase !== baseTrackName(platformRaw)) return null;
  return versionTagged(localRaw) || versionTagged(platformRaw) ? "version" : null;
};

/**
 * 统计本地代表曲目在平台曲目中的命中数：曲名核对通过且专辑、时长无矛盾才计入；
 * 版本兼容名（如 Live 版）须双方时长齐全且接近才算命中，防同名不同版误配；
 * 专辑全等或时长接近视为有力佐证
 * @returns hits 命中数与 solid 有力佐证数
 */
const trackEvidence = (
  local: ArtistAvatarTrackRef[],
  platform: PlatformTrack[],
): { hits: number; solid: number } => {
  let hits = 0;
  let solid = 0;
  const used = new Set<number>();
  for (const ref of local) {
    let matched = -1;
    platform.forEach((track, index) => {
      if (matched >= 0 || used.has(index)) return;
      const kind = trackNameMatchKind(ref.name, track.name);
      if (!kind) return;
      const refAlbum = normalize(ref.album ?? "");
      if (refAlbum && track.album && normalize(track.album) !== refAlbum) return;
      if (ref.duration && track.duration) {
        const diff = Math.abs(ref.duration - track.duration);
        if (diff > DURATION_FAR_MS) return;
        if (kind === "version" && diff > DURATION_CLOSE_MS) return;
      } else if (kind === "version") {
        return;
      }
      matched = index;
    });
    if (matched < 0) continue;
    used.add(matched);
    hits += 1;
    const track = platform[matched];
    const albumEqual =
      !!normalize(ref.album ?? "") && normalize(ref.album ?? "") === normalize(track.album ?? "");
    const durationClose =
      !!ref.duration &&
      !!track.duration &&
      Math.abs((ref.duration ?? 0) - (track.duration ?? 0)) <= DURATION_CLOSE_MS;
    if (albumEqual || durationClose) solid += 1;
  }
  return { hits, solid };
};

/** 本地代表专辑名是否命中平台专辑集合 */
const albumEvidence = (localAlbums: string[], platformAlbumNames: string[]): boolean => {
  const pool = new Set(platformAlbumNames.map((name) => normalize(name)).filter(Boolean));
  return localAlbums.map((name) => normalize(name)).some((album) => pool.has(album));
};

/** 网易歌手搜索行的收窄结果 */
interface NeteaseArtistRow {
  id: string;
  name: string;
  picUrl: string;
  img1v1Url: string;
  aliases: string[];
  albumSize: number;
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

/** QQ 歌手搜索行的收窄结果 */
interface QqArtistRow {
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

/** 网易歌手详情的收窄结果 */
interface NeteaseDetail {
  name: string;
  picUrl: string;
  img1v1Url: string;
  aliases: string[];
  tracks: PlatformTrack[];
}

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

/** 搜索候选附带内部评分字段 */
interface CandidateBox {
  candidate: ArtistAvatarCandidate;
  tier: NameTier;
  albumCount: number;
}

/** 深查后的候选 */
interface VerifiedBox extends CandidateBox {
  hits: number;
  solid: number;
  confirmed: boolean;
}

/** 深查失败时的空核对结果 */
const MISS: Pick<VerifiedBox, "hits" | "solid" | "confirmed"> = {
  hits: 0,
  solid: 0,
  confirmed: false,
};

/** 本地证据输入 */
interface EvidenceInput {
  tracks: ArtistAvatarTrackRef[];
  albums: string[];
  hasEvidence: boolean;
}

/** 平台搜索行到候选的映射结果 */
interface MappedCandidate {
  candidate: ArtistAvatarCandidate;
  albumCount: number;
}

/**
 * 创建头像 provider
 * @param apis - 网易/QQ 模块调用实现，测试注入桩
 * @returns 含搜索候选与 known 直取两组能力
 */
export const createArtistAvatarProviders = (apis: ArtistAvatarApis): ArtistAvatarProviders => {
  /** 网易歌手搜索，传输/业务失败抛 ArtistAvatarNetworkError，空结果是真实无候选 */
  const ncSearchOnce = async (keyword: string): Promise<NeteaseArtistRow[]> => {
    let res: NeteaseResponse;
    try {
      res = await apis.netease("search", { keywords: keyword, type: 100, limit: SEARCH_LIMIT });
    } catch (err) {
      throw new ArtistAvatarNetworkError(`netease artist search failed: ${String(err)}`);
    }
    const body = asRecord(res.body);
    if (res.status !== 200 || !businessOk(body)) {
      throw new ArtistAvatarNetworkError(`netease artist search unavailable (http ${res.status})`);
    }
    const artists = asRecord(asRecord(body)?.result)?.artists;
    if (!Array.isArray(artists))
      throw new ArtistAvatarNetworkError("netease artist search malformed body");
    return artists.map(parseNcRow).filter((row): row is NeteaseArtistRow => row !== null);
  };

  /** QQ 歌手搜索，业务码非 200 抛 ArtistAvatarNetworkError，空数组是真实无候选 */
  const qqSearchOnce = async (keyword: string): Promise<QqArtistRow[]> => {
    let body: unknown;
    try {
      body = await apis.qq("search", { keywords: keyword, type: 9, limit: SEARCH_LIMIT });
    } catch (err) {
      throw new ArtistAvatarNetworkError(`qq artist search failed: ${String(err)}`);
    }
    const record = asRecord(body);
    if (record?.code !== 200) {
      throw new ArtistAvatarNetworkError(
        `qq artist search unavailable (code ${asText(record?.code) || "unknown"})`,
      );
    }
    const artists = record?.artists;
    if (!Array.isArray(artists))
      throw new ArtistAvatarNetworkError("qq artist search malformed body");
    return artists.map(parseQqRow).filter((row): row is QqArtistRow => row !== null);
  };

  /** 网易搜索行映射为候选 */
  const ncMapRow = (row: NeteaseArtistRow): MappedCandidate => ({
    candidate: {
      id: row.id,
      platform: "netease",
      name: row.name,
      avatar: ncAvatarUrl(row.img1v1Url || row.picUrl),
      aliases: row.aliases.length ? row.aliases : undefined,
    },
    albumCount: row.albumSize,
  });

  /** QQ 搜索行映射为候选，缺 singerPic 时按 mid 构造直链 */
  const qqMapRow = (row: QqArtistRow): MappedCandidate => ({
    candidate: {
      id: row.id,
      platform: "qqmusic",
      name: row.name,
      avatar: qqAvatarFromPic(row.cover) || qqAvatarFromMid(row.id),
    },
    albumCount: row.albumCount,
  });

  /**
   * 关键词搜索 + 首个别名兜底一次，候选按 (platform, id) 去重
   * @param map - 平台行到候选的映射
   * @returns 候选及其内部评分字段
   */
  const searchCandidates = async <R>(
    request: ArtistAvatarSearchRequest,
    once: (keyword: string) => Promise<R[]>,
    map: (row: R) => MappedCandidate,
  ): Promise<CandidateBox[]> => {
    const queryNames = [request.name, ...(request.aliases ?? [])].map(normalize).filter(Boolean);
    const seen = new Set<string>();
    const collect = (rows: R[]): CandidateBox[] => {
      const out: CandidateBox[] = [];
      for (const row of rows) {
        const mapped = map(row);
        if (seen.has(mapped.candidate.id)) continue;
        seen.add(mapped.candidate.id);
        out.push({ ...mapped, tier: nameTier(queryNames, mapped.candidate) });
      }
      return out;
    };
    const primary = collect(await once(request.name));
    if (primary.length) return primary;
    const firstAlias = (request.aliases ?? []).map(normalize).filter(Boolean)[0];
    return firstAlias ? collect(await once(firstAlias)) : [];
  };

  /**
   * 深查预算内的候选顺序：名字层级优先，同层按平台专辑规模抑制数据噪声
   * @returns 参与深查的候选
   */
  const verifyOrder = (boxes: CandidateBox[]): CandidateBox[] =>
    [...boxes]
      .filter((box) => box.tier > 0)
      .sort(
        (a, b) =>
          b.tier - a.tier ||
          b.albumCount - a.albumCount ||
          a.candidate.id.localeCompare(b.candidate.id),
      )
      .slice(0, VERIFY_BUDGET);

  /**
   * 网易详情核对：hotSongs 作为平台侧代表曲目，详情别名并入候选
   * 传输/业务失败抛 ArtistAvatarNetworkError，code 200 但无歌手体按未核对处理
   */
  const verifyNc = async (box: CandidateBox, evidence: EvidenceInput): Promise<VerifiedBox> => {
    let res: NeteaseResponse;
    try {
      res = await apis.netease("artists", { id: box.candidate.id });
    } catch (err) {
      throw new ArtistAvatarNetworkError(
        `netease artist detail failed (${box.candidate.id}): ${String(err)}`,
      );
    }
    const body = asRecord(res.body);
    if (res.status !== 200 || !businessOk(body)) {
      throw new ArtistAvatarNetworkError(`netease artist detail unavailable (${box.candidate.id})`);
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

  /**
   * QQ 详情核对：singer 曲目与专辑名作为平台侧证据
   * 业务码非 200 或传输失败抛 ArtistAvatarNetworkError
   */
  const verifyQq = async (box: CandidateBox, evidence: EvidenceInput): Promise<VerifiedBox> => {
    let body: unknown;
    try {
      body = await apis.qq("artist", { mid: box.candidate.id, limit: 30 });
    } catch (err) {
      throw new ArtistAvatarNetworkError(
        `qq artist detail failed (${box.candidate.id}): ${String(err)}`,
      );
    }
    if (asRecord(body)?.code !== 200) {
      throw new ArtistAvatarNetworkError(`qq artist detail unavailable (${box.candidate.id})`);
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
   * 单平台裁胜者：有证据时取已核对候选中最高名字层级的唯一者，无证据时仅接受全等层级唯一者；
   * 同层并列或无头像均视为不可解析
   * @returns 胜者或 undefined
   */
  const pickWinner = (
    verified: VerifiedBox[],
    evidence: EvidenceInput,
  ): VerifiedBox | undefined => {
    const pool = evidence.hasEvidence
      ? verified.filter((box) => box.confirmed)
      : verified.filter((box) => box.tier >= 2);
    if (!pool.length) return undefined;
    const maxTier = Math.max(...pool.map((box) => box.tier));
    const top = pool.filter((box) => box.tier === maxTier);
    if (top.length !== 1) return undefined;
    return top[0].candidate.avatar ? top[0] : undefined;
  };

  /** 输出排序：已核对 → 佐证数 → 命中数 → 名字层级 → 平台（网易优先） → 专辑规模 */
  const sortBoxes = (boxes: VerifiedBox[]): VerifiedBox[] =>
    [...boxes].sort(
      (a, b) =>
        Number(b.confirmed) - Number(a.confirmed) ||
        b.solid - a.solid ||
        b.hits - a.hits ||
        b.tier - a.tier ||
        (a.candidate.platform === "netease" ? 0 : 1) -
          (b.candidate.platform === "netease" ? 0 : 1) ||
        b.albumCount - a.albumCount,
    );

  /** 单平台尝试结果；failed 表示该平台因传输/业务问题未得出可用结论（区别于真实无候选） */
  interface PlatformAttempt {
    verified: VerifiedBox[];
    winner?: VerifiedBox;
    failed: boolean;
  }

  /**
   * 单平台完整链路：搜索 → 排除ID → 预算内深查 → 裁胜者
   * 搜索失败或深查全部传输失败记 failed；无名字命中候选是真实无匹配，不算失败；
   * 与胜者同层或更高层的竞争者核对失败时唯一性不可下结论，同样记 failed
   */
  const resolvePlatform = async <R>(
    request: ArtistAvatarSearchRequest,
    evidence: EvidenceInput,
    once: (keyword: string) => Promise<R[]>,
    map: (row: R) => MappedCandidate,
    verify: (box: CandidateBox, evidence: EvidenceInput) => Promise<VerifiedBox>,
  ): Promise<PlatformAttempt> => {
    let boxes: CandidateBox[];
    try {
      const excluded = request.excludeIds ?? [];
      boxes = (await searchCandidates(request, once, map)).filter(
        (box) => !excluded.includes(box.candidate.id),
      );
    } catch (err) {
      if (!(err instanceof ArtistAvatarNetworkError)) throw err;
      return { verified: [], failed: true };
    }
    if (!boxes.length) return { verified: [], failed: false };
    if (!evidence.hasEvidence) {
      const verified = boxes.map((box) => ({ ...box, ...MISS }));
      return { verified, winner: pickWinner(verified, evidence), failed: false };
    }
    const attempted = verifyOrder(boxes);
    if (!attempted.length) {
      const verified = boxes.map((box) => ({ ...box, ...MISS }));
      return { verified, winner: pickWinner(verified, evidence), failed: false };
    }
    const settled = await Promise.allSettled(attempted.map((box) => verify(box, evidence)));
    const checked = new Map<string, VerifiedBox>();
    const failedIds = new Set<string>();
    settled.forEach((outcome, index) => {
      const box = attempted[index];
      if (outcome.status === "fulfilled") checked.set(box.candidate.id, outcome.value);
      else failedIds.add(box.candidate.id);
    });
    // 全部核对失败视为平台不可用；部分失败时未核对候选保留为未确认态
    if (!checked.size) return { verified: [], failed: true };
    const verified = boxes.map((box) => checked.get(box.candidate.id) ?? { ...box, ...MISS });
    const winner = pickWinner(verified, evidence);
    if (winner && failedIds.size) {
      const rivalUnchecked = boxes.some(
        (box) => failedIds.has(box.candidate.id) && box.tier >= winner.tier,
      );
      // 该竞争者核对成功后可能与胜者并列甚至反超，唯一胜者结论不可靠
      if (rivalUnchecked) return { verified, failed: true };
    }
    return { verified, winner, failed: false };
  };

  const searchArtistAvatarCandidates = async (
    request: ArtistAvatarSearchRequestEx,
  ): Promise<ArtistAvatarProviderResult> => {
    const tracks = (request.representativeTracks ?? []).filter((track) => normalize(track.name));
    const albums = (request.representativeAlbums ?? [])
      .map((name) => normalize(name))
      .filter(Boolean);
    const evidence: EvidenceInput = {
      tracks,
      albums,
      hasEvidence: tracks.length > 0 || albums.length > 0,
    };
    const queryNames = [request.name, ...(request.aliases ?? [])].map(normalize).filter(Boolean);
    if (!queryNames.length) return { candidates: [], ambiguous: true };

    // 网易优先；auto 模式无胜者才走 QQ 兜底，both 模式两平台都搜供 UI 跨源手选
    const nc = await resolvePlatform(request, evidence, ncSearchOnce, ncMapRow, verifyNc);
    let winner = nc.winner;
    let verified = nc.verified;
    let anyFailed = nc.failed;
    if (!winner || request.sourceMode === "both") {
      const qq = await resolvePlatform(request, evidence, qqSearchOnce, qqMapRow, verifyQq);
      winner = winner ?? qq.winner;
      verified = [...nc.verified, ...qq.verified];
      anyFailed = anyFailed || qq.failed;
    }

    // 无胜者且任一平台不可用：无法区分「无图」与「没查成」，交由调用方短退避重试
    if (!winner && anyFailed)
      throw new ArtistAvatarNetworkError("artist avatar sources unavailable");

    const limit = Math.max(1, asNumber(request.limit) ?? DEFAULT_CANDIDATE_LIMIT);
    const candidates = sortBoxes(verified)
      .slice(0, limit)
      .map((box) => box.candidate);
    const resolved = winner?.candidate;
    return resolved ? { candidates, resolved, ambiguous: false } : { candidates, ambiguous: true };
  };

  /**
   * 收藏 known 平台ID直取头像：网易读歌手详情，QQ 按官方直链构造
   * 网易传输/业务失败抛 ArtistAvatarNetworkError；code 200 但歌手不存在返回 null
   * QQ 名字获取失败不阻断直链返回
   */
  const resolvePreferredAvatar = async (
    known: KnownArtistIdentity,
  ): Promise<ArtistAvatarCandidate | null> => {
    if (known.platform === "netease") {
      let res: NeteaseResponse;
      try {
        res = await apis.netease("artists", { id: known.id });
      } catch (err) {
        throw new ArtistAvatarNetworkError(
          `netease artist detail failed (${known.id}): ${String(err)}`,
        );
      }
      const body = asRecord(res.body);
      if (res.status !== 200 || !businessOk(body)) {
        throw new ArtistAvatarNetworkError(`netease artist detail unavailable (${known.id})`);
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
    }
    if (known.platform === "qqmusic") {
      let name = "";
      try {
        name = parseQqDetail(await apis.qq("artist", { mid: known.id, limit: 1 })).name;
      } catch {
        // 名字获取失败不阻断直链返回
      }
      return { id: known.id, platform: "qqmusic", name, avatar: qqAvatarFromMid(known.id) };
    }
    return null;
  };

  return { searchArtistAvatarCandidates, resolvePreferredAvatar };
};

/** 主进程默认 provider 单例，首次调用才动态加载真实 adapter，模块加载不引入 electron */
let sharedProviders: ArtistAvatarProviders | null = null;

/** 默认 provider（绑定 callNetease / callQQMusic） */
export const getArtistAvatarProviders = (): ArtistAvatarProviders => {
  if (!sharedProviders) {
    const apis: ArtistAvatarApis = {
      netease: (name, params) =>
        import("@main/apis/netease").then((m) => m.callNetease(name, params)),
      qq: (name, params) => import("@main/apis/qqmusic").then((m) => m.callQQMusic(name, params)),
    };
    sharedProviders = createArtistAvatarProviders(apis);
  }
  return sharedProviders;
};

/**
 * 按代表歌曲/专辑搜索并核对官方平台头像候选
 * @param request - 歌手名、本地别名与代表曲目/专辑；sourceMode both 时两平台都搜
 * @returns 候选列表；歧义时 resolved 缺省且 ambiguous 为 true
 */
export const searchArtistAvatarCandidates = (
  request: ArtistAvatarSearchRequestEx,
): Promise<ArtistAvatarProviderResult> =>
  getArtistAvatarProviders().searchArtistAvatarCandidates(request);

/**
 * 收藏 known 平台ID直取头像，仅同 (platform, id) 复用
 * @param known - 平台与平台歌手 ID
 * @returns 候选，不可解析返回 null
 */
export const resolvePreferredAvatar = (
  known: KnownArtistIdentity,
): Promise<ArtistAvatarCandidate | null> =>
  getArtistAvatarProviders().resolvePreferredAvatar(known);
