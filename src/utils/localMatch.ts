import type { Track } from "@shared/types/player";
import { normalizeBase, normalizeTitle } from "./qualityUpgrade";

/**
 * 在线曲目「本地已有」判定与本地候选排序（徽标与播放共用同一口径）
 *
 * 匹配：标题 base（忽略大小写/空白/括号）+ 歌手交集 + 时长 ±5s，任一侧缺失时以
 * 另一侧可验证放行，纯同名（歌手与时长均无从验证）不命中；括号版本词
 * （Live/Remix/伴奏…）集合须一致，原版与差异版本互不命中；无音质门槛。
 */

/** 时长窗口（毫秒） */
const DURATION_WINDOW_MS = 5_000;

/** 本地曲目索引：按归一化标题分桶，避免每行都全表扫描 */
export interface LocalMatchIndex {
  buckets: Map<string, Track[]>;
}

/** 拆分并归一化艺术家名 */
const artistTokens = (artists: { name: string }[] | undefined): string[] =>
  (artists ?? [])
    .flatMap((artist) => String(artist?.name ?? "").split(/[/、,&＋+]|\s+&\s+/))
    .map((name) => normalizeBase(name))
    .filter(Boolean);

/** 括号片段（全角/半角圆括号与方括号），版本词通常写在括号里 */
const BRACKET_RE = /[（(【[][^）)】\]]*[）)】\]]/g;

/** 拉丁版本词：前后非字母界定，避免 Alive/Remixer 之类误伤（与音质升级同口径） */
const LATIN_VERSION_RE = /(?<![a-z])(live|demo|dj|remix|mix|cover|karaoke|instrumental)(?![a-z])/gi;

/** 中文版本词（卡拉OK 大小写不敏感） */
const CN_VERSION_RE = /(伴奏|纯音乐|背景音乐|铃声|现场|翻唱|翻自|重制|重置|加速|降速|卡拉ok)/gi;

/** 裸写（不在括号里）的 cover/翻唱/翻自 也算版本词，与音质升级口径一致 */
const BARE_COVER_RE = /\b(cover|翻唱|翻自)\b/i;

/** 版本词同义归一：中英文常见写法视为同一版本类型 */
const VERSION_ALIASES: Record<string, string> = {
  live: "live",
  现场: "live",
  cover: "cover",
  翻唱: "cover",
  翻自: "cover",
  karaoke: "karaoke",
  卡拉ok: "karaoke",
  instrumental: "instrumental",
  伴奏: "instrumental",
};

/** 提取标题中的版本词 token（小写、中英同义归一）；无版本词返回空数组 */
const versionTokens = (title: string): string[] => {
  const value = title ?? "";
  const tokens = new Set<string>();
  const scan = (text: string): void => {
    for (const match of text.matchAll(LATIN_VERSION_RE)) {
      const word = match[1].toLowerCase();
      tokens.add(VERSION_ALIASES[word] ?? word);
    }
    for (const match of text.matchAll(CN_VERSION_RE)) {
      const word = match[1].toLowerCase();
      tokens.add(VERSION_ALIASES[word] ?? word);
    }
  };
  for (const bracket of value.match(BRACKET_RE) ?? []) scan(bracket);
  if (BARE_COVER_RE.test(value)) tokens.add("cover");
  return [...tokens];
};

/** 版本词集合是否一致（中英同义归一后逐个比对，避免 Live 命中 Live伴奏/LiveRemix） */
const sameVersionSet = (a: string[], b: string[]): boolean =>
  a.length === b.length && a.every((token) => b.includes(token));

/** 单个候选是否与在线曲目同曲（同桶前提下）：版本词集合一致 + 歌手/时长判定，且至少一个信号可验证 */
const isCompatible = (
  online: Track,
  local: Track,
  onlineArtists: string[],
  onlineVersions: string[],
): boolean => {
  if (!sameVersionSet(onlineVersions, versionTokens(local.title))) return false;
  const localArtists = artistTokens(local.artists);
  const artistBoth = onlineArtists.length > 0 && localArtists.length > 0;
  const artistHit = artistBoth && onlineArtists.some((name) => localArtists.includes(name));
  const durationBoth = online.duration > 0 && local.duration > 0;
  const durationHit =
    durationBoth && Math.abs(online.duration - local.duration) <= DURATION_WINDOW_MS;
  if (durationBoth && !durationHit) return false;
  if (artistBoth && !artistHit) return false;
  if (!artistHit && !durationHit) return false;
  return true;
};

/** 匹配度评分：全标题（含版本词）完全一致 > 版本词集合一致 > 歌手重合度 > 时长接近 */
type MatchScore = [
  titleExact: number,
  versionExact: number,
  artistOverlap: number,
  negDurationDelta: number,
];

/** 对单个候选打分；任一侧缺时长记为最差（仍兼容，仅排序靠后），任一侧缺歌手记为无重合 */
const matchScore = (
  online: Track,
  local: Track,
  onlineArtists: string[],
  onlineVersions: string[],
): MatchScore => {
  const titleExact = normalizeBase(online.title) === normalizeBase(local.title) ? 1 : 0;
  const versionExact = sameVersionSet(onlineVersions, versionTokens(local.title)) ? 1 : 0;
  const localArtists = artistTokens(local.artists);
  let artistOverlap = 0;
  if (onlineArtists.length > 0 && localArtists.length > 0) {
    const hits = onlineArtists.filter((name) => localArtists.includes(name)).length;
    if (hits > 0) {
      artistOverlap =
        hits === onlineArtists.length && onlineArtists.length === localArtists.length ? 2 : 1;
    }
  }
  const durationDelta =
    online.duration > 0 && local.duration > 0
      ? Math.abs(online.duration - local.duration)
      : Number.POSITIVE_INFINITY;
  return [titleExact, versionExact, artistOverlap, -durationDelta];
};

interface ScoredMatch {
  local: Track;
  score: MatchScore;
}

/** 按评分元组逐位降序比较 */
const compareScored = (a: ScoredMatch, b: ScoredMatch): number => {
  for (let i = 0; i < a.score.length; i += 1) {
    if (a.score[i] !== b.score[i]) return b.score[i] - a.score[i];
  }
  return 0;
};

/**
 * 构建本地曲目索引
 * @param tracks - 本地音乐库曲目
 */
export const buildLocalMatchIndex = (tracks: readonly Track[]): LocalMatchIndex => {
  const buckets = new Map<string, Track[]>();
  for (const track of tracks) {
    if (!track?.title) continue;
    const key = normalizeTitle(track.title);
    if (!key) continue;
    const list = buckets.get(key);
    if (list) list.push(track);
    else buckets.set(key, [track]);
  }
  return { buckets };
};

/**
 * 查找在线曲目的全部兼容本地候选，按匹配度降序排序
 * @param index - 本地索引
 * @param online - 在线曲目
 * @returns 兼容候选（最优在前），无命中返回空数组
 */
export const findLocalMatches = (index: LocalMatchIndex, online: Track): Track[] => {
  if (!online?.title) return [];
  const bucket = index.buckets.get(normalizeTitle(online.title));
  if (!bucket?.length) return [];
  const onlineArtists = artistTokens(online.artists);
  const onlineVersions = versionTokens(online.title);
  return bucket
    .filter((local) => isCompatible(online, local, onlineArtists, onlineVersions))
    .map((local) => ({ local, score: matchScore(online, local, onlineArtists, onlineVersions) }))
    .sort(compareScored)
    .map((entry) => entry.local);
};

/**
 * 判断在线曲目是否已存在于本地库（返回排序后的第一个兼容候选）
 * @param index - 本地索引
 * @param online - 在线曲目
 * @returns 命中的本地曲目，未命中返回 null
 */
export const findLocalMatch = (index: LocalMatchIndex, online: Track): Track | null =>
  findLocalMatches(index, online)[0] ?? null;
