// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MvInfo } from "@shared/types/mv";

const state = vi.hoisted(() => ({ db: null as DatabaseSync | null }));
vi.mock("./index", () => ({ getDb: () => state.db }));
import { addMvFavorite, listMvFavorites, removeMvFavorite } from "./mvFavorites";

/** v12 形态：mv_favorites 以 (source, vid) 复合主键落库 */
const MV_FAVORITES_TABLE = `
  CREATE TABLE mv_favorites (
    source TEXT NOT NULL,
    vid TEXT NOT NULL,
    title TEXT NOT NULL,
    artists TEXT NOT NULL DEFAULT '[]',
    cover TEXT,
    description TEXT,
    duration_ms INTEGER,
    publish_time INTEGER,
    play_count INTEGER,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (source, vid)
  );
`;

/** 构造收藏输入 */
const makeInfo = (overrides?: Partial<MvInfo>): MvInfo => ({
  source: "qqmusic",
  vid: "v001",
  title: "测试 MV",
  artists: [{ id: "a1", name: "歌手A" }],
  ...overrides,
});

describe("MV 收藏", () => {
  beforeEach(() => {
    state.db = new DatabaseSync(":memory:");
    state.db.exec(MV_FAVORITES_TABLE);
  });
  afterEach(() => state.db?.close());

  it("收藏保留传入 source 且带收藏时间，按时间倒序列出", () => {
    addMvFavorite(makeInfo({ source: "kugou", vid: "v1" }));
    addMvFavorite(makeInfo({ vid: "v2" }));
    state.db!.exec(
      "UPDATE mv_favorites SET created_at = CASE WHEN vid = 'v1' THEN 2000 ELSE 1000 END",
    );
    const list = listMvFavorites();
    expect(list.map((item) => item.vid)).toEqual(["v1", "v2"]);
    expect(list[0]).toMatchObject({ source: "kugou", vid: "v1", createdAt: 2000 });
    expect(list[1]).toMatchObject({ source: "qqmusic", vid: "v2", createdAt: 1000 });
  });

  it("同 vid 不同平台并存，互不覆盖", () => {
    addMvFavorite(makeInfo({ vid: "v1", title: "QQ音乐版" }));
    addMvFavorite(makeInfo({ source: "netease", vid: "v1", title: "网易云版" }));
    addMvFavorite(makeInfo({ source: "kuwo", vid: "v1", title: "酷我版" }));
    const list = listMvFavorites();
    expect(list).toHaveLength(3);
    expect(new Set(list.map((item) => item.source))).toEqual(
      new Set(["qqmusic", "netease", "kuwo"]),
    );
    expect(list.every((item) => item.vid === "v1")).toBe(true);
  });

  it("重复收藏同平台保留首次 createdAt 并刷新元数据，不影响其他平台", () => {
    addMvFavorite(makeInfo({ source: "qqmusic", vid: "v1", cover: "https://a.com/old.jpg" }));
    state.db!.exec("UPDATE mv_favorites SET created_at = 1000 WHERE source = 'qqmusic'");
    addMvFavorite(makeInfo({ source: "netease", vid: "v1", title: "网易云版" }));
    state.db!.exec("UPDATE mv_favorites SET created_at = 2000 WHERE source = 'netease'");
    const updated = addMvFavorite(
      makeInfo({
        source: "qqmusic",
        vid: "v1",
        title: "改名后的 MV",
        artists: [{ name: "歌手B" }],
        cover: "https://a.com/new.jpg",
        durationMs: 210000,
      }),
    );
    expect(updated).toEqual({
      source: "qqmusic",
      vid: "v1",
      title: "改名后的 MV",
      artists: [{ name: "歌手B" }],
      cover: "https://a.com/new.jpg",
      description: undefined,
      durationMs: 210000,
      publishTime: undefined,
      playCount: undefined,
      createdAt: 1000,
    });
    const netease = listMvFavorites().find((item) => item.source === "netease");
    expect(netease).toMatchObject({ vid: "v1", title: "网易云版", createdAt: 2000 });
  });

  it("取消收藏按 (source, vid) 复合键删除，仅影响对应平台", () => {
    addMvFavorite(makeInfo({ vid: "v1", title: "QQ音乐版" }));
    addMvFavorite(makeInfo({ source: "netease", vid: "v1", title: "网易云版" }));
    addMvFavorite(makeInfo({ vid: "v2" }));
    removeMvFavorite({ source: "qqmusic", vid: "v1" });
    const rest = listMvFavorites();
    expect(rest).toHaveLength(2);
    expect(rest.map((item) => `${item.source}:${item.vid}`).sort()).toEqual([
      "netease:v1",
      "qqmusic:v2",
    ]);
  });

  it("可选字段完整落库回读", () => {
    const saved = addMvFavorite(
      makeInfo({
        source: "migu",
        cover: "https://a.com/cover.jpg",
        description: "这是简介",
        durationMs: 300000,
        publishTime: 1700000000000,
        playCount: 12345,
      }),
    );
    expect(saved).toMatchObject({
      source: "migu",
      cover: "https://a.com/cover.jpg",
      description: "这是简介",
      durationMs: 300000,
      publishTime: 1700000000000,
      playCount: 12345,
    });
  });
});

describe("MV 收藏输入校验", () => {
  beforeEach(() => {
    state.db = new DatabaseSync(":memory:");
    state.db.exec(MV_FAVORITES_TABLE);
  });
  afterEach(() => state.db?.close());

  /**
   * 断言非法输入被拒绝：抛错、错误信息不携带原始值、不落库
   * @param bad - 非法输入
   * @param secret - 不应出现在错误信息里的原始值片段
   */
  const expectReject = (bad: MvInfo, secret?: string): void => {
    const before = listMvFavorites().length;
    let message = "";
    try {
      addMvFavorite(bad);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).not.toBe("");
    if (secret) expect(message).not.toContain(secret);
    expect(listMvFavorites()).toHaveLength(before);
  };

  it("source 必须是现有 5 平台之一，未知平台与缺失平台拒绝", () => {
    expectReject(makeInfo({ source: "spotify" as never }), "spotify");
    expectReject(makeInfo({ source: undefined as never }));
    expectReject(makeInfo({ source: "" as never }));
    for (const source of ["netease", "qqmusic", "kugou", "kuwo", "migu"] as const) {
      expect(() => addMvFavorite(makeInfo({ source, vid: `v-${source}` }))).not.toThrow();
    }
    expect(listMvFavorites()).toHaveLength(5);
  });

  it("取消收藏时同样校验 source 与 vid", () => {
    addMvFavorite(makeInfo({ vid: "v1" }));
    expect(() => removeMvFavorite({ source: "spotify" as never, vid: "v1" })).toThrow();
    expect(() => removeMvFavorite({ source: "qqmusic", vid: "" })).toThrow();
    expect(listMvFavorites()).toHaveLength(1);
    expect(() => removeMvFavorite({ source: "qqmusic", vid: "v1" })).not.toThrow();
    expect(listMvFavorites()).toHaveLength(0);
  });

  it("空或超长 vid 拒绝，边界长度可用", () => {
    expectReject(makeInfo({ vid: "" }));
    expectReject(makeInfo({ vid: "   " }));
    expectReject(makeInfo({ vid: "x".repeat(129) }), "x".repeat(129));
    expect(() => addMvFavorite(makeInfo({ vid: "x".repeat(128) }))).not.toThrow();
  });

  it("空或超长标题拒绝，边界长度可用", () => {
    expectReject(makeInfo({ title: "" }));
    expectReject(makeInfo({ title: " \t" }));
    expectReject(makeInfo({ title: "名".repeat(201) }), "名".repeat(201));
    expect(() => addMvFavorite(makeInfo({ title: "名".repeat(200) }))).not.toThrow();
  });

  it("封面仅接受 http(s)，空串视为未提供", () => {
    expect(addMvFavorite(makeInfo())).toMatchObject({ cover: undefined });
    expect(addMvFavorite(makeInfo({ vid: "v2", cover: "" }))).toMatchObject({ cover: undefined });
    expectReject(makeInfo({ vid: "v9", cover: "ftp://a.com/x" }), "ftp://a.com/x");
    expectReject(makeInfo({ vid: "v9", cover: "javascript:alert(1)" }), "alert");
    expectReject(makeInfo({ vid: "v9", cover: "notaurl" }), "notaurl");
    expectReject(makeInfo({ vid: "v9", cover: 123 as never }), "123");
  });

  it("歌手列表非数组、含空名或超限拒绝", () => {
    expectReject(makeInfo({ artists: "歌手" as never }), "歌手");
    expectReject(makeInfo({ artists: [{ name: " " }] }));
    expectReject(makeInfo({ artists: [{ name: "名".repeat(101) }] }), "名".repeat(101));
    expectReject(makeInfo({ artists: Array.from({ length: 21 }, (_, i) => ({ name: `s${i}` })) }));
    const saved = addMvFavorite(
      makeInfo({ artists: Array.from({ length: 20 }, (_, i) => ({ name: `s${i}` })) }),
    );
    expect(saved.artists).toHaveLength(20);
  });

  it("超长简介与非法数值字段拒绝", () => {
    expectReject(makeInfo({ description: "字".repeat(2001) }), "字".repeat(2001));
    expectReject(makeInfo({ durationMs: -1 }));
    expectReject(makeInfo({ durationMs: Number.NaN }));
    expectReject(makeInfo({ playCount: "123" as never }), "123");
    expectReject(makeInfo({ publishTime: 1.5 }));
  });
});
