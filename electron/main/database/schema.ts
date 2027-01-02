/**
 * 初始化建表语句（schema 14 形态）
 *
 * 在 migrate 之前执行，全部 IF NOT EXISTS：旧库保留旧形态表进入迁移，fresh 库直接落当前形态。
 * 注意这里不含 mv_favorites 的索引——旧 11 库的该表尚无 source 列，
 * 复合索引必须等 migrate 完成后由 MV_FAVORITES_INDEX_SQL 兜底补建
 */

/**
 * 歌手播放聚合表 DDL
 *
 * getTopArtists 的数据源：写入侧由 play_history 触发器增量维护，读侧走 rank 索引，
 * 避免每次统计刷新都全量解析历史 track_json。artist_key 无类型声明以保留
 * 旧 GROUP BY 的键类型身份（数值 id 与同名文本不合并）；dirty 只在删除/更新
 * 历史后置位，下次读取时全量重建一次
 */
export const PLAY_ARTIST_STATS_DDL = `
    CREATE TABLE IF NOT EXISTS play_artist_stats (
      source TEXT NOT NULL,
      artist_key,
      artist_json TEXT NOT NULL,
      track_json TEXT NOT NULL,
      plays INTEGER NOT NULL,
      last_started_at INTEGER NOT NULL,
      PRIMARY KEY (source, artist_key)
    );
    CREATE INDEX IF NOT EXISTS idx_play_artist_stats_rank
      ON play_artist_stats(plays DESC, last_started_at DESC);
    CREATE TABLE IF NOT EXISTS play_stats_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      artist_stats_dirty INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO play_stats_meta (id, artist_stats_dirty) VALUES (1, 0);
  `;

/**
 * play_history 触发器
 *
 * INSERT 时按 json_each 展开歌手并 upsert 进聚合表（与旧 json_each 全扫查询同口径：
 * 空白名跳过、歌手 id 缺省时按 ASCII 小写名分组、同组多次出现计数累加）；
 * DELETE / UPDATE 无法廉价增量修正代表快照，只置脏标记，读取时重建
 */
export const PLAY_ARTIST_STATS_TRIGGER_SQL = `
    CREATE TRIGGER IF NOT EXISTS trg_play_history_artist_ai
    AFTER INSERT ON play_history
    WHEN new.source != 'streaming'
    BEGIN
      INSERT INTO play_artist_stats (source, artist_key, artist_json, track_json, plays, last_started_at)
      SELECT new.source,
             COALESCE(json_extract(a.value, '$.id'), LOWER(json_extract(a.value, '$.name'))),
             a.value,
             new.track_json,
             1,
             new.started_at
        FROM json_each(new.track_json, '$.artists') a
       WHERE TRIM(COALESCE(json_extract(a.value, '$.name'), '')) != ''
      ON CONFLICT(source, artist_key) DO UPDATE SET
        plays = plays + 1,
        last_started_at = MAX(last_started_at, excluded.last_started_at),
        artist_json = CASE WHEN excluded.last_started_at >= last_started_at
                           THEN excluded.artist_json ELSE artist_json END,
        track_json = CASE WHEN excluded.last_started_at >= last_started_at
                          THEN excluded.track_json ELSE track_json END;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_play_history_artist_ad
    AFTER DELETE ON play_history
    BEGIN
      UPDATE play_stats_meta SET artist_stats_dirty = 1 WHERE id = 1;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_play_history_artist_au
    AFTER UPDATE ON play_history
    BEGIN
      UPDATE play_stats_meta SET artist_stats_dirty = 1 WHERE id = 1;
    END;
  `;

/** migrate 之前执行的建表语句 */
export const SCHEMA_SQL = `
    CREATE TABLE IF NOT EXISTS tracks (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      cue_path TEXT,
      cue_audio_path TEXT,
      cue_start_ms INTEGER,
      cue_end_ms INTEGER,
      title TEXT NOT NULL,
      track INTEGER,
      disc INTEGER,
      artists TEXT NOT NULL DEFAULT '[]',
      album TEXT,
      genre TEXT,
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
    CREATE INDEX IF NOT EXISTS idx_tracks_title ON tracks(title);
    CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album);

    CREATE TABLE IF NOT EXISTS account_sessions (
      platform TEXT PRIMARY KEY,
      cookies TEXT NOT NULL DEFAULT '{}',
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS lyric_cache (
      platform TEXT NOT NULL,
      platform_id TEXT NOT NULL,
      data TEXT NOT NULL,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (platform, platform_id)
    );

    CREATE TABLE IF NOT EXISTS lyric_match_cache (
      fingerprint TEXT NOT NULL,
      platform TEXT NOT NULL,
      platform_id TEXT NOT NULL,
      extra TEXT,
      matched_at INTEGER NOT NULL,
      PRIMARY KEY (fingerprint, platform)
    );

    CREATE TABLE IF NOT EXISTS lyric_ttml_cache (
      platform TEXT NOT NULL,
      id TEXT NOT NULL,
      content TEXT,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (platform, id)
    );

    CREATE TABLE IF NOT EXISTS lyric_manual_match (
      track_key TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      platform_id TEXT NOT NULL,
      name TEXT NOT NULL,
      artist TEXT NOT NULL,
      duration INTEGER,
      picked_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS motion_cover_cache (
      fingerprint TEXT PRIMARY KEY,
      video_url TEXT,
      matched_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS song_cache (
      cache_key TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      filename TEXT NOT NULL,
      size INTEGER NOT NULL,
      mime TEXT,
      cached_at INTEGER NOT NULL,
      last_used_at INTEGER NOT NULL,
      quality_provenance TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_song_cache_last_used ON song_cache(last_used_at);
    CREATE INDEX IF NOT EXISTS idx_song_cache_source ON song_cache(source);

    CREATE TABLE IF NOT EXISTS play_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      track_id TEXT NOT NULL,
      source TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      listened_ms INTEGER NOT NULL,
      track_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_play_history_started ON play_history(started_at);
    CREATE INDEX IF NOT EXISTS idx_play_history_track ON play_history(source, track_id);

    CREATE TABLE IF NOT EXISTS favorite_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      track_id TEXT NOT NULL,
      source TEXT NOT NULL,
      action TEXT NOT NULL,
      at INTEGER NOT NULL,
      track_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_favorite_history_at ON favorite_history(at);

    CREATE TABLE IF NOT EXISTS download_tasks (
      task_id TEXT PRIMARY KEY,
      track_json TEXT NOT NULL,
      quality_level TEXT NOT NULL,
      quality_selection TEXT,
      status TEXT NOT NULL,
      received INTEGER NOT NULL DEFAULT 0,
      total INTEGER NOT NULL DEFAULT 0,
      file_path TEXT,
      error_code TEXT,
      tag_warning INTEGER NOT NULL DEFAULT 0,
      probed INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_download_tasks_created ON download_tasks(created_at);
    CREATE INDEX IF NOT EXISTS idx_download_tasks_completed_track
      ON download_tasks(json_extract(track_json, '$.source'), json_extract(track_json, '$.id'))
      WHERE status = 'done' AND file_path IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_download_tasks_done_path
      ON download_tasks(file_path, finished_at)
      WHERE status = 'done' AND file_path IS NOT NULL;

    CREATE TABLE IF NOT EXISTS playlists (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL CHECK(type = 'local'),
      title TEXT NOT NULL,
      description TEXT,
      cover TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_playlists_type
      ON playlists(type, updated_at DESC);

    CREATE TABLE IF NOT EXISTS playlist_tracks (
      playlist_id TEXT NOT NULL,
      track_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      added_at INTEGER NOT NULL,
      PRIMARY KEY (playlist_id, track_id)
    );
    CREATE INDEX IF NOT EXISTS idx_playlist_tracks_position
      ON playlist_tracks(playlist_id, position);

    CREATE TABLE IF NOT EXISTS external_tracks (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      data TEXT NOT NULL,
      added_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS remote_tracks (
      server_id TEXT NOT NULL,
      remote_id TEXT NOT NULL,
      data TEXT NOT NULL,
      title TEXT NOT NULL,
      search_text TEXT NOT NULL,
      generation INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (server_id, remote_id)
    );
    CREATE INDEX IF NOT EXISTS idx_remote_tracks_title
      ON remote_tracks(server_id, title);
    CREATE INDEX IF NOT EXISTS idx_remote_tracks_generation
      ON remote_tracks(server_id, generation);

    CREATE TABLE IF NOT EXISTS remote_albums (
      server_id TEXT NOT NULL,
      remote_id TEXT NOT NULL,
      data TEXT NOT NULL,
      name TEXT NOT NULL,
      generation INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (server_id, remote_id)
    );
    CREATE INDEX IF NOT EXISTS idx_remote_albums_name
      ON remote_albums(server_id, name);
    CREATE INDEX IF NOT EXISTS idx_remote_albums_generation
      ON remote_albums(server_id, generation);

    CREATE TABLE IF NOT EXISTS remote_artists (
      server_id TEXT NOT NULL,
      remote_id TEXT NOT NULL,
      data TEXT NOT NULL,
      name TEXT NOT NULL,
      generation INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (server_id, remote_id)
    );
    CREATE INDEX IF NOT EXISTS idx_remote_artists_name
      ON remote_artists(server_id, name);
    CREATE INDEX IF NOT EXISTS idx_remote_artists_generation
      ON remote_artists(server_id, generation);

    CREATE TABLE IF NOT EXISTS remote_playlists (
      server_id TEXT NOT NULL,
      remote_id TEXT NOT NULL,
      data TEXT NOT NULL,
      name TEXT NOT NULL,
      generation INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (server_id, remote_id)
    );
    CREATE INDEX IF NOT EXISTS idx_remote_playlists_name
      ON remote_playlists(server_id, name);
    CREATE INDEX IF NOT EXISTS idx_remote_playlists_generation
      ON remote_playlists(server_id, generation);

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

    CREATE TABLE IF NOT EXISTS mv_favorites (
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

    ${PLAY_ARTIST_STATS_DDL}
    ${PLAY_ARTIST_STATS_TRIGGER_SQL}
  `;

/** mv_favorites 复合索引：migrate 之后执行，此时 source 列必已存在 */
export const MV_FAVORITES_INDEX_SQL = `
    CREATE INDEX IF NOT EXISTS idx_mv_favorites_created
      ON mv_favorites(created_at DESC, source, vid);
  `;
