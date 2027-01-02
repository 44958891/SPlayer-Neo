import path from "node:path";
import type { Track, Artist, Album, AudioQuality } from "@shared/types/player";
import type { QualityProvenance } from "@shared/types/quality";
import { validateQualityProvenance } from "@shared/utils/qualityProvenance";
import type { AlbumSummary, ArtistSummary, LibraryQuickSearchResult } from "@shared/types/library";
import type { LibraryStats } from "@shared/types/stats";
import { getDb } from "./index";

/** 数据库行类型 */
interface TrackRow {
  id: string;
  path: string;
  cue_path: string | null;
  cue_audio_path: string | null;
  cue_start_ms: number | null;
  cue_end_ms: number | null;
  title: string;
  track?: number;
  /** 碟号，从 1 开始 */
  disc?: number | null;
  /** 流派/风格 */
  genre?: string | null;
  artists: string;
  album: string | null;
  duration: number;
  cover: string | null;
  codec: string | null;
  sample_rate: number | null;
  bit_rate: number | null;
  channels: number | null;
  bits_per_sample: number | null;
  file_size: number;
  file_mtime: number | null;
  file_ctime: number | null;
  scanned_at: number;
  /** 关联出的已下载音质依据 JSON 文本，无匹配为 NULL */
  dl_provenance?: string | null;
}

/** 解析关联出的音质依据 JSON 文本，损坏数据按未知来源处理 */
const parseStoredProvenance = (raw: string | null | undefined): QualityProvenance | undefined => {
  if (raw == null) return undefined;
  try {
    return validateQualityProvenance(JSON.parse(raw));
  } catch {
    return undefined;
  }
};

/**
 * 已完成下载记录的音质依据关联列（单条相关子查询，无逐行 stat / 内存表）
 * - 先按完成时间锁定该路径最新一条 done 记录，再比对印章：
 *   最新记录 size/mtime 与库行不符即放弃，绝不回退匹配旧记录的巧合印章
 * - CUE 分轨行不继承整文件品牌依据
 * @param alias - tracks 表别名
 * @returns 可拼进 SELECT 列表的子查询 SQL
 */
const dlProvenanceCol = (alias = "t"): string => `(
  SELECT CASE
    WHEN ${alias}.cue_path IS NULL
      AND json_extract(latest.track_json, '$.fileSize') = ${alias}.file_size
      AND json_extract(latest.track_json, '$.mtime') = ${alias}.file_mtime
    THEN json_extract(latest.track_json, '$.qualityProvenance')
  END
  FROM (
    SELECT dt.track_json
    FROM download_tasks dt
    WHERE dt.status = 'done'
      AND dt.file_path = ${alias}.path
    ORDER BY dt.finished_at DESC, dt.created_at DESC, dt.task_id DESC
    LIMIT 1
  ) latest
)`;

/** 曲目查询的 SELECT 列表：行数据 + 关联音质依据 */
const trackSelect = (alias = "t"): string =>
  `SELECT ${alias}.*, ${dlProvenanceCol(alias)} AS dl_provenance FROM tracks ${alias}`;

/** 将数据库行解析为 Track */
const rowToTrack = (row: TrackRow): Track => {
  const quality: AudioQuality | undefined =
    row.codec != null
      ? {
          codec: row.codec,
          sampleRate: row.sample_rate ?? 0,
          bitRate: row.bit_rate ?? 0,
          channels: row.channels ?? 0,
          bitsPerSample: row.bits_per_sample ?? 0,
        }
      : undefined;
  const album = row.album ? (JSON.parse(row.album) as Album) : undefined;

  return {
    id: row.id,
    source: "local",
    path: row.path,
    cuePath: row.cue_path ?? undefined,
    cueAudioPath: row.cue_audio_path ?? undefined,
    cueStartMs: row.cue_start_ms ?? undefined,
    cueEndMs: row.cue_end_ms ?? undefined,
    title: row.title,
    track: row.track ?? undefined,
    disc: row.disc ?? undefined,
    // 本地文件的 tag 年份随 album JSON 持久化，回读时同步为曲目年份
    year: album?.year,
    genre: row.genre ?? undefined,
    artists: JSON.parse(row.artists) as Artist[],
    album,
    duration: row.duration,
    cover: row.cover ?? undefined,
    fileSize: row.file_size ?? undefined,
    mtime: row.file_mtime ?? undefined,
    ctime: row.file_ctime ?? undefined,
    quality,
    qualityProvenance: parseStoredProvenance(row.dl_provenance),
  };
};

/** 查询全部曲目（含被 CUE 引用的容器整轨，供扫描器读取时长/封面等） */
export const getAllTracks = (): Track[] => {
  const rows = getDb().prepare(trackSelect()).all() as TrackRow[];
  return rows.map(rowToTrack);
};

/**
 * 排除被 CUE 分轨引用的容器整轨文件的 WHERE 片段
 * 容器整轨（如整张原盘 flac）已被虚拟分轨取代，不应在曲库中重复出现
 * @param col - 外层曲目的 path 列（json_each 也有 path 列，带别名时须显式限定）
 */
const excludeCueContainer = (col = "path"): string =>
  `${col} NOT IN (SELECT cue_audio_path FROM tracks WHERE cue_audio_path IS NOT NULL)`;

/** 获取曲目总数（不含 CUE 容器整轨） */
export const getTrackCount = (): number => {
  const row = getDb()
    .prepare(`SELECT COUNT(*) as count FROM tracks WHERE ${excludeCueContainer()}`)
    .get() as { count: number };
  return row.count;
};

/** 随机取一首曲目，库为空时返回 null */
export const getRandomTrack = (): Track | null => {
  const row = getDb()
    .prepare(`${trackSelect()} WHERE ${excludeCueContainer("t.path")} ORDER BY RANDOM() LIMIT 1`)
    .get() as TrackRow | undefined;
  return row ? rowToTrack(row) : null;
};

/** 随机取多首曲目 */
export const getRandomTracks = (limit: number): Track[] => {
  const safe = Math.max(0, Math.min(limit | 0, 500));
  if (safe === 0) return [];
  const rows = getDb()
    .prepare(`${trackSelect()} WHERE ${excludeCueContainer("t.path")} ORDER BY RANDOM() LIMIT ?`)
    .all(safe) as TrackRow[];
  return rows.map(rowToTrack);
};

/** 用于增量扫描比对的文件记录 */
export interface FileRecord {
  path: string;
  mtime: number;
  size: number;
}

/** 获取所有真实音频文件记录（path + mtime + size），用于增量扫描比对 */
export const getFileRecords = (): FileRecord[] => {
  return getDb()
    .prepare(
      "SELECT path, COALESCE(file_mtime, 0) as mtime, file_size as size FROM tracks WHERE cue_path IS NULL",
    )
    .all() as FileRecord[];
};

/** 批量插入/更新的扫描结果 */
export interface UpsertTrack {
  id: string;
  path: string;
  cuePath?: string;
  cueAudioPath?: string;
  cueStartMs?: number;
  cueEndMs?: number;
  title: string;
  track?: number;
  /** 碟号，从 1 开始 */
  disc?: number;
  /** 流派/风格；年份不落列，随 album JSON 保存 */
  genre?: string;
  artists: Artist[];
  album?: Album;
  duration: number;
  cover?: string;
  codec?: string;
  sampleRate?: number;
  bitRate?: number;
  channels?: number;
  bitsPerSample?: number;
  fileSize: number;
  mtime: number;
  ctime: number;
}

/** 批量插入/更新曲目（使用事务） */
export const upsertTracks = (tracks: UpsertTrack[]): void => {
  if (tracks.length === 0) return;
  const d = getDb();
  const stmt = d.prepare(`
    INSERT OR REPLACE INTO tracks
      (id, path, cue_path, cue_audio_path, cue_start_ms, cue_end_ms, title, track, disc, artists, album, genre, duration, cover, codec, sample_rate, bit_rate, channels, bits_per_sample, file_size, file_mtime, file_ctime, scanned_at)
    VALUES
      (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const now = Date.now();
  const tx = d.transaction(() => {
    for (const t of tracks) {
      stmt.run(
        t.id,
        t.path,
        t.cuePath ?? null,
        t.cueAudioPath ?? null,
        t.cueStartMs ?? null,
        t.cueEndMs ?? null,
        t.title,
        t.track ?? null,
        t.disc ?? null,
        JSON.stringify(t.artists),
        t.album ? JSON.stringify(t.album) : null,
        t.genre ?? null,
        t.duration,
        t.cover ?? null,
        t.codec ?? null,
        t.sampleRate ?? null,
        t.bitRate ?? null,
        t.channels ?? null,
        t.bitsPerSample ?? null,
        t.fileSize,
        t.mtime,
        t.ctime,
        now,
      );
    }
  });
  tx();
};

/**
 * 目录前缀的 LIKE 匹配模式：补全尾部分隔符后转义 \ % _ 三个通配符再拼尾部 %
 * 不转义时目录名里的 _ / % 会被当作任意单字符/任意串匹配，误伤其他目录的曲目
 * @param dir - 扫描目录（允许带或不带尾部分隔符）
 * @returns 供 `LIKE ? ESCAPE '\'` 使用的模式串
 */
const likePrefixPattern = (dir: string): string => {
  const prefix = dir.endsWith("/") || dir.endsWith("\\") ? dir : dir + path.sep;
  return prefix.replace(/[\\%_]/g, "\\$&") + "%";
};

/** 查询指定目录下的 CUE 虚拟曲目路径（前缀通配符已转义） */
export const getCueTrackPathsByDirs = (dirs: string[]): string[] => {
  if (dirs.length === 0) return [];
  const rows: { path: string }[] = [];
  const stmt = getDb().prepare("SELECT path FROM tracks WHERE cue_path LIKE ? ESCAPE '\\'");
  for (const dir of dirs) {
    rows.push(...(stmt.all(likePrefixPattern(dir)) as { path: string }[]));
  }
  return rows.map((row) => row.path);
};

/** 批量删除曲目（按路径） */
export const deleteTracksByPaths = (paths: string[]): void => {
  if (paths.length === 0) return;
  const d = getDb();
  const removeMemberships = d.prepare(
    `DELETE FROM playlist_tracks
     WHERE playlist_id IN (SELECT id FROM playlists WHERE type = 'local')
       AND track_id IN (
         SELECT id FROM tracks WHERE path = ? OR cue_audio_path = ? OR cue_path = ?
       )`,
  );
  const stmt = d.prepare("DELETE FROM tracks WHERE path = ? OR cue_audio_path = ? OR cue_path = ?");
  const tx = d.transaction(() => {
    for (const p of paths) {
      removeMemberships.run(p, p, p);
      stmt.run(p, p, p);
    }
  });
  tx();
};

/** 模糊搜索曲目（title / artists / album） */
export const searchTracks = (query: string): Track[] => {
  const escaped = query.replace(/[%_\\]/g, "\\$&");
  const pattern = `%${escaped}%`;
  const rows = getDb()
    .prepare(
      `${trackSelect()} WHERE (t.title LIKE ? ESCAPE '\\' OR t.artists LIKE ? ESCAPE '\\' OR t.album LIKE ? ESCAPE '\\') AND ${excludeCueContainer("t.path")}`,
    )
    .all(pattern, pattern, pattern) as TrackRow[];
  return rows.map(rowToTrack);
};

/**
 * 搜索窗用的本地曲库分组搜索，只按名称字段匹配，避免命中 JSON 键名
 * @param keyword - 搜索关键词
 * @returns 歌曲、专辑、歌手各自的少量匹配结果
 */
export const quickSearchLibrary = (keyword: string): LibraryQuickSearchResult => {
  const params = { pattern: `%${keyword.replace(/[%_\\]/g, "\\$&")}%` };
  const database = getDb();
  const trackRows = database
    .prepare(
      `${trackSelect()}
       WHERE (t.title LIKE @pattern ESCAPE '\\'
         OR json_extract(t.album, '$.name') LIKE @pattern ESCAPE '\\'
         OR EXISTS (
           SELECT 1 FROM json_each(t.artists) a
           WHERE json_extract(a.value, '$.name') LIKE @pattern ESCAPE '\\'
         ))
         AND ${excludeCueContainer("t.path")}
       ORDER BY t.title LIKE @pattern ESCAPE '\\' DESC, t.id
       LIMIT 5`,
    )
    .all(params) as TrackRow[];
  const albumRows = database
    .prepare(
      `SELECT
         json_extract(t.album, '$.name') AS name,
         MAX(CASE WHEN t.cover IS NOT NULL THEN t.cover END) AS cover,
         MAX(t.artists) AS artists,
         COUNT(*) AS trackCount
       FROM tracks t
       WHERE json_extract(t.album, '$.name') LIKE @pattern ESCAPE '\\'
         AND ${excludeCueContainer("t.path")}
       GROUP BY name
       ORDER BY name
       LIMIT 3`,
    )
    .all(params) as { name: string; cover: string | null; artists: string; trackCount: number }[];
  const artistRows = database
    .prepare(
      `SELECT
         MIN(TRIM(json_extract(a.value, '$.name'))) AS name,
         COUNT(DISTINCT t.id) AS trackCount,
         MAX(CASE WHEN t.cover IS NOT NULL THEN t.cover END) AS cover
       FROM tracks t, json_each(t.artists) a
       WHERE json_extract(a.value, '$.name') LIKE @pattern ESCAPE '\\'
         AND ${excludeCueContainer("t.path")}
       GROUP BY LOWER(TRIM(json_extract(a.value, '$.name')))
       ORDER BY name
       LIMIT 3`,
    )
    .all(params) as { name: string; trackCount: number; cover: string | null }[];
  return {
    tracks: trackRows.map(rowToTrack),
    albums: albumRows.map((row) => ({
      name: row.name,
      cover: row.cover ?? undefined,
      artist: (JSON.parse(row.artists) as Artist[]).map((artist) => artist.name).join(" / "),
      trackCount: row.trackCount,
    })),
    artists: artistRows.map((row) => ({
      name: row.name,
      trackCount: row.trackCount,
      cover: row.cover ?? undefined,
    })),
  };
};

/** 删除指定目录下的所有曲目（前缀通配符已转义，目录名含 _ / % 时不会误伤其他目录） */
export const deleteTracksByDir = (dir: string): void => {
  const pattern = likePrefixPattern(dir);
  const database = getDb();
  database.transaction(() => {
    database
      .prepare(
        `DELETE FROM playlist_tracks
         WHERE playlist_id IN (SELECT id FROM playlists WHERE type = 'local')
           AND track_id IN (
             SELECT id FROM tracks
             WHERE path LIKE ? ESCAPE '\\'
                OR cue_path LIKE ? ESCAPE '\\'
                OR cue_audio_path LIKE ? ESCAPE '\\'
           )`,
      )
      .run(pattern, pattern, pattern);
    database
      .prepare(
        `DELETE FROM tracks
         WHERE path LIKE ? ESCAPE '\\'
            OR cue_path LIKE ? ESCAPE '\\'
            OR cue_audio_path LIKE ? ESCAPE '\\'`,
      )
      .run(pattern, pattern, pattern);
  })();
};

/** 专辑列表 */
export const getAlbumList = (): AlbumSummary[] => {
  const rows = getDb()
    .prepare(
      `SELECT
         json_extract(album, '$.name') AS name,
         MAX(CASE WHEN cover IS NOT NULL THEN cover END) AS cover,
         MAX(artists) AS artists,
         COUNT(*) AS trackCount
       FROM tracks
       WHERE album IS NOT NULL AND json_extract(album, '$.name') IS NOT NULL
         AND ${excludeCueContainer()}
       GROUP BY name`,
    )
    .all() as { name: string; cover: string | null; artists: string; trackCount: number }[];
  return rows.map((row) => ({
    name: row.name,
    cover: row.cover ?? undefined,
    artist: (JSON.parse(row.artists) as Artist[]).map((a) => a.name).join(" / "),
    trackCount: row.trackCount,
  }));
};

/** 歌手列表 */
export const getArtistList = (): ArtistSummary[] => {
  const rows = getDb()
    .prepare(
      `SELECT
         MIN(TRIM(json_extract(a.value, '$.name'))) AS name,
         COUNT(DISTINCT t.id) AS trackCount,
         MAX(CASE WHEN t.cover IS NOT NULL THEN t.cover END) AS cover
       FROM tracks t, json_each(t.artists) a
       WHERE json_extract(a.value, '$.name') IS NOT NULL
         AND TRIM(json_extract(a.value, '$.name')) != ''
         AND ${excludeCueContainer("t.path")}
       GROUP BY LOWER(TRIM(json_extract(a.value, '$.name')))`,
    )
    .all() as { name: string; trackCount: number; cover: string | null }[];
  return rows.map((row) => ({
    name: row.name,
    trackCount: row.trackCount,
    cover: row.cover ?? undefined,
  }));
};

/** 按专辑名获取全部曲目；先碟号后音轨号排序（缺号排末尾、同号按路径兜底），否则顺序随并行扫描入库顺序随机 */
export const getAlbumTracks = (albumName: string): Track[] => {
  const rows = getDb()
    .prepare(
      `${trackSelect()} WHERE json_extract(t.album, '$.name') = ? AND ${excludeCueContainer("t.path")}
       ORDER BY t.disc IS NULL, t.disc, t.track IS NULL, t.track, t.path`,
    )
    .all(albumName) as TrackRow[];
  return rows.map(rowToTrack);
};

/** 按歌手名获取全部曲目 */
export const getArtistTracks = (artistName: string): Track[] => {
  const rows = getDb()
    .prepare(
      `SELECT DISTINCT t.*, ${dlProvenanceCol("t")} AS dl_provenance
       FROM tracks t, json_each(t.artists) a
       WHERE LOWER(TRIM(json_extract(a.value, '$.name'))) = LOWER(TRIM(?))
         AND ${excludeCueContainer("t.path")}`,
    )
    .all(artistName) as TrackRow[];
  return rows.map(rowToTrack);
};

/** 音乐库统计概览：数量、总时长/大小与格式分布 */
export const getLibraryStats = (): LibraryStats => {
  const d = getDb();
  const aggregate = d
    .prepare(
      `SELECT COUNT(*) AS trackCount,
              COALESCE(SUM(duration), 0) AS totalDurationMs,
              COALESCE(SUM(file_size), 0) AS totalFileSize
       FROM tracks
       WHERE ${excludeCueContainer()}`,
    )
    .get() as { trackCount: number; totalDurationMs: number; totalFileSize: number };

  const albumRow = d
    .prepare(
      `SELECT COUNT(DISTINCT json_extract(album, '$.name')) AS count
       FROM tracks
       WHERE album IS NOT NULL AND json_extract(album, '$.name') IS NOT NULL
         AND ${excludeCueContainer()}`,
    )
    .get() as { count: number };

  const artistRow = d
    .prepare(
      `SELECT COUNT(DISTINCT LOWER(TRIM(json_extract(a.value, '$.name')))) AS count
       FROM tracks t, json_each(t.artists) a
       WHERE json_extract(a.value, '$.name') IS NOT NULL
         AND TRIM(json_extract(a.value, '$.name')) != ''
         AND ${excludeCueContainer("t.path")}`,
    )
    .get() as { count: number };

  const codecs = d
    .prepare(
      `SELECT COALESCE(codec, '') AS codec, COUNT(*) AS count
       FROM tracks
       WHERE ${excludeCueContainer()}
       GROUP BY codec
       ORDER BY count DESC, codec`,
    )
    .all() as { codec: string; count: number }[];

  return {
    trackCount: aggregate.trackCount,
    albumCount: albumRow.count,
    artistCount: artistRow.count,
    totalDurationMs: aggregate.totalDurationMs,
    totalFileSize: aggregate.totalFileSize,
    codecs,
  };
};

/** 按 ID 批量获取曲目 */
export const getTracksByIds = (ids: string[]): Track[] => {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(",");
  const rows = getDb()
    .prepare(`${trackSelect()} WHERE t.id IN (${placeholders})`)
    .all(...ids) as TrackRow[];
  return rows.map(rowToTrack);
};
