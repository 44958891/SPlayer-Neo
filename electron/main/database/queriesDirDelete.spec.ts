// @vitest-environment node
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpsertTrack } from "./queries";

const state = vi.hoisted(() => ({ db: null as Database.Database | null }));
vi.mock("./index", () => ({ getDb: () => state.db }));
import { deleteTracksByDir, getCueTrackPathsByDirs, upsertTracks } from "./queries";

/** 测试根目录：与真实库隔离的纯内存数据，路径按当前平台分隔符构造 */
const base = path.resolve(path.sep, "scan-root");
const inBase = (...seg: string[]): string => path.join(base, ...seg);

/** 插入一条普通曲目 */
const insertTrack = (
  id: string,
  filePath: string,
  over: Partial<UpsertTrack> = {},
): UpsertTrack => ({
  id,
  path: filePath,
  title: id,
  artists: [{ id: "ar", name: "artist" }],
  duration: 200000,
  fileSize: 1024,
  mtime: 1700000000000,
  ctime: 1690000000000,
  ...over,
});

/** 插入一条 CUE 虚拟分轨（cuePath 即分轨所在的目录） */
const insertCueTrack = (id: string, cuePath: string, audioPath: string): void => {
  upsertTracks([
    insertTrack(id, `${cuePath}||${id}`, {
      cuePath,
      cueAudioPath: audioPath,
      cueStartMs: 0,
      cueEndMs: 1000,
    }),
  ]);
};

describe("目录删除/查询的 LIKE 前缀通配符转义", () => {
  beforeEach(() => {
    state.db = new Database(":memory:");
    state.db.exec(`
      CREATE TABLE tracks (
        id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, cue_path TEXT, cue_audio_path TEXT,
        cue_start_ms INTEGER, cue_end_ms INTEGER, title TEXT NOT NULL, track INTEGER, disc INTEGER,
        artists TEXT NOT NULL DEFAULT '[]', album TEXT, genre TEXT, duration INTEGER NOT NULL, cover TEXT,
        codec TEXT, sample_rate INTEGER, bit_rate INTEGER, channels INTEGER,
        bits_per_sample INTEGER, file_size INTEGER NOT NULL, file_mtime INTEGER,
        file_ctime INTEGER, scanned_at INTEGER NOT NULL
      );
      CREATE TABLE playlists (id TEXT PRIMARY KEY, type TEXT NOT NULL);
      CREATE TABLE playlist_tracks (playlist_id TEXT NOT NULL, track_id TEXT NOT NULL, position INTEGER NOT NULL, added_at INTEGER NOT NULL, PRIMARY KEY (playlist_id, track_id));
    `);
    state.db.prepare("INSERT INTO playlists (id, type) VALUES ('pl', 'local')").run();
    const insPt = state.db.prepare(
      "INSERT INTO playlist_tracks (playlist_id, track_id, position, added_at) VALUES ('pl', ?, 0, 1)",
    );
    for (const id of ["a", "sibling"]) insPt.run(id);
  });
  afterEach(() => state.db?.close());

  it("目录名含 _ 时只删本目录，不误删一位之差的其他目录", () => {
    upsertTracks([
      insertTrack("a", inBase("My_Music", "a.flac")),
      insertTrack("sibling", inBase("MyXMusic", "b.flac")),
    ]);
    deleteTracksByDir(inBase("My_Music"));
    const rows = state.db!.prepare("SELECT id FROM tracks ORDER BY id").all() as { id: string }[];
    expect(rows.map((r) => r.id)).toEqual(["sibling"]);
    const pt = state.db!.prepare("SELECT track_id FROM playlist_tracks").all() as {
      track_id: string;
    }[];
    expect(pt.map((r) => r.track_id)).toEqual(["sibling"]);
  });

  it("目录名含 % 时按字面匹配，不吞掉名字相近的目录", () => {
    upsertTracks([
      insertTrack("a", inBase("My%Music", "a.flac")),
      insertTrack("sibling", inBase("MyXMusic", "b.flac")),
      insertTrack("sibling2", inBase("MyMusic", "c.flac")),
    ]);
    deleteTracksByDir(inBase("My%Music"));
    const ids = (
      state.db!.prepare("SELECT id FROM tracks ORDER BY id").all() as { id: string }[]
    ).map((r) => r.id);
    expect(ids).toEqual(["sibling", "sibling2"]);
  });

  it("转义不扩大匹配：目录下带 _ 的文件名仍被正常删除", () => {
    upsertTracks([
      insertTrack("a", inBase("Music", "so_ng.flac")),
      insertTrack("sibling", inBase("MusicX", "b.flac")),
    ]);
    deleteTracksByDir(inBase("Music"));
    const ids = (state.db!.prepare("SELECT id FROM tracks").all() as { id: string }[]).map(
      (r) => r.id,
    );
    expect(ids).toEqual(["sibling"]);
  });

  it("移除目录时其 CUE 分轨按 cue_path / 容器音频一并清理，相邻目录分轨保留", () => {
    upsertTracks([insertTrack("container", inBase("Music", "full.flac"))]);
    insertCueTrack("seg", inBase("Music", "full.cue"), inBase("Music", "full.flac"));
    upsertTracks([insertTrack("otherContainer", inBase("MusicX", "other.flac"))]);
    insertCueTrack("otherSeg", inBase("MusicX", "other.cue"), inBase("MusicX", "other.flac"));

    expect(getCueTrackPathsByDirs([inBase("Music")])).toEqual([
      `${inBase("Music", "full.cue")}||seg`,
    ]);
    deleteTracksByDir(inBase("Music"));
    const ids = (
      state.db!.prepare("SELECT id FROM tracks ORDER BY id").all() as { id: string }[]
    ).map((r) => r.id);
    expect(ids).toEqual(["otherContainer", "otherSeg"]);
  });

  it("CUE 目录查询按字面前缀匹配，_ 不匹配相邻目录", () => {
    insertCueTrack("seg", inBase("My_Music", "full.cue"), inBase("My_Music", "full.flac"));
    insertCueTrack("otherSeg", inBase("MyXMusic", "other.cue"), inBase("MyXMusic", "other.flac"));
    expect(getCueTrackPathsByDirs([inBase("My_Music")])).toEqual([
      `${inBase("My_Music", "full.cue")}||seg`,
    ]);
  });

  it.runIf(process.platform === "win32")("Windows 盘符根目录只删本盘，不波及其他盘", () => {
    upsertTracks([
      insertTrack("a", "C:\\music\\a.flac"),
      insertTrack("other", "Q:\\elsewhere\\b.flac"),
    ]);
    deleteTracksByDir("C:\\");
    const ids = (state.db!.prepare("SELECT id FROM tracks").all() as { id: string }[]).map(
      (r) => r.id,
    );
    expect(ids).toEqual(["other"]);
  });

  it.runIf(process.platform === "win32")(
    "UNC 路径前缀按字面匹配，含 \\ 的前缀不误删同服务器其他共享",
    () => {
      upsertTracks([
        insertTrack("a", "\\\\NAS\\share\\Music\\a.flac"),
        insertTrack("sibling", "\\\\NAS\\share\\MusicX\\b.flac"),
      ]);
      deleteTracksByDir("\\\\NAS\\share\\Music");
      const ids = (state.db!.prepare("SELECT id FROM tracks").all() as { id: string }[]).map(
        (r) => r.id,
      );
      expect(ids).toEqual(["sibling"]);
    },
  );
});
