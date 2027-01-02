// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import type { Track } from "@shared/types/player";
import type { PlayEventInput } from "@shared/types/stats";

const state = vi.hoisted(() => ({ db: null as DatabaseSync | null }));
vi.mock("./index", () => ({
  getDb: () => ({
    prepare: (sql: string) => state.db!.prepare(sql),
    exec: (sql: string) => state.db!.exec(sql),
    transaction: (callback: () => void) => () => {
      state.db!.exec("BEGIN");
      try {
        callback();
        state.db!.exec("COMMIT");
      } catch (error) {
        state.db!.exec("ROLLBACK");
        throw error;
      }
    },
  }),
  isDbOpen: () => state.db !== null,
}));
vi.mock("@main/utils/logger", () => ({ libraryLog: { error: vi.fn(), warn: vi.fn() } }));
import { migrate } from "./migration";
import { SCHEMA_SQL } from "./schema";
import { getTopArtists, insertPlayEvent } from "./playStats";

type TopRow = {
  artist: Record<string, unknown>;
  track: Record<string, unknown>;
  playCount: number;
};

/** 旧实现的 json_each 全扫查询，作为等价性参照 */
const REFERENCE_SQL = `SELECT track_json, artist.value AS artist_json, COUNT(*) AS plays
 FROM play_history, json_each(play_history.track_json, '$.artists') artist
 WHERE play_history.source != 'streaming'
   AND TRIM(COALESCE(json_extract(artist.value, '$.name'), '')) != ''
 GROUP BY play_history.source,
          COALESCE(json_extract(artist.value, '$.id'), LOWER(json_extract(artist.value, '$.name')))
 ORDER BY plays DESC, MAX(started_at) DESC
 LIMIT ?`;

/** 参照查询结果，解析为 getTopArtists 的返回形态 */
const referenceTop = (limit: number): TopRow[] =>
  (
    state.db!.prepare(REFERENCE_SQL).all(limit) as {
      plays: number;
      track_json: string;
      artist_json: string;
    }[]
  ).map((row) => ({
    artist: JSON.parse(row.artist_json),
    track: JSON.parse(row.track_json),
    playCount: row.plays,
  }));

/** 构造最小 Track 快照
 * @param id - 曲目 id
 * @param source - 来源
 * @param artists - 歌手数组
 */
const trackOf = (id: string, source: string, artists: unknown[]): Track =>
  ({ id, source, artists, title: id }) as unknown as Track;

/** 按行直插 play_history（模拟历史数据或批量导入） */
const insertRow = (trackId: string, source: string, startedAt: number, track: Track): void => {
  state
    .db!.prepare(
      "INSERT INTO play_history (track_id, source, started_at, listened_ms, track_json) VALUES (?, ?, ?, ?, ?)",
    )
    .run(trackId, source, startedAt, 1000, JSON.stringify(track));
};

/** 通过正式写入路径记一次播放 */
const play = (trackId: string, source: string, startedAt: number, artists: unknown[]): void => {
  insertPlayEvent({
    track: trackOf(trackId, source, artists),
    startedAt,
    listenedMs: 1000,
  } as PlayEventInput);
};

/** 独立干净库 + migrate 所需的连接包装（避开 beforeEach 的 SCHEMA_SQL 形态） */
const freshDb = (ddl: string, version: number): void => {
  state.db?.close();
  state.db = new DatabaseSync(":memory:");
  state.db!.exec(ddl);
  state.db!.exec(`PRAGMA user_version = ${version}`);
};

/** migrate 使用的连接包装（pragma 标量读取） */
const migrateHandle = (): Database.Database =>
  ({
    prepare: (sql: string) => state.db!.prepare(sql),
    exec: (sql: string) => state.db!.exec(sql),
    pragma: (sql: string, options?: { simple?: boolean }) => {
      const row = state.db!.prepare(`PRAGMA ${sql}`).get();
      return options?.simple ? Object.values(row!)[0] : row;
    },
    transaction: (callback: () => void) => () => {
      state.db!.exec("BEGIN");
      try {
        callback();
        state.db!.exec("COMMIT");
      } catch (error) {
        state.db!.exec("ROLLBACK");
        throw error;
      }
    },
  }) as unknown as Database.Database;

/** v16 旧库最小表集：play_history 已存在，无聚合表 */
const V16_TABLE = `
  CREATE TABLE play_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    track_id TEXT NOT NULL,
    source TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    listened_ms INTEGER NOT NULL,
    track_json TEXT NOT NULL
  );
  CREATE INDEX idx_play_history_started ON play_history(started_at);
  CREATE INDEX idx_play_history_track ON play_history(source, track_id);
  CREATE TABLE lyric_match_cache (
    fingerprint TEXT NOT NULL, platform TEXT NOT NULL, platform_id TEXT NOT NULL,
    matched_at INTEGER NOT NULL, PRIMARY KEY (fingerprint, platform)
  );
`;

beforeEach(() => {
  state.db = new DatabaseSync(":memory:");
  state.db.exec(SCHEMA_SQL);
});

afterEach(() => {
  state.db?.close();
  state.db = null;
});

describe("getTopArtists 聚合读数与旧全扫查询一致", () => {
  it("多来源/去空白名/重复歌手/无 id 歌手/流媒体排除全部同口径", () => {
    insertRow(
      "t1",
      "local",
      100,
      trackOf("t1", "local", [
        { id: "a1", name: "A" },
        { id: "a1", name: "A" },
      ]),
    );
    insertRow("t2", "local", 200, trackOf("t2", "local", [{ name: "b" }]));
    insertRow("t3", "local", 300, trackOf("t3", "local", [{ id: "a3", name: "  " }]));
    insertRow("t4", "netease", 400, trackOf("t4", "netease", [{ id: "a1", name: "A" }]));
    insertRow("t5", "streaming", 500, trackOf("t5", "streaming", [{ id: "a1", name: "A" }]));
    insertRow("t6", "local", 600, trackOf("t6", "local", []));
    insertRow("t7", "qqmusic", 700, trackOf("t7", "qqmusic", [{ id: "a7", name: "Z" }]));
    insertRow("t9", "qqmusic", 750, trackOf("t9", "qqmusic", [{ name: "b" }]));
    insertRow("t8", "local", 800, trackOf("t8", "local", [{ id: "a8", name: "ABC" }]));
    expect(getTopArtists(10)).toEqual(referenceTop(10));
    // 每来源独立分组：local 的 a1（重复出现计 2 次）居首，流媒体不入聚合
    const rows = getTopArtists(10);
    expect(rows[0].playCount).toBe(2);
    expect(rows[0].track["id"]).toBe("t1");
    expect(rows.map((row) => row.track["id"])).not.toContain("t5");
    expect(rows.map((row) => row.track["id"])).toContain("t2");
    // 数值 id 与同字面文本 id 是两个分组（与旧 GROUP BY 的类型区分一致）
    insertRow("t10", "local", 900, trackOf("t10", "local", [{ id: 1, name: "N1" }]));
    insertRow("t11", "local", 910, trackOf("t11", "local", [{ id: "1", name: "N2" }]));
    const keys = getTopArtists(99).map((row) => `${row.track["id"]}`);
    expect(keys).toEqual(referenceTop(99).map((row) => `${row.track["id"]}`));
    // 同字面数值/文本 id 各占一组，按最近播放排前
    expect(keys.slice(1, 3)).toEqual(["t11", "t10"]);
  });

  it("乱序插入（导入历史时间戳）仍与旧查询严格一致", () => {
    const artists = [{ id: "z", name: "Z" }];
    insertRow("o1", "local", 100, trackOf("o1", "local", artists));
    insertRow("o3", "local", 300, trackOf("o3", "local", artists));
    insertRow("o2", "local", 200, trackOf("o2", "local", artists));
    const rows = getTopArtists(10);
    expect(rows).toEqual(referenceTop(10));
    expect(rows[0].playCount).toBe(3);
    // 代表曲目取该组最近一次（started_at 最大）播放的快照
    expect(rows[0].track["id"]).toBe("o3");
  });

  it("limit 语义与排序平局处理同旧查询", () => {
    insertRow("t1", "local", 100, trackOf("t1", "local", [{ id: "a1", name: "A" }]));
    insertRow("t2", "local", 200, trackOf("t2", "local", [{ id: "a1", name: "A" }]));
    insertRow("t3", "local", 400, trackOf("t3", "local", [{ id: "a2", name: "B" }]));
    insertRow("t4", "local", 150, trackOf("t4", "local", [{ id: "a3", name: "C" }]));
    expect(getTopArtists(0)).toEqual([]);
    expect(getTopArtists(1)).toEqual(referenceTop(1));
    expect(getTopArtists(2)).toEqual(referenceTop(2));
    expect(getTopArtists(99)).toEqual(referenceTop(99));
    // 同播放次数按最近播放靠前
    expect(
      getTopArtists(99)
        .map((row) => row.artist["id"])
        .slice(1),
    ).toEqual(["a2", "a3"]);
  });
});

describe("播放写入即时生效，无需重建", () => {
  it("正式路径新增播放后下次读取即反映，聚合保持干净", () => {
    play("t1", "local", 100, [{ id: "a1", name: "A" }]);
    expect(getTopArtists(10).map((row) => row.playCount)).toEqual([1]);
    play("t2", "local", 200, [{ id: "a2", name: "B" }]);
    play("t3", "local", 300, [{ id: "a2", name: "B" }]);
    const rows = getTopArtists(10);
    expect(rows.map((row) => row.artist["id"])).toEqual(["a2", "a1"]);
    expect(rows).toEqual(referenceTop(10));
    expect(
      (
        state.db!.prepare("SELECT artist_stats_dirty FROM play_stats_meta WHERE id = 1").get() as {
          artist_stats_dirty: number;
        }
      ).artist_stats_dirty,
    ).toBe(0);
  });

  it("流媒体播放不进聚合", () => {
    play("s1", "streaming", 100, [{ id: "a1", name: "A" }]);
    expect(getTopArtists(10)).toEqual([]);
  });

  it("同曲目一次播放含重复歌手按出现次数计数", () => {
    play("t1", "local", 100, [
      { id: "a1", name: "A" },
      { id: "a1", name: "A" },
    ]);
    expect(getTopArtists(10)[0].playCount).toBe(2);
    expect(getTopArtists(10)).toEqual(referenceTop(10));
  });
});

describe("历史删除/更新经脏标记触发重建", () => {
  it("删除头部歌手的播放后重建，结果与旧查询一致且只重建一次", () => {
    play("t1", "local", 100, [{ id: "a1", name: "A" }]);
    play("t2", "local", 200, [{ id: "a1", name: "A" }]);
    play("t3", "local", 300, [{ id: "a2", name: "B" }]);
    expect(getTopArtists(10)[0].artist["id"]).toBe("a1");
    state.db!.exec("DELETE FROM play_history WHERE track_id IN ('t1', 't2')");
    expect(
      (
        state.db!.prepare("SELECT artist_stats_dirty FROM play_stats_meta WHERE id = 1").get() as {
          artist_stats_dirty: number;
        }
      ).artist_stats_dirty,
    ).toBe(1);
    const rows = getTopArtists(10);
    expect(rows).toEqual(referenceTop(10));
    expect(rows.map((row) => row.artist["id"])).toEqual(["a2"]);
    expect(
      (
        state.db!.prepare("SELECT artist_stats_dirty FROM play_stats_meta WHERE id = 1").get() as {
          artist_stats_dirty: number;
        }
      ).artist_stats_dirty,
    ).toBe(0);
  });

  it("更新历史行同样失效重建", () => {
    play("t1", "local", 100, [{ id: "a1", name: "A" }]);
    play("t2", "netease", 200, [{ id: "a2", name: "B" }]);
    expect(getTopArtists(10)).toHaveLength(2);
    // 行的 source 改变后，该播放从 local 组移到 netease 组（track_json 快照保持原样）
    state.db!.exec("UPDATE play_history SET source = 'netease' WHERE track_id = 't1'");
    const rows = getTopArtists(10);
    expect(rows).toEqual(referenceTop(10));
    expect(rows.map((row) => row.artist["id"])).toEqual(["a2", "a1"]);
    expect(rows[0].track["source"]).toBe("netease");
  });

  it("全量清空重建后为空", () => {
    play("t1", "local", 100, [{ id: "a1", name: "A" }]);
    state.db!.exec("DELETE FROM play_history");
    expect(getTopArtists(10)).toEqual([]);
    expect(referenceTop(10)).toEqual([]);
  });
});

describe("迁移与升级回填", () => {
  it("v16 旧库 migrate 后聚合与旧查询一致且不重复回填", () => {
    freshDb(V16_TABLE, 16);
    insertRow("t1", "local", 100, trackOf("t1", "local", [{ id: "a1", name: "A" }]));
    insertRow("t2", "local", 200, trackOf("t2", "local", [{ id: "a1", name: "A" }]));
    insertRow("t3", "netease", 300, trackOf("t3", "netease", [{ name: "b" }]));
    migrate(migrateHandle());
    expect(state.db!.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 17 });
    // 回填前已置脏：中途失败也不会留下「空聚合+干净标记」的误判
    expect(getTopArtists(10)).toEqual(referenceTop(10));
    // 幂等：再次 migrate 不改变聚合
    migrate(migrateHandle());
    expect(getTopArtists(10)).toEqual(referenceTop(10));
    expect(getTopArtists(10)[0].playCount).toBe(2);
  });

  it("无 play_history 的旧库不建聚合表", () => {
    freshDb(
      "CREATE TABLE lyric_match_cache (fingerprint TEXT NOT NULL, platform TEXT NOT NULL, platform_id TEXT NOT NULL, matched_at INTEGER NOT NULL, PRIMARY KEY (fingerprint, platform))",
      9,
    );
    expect(() => migrate(migrateHandle())).not.toThrow();
    const table = state
      .db!.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'play_artist_stats'",
      )
      .get();
    expect(table).toBeUndefined();
  });

  it("纯流媒体历史的旧库不回填，读取为空", () => {
    freshDb(V16_TABLE, 16);
    insertRow("s1", "streaming", 100, trackOf("s1", "streaming", [{ id: "a1", name: "A" }]));
    migrate(migrateHandle());
    expect(
      (state.db!.prepare("SELECT COUNT(*) AS n FROM play_artist_stats").get() as { n: number }).n,
    ).toBe(0);
    expect(getTopArtists(10)).toEqual([]);
  });
});

describe("异常与边界", () => {
  it("畸形 track_json 经正式路径写入被拒绝，聚合与历史保持一致", () => {
    play("t1", "local", 100, [{ id: "a1", name: "A" }]);
    // 触发器内 json_each 解析失败会让整条 INSERT 失败，坏行不入库
    expect(() =>
      state
        .db!.prepare(
          "INSERT INTO play_history (track_id, source, started_at, listened_ms, track_json) VALUES ('bad', 'local', 200, 1000, '{bad')",
        )
        .run(),
    ).toThrow();
    const rows = getTopArtists(10);
    expect(rows).toEqual(referenceTop(10));
    expect(rows[0].playCount).toBe(1);
  });

  it("旧库遗留畸形行时 migrate 不中断，读取退化为空数组与旧实现一致", () => {
    freshDb(V16_TABLE, 16);
    state
      .db!.prepare(
        "INSERT INTO play_history (track_id, source, started_at, listened_ms, track_json) VALUES ('bad', 'local', 100, 1000, '{bad')",
      )
      .run();
    expect(() => migrate(migrateHandle())).not.toThrow();
    // 旧查询对畸形行同样抛错（被 getTopArtists 捕获后返回空数组）
    expect(() => referenceTop(10)).toThrow();
    expect(getTopArtists(10)).toEqual([]);
    // 脏标记保留，畸形数据修复后读取可自愈
    expect(
      (
        state.db!.prepare("SELECT artist_stats_dirty FROM play_stats_meta WHERE id = 1").get() as {
          artist_stats_dirty: number;
        }
      ).artist_stats_dirty,
    ).toBe(1);
  });

  it("库未打开时写入与读取安全返回", () => {
    state.db!.close();
    state.db = null;
    expect(() =>
      insertPlayEvent({
        track: trackOf("t", "local", []),
        startedAt: 1,
        listenedMs: 1,
      } as PlayEventInput),
    ).not.toThrow();
    expect(getTopArtists(10)).toEqual([]);
  });
});

describe("规模冒烟：增量维护下 2 万条历史读取不走全扫", () => {
  it("2 万条写入后读取与旧查询一致且读取耗时远低于全扫", () => {
    const insert = state.db!.prepare(
      "INSERT INTO play_history (track_id, source, started_at, listened_ms, track_json) VALUES (?, ?, ?, ?, ?)",
    );
    state.db!.exec("BEGIN");
    for (let i = 0; i < 20000; i += 1) {
      const trackId = `t${i % 3000}`;
      insert.run(
        trackId,
        "local",
        1000 + i,
        1000,
        JSON.stringify({ id: trackId, artists: [{ id: `a${i % 500}`, name: `歌手${i % 500}` }] }),
      );
    }
    state.db!.exec("COMMIT");
    const started = performance.now();
    const rows = getTopArtists(10);
    const elapsedMs = performance.now() - started;
    expect(rows).toEqual(referenceTop(10));
    expect(rows).toHaveLength(10);
    // 聚合表读数走索引，2 万条规模不应出现毫秒级全扫；宽松阈值防 CI 抖动
    expect(elapsedMs).toBeLessThan(50);
  }, 20000);
});
