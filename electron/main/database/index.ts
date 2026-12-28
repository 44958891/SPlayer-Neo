import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { libraryLog } from "@main/utils/logger";
import { databaseDir } from "@main/utils/paths";
import { migrate } from "./migration";
import { MV_FAVORITES_INDEX_SQL, SCHEMA_SQL } from "./schema";

/** 数据库文件路径 */
const dbPath = path.join(databaseDir, "library.db");

let db: Database.Database | null = null;

/** 获取数据库实例 */
export const getDb = (): Database.Database => {
  if (!db) throw new Error("Database not initialized");
  return db;
};

/** 数据库是否已打开 */
export const isDbOpen = (): boolean => db !== null;

/** 初始化数据库：打开连接、启用 WAL、建表建索引、执行迁移 */
export const initDatabase = (): void => {
  fs.mkdirSync(databaseDir, { recursive: true });
  db = new Database(dbPath);
  db.pragma("journal_mode = WAL");

  // lyric_cache 是纯缓存表：如果老 DB 里的 schema 跟当前代码期望的不一致，直接丢重建
  const cols = db.prepare("PRAGMA table_info(lyric_cache)").all() as { name: string }[];
  if (cols.length > 0 && !cols.some((c) => c.name === "data")) {
    db.exec("DROP TABLE lyric_cache");
  }

  db.exec(SCHEMA_SQL);
  migrate(db);
  // mv_favorites 复合索引必须在 migrate 之后兜底：旧 11 库该表此刻才具备 source 列，
  // 若在 migrate 前创建会因缺列直接炸掉初始化；migrate 内部已为迁移路径落索引，这里仅补缺
  db.exec(MV_FAVORITES_INDEX_SQL);
  libraryLog.info(`数据库已初始化: ${dbPath}`);
};

/** 关闭数据库连接 */
export const closeDatabase = (): void => {
  if (db) {
    db.close();
    db = null;
    libraryLog.info("数据库已关闭");
  }
};

export {
  getAllTracks,
  getTrackCount,
  getFileRecords,
  getCueTrackPathsByDirs,
  upsertTracks,
  deleteTracksByPaths,
  searchTracks,
  quickSearchLibrary,
  deleteTracksByDir,
  getAlbumList,
  getArtistList,
  getAlbumTracks,
  getArtistTracks,
  getTracksByIds,
  getRandomTrack,
  getRandomTracks,
  getLibraryStats,
} from "./queries";

export type { FileRecord, UpsertTrack } from "./queries";
