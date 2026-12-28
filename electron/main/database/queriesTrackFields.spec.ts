// @vitest-environment node
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as Database.Database | null }));
vi.mock("./index", () => ({ getDb: () => state.db }));
import { getAllTracks, getTracksByIds, upsertTracks, type UpsertTrack } from "./queries";

/** schema14 形态的 tracks 表 */
const TRACKS_DDL = `
  CREATE TABLE tracks (
    id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, cue_path TEXT, cue_audio_path TEXT,
    cue_start_ms INTEGER, cue_end_ms INTEGER, title TEXT NOT NULL, track INTEGER, disc INTEGER,
    artists TEXT NOT NULL DEFAULT '[]', album TEXT, genre TEXT, duration INTEGER NOT NULL, cover TEXT,
    codec TEXT, sample_rate INTEGER, bit_rate INTEGER, channels INTEGER,
    bits_per_sample INTEGER, file_size INTEGER NOT NULL, file_mtime INTEGER,
    file_ctime INTEGER, scanned_at INTEGER NOT NULL
  );
  CREATE TABLE download_tasks (
    task_id TEXT PRIMARY KEY, track_json TEXT NOT NULL, quality_level TEXT NOT NULL,
    quality_selection TEXT, target_dir TEXT, replace_source_path TEXT, min_level TEXT,
    status TEXT NOT NULL, received INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0,
    file_path TEXT, error_code TEXT, tag_warning INTEGER NOT NULL DEFAULT 0,
    probed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, finished_at INTEGER
  );
`;

/** 插入一条扫描记录，缺省字段按可选覆盖 */
const upsertRow = (over: Partial<UpsertTrack> = {}): void => {
  upsertTracks([
    {
      id: "t1",
      path: "C:\\music\\a.flac",
      title: "song",
      artists: [{ id: "ar", name: "artist" }],
      album: { name: "专辑" },
      duration: 200000,
      fileSize: 1024,
      mtime: 1,
      ctime: 1,
      ...over,
    },
  ]);
};

describe("曲目碟号/年份/流派持久往返", () => {
  beforeEach(() => {
    state.db = new Database(":memory:");
    state.db.exec(TRACKS_DDL);
  });

  afterEach(() => {
    state.db?.close();
    state.db = null;
  });

  it("扫描入库后重读保留 disc 与 genre", () => {
    upsertRow({ disc: 2, genre: "Pop" });
    const [track] = getAllTracks();
    expect(track.disc).toBe(2);
    expect(track.genre).toBe("Pop");
  });

  it("年份随 album JSON 持久化并回读为曲目年份", () => {
    upsertRow({ album: { name: "专辑", year: 2023 } });
    const [track] = getAllTracks();
    expect(track.album?.year).toBe(2023);
    expect(track.year).toBe(2023);
  });

  it("未提供的字段不得编造", () => {
    upsertRow();
    const [track] = getAllTracks();
    expect(track.disc).toBeUndefined();
    expect(track.genre).toBeUndefined();
    expect(track.year).toBeUndefined();
    expect(track.track).toBeUndefined();
  });

  it("标签编辑回灌（同 id REPLACE）更新碟号/流派/年份", () => {
    upsertRow();
    upsertRow({ disc: 1, genre: "Jazz", album: { name: "专辑", year: 1998 } });
    const [track] = getTracksByIds(["t1"]);
    expect(track.disc).toBe(1);
    expect(track.genre).toBe("Jazz");
    expect(track.year).toBe(1998);
    expect(track.album?.year).toBe(1998);
    expect(state.db!.prepare("SELECT COUNT(*) AS n FROM tracks").get()).toEqual({ n: 1 });
  });
});
