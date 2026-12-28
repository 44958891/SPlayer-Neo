import { describe, expect, it } from "vitest";
import type { Track } from "@shared/types/player";
import { buildAlbumDiscs, buildDiscLayout, discItemHeights } from "./albumDiscs";

/** 构造测试曲目 */
const makeTrack = (id: string, disc?: number): Track => ({
  id,
  source: "local",
  title: id,
  artists: [{ name: "歌手" }],
  duration: 240_000,
  ...(disc !== undefined ? { disc } : {}),
});

describe("buildAlbumDiscs", () => {
  it("单碟或无碟号不分组", () => {
    expect(buildAlbumDiscs([makeTrack("a", 1), makeTrack("b", 1)])).toBeNull();
    expect(buildAlbumDiscs([makeTrack("a"), makeTrack("b")])).toBeNull();
  });

  it("缺碟号曲目独立成组置于最前，不并入 CD1", () => {
    const album = buildAlbumDiscs([
      makeTrack("u1"),
      makeTrack("c1", 1),
      makeTrack("u2"),
      makeTrack("c2", 2),
    ])!;
    expect(album).not.toBeNull();
    expect(album.groups.map(([disc]) => disc)).toEqual([null, 1, 2]);
    expect(album.groups[0][1].map((track) => track.id)).toEqual(["u1", "u2"]);
    expect(album.groups[1][1].map((track) => track.id)).toEqual(["c1"]);
  });

  it("碟号按升序排列，组内保持原序", () => {
    const album = buildAlbumDiscs([
      makeTrack("d2a", 2),
      makeTrack("d1a", 1),
      makeTrack("d2b", 2),
      makeTrack("d1b", 1),
    ])!;
    expect(album.groups.map(([disc]) => disc)).toEqual([1, 2]);
    expect(album.groups[0][1].map((track) => track.id)).toEqual(["d1a", "d1b"]);
    expect(album.groups[1][1].map((track) => track.id)).toEqual(["d2a", "d2b"]);
  });

  it("无效碟号（0、小数）按未知碟号处理", () => {
    const album = buildAlbumDiscs([
      makeTrack("bad0", 0),
      makeTrack("bad1", 1.5),
      makeTrack("c1", 1),
      makeTrack("c2", 2),
    ])!;
    expect(album!.groups.map(([disc]) => disc)).toEqual([null, 1, 2]);
  });

  it("碟内曲序基于完整专辑从 1 开始", () => {
    const album = buildAlbumDiscs([makeTrack("d1a", 1), makeTrack("d1b", 1), makeTrack("d2a", 2)])!;
    expect(album!.trackNumbers.get("d1a")).toBe(1);
    expect(album!.trackNumbers.get("d1b")).toBe(2);
    expect(album!.trackNumbers.get("d2a")).toBe(1);
  });
});

describe("buildDiscLayout", () => {
  const tracks = [
    makeTrack("u1"),
    makeTrack("d1a", 1),
    makeTrack("d2a", 2),
    makeTrack("d1b", 1),
    makeTrack("d2b", 2),
  ];
  const album = buildAlbumDiscs(tracks)!;

  it("排序激活时不分组", () => {
    expect(buildDiscLayout(album, tracks, true)).toBeNull();
  });

  it("布局按碟号重排并在每碟首曲索引挂标题", () => {
    const layout = buildDiscLayout(album, tracks, false)!;
    expect(layout.items.map((track) => track.id)).toEqual(["u1", "d1a", "d1b", "d2a", "d2b"]);
    expect(layout.headers.get(0)).toEqual({ disc: null, count: 1 });
    expect(layout.headers.get(1)).toEqual({ disc: 1, count: 2 });
    expect(layout.headers.get(3)).toEqual({ disc: 2, count: 2 });
    expect(layout.headers.size).toBe(3);
  });

  it("搜索过滤后标题计数仍基于完整专辑", () => {
    const layout = buildDiscLayout(album, [makeTrack("d1b", 1), makeTrack("d2b", 2)], false)!;
    expect(layout!.items.map((track) => track.id)).toEqual(["d1b", "d2b"]);
    expect(layout!.headers.get(0)).toEqual({ disc: 1, count: 2 });
    expect(layout!.headers.get(1)).toEqual({ disc: 2, count: 2 });
  });
});

describe("discItemHeights", () => {
  it("与 items 等长且仅首曲行附加标题行高度", () => {
    const album = buildAlbumDiscs([makeTrack("a", 1), makeTrack("b", 1), makeTrack("c", 2)])!;
    const layout = buildDiscLayout(
      album,
      album.groups.flatMap(([, list]) => list),
      false,
    )!;
    const heights = discItemHeights(layout, 88, 36);
    expect(heights).toEqual([124, 88, 124]);
    expect(heights.every((height) => Number.isFinite(height))).toBe(true);
  });
});
