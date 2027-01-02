/**
 * 歌手播放聚合维护
 *
 * 独立于 ./index：migration 与 playStats 共用，避免迁移测试被拉入 electron 依赖。
 * play_history 的 INSERT 由触发器（PLAY_ARTIST_STATS_TRIGGER_SQL）增量维护聚合表，
 * 这里只负责补建、脏检查与全量重建
 */

import { PLAY_ARTIST_STATS_DDL, PLAY_ARTIST_STATS_TRIGGER_SQL } from "./schema";
import type Database from "better-sqlite3";

/** 补建歌手播放聚合表与触发器（幂等） */
export const ensurePlayArtistStats = (d: Database.Database): void => {
  d.exec(PLAY_ARTIST_STATS_DDL);
  d.exec(PLAY_ARTIST_STATS_TRIGGER_SQL);
};

/** 聚合表是否为空（无任何歌手组） */
export const isPlayArtistStatsEmpty = (d: Database.Database): boolean =>
  d.prepare("SELECT 1 FROM play_artist_stats LIMIT 1").get() === undefined;

/** 是否存在非流媒体播放历史 */
export const hasNonStreamingPlayHistory = (d: Database.Database): boolean =>
  d.prepare("SELECT 1 FROM play_history WHERE source != 'streaming' LIMIT 1").get() !== undefined;

/** 聚合是否待重建：meta 行缺失视为未知状态，同样触发重建 */
export const isPlayArtistStatsStale = (d: Database.Database): boolean => {
  const row = d.prepare("SELECT artist_stats_dirty FROM play_stats_meta WHERE id = 1").get() as
    { artist_stats_dirty: number } | undefined;
  return row === undefined || row.artist_stats_dirty !== 0;
};

/**
 * 与旧查询同口径的歌手分组键
 *
 * id 只判 null/undefined（与 COALESCE 一致，空串照旧成空串键），并保留原始类型
 * （数值 id 与同字面文本键不合并，列无类型声明以维持存储类）；SQLite LOWER/TRIM
 * 只处理 ASCII/空格，这里逐字对齐
 */
const artistKeyOf = (artist: unknown): string | number | null => {
  if (typeof artist !== "object" || artist === null) return null;
  const { id, name } = artist as { id?: unknown; name?: unknown };
  const nameText = typeof name === "string" ? name : "";
  if (nameText.replace(/^ +| +$/g, "") === "") return null;
  if (id !== undefined && id !== null) {
    return typeof id === "number" ? id : String(id);
  }
  return nameText.replace(/[A-Z]/g, (c) => c.toLowerCase());
};

/**
 * 全量重建歌手播放聚合
 *
 * 分块读取历史并逐行 upsert，代表快照取该组 (started_at, id) 最大的播放行，
 * 与旧 json_each 全扫查询的裸列取值一致；结束才清脏标记，中途失败保留脏状态下次重试
 */
export const rebuildPlayArtistStats = (d: Database.Database): void => {
  d.transaction(() => {
    d.prepare("DELETE FROM play_artist_stats").run();
    const upsert = d.prepare(
      `INSERT INTO play_artist_stats (source, artist_key, artist_json, track_json, plays, last_started_at)
       VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT(source, artist_key) DO UPDATE SET
         plays = plays + 1,
         last_started_at = MAX(play_artist_stats.last_started_at, excluded.last_started_at),
         artist_json = CASE WHEN excluded.last_started_at >= play_artist_stats.last_started_at
                            THEN excluded.artist_json ELSE play_artist_stats.artist_json END,
         track_json = CASE WHEN excluded.last_started_at >= play_artist_stats.last_started_at
                           THEN excluded.track_json ELSE play_artist_stats.track_json END`,
    );
    const selectChunk = d.prepare(
      `SELECT id, source, started_at, track_json FROM play_history
       WHERE id > ? AND source != 'streaming' ORDER BY id LIMIT 5000`,
    );
    let cursor = 0;
    for (;;) {
      const rows = selectChunk.all(cursor) as {
        id: number;
        source: string;
        started_at: number;
        track_json: string | null;
      }[];
      if (rows.length === 0) break;
      for (const row of rows) {
        cursor = row.id;
        // NULL 或非对象形态与 json_each 行为一致：不产出歌手行
        const track: unknown = row.track_json === null ? null : JSON.parse(row.track_json);
        const artists = (track as { artists?: unknown } | null)?.artists;
        if (!Array.isArray(artists)) continue;
        for (const artist of artists) {
          const key = artistKeyOf(artist);
          if (key === null) {
            // 字符串元素若不是合法 JSON，SQLite 的 json_extract 会按畸形 JSON 报错，此处同样抛出
            if (typeof artist === "string") JSON.parse(artist);
            continue;
          }
          upsert.run(row.source, key, JSON.stringify(artist), row.track_json, row.started_at);
        }
      }
    }
    d.prepare("UPDATE play_stats_meta SET artist_stats_dirty = 0 WHERE id = 1").run();
  })();
};
