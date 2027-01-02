import type Database from "better-sqlite3";
import {
  ensurePlayArtistStats,
  hasNonStreamingPlayHistory,
  isPlayArtistStatsEmpty,
  rebuildPlayArtistStats,
} from "./playStatsAggregate";

/** 当前 schema 版本 */
const SCHEMA_VERSION = 17;

type TableInfoRow = { name: string };

/** 判断表是否存在指定列 */
const hasColumn = (d: Database.Database, table: string, column: string): boolean => {
  const rows = d.prepare(`PRAGMA table_info(${table})`).all() as TableInfoRow[];
  return rows.some((r) => r.name === column);
};

/** 判断表是否存在 */
const tableExists = (d: Database.Database, table: string): boolean => {
  const row = d
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name: string } | undefined;
  return row !== undefined;
};

/** 执行数据库迁移 */
export const migrate = (d: Database.Database): void => {
  const version = d.pragma("user_version", { simple: true }) as number;
  let v = version;

  // v1 → v2: 添加 file_mtime / file_ctime 列
  if (v < 2) {
    if (!hasColumn(d, "tracks", "file_mtime")) {
      d.exec("ALTER TABLE tracks ADD COLUMN file_mtime INTEGER");
    }
    if (!hasColumn(d, "tracks", "file_ctime")) {
      d.exec("ALTER TABLE tracks ADD COLUMN file_ctime INTEGER");
    }
    v = 2;
  }

  // v2 → v3: 添加 track 列
  if (v < 3) {
    if (!hasColumn(d, "tracks", "track")) {
      d.exec("ALTER TABLE tracks ADD COLUMN track INTEGER");
    }
    v = 3;
  }

  // v3 → v4: 添加 CUE 分轨列
  if (v < 4) {
    if (!hasColumn(d, "tracks", "cue_path")) {
      d.exec("ALTER TABLE tracks ADD COLUMN cue_path TEXT");
    }
    if (!hasColumn(d, "tracks", "cue_audio_path")) {
      d.exec("ALTER TABLE tracks ADD COLUMN cue_audio_path TEXT");
    }
    if (!hasColumn(d, "tracks", "cue_start_ms")) {
      d.exec("ALTER TABLE tracks ADD COLUMN cue_start_ms INTEGER");
    }
    if (!hasColumn(d, "tracks", "cue_end_ms")) {
      d.exec("ALTER TABLE tracks ADD COLUMN cue_end_ms INTEGER");
    }
    v = 4;
  }

  // v4 → v5: 下载任务记录是否已回填实际音质，避免每次启动重复探测全部历史文件
  if (v < 5) {
    if (!hasColumn(d, "download_tasks", "probed")) {
      d.exec("ALTER TABLE download_tasks ADD COLUMN probed INTEGER NOT NULL DEFAULT 0");
    }
    v = 5;
  }

  // v5 → v6: 歌曲缓存随存解析来源的音质依据；旧记录留空按未知来源处理
  if (v < 6) {
    if (!hasColumn(d, "song_cache", "quality_provenance")) {
      d.exec("ALTER TABLE song_cache ADD COLUMN quality_provenance TEXT");
    }
    v = 6;
  }

  // v6 → v7: 下载任务随存平台具体音质选择，区分同通用等级下的不同品牌档位
  if (v < 7) {
    if (!hasColumn(d, "download_tasks", "quality_selection")) {
      d.exec("ALTER TABLE download_tasks ADD COLUMN quality_selection TEXT");
    }
    v = 7;
  }

  // v7 → v8: 下载任务持久化升级参数（落地目录/待替换原文件/显式物理下限），
  // 重启后失败任务重试仍可继续原位升级；旧行为 NULL 照常兼容
  if (v < 8) {
    if (!hasColumn(d, "download_tasks", "target_dir")) {
      d.exec("ALTER TABLE download_tasks ADD COLUMN target_dir TEXT");
    }
    if (!hasColumn(d, "download_tasks", "replace_source_path")) {
      d.exec("ALTER TABLE download_tasks ADD COLUMN replace_source_path TEXT");
    }
    if (!hasColumn(d, "download_tasks", "min_level")) {
      d.exec("ALTER TABLE download_tasks ADD COLUMN min_level TEXT");
    }
    v = 8;
  }

  // v8 → v9: 新增在线歌单收藏表，收藏以复合键 source + origin_id 引用原平台歌单，不落 Track
  if (v < 9) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS playlist_favorites (
        source TEXT NOT NULL,
        origin_id TEXT NOT NULL,
        title TEXT NOT NULL,
        cover TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (source, origin_id)
      );
      CREATE INDEX IF NOT EXISTS idx_playlist_favorites_created
        ON playlist_favorites(created_at DESC, source, origin_id);
    `);
    v = 9;
  }

  // v9 → v10: 取链调用只保存聚合，累计不随插件更新或卸载删除
  if (v < 10) {
    d.transaction(() => {
      d.exec(`
        CREATE TABLE IF NOT EXISTS plugin_usage_total (
          plugin_id TEXT PRIMARY KEY,
          calls INTEGER NOT NULL DEFAULT 0,
          success INTEGER NOT NULL DEFAULT 0,
          failure INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS plugin_usage_daily (
          plugin_id TEXT NOT NULL,
          day TEXT NOT NULL,
          calls INTEGER NOT NULL DEFAULT 0,
          success INTEGER NOT NULL DEFAULT 0,
          failure INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (plugin_id, day)
        );
        CREATE INDEX IF NOT EXISTS idx_plugin_usage_daily_day ON plugin_usage_daily(day);
      `);
    })();
    v = 10;
  }

  // v10 → v11: MV 本地收藏表，vid 引用 QQ 音乐 MV（来源固定 qqmusic，不落列），仅存展示元数据
  if (v < 11) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS mv_favorites (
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
    // 旧形态表补旧索引；fresh 库已是 (source, vid) 复合形态，不得挂旧定义索引
    if (!hasColumn(d, "mv_favorites", "source")) {
      d.exec(`
        CREATE INDEX IF NOT EXISTS idx_mv_favorites_created
          ON mv_favorites(created_at DESC, vid);
      `);
    }
    v = 11;
  }

  // v11 → v12: MV 收藏主键升级为 (source, vid) 复合键，同 ID 可跨平台并存；
  // v11 及之前来源固定 qqmusic，旧收藏原样带回并保留全部 metadata 与 created_at
  if (v < 12) {
    // 仅旧形态表需要搬运；fresh 库由建表语句直接落复合主键，source 列已存在则跳过
    if (tableExists(d, "mv_favorites") && !hasColumn(d, "mv_favorites", "source")) {
      d.transaction(() => {
        d.exec("ALTER TABLE mv_favorites RENAME TO mv_favorites_v11");
        d.exec(`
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
        `);
        // 全量回填：旧库来源必为 qqmusic，metadata 与 created_at 逐列原样保留
        d.exec(`
          INSERT INTO mv_favorites (source, vid, title, artists, cover, description, duration_ms, publish_time, play_count, created_at)
          SELECT 'qqmusic', vid, title, artists, cover, description, duration_ms, publish_time, play_count, created_at
          FROM mv_favorites_v11;
        `);
        // 旧表连同其上的旧索引一并删除，避免同名索引冲突
        d.exec("DROP TABLE mv_favorites_v11");
        // source 列已就绪后才建索引
        d.exec(`
          CREATE INDEX IF NOT EXISTS idx_mv_favorites_created
            ON mv_favorites(created_at DESC, source, vid);
        `);
      })();
    }
    v = 12;
  }

  // v12 → v13: 歌手头像持久状态表（本地规范化名 → 平台身份 + 落图文件名），
  // 图片本体存独立 artist-avatars 目录不入库；旧库直接补建，无历史数据迁移
  if (v < 13) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS artist_avatars (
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
      CREATE INDEX IF NOT EXISTS idx_artist_avatars_next_attempt
        ON artist_avatars(next_attempt_at);
      CREATE INDEX IF NOT EXISTS idx_artist_avatars_platform
        ON artist_avatars(platform, platform_id);
    `);
    v = 13;
  }

  // v13 → v14: 曲目随存碟号与流派；年份随 album JSON 保存，不另立列
  // tracks 由初始化建表块先行创建，这里兜底 tableExists 防极简 fixture 库缺表
  if (v < 14) {
    if (tableExists(d, "tracks")) {
      if (!hasColumn(d, "tracks", "disc")) {
        d.exec("ALTER TABLE tracks ADD COLUMN disc INTEGER");
      }
      if (!hasColumn(d, "tracks", "genre")) {
        d.exec("ALTER TABLE tracks ADD COLUMN genre TEXT");
      }
    }
    v = 14;
  }

  // v14 → v15: 动态封面匹配缓存表；无历史数据迁移，旧库直接补建
  if (v < 15) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS motion_cover_cache (
        fingerprint TEXT PRIMARY KEY,
        video_url TEXT,
        matched_at INTEGER NOT NULL
      );
    `);
    v = 15;
  }

  // v15 → v16: 用户手动选择的歌词表；无历史数据迁移，旧库直接补建
  if (v < 16) {
    d.exec(`
      CREATE TABLE IF NOT EXISTS lyric_manual_match (
        track_key TEXT PRIMARY KEY,
        platform TEXT NOT NULL,
        platform_id TEXT NOT NULL,
        name TEXT NOT NULL,
        artist TEXT NOT NULL,
        duration INTEGER,
        picked_at INTEGER NOT NULL
      );
    `);
    v = 16;
  }

  // 版本无关部分
  // 补 lyric_match_cache.extra 列
  if (!hasColumn(d, "lyric_match_cache", "extra")) {
    d.exec("ALTER TABLE lyric_match_cache ADD COLUMN extra TEXT");
  }

  // v16 → v17: 歌手播放聚合表补建。旧库先置脏再一次性回填，之后由 play_history
  // 触发器增量维护，不再回填；回填失败保留脏标记，getTopArtists 读取时重试并记日志。
  // SCHEMA_SQL 已含同批 DDL，此处兜底直连 migrate 的旧库；旧二进制打开新库缺聚合表无害
  if (v < 17) {
    if (tableExists(d, "play_history")) {
      ensurePlayArtistStats(d);
      if (hasNonStreamingPlayHistory(d)) {
        d.exec("UPDATE play_stats_meta SET artist_stats_dirty = 1 WHERE id = 1");
        if (isPlayArtistStatsEmpty(d)) {
          try {
            rebuildPlayArtistStats(d);
          } catch {
            // 回填失败保留脏状态，读取侧重试
          }
        }
      }
    }
    v = 17;
  }

  if (v < SCHEMA_VERSION) v = SCHEMA_VERSION;
  if (v !== version) {
    d.pragma(`user_version = ${v}`);
  }
};
