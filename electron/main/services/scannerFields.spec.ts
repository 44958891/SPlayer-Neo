// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({ app: { getPath: () => "." } }));
vi.mock("@electron-toolkit/utils", () => ({ is: { dev: false } }));
vi.mock("@main/utils/logger", () => ({
  libraryLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@main/utils/broadcast", () => ({ broadcast: vi.fn() }));
vi.mock("@main/utils/protocol", () => ({ toCacheUrl: (v: string) => v }));
vi.mock("@main/utils/config", () => ({ getCoverCacheDir: () => undefined, isWin: false }));
vi.mock("./engine", () => ({ getEngine: vi.fn() }));
vi.mock("./cue", () => ({
  getCueAudioPath: vi.fn(),
  parseCueSheet: vi.fn(),
  extractCuePath: vi.fn(),
}));
vi.mock("@main/utils/encoding", () => ({ readFileAutoEncoding: vi.fn() }));
vi.mock("@main/database", () => ({
  getAllTracks: () => [],
  upsertTracks: vi.fn(),
  deleteTracksByPaths: vi.fn(),
  getFileRecords: () => [],
  getCueTrackPathsByDirs: () => [],
}));
vi.mock("@main/store", () => ({ store: { get: () => [] } }));

import { scannedToUpsert } from "./scanner";
import type { JsScannedTrack } from "@splayer/audio-engine";

/** 构造扫描结果，缺省字段按可选覆盖 */
const scanned = (over: Partial<JsScannedTrack> = {}): JsScannedTrack =>
  ({
    path: "C:\\music\\a.flac",
    title: "song",
    artist: "artist",
    album: "专辑",
    track: 7,
    duration: 200,
    codec: "flac",
    sampleRate: 44100,
    bitRate: 900000,
    channels: 2,
    bitsPerSample: 16,
    fileSize: 1024,
    mtime: 1,
    ctime: 1,
    ...over,
  }) as JsScannedTrack;

describe("scannedToUpsert 碟号/年份/流派映射", () => {
  it("扫描结果 disc/genre 落 Upsert，年份并入 album JSON", () => {
    const upsert = scannedToUpsert(scanned({ disc: 2, year: 2023, genre: "Pop" }));
    expect(upsert.disc).toBe(2);
    expect(upsert.genre).toBe("Pop");
    expect(upsert.album).toEqual({ name: "专辑", year: 2023 });
    expect(upsert.track).toBe(7);
  });

  it("缺碟号/流派/年份时不编造字段", () => {
    const upsert = scannedToUpsert(scanned({ album: "" }));
    expect(upsert.disc).toBeUndefined();
    expect(upsert.genre).toBeUndefined();
    expect(upsert.album).toBeUndefined();
  });
});
