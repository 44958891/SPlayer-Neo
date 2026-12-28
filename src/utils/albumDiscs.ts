import type { Track } from "@shared/types/player";

/** 碟片区块头信息（挂在每碟首曲索引上，不作为独立列表项） */
export interface DiscHeader {
  /** 碟号；未知碟号为 null */
  disc: number | null;
  /** 该碟完整曲目数（基于完整专辑，搜索过滤不改变显示） */
  count: number;
}

/** 分碟布局：歌曲保持列表项身份，碟片标题只挂在每碟首曲索引 */
export interface DiscLayout {
  /** 分组后的曲目顺序（视觉与播放队列一致） */
  items: Track[];
  /** 每碟首曲索引 -> 碟片头信息 */
  headers: Map<number, DiscHeader>;
}

/** 完整专辑的分碟信息 */
export interface AlbumDiscs {
  /** 分组（未知碟号 key 为 null 且置于最前），组内保持原序 */
  groups: Array<[number | null, Track[]]>;
  /** 曲目 ID -> 碟内曲序（从 1 开始，基于完整专辑） */
  trackNumbers: Map<string, number>;
}

/**
 * 判断碟号是否有效：从 1 开始的正整数
 * @param disc - 曲目碟号
 */
const isValidDisc = (disc: unknown): disc is number =>
  typeof disc === "number" && Number.isInteger(disc) && disc >= 1;

/**
 * 按碟号分组完整专辑曲目，缺碟号曲目独立成组、绝不并入 CD1
 * @param items - 完整专辑曲目（原序）
 * @returns 仅当存在至少 2 个不同有效碟号时返回分组，否则 null（单碟或全缺号保持原序）
 */
export const buildAlbumDiscs = (items: Track[]): AlbumDiscs | null => {
  const byDisc = new Map<number | null, Track[]>();
  for (const track of items) {
    const disc = isValidDisc(track.disc) ? track.disc : null;
    const group = byDisc.get(disc);
    if (group) group.push(track);
    else byDisc.set(disc, [track]);
  }
  const validDiscs = [...byDisc.keys()].filter((disc): disc is number => disc !== null);
  if (validDiscs.length < 2) return null;
  const groups = [...byDisc.entries()].sort(([left], [right]) =>
    left === null ? -1 : right === null ? 1 : left - right,
  );
  const trackNumbers = new Map<string, number>();
  for (const [, tracks] of groups) {
    tracks.forEach((track, position) => trackNumbers.set(track.id, position + 1));
  }
  return { groups, trackNumbers };
};

/**
 * 构建分碟视图布局：可见曲目按碟号重排，碟片标题挂每碟首曲索引
 * @param album - buildAlbumDiscs 的分组结果
 * @param visibleItems - 过滤（搜索）后的可见曲目
 * @param sortingActive - 用户排序是否激活（激活时返回 null，不打乱用户排序）
 * @returns 分碟布局；不满足条件时 null
 */
export const buildDiscLayout = (
  album: AlbumDiscs,
  visibleItems: Track[],
  sortingActive: boolean,
): DiscLayout | null => {
  if (sortingActive) return null;
  const countOf = new Map<number | null, number>(
    album.groups.map(([disc, tracks]) => [disc, tracks.length]),
  );
  const visibleByDisc = new Map<number | null, Track[]>();
  for (const track of visibleItems) {
    const disc = isValidDisc(track.disc) ? track.disc : null;
    const group = visibleByDisc.get(disc);
    if (group) group.push(track);
    else visibleByDisc.set(disc, [track]);
  }
  const items: Track[] = [];
  const headers = new Map<number, DiscHeader>();
  for (const [disc] of album.groups) {
    const tracks = visibleByDisc.get(disc);
    if (!tracks?.length) continue;
    headers.set(items.length, { disc, count: countOf.get(disc) ?? tracks.length });
    items.push(...tracks);
  }
  return { items, headers };
};

/**
 * 分碟态每行精确高度：每碟首曲行额外包含碟片标题行
 * @param layout - 分碟布局
 * @param rowHeight - 单行歌曲高度
 * @param headerHeight - 碟片标题行高度
 * @returns 与 layout.items 等长的高度数组
 */
export const discItemHeights = (
  layout: DiscLayout,
  rowHeight: number,
  headerHeight: number,
): number[] =>
  layout.items.map((_, index) => rowHeight + (layout.headers.has(index) ? headerHeight : 0));
