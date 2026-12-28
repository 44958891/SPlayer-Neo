// @vitest-environment node
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as Database.Database | null }));
vi.mock("./index", () => ({ getDb: () => state.db }));
import { getArtistList, getArtistTracks, getLibraryStats, quickSearchLibrary } from "./queries";

/** 插入一条最小库行，artists / album 传 JSON 字符串 */
const insertRow = (over: {
  id: string;
  path: string;
  title: string;
  artists?: string;
  album?: string | null;
  cover?: string | null;
  cueAudioPath?: string | null;
}): void => {
  state
    .db!.prepare(
      `INSERT INTO tracks (id, path, title, artists, album, duration, cover, file_size, scanned_at, cue_audio_path)
       VALUES (@id, @path, @title, @artists, @album, 100, @cover, 1, 1, @cueAudioPath)`,
    )
    .run({ artists: "[]", album: null, cover: null, cueAudioPath: null, ...over });
};

const TRACKS_DDL = `
  CREATE TABLE tracks (
    id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, cue_path TEXT, cue_audio_path TEXT,
    cue_start_ms INTEGER, cue_end_ms INTEGER, title TEXT NOT NULL, track INTEGER, disc INTEGER,
    artists TEXT NOT NULL DEFAULT '[]', album TEXT, genre TEXT, duration INTEGER NOT NULL, cover TEXT,
    codec TEXT, sample_rate INTEGER, bit_rate INTEGER, channels INTEGER,
    bits_per_sample INTEGER, file_size INTEGER NOT NULL, file_mtime INTEGER,
    file_ctime INTEGER, scanned_at INTEGER NOT NULL
  );
`;

describe("quickSearchLibrary 真实 SQLite 行为", () => {
  beforeEach(() => {
    state.db = new Database(":memory:");
    state.db.exec(`
      ${TRACKS_DDL}
      CREATE TABLE download_tasks (
        task_id TEXT PRIMARY KEY, track_json TEXT NOT NULL, quality_level TEXT NOT NULL,
        quality_selection TEXT, target_dir TEXT, replace_source_path TEXT, min_level TEXT,
        status TEXT NOT NULL, received INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0,
        file_path TEXT, error_code TEXT, tag_warning INTEGER NOT NULL DEFAULT 0,
        probed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, finished_at INTEGER
      );
    `);
  });

  afterEach(() => {
    state.db?.close();
    state.db = null;
  });

  it("大小写和首尾空格相同的歌手在列表、搜索、详情和统计中统一去重", () => {
    insertRow({
      id: "one",
      path: "C:\\m\\one.flac",
      title: "One",
      artists: '[{"name":"BY2"},{"name":"By2"}]',
    });
    insertRow({ id: "two", path: "C:\\m\\two.flac", title: "Two", artists: '[{"name":" By2 "}]' });
    insertRow({
      id: "three",
      path: "C:\\m\\three.flac",
      title: "Three",
      artists: '[{"name":"BY20"}]',
    });
    const artist = getArtistList().find((item) => item.name === "BY2");
    expect(artist?.trackCount).toBe(2);
    expect(getArtistList()).toHaveLength(2);
    expect(
      getArtistTracks(" by2 ")
        .map((item) => item.id)
        .sort(),
    ).toEqual(["one", "two"]);
    expect(quickSearchLibrary("by2").artists).toHaveLength(2);
    expect(quickSearchLibrary("by2").artists.find((item) => item.name === "BY2")?.trackCount).toBe(
      2,
    );
    expect(getLibraryStats().artistCount).toBe(2);
    expect(state.db!.prepare("SELECT artists FROM tracks WHERE id = ?").get("two")).toEqual({
      artists: '[{"name":" By2 "}]',
    });
  });

  it("通配符 % _ \\ 按字面匹配，不当作通配符", () => {
    insertRow({ id: "1", path: "C:\\m\\a_b.flac", title: "a_b" });
    insertRow({ id: "2", path: "C:\\m\\axb.flac", title: "axb" });
    insertRow({ id: "3", path: "C:\\m\\pct.flac", title: "50%off" });
    insertRow({ id: "4", path: "C:\\m\\pct2.flac", title: "50Xoff" });
    insertRow({ id: "5", path: "C:\\m\\bs.flac", title: "a\\b" });
    insertRow({ id: "6", path: "C:\\m\\bs2.flac", title: "aXb" });

    expect(quickSearchLibrary("_").tracks.map((t) => t.id)).toEqual(["1"]);
    expect(quickSearchLibrary("50%").tracks.map((t) => t.id)).toEqual(["3"]);
    expect(quickSearchLibrary("a\\b").tracks.map((t) => t.id)).toEqual(["5"]);
  });

  it("被 CUE 引用的容器整轨不出现在任何分组，虚拟分轨保留", () => {
    insertRow({
      id: "container",
      path: "C:\\m\\live.flac",
      title: "Live Album",
      artists: '[{"id":"ar","name":"Live Artist"}]',
      album: '{"name":"Live Album"}',
      cueAudioPath: "C:\\m\\live.flac",
    });
    insertRow({
      id: "cue-1",
      path: "C:\\m\\live.1.flac",
      title: "Live Track 1",
      artists: '[{"id":"ar","name":"Live Artist"}]',
      album: '{"name":"Live Album"}',
      cueAudioPath: "C:\\m\\live.flac",
    });
    insertRow({
      id: "normal",
      path: "C:\\m\\other.flac",
      title: "Live Together",
    });

    const res = quickSearchLibrary("live");
    expect(res.tracks.map((t) => t.id).sort()).toEqual(["cue-1", "normal"]);
    // 容器同名专辑与歌手聚合只来自可用曲目
    expect(res.albums.map((a) => a.name)).toEqual(["Live Album"]);
    expect(res.tracks.find((t) => t.id === "cue-1")?.quality).toBeUndefined();
    expect(res.artists.map((a) => a.name)).toEqual(["Live Artist"]);
  });

  it("三组结果均有 LIMIT 上界", () => {
    for (let i = 1; i <= 6; i++) {
      insertRow({
        id: `t${i}`,
        path: `C:\\m\\t${i}.flac`,
        title: `hit${i}`,
        artists: '[{"id":"ar","name":"common artist"}]',
        album: '{"name":"same album"}',
      });
    }
    for (let i = 1; i <= 4; i++) {
      insertRow({
        id: `al${i}`,
        path: `C:\\m\\al${i}.flac`,
        title: `album song ${i}`,
        album: `{"name":"专辑${i}"}`,
      });
    }
    for (let i = 1; i <= 4; i++) {
      insertRow({
        id: `ar${i}`,
        path: `C:\\m\\ar${i}.flac`,
        title: `artist song ${i}`,
        artists: `[{"id":"a${i}","name":"歌手${i}"}]`,
      });
    }

    const res = quickSearchLibrary("hit");
    expect(res.tracks).toHaveLength(5);
    const albumRes = quickSearchLibrary("专辑");
    expect(albumRes.albums).toHaveLength(3);
    const artistRes = quickSearchLibrary("歌手");
    expect(artistRes.artists).toHaveLength(3);
  });

  it("title 命中的曲目排在仅专辑/歌手命中的前面，分组按名称定序", () => {
    insertRow({
      id: "album-only",
      path: "C:\\m\\b.flac",
      title: "other song",
      album: '{"name":"blueberry"}',
      artists: '[{"id":"x","name":"z"}]',
    });
    insertRow({ id: "title-hit", path: "C:\\m\\a.flac", title: "blue" });
    insertRow({
      id: "al2",
      path: "C:\\m\\c.flac",
      title: "filler",
      album: '{"name":"ablue"}',
    });

    const res = quickSearchLibrary("blue");
    // title 命中排最前，其余按 t.id 字典序兜底
    expect(res.tracks.map((t) => t.id)).toEqual(["title-hit", "al2", "album-only"]);
    expect(res.albums.map((a) => a.name)).toEqual(["ablue", "blueberry"]);
  });
});
