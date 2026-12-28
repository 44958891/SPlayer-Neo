// @vitest-environment node
import Database from "better-sqlite3";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("better-sqlite3", () => ({
  default: class {
    connection: DatabaseSync;
    /** 使用内置 SQLite 隔离 Electron 原生模块 ABI
     * @param file - 测试数据库路径
     */
    constructor(file: string) {
      this.connection = new DatabaseSync(file);
    }
    /** 执行测试建表语句
     * @param sql - SQL 文本
     */
    exec(sql: string) {
      this.connection.exec(sql);
    }
    /** 准备查询
     * @param sql - SQL 文本
     * @returns SQLite 语句
     */
    prepare(sql: string) {
      return this.connection.prepare(sql);
    }
    /** 读取或设置 schema 版本
     * @param sql - PRAGMA 表达式
     * @param options - 标量读取选项
     * @returns 标量或行集
     */
    pragma(sql: string, options?: { simple?: boolean }) {
      const stmt = this.connection.prepare(`PRAGMA ${sql}`);
      if (options?.simple) return Object.values(stmt.get()!)[0];
      return stmt.all();
    }
    /** 在测试事务中执行迁移
     * @param callback - 迁移操作
     * @returns 事务执行器
     */
    transaction(callback: () => void) {
      return () => {
        this.connection.exec("BEGIN");
        try {
          callback();
          this.connection.exec("COMMIT");
        } catch (error) {
          this.connection.exec("ROLLBACK");
          throw error;
        }
      };
    }
    /** 关闭测试数据库 */
    close() {
      this.connection.close();
    }
  },
}));
import { migrate } from "./migration";
import { MV_FAVORITES_INDEX_SQL, SCHEMA_SQL } from "./schema";

/** v6 形态的 download_tasks（无 quality_selection 列） */
const V6_TABLE = `
  CREATE TABLE download_tasks (
    task_id TEXT PRIMARY KEY, track_json TEXT NOT NULL, quality_level TEXT NOT NULL,
    status TEXT NOT NULL, received INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0,
    file_path TEXT, error_code TEXT, tag_warning INTEGER NOT NULL DEFAULT 0,
    probed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, finished_at INTEGER
  );
  CREATE TABLE song_cache (
    cache_key TEXT PRIMARY KEY, source TEXT NOT NULL, filename TEXT NOT NULL,
    size INTEGER NOT NULL, mime TEXT, cached_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL
  );
  CREATE TABLE lyric_match_cache (
    fingerprint TEXT NOT NULL, platform TEXT NOT NULL, matched_at INTEGER NOT NULL,
    PRIMARY KEY (fingerprint, platform)
  );
`;

describe("数据库迁移 v6 → v9", () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(V6_TABLE);
    db.pragma("user_version = 6");
  });

  afterEach(() => db.close());

  it("补 download_tasks.quality_selection 列并推进版本号", () => {
    migrate(db);
    const cols = (db.prepare("PRAGMA table_info(download_tasks)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(cols).toContain("quality_selection");
    expect(db.pragma("user_version", { simple: true })).toBe(16);
  });

  it("迁移可重复执行（幂等）", () => {
    migrate(db);
    expect(() => migrate(db)).not.toThrow();
    expect(db.pragma("user_version", { simple: true })).toBe(16);
  });

  it("v8 迁移补齐升级参数三列且旧数据保留", () => {
    db.exec(
      "INSERT INTO download_tasks (task_id, track_json, quality_level, status, received, total, created_at) VALUES ('old', '{}', 'hq', 'failed', 0, 0, 1)",
    );
    migrate(db);
    const cols = (db.prepare("PRAGMA table_info(download_tasks)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(cols).toEqual(
      expect.arrayContaining(["target_dir", "replace_source_path", "min_level"]),
    );
    const row = db
      .prepare(
        "SELECT target_dir, replace_source_path, min_level FROM download_tasks WHERE task_id = 'old'",
      )
      .get() as {
      target_dir: string | null;
      replace_source_path: string | null;
      min_level: string | null;
    };
    expect(row).toEqual({ target_dir: null, replace_source_path: null, min_level: null });
  });
});

describe("数据库迁移 v7 → v9", () => {
  /** v7 形态的最小表集：download_tasks 已含 quality_selection，无升级参数三列 */
  const V7_TABLE = `
    CREATE TABLE download_tasks (
      task_id TEXT PRIMARY KEY, track_json TEXT NOT NULL, quality_level TEXT NOT NULL,
      quality_selection TEXT, status TEXT NOT NULL, received INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL DEFAULT 0, file_path TEXT, error_code TEXT,
      tag_warning INTEGER NOT NULL DEFAULT 0, probed INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE TABLE lyric_match_cache (
      fingerprint TEXT NOT NULL, platform TEXT NOT NULL, matched_at INTEGER NOT NULL,
      PRIMARY KEY (fingerprint, platform)
    );
  `;

  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(V7_TABLE);
    db.pragma("user_version = 7");
  });

  afterEach(() => db.close());

  it("补升级参数三列直升 v9，v7 已有数据原样保留", () => {
    db.exec(
      "INSERT INTO download_tasks (task_id, track_json, quality_level, quality_selection, status, received, total, created_at) VALUES ('t7', '{}', 'jymaster', 'kugou:kugou-master', 'failed', 0, 0, 1)",
    );
    migrate(db);
    const cols = (db.prepare("PRAGMA table_info(download_tasks)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(cols).toEqual(
      expect.arrayContaining(["target_dir", "replace_source_path", "min_level"]),
    );
    expect(db.pragma("user_version", { simple: true })).toBe(16);
    const row = db
      .prepare("SELECT quality_selection, target_dir FROM download_tasks WHERE task_id = 't7'")
      .get() as { quality_selection: string; target_dir: string | null };
    expect(row.quality_selection).toBe("kugou:kugou-master");
    expect(row.target_dir).toBeNull();
  });
});

describe("数据库迁移 v8 → v9", () => {
  /** v8 形态的最小表集：含升级参数三列，另带旧歌单数据验证保表 */
  const V8_TABLE = `
    CREATE TABLE download_tasks (
      task_id TEXT PRIMARY KEY, track_json TEXT NOT NULL, quality_level TEXT NOT NULL,
      quality_selection TEXT, target_dir TEXT, replace_source_path TEXT, min_level TEXT,
      status TEXT NOT NULL, received INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0,
      file_path TEXT, error_code TEXT, tag_warning INTEGER NOT NULL DEFAULT 0,
      probed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, finished_at INTEGER
    );
    CREATE TABLE lyric_match_cache (
      fingerprint TEXT NOT NULL, platform TEXT NOT NULL, extra TEXT,
      matched_at INTEGER NOT NULL, PRIMARY KEY (fingerprint, platform)
    );
    CREATE TABLE playlists (
      id TEXT PRIMARY KEY, type TEXT NOT NULL, title TEXT NOT NULL, description TEXT,
      cover TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    );
  `;

  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(V8_TABLE);
    db.pragma("user_version = 8");
    db.exec(
      "INSERT INTO playlists (id, type, title, description, cover, created_at, updated_at) VALUES ('pl_old', 'local', '旧歌单', NULL, NULL, 1, 1)",
    );
    db.exec(
      "INSERT INTO download_tasks (task_id, track_json, quality_level, quality_selection, status, received, total, created_at) VALUES ('t8', '{}', 'hq', NULL, 'done', 1, 1, 1)",
    );
  });

  afterEach(() => db.close());

  it("新建 playlist_favorites 表和索引并直升 v9，旧表旧数据原样保留", () => {
    migrate(db);
    expect(db.pragma("user_version", { simple: true })).toBe(16);
    const tableRow = db
      .prepare(
        "SELECT type FROM sqlite_master WHERE type = 'table' AND name = 'playlist_favorites'",
      )
      .get() as { type: string } | undefined;
    const indexRow = db
      .prepare(
        "SELECT type FROM sqlite_master WHERE type = 'index' AND name = 'idx_playlist_favorites_created'",
      )
      .get() as { type: string } | undefined;
    expect(tableRow?.type).toBe("table");
    expect(indexRow?.type).toBe("index");
    const oldPlaylist = db.prepare("SELECT id, title FROM playlists WHERE id = 'pl_old'").get() as
      { id: string; title: string } | undefined;
    expect(oldPlaylist).toEqual({ id: "pl_old", title: "旧歌单" });
    const oldTask = db
      .prepare("SELECT quality_selection, min_level FROM download_tasks WHERE task_id = 't8'")
      .get() as { quality_selection: string | null; min_level: string | null };
    expect(oldTask).toEqual({ quality_selection: null, min_level: null });
    // 新表可按复合键正常写入
    db.exec(
      "INSERT INTO playlist_favorites (source, origin_id, title, cover, created_at) VALUES ('netease', '1', '新收藏', NULL, 1)",
    );
    const row = db
      .prepare("SELECT source, origin_id FROM playlist_favorites WHERE source = 'netease'")
      .get() as { source: string; origin_id: string };
    expect(row).toEqual({ source: "netease", origin_id: "1" });
  });

  it("迁移可重复执行（幂等）", () => {
    migrate(db);
    expect(() => migrate(db)).not.toThrow();
    expect(db.pragma("user_version", { simple: true })).toBe(16);
  });
});

describe("数据库迁移 v10 → v12", () => {
  /** v10 形态的最小表集：迁移收尾还会补 lyric_match_cache.extra，表必须存在 */
  const V10_TABLE = `
    CREATE TABLE lyric_match_cache (
      fingerprint TEXT NOT NULL, platform TEXT NOT NULL, extra TEXT,
      matched_at INTEGER NOT NULL, PRIMARY KEY (fingerprint, platform)
    );
  `;

  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(V10_TABLE);
    db.pragma("user_version = 10");
  });

  afterEach(() => db.close());

  it("新建 mv_favorites 表并直升 v12，最终落 (source, vid) 复合主键形态", () => {
    migrate(db);
    expect(db.pragma("user_version", { simple: true })).toBe(16);
    const tableRow = db
      .prepare("SELECT type FROM sqlite_master WHERE type = 'table' AND name = 'mv_favorites'")
      .get() as { type: string } | undefined;
    const indexRow = db
      .prepare(
        "SELECT type FROM sqlite_master WHERE type = 'index' AND name = 'idx_mv_favorites_created'",
      )
      .get() as { type: string } | undefined;
    expect(tableRow?.type).toBe("table");
    expect(indexRow?.type).toBe("index");
    const cols = (db.prepare("PRAGMA table_info(mv_favorites)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(cols).toContain("source");
    // 复合主键形态写入：同 vid 不同平台可并存，收藏时间可查
    db.exec(
      "INSERT INTO mv_favorites (source, vid, title, artists, cover, description, duration_ms, publish_time, play_count, created_at) VALUES ('qqmusic', 'v1', 'MV', '[]', NULL, NULL, NULL, NULL, NULL, 1), ('netease', 'v1', 'MV2', '[]', NULL, NULL, NULL, NULL, NULL, 2)",
    );
    const rows = db
      .prepare("SELECT source, vid, created_at FROM mv_favorites WHERE vid = 'v1' ORDER BY source")
      .all() as { source: string; vid: string; created_at: number }[];
    expect(rows).toEqual([
      { source: "netease", vid: "v1", created_at: 2 },
      { source: "qqmusic", vid: "v1", created_at: 1 },
    ]);
  });

  it("迁移可重复执行（幂等）", () => {
    migrate(db);
    expect(() => migrate(db)).not.toThrow();
    expect(db.pragma("user_version", { simple: true })).toBe(16);
  });
});

describe("数据库迁移 v11 → v12", () => {
  /** v11 形态的最小表集：mv_favorites 仍是 vid 单列主键，迁移收尾依赖 lyric_match_cache 存在 */
  const V11_TABLE = `
    CREATE TABLE lyric_match_cache (
      fingerprint TEXT NOT NULL, platform TEXT NOT NULL, extra TEXT,
      matched_at INTEGER NOT NULL, PRIMARY KEY (fingerprint, platform)
    );
    CREATE TABLE mv_favorites (
      vid TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      artists TEXT NOT NULL DEFAULT '[]',
      cover TEXT,
      description TEXT,
      duration_ms INTEGER,
      publish_time INTEGER,
      play_count INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX idx_mv_favorites_created ON mv_favorites(created_at DESC, vid);
  `;

  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(V11_TABLE);
    db.pragma("user_version = 11");
  });

  afterEach(() => db.close());

  it("旧 v11 收藏全量迁回 (source, vid) 复合主键，metadata 与 created_at 原样保留", () => {
    db.exec(
      `INSERT INTO mv_favorites (vid, title, artists, cover, description, duration_ms, publish_time, play_count, created_at) VALUES
        ('v1', '第一个 MV', '[{"name":"歌手A"}]', 'https://a.com/c.jpg', '简介', 210000, 1700000000000, 12345, 1111),
        ('v2', '第二个 MV', '[]', NULL, NULL, NULL, NULL, NULL, 2222)`,
    );
    migrate(db);
    expect(db.pragma("user_version", { simple: true })).toBe(16);
    const rows = db
      .prepare(
        "SELECT source, vid, title, artists, cover, description, duration_ms, publish_time, play_count, created_at FROM mv_favorites ORDER BY vid",
      )
      .all() as Array<Record<string, unknown>>;
    expect(rows).toEqual([
      {
        source: "qqmusic",
        vid: "v1",
        title: "第一个 MV",
        artists: '[{"name":"歌手A"}]',
        cover: "https://a.com/c.jpg",
        description: "简介",
        duration_ms: 210000,
        publish_time: 1700000000000,
        play_count: 12345,
        created_at: 1111,
      },
      {
        source: "qqmusic",
        vid: "v2",
        title: "第二个 MV",
        artists: "[]",
        cover: null,
        description: null,
        duration_ms: null,
        publish_time: null,
        play_count: null,
        created_at: 2222,
      },
    ]);
  });

  it("迁移后同 ID 不同平台并存，独立删除与重复收藏仅影响对应平台", () => {
    db.exec(
      "INSERT INTO mv_favorites (vid, title, artists, created_at) VALUES ('v1', '旧 QQ 收藏', '[]', 1000)",
    );
    migrate(db);
    // 同 vid 追加其他平台不再冲突
    db.exec(
      "INSERT INTO mv_favorites (source, vid, title, artists, created_at) VALUES ('netease', 'v1', '网易云同 ID', '[]', 2000)",
    );
    expect((db.prepare("SELECT COUNT(*) AS n FROM mv_favorites").get() as { n: number }).n).toBe(2);
    // 重复收藏只刷新 qqmusic 行的元数据，created_at 保持首次
    db.exec(
      "INSERT INTO mv_favorites (source, vid, title, artists, created_at) VALUES ('qqmusic', 'v1', '改名后', '[]', 9999) ON CONFLICT(source, vid) DO UPDATE SET title = excluded.title",
    );
    const qq = db
      .prepare("SELECT title, created_at FROM mv_favorites WHERE source = 'qqmusic' AND vid = 'v1'")
      .get() as { title: string; created_at: number };
    expect(qq).toEqual({ title: "改名后", created_at: 1000 });
    // 独立删除只移除 netease 行
    db.exec("DELETE FROM mv_favorites WHERE source = 'netease' AND vid = 'v1'");
    const rest = db.prepare("SELECT source, vid FROM mv_favorites").all();
    expect(rest).toEqual([{ source: "qqmusic", vid: "v1" }]);
  });

  it("迁移后旧索引被复合键索引替换且指向新表", () => {
    migrate(db);
    const indexSql = (
      db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_mv_favorites_created'",
        )
        .get() as { sql: string } | undefined
    )?.sql;
    expect(indexSql).toContain("source");
    expect(indexSql).not.toContain("mv_favorites_v11");
    // 旧形态临时表已清理
    const leftover = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mv_favorites_v11'")
      .get();
    expect(leftover).toBeUndefined();
  });

  it("迁移可重复执行（幂等）", () => {
    db.exec(
      "INSERT INTO mv_favorites (vid, title, artists, created_at) VALUES ('v1', 'MV', '[]', 1)",
    );
    migrate(db);
    expect(() => migrate(db)).not.toThrow();
    expect(db.pragma("user_version", { simple: true })).toBe(16);
    expect((db.prepare("SELECT COUNT(*) AS n FROM mv_favorites").get() as { n: number }).n).toBe(1);
  });
});

describe("初始化 sequence（index.ts 建表块 + migrate + 兜底索引）", () => {
  /**
   * 复刻 index.ts 的真实初始化顺序：SCHEMA_SQL（migrate 前）→ migrate → 兜底复合索引
   * @param database - 目标连接
   */
  const runInitSequence = (database: Database.Database): void => {
    database.exec(SCHEMA_SQL);
    migrate(database);
    database.exec(MV_FAVORITES_INDEX_SQL);
  };

  /** 读取 idx_mv_favorites_created 的定义文本 */
  const mvIndexSql = (database: Database.Database): string | undefined =>
    (
      database
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_mv_favorites_created'",
        )
        .get() as { sql: string } | undefined
    )?.sql;

  it("旧 v11 缺索引：建表块不因 source 缺列先炸，迁移与兜底索引正常落位", () => {
    const d = new Database(":memory:");
    try {
      d.exec(`
        CREATE TABLE lyric_match_cache (
          fingerprint TEXT NOT NULL, platform TEXT NOT NULL, extra TEXT,
          matched_at INTEGER NOT NULL, PRIMARY KEY (fingerprint, platform)
        );
        CREATE TABLE mv_favorites (
          vid TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          artists TEXT NOT NULL DEFAULT '[]',
          cover TEXT,
          description TEXT,
          duration_ms INTEGER,
          publish_time INTEGER,
          play_count INTEGER,
          created_at INTEGER NOT NULL
        );
      `);
      d.pragma("user_version = 11");
      d.exec(
        "INSERT INTO mv_favorites (vid, title, artists, created_at) VALUES ('v1', '旧 QQ 收藏', '[]', 1234)",
      );
      // 回归点：修复前 SCHEMA_SQL 里的复合索引在 migrate 前执行会因无 source 列抛错
      expect(() => runInitSequence(d)).not.toThrow();
      expect(d.pragma("user_version", { simple: true })).toBe(16);
      const row = d
        .prepare("SELECT source, vid, title, created_at FROM mv_favorites WHERE vid = 'v1'")
        .get() as { source: string; vid: string; title: string; created_at: number };
      expect(row).toEqual({ source: "qqmusic", vid: "v1", title: "旧 QQ 收藏", created_at: 1234 });
      const indexSql = mvIndexSql(d);
      expect(indexSql).toContain("source");
      expect(indexSql).not.toContain("idx_mv_favorites_v11");
    } finally {
      d.close();
    }
  });

  it("fresh 空库：复合形态直落 v12，复合索引兜底补建且无旧形态索引残留", () => {
    const d = new Database(":memory:");
    try {
      runInitSequence(d);
      expect(d.pragma("user_version", { simple: true })).toBe(16);
      const cols = (d.prepare("PRAGMA table_info(mv_favorites)").all() as { name: string }[]).map(
        (c) => c.name,
      );
      expect(cols).toEqual(
        expect.arrayContaining(["source", "vid", "title", "artists", "created_at"]),
      );
      const indexSql = mvIndexSql(d);
      expect(indexSql).toContain("source");
      // 复合索引仅一条（排除主键自带 autoindex），无旧形态 (created_at DESC, vid) 定义残留
      const allMvIndexes = d
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'mv_favorites' AND name NOT LIKE 'sqlite_%'",
        )
        .all() as { name: string }[];
      expect(allMvIndexes.map((i) => i.name)).toEqual(["idx_mv_favorites_created"]);
    } finally {
      d.close();
    }
  });
});

describe("数据库迁移 v12 → v13", () => {
  /** v12 形态的最小表集：mv_favorites 已是复合主键，无 artist_avatars */
  const V12_TABLE = `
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
    CREATE TABLE lyric_match_cache (
      fingerprint TEXT NOT NULL,
      platform TEXT NOT NULL,
      platform_id TEXT NOT NULL,
      matched_at INTEGER NOT NULL,
      PRIMARY KEY (fingerprint, platform)
    );
  `;

  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(V12_TABLE);
    db.pragma("user_version = 12");
    db.exec(
      "INSERT INTO mv_favorites (source, vid, title, created_at) VALUES ('qqmusic', 'v1', '旧收藏', 1234)",
    );
  });

  afterEach(() => db.close());

  it("建 artist_avatars 表与索引并推进到 v13，旧表数据原样保留", () => {
    migrate(db);
    expect(db.pragma("user_version", { simple: true })).toBe(16);
    const cols = (db.prepare("PRAGMA table_info(artist_avatars)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(cols).toEqual(
      expect.arrayContaining([
        "key",
        "name",
        "platform",
        "platform_id",
        "filename",
        "source",
        "manual_lock",
        "revision",
        "fetched_at",
        "attempted_at",
        "next_attempt_at",
        "miss_reason",
      ]),
    );
    const row = db
      .prepare("SELECT source, vid, title, created_at FROM mv_favorites WHERE vid = 'v1'")
      .get() as { source: string; vid: string; title: string; created_at: number };
    expect(row).toEqual({ source: "qqmusic", vid: "v1", title: "旧收藏", created_at: 1234 });
  });

  it("迁移幂等可重复执行", () => {
    migrate(db);
    expect(() => migrate(db)).not.toThrow();
    expect(db.pragma("user_version", { simple: true })).toBe(16);
  });
});

describe("数据库迁移 v13 → v14", () => {
  /** v13 形态的最小表集：tracks 无 disc/genre 列，artist_avatars 与 play_history 已存在 */
  const V13_TABLE = `
    CREATE TABLE tracks (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      cue_path TEXT,
      cue_audio_path TEXT,
      cue_start_ms INTEGER,
      cue_end_ms INTEGER,
      title TEXT NOT NULL,
      track INTEGER,
      artists TEXT NOT NULL DEFAULT '[]',
      album TEXT,
      duration INTEGER NOT NULL,
      cover TEXT,
      codec TEXT,
      sample_rate INTEGER,
      bit_rate INTEGER,
      channels INTEGER,
      bits_per_sample INTEGER,
      file_size INTEGER NOT NULL,
      file_mtime INTEGER,
      file_ctime INTEGER,
      scanned_at INTEGER NOT NULL
    );
    CREATE TABLE artist_avatars (
      key TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      platform TEXT,
      platform_id TEXT,
      filename TEXT,
      source TEXT NOT NULL DEFAULT 'auto',
      manual_lock INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 1,
      fetched_at INTEGER,
      attempted_at INTEGER,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      miss_reason TEXT
    );
    CREATE TABLE play_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      track_id TEXT NOT NULL,
      source TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      listened_ms INTEGER NOT NULL,
      track_json TEXT
    );
    CREATE TABLE lyric_match_cache (
      fingerprint TEXT NOT NULL,
      platform TEXT NOT NULL,
      platform_id TEXT NOT NULL,
      matched_at INTEGER NOT NULL,
      extra TEXT,
      PRIMARY KEY (fingerprint, platform)
    );
  `;

  let db: Database.Database;

  beforeEach(() => {
    db = new Database(":memory:");
    db.exec(V13_TABLE);
    db.pragma("user_version = 13");
    db.exec(`
      INSERT INTO tracks (id, path, title, artists, album, duration, file_size, scanned_at)
      VALUES ('t1', 'D:/music/a.flac', '旧曲目', '[{"name":"歌手"}]', '{"name":"专辑"}', 200000, 1024, 1)
    `);
    db.exec(`
      INSERT INTO artist_avatars (key, name, source, manual_lock, revision, next_attempt_at)
      VALUES ('歌手', '歌手', 'auto', 0, 1, 0)
    `);
    db.exec(`
      INSERT INTO play_history (track_id, source, started_at, listened_ms, track_json)
      VALUES ('t1', 'local', 1700000000000, 180000, '{"id":"t1"}')
    `);
  });

  afterEach(() => db.close());

  it("tracks 补 disc/genre 列并推进到 v14，既有曲目数据原样保留", () => {
    migrate(db);
    expect(db.pragma("user_version", { simple: true })).toBe(16);
    const cols = (db.prepare("PRAGMA table_info(tracks)").all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(cols).toEqual(expect.arrayContaining(["disc", "genre"]));
    const row = db
      .prepare("SELECT id, title, album, duration FROM tracks WHERE id = 't1'")
      .get() as {
      id: string;
      title: string;
      album: string;
      duration: number;
    };
    expect(row).toEqual({
      id: "t1",
      title: "旧曲目",
      album: '{"name":"专辑"}',
      duration: 200000,
    });
  });

  it("schema13 头像与播放历史全量保留", () => {
    migrate(db);
    const avatar = db
      .prepare("SELECT key, name, source, manual_lock, revision FROM artist_avatars")
      .get() as {
      key: string;
      name: string;
      source: string;
      manual_lock: number;
      revision: number;
    };
    expect(avatar).toEqual({
      key: "歌手",
      name: "歌手",
      source: "auto",
      manual_lock: 0,
      revision: 1,
    });
    const history = db
      .prepare("SELECT track_id, source, started_at, listened_ms FROM play_history")
      .get() as { track_id: string; source: string; started_at: number; listened_ms: number };
    expect(history).toEqual({
      track_id: "t1",
      source: "local",
      started_at: 1700000000000,
      listened_ms: 180000,
    });
  });

  it("迁移幂等可重复执行", () => {
    migrate(db);
    expect(() => migrate(db)).not.toThrow();
    expect(db.pragma("user_version", { simple: true })).toBe(16);
  });
});
