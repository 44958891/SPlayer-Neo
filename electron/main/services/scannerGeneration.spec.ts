// @vitest-environment node
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { JsScanEvent, JsScannedTrack } from "@splayer/audio-engine";
import type { Track } from "@shared/types/player";

const state = vi.hoisted(() => ({
  scanHandler: null as ((event: JsScanEvent) => void) | null,
  engineCancel: vi.fn(),
  stat: vi.fn(),
  broadcast: vi.fn(),
  upsertTracks: vi.fn(),
  deleteTracksByPaths: vi.fn(),
  getCueTrackPathsByDirs: vi.fn((): string[] => []),
  getAllTracks: vi.fn((): Track[] => []),
  readFileAutoEncoding: vi.fn(),
  getCueAudioPath: vi.fn(),
  parseCueSheet: vi.fn(),
  extractCuePath: vi.fn((): string | null => null),
}));

vi.mock("electron", () => ({ app: { getPath: () => "." } }));
vi.mock("@electron-toolkit/utils", () => ({ is: { dev: false } }));
vi.mock("@main/utils/logger", () => ({
  libraryLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@main/utils/broadcast", () => ({ broadcast: state.broadcast }));
vi.mock("@main/utils/protocol", () => ({ toCacheUrl: (v: string) => v }));
vi.mock("@main/utils/config", () => ({ getCoverCacheDir: () => undefined, isWin: false }));
vi.mock("./engine", () => ({
  getEngine: () => ({
    scanDirs: (_dirs: string[], handler: (event: JsScanEvent) => void) => {
      state.scanHandler = handler;
    },
    cancelScan: state.engineCancel,
  }),
}));
vi.mock("./cue", () => ({
  getCueAudioPath: state.getCueAudioPath,
  parseCueSheet: state.parseCueSheet,
  extractCuePath: state.extractCuePath,
}));
vi.mock("@main/utils/encoding", () => ({ readFileAutoEncoding: state.readFileAutoEncoding }));
vi.mock("node:fs/promises", () => ({ default: { stat: state.stat } }));
vi.mock("@main/database", () => ({
  getAllTracks: state.getAllTracks,
  upsertTracks: state.upsertTracks,
  deleteTracksByPaths: state.deleteTracksByPaths,
  getFileRecords: () => [],
  getCueTrackPathsByDirs: state.getCueTrackPathsByDirs,
}));
vi.mock("@main/store", () => ({ store: { get: () => [] } }));

import { cancelScan, isScanning, startScan } from "./scanner";

const CUE = "C:\\music\\full.cue";
const AUDIO = "C:\\music\\full.flac";

/** 构造容器整轨库行 */
const container = (over: Partial<Track> = {}): Track =>
  ({
    id: "container",
    source: "local",
    path: AUDIO,
    title: "full",
    artists: [],
    duration: 600000,
    fileSize: 200,
    mtime: 999,
    ...over,
  }) as Track;

/** 构造既有 CUE 分轨库行 */
const segment = (over: Partial<Track> = {}): Track =>
  ({
    id: "seg",
    source: "local",
    path: `${CUE}||T1`,
    cuePath: CUE,
    cueAudioPath: AUDIO,
    cueStartMs: 0,
    cueEndMs: 600000,
    title: "T1",
    artists: [],
    duration: 600000,
    fileSize: 200,
    mtime: 5,
    ...over,
  }) as Track;

/** 构造解析出的分轨 */
const cueTrack = (over: Partial<Track> = {}): Track =>
  ({
    id: "seg",
    path: `${CUE}||T1`,
    cuePath: CUE,
    cueAudioPath: AUDIO,
    cueStartMs: 0,
    cueEndMs: 600000,
    title: "T1",
    artists: [],
    duration: 600000,
    ...over,
  }) as Track;

/** 构造 Rust 扫描结果（progress 批次用） */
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

const doneEvent = (over: Partial<JsScanEvent> = {}): JsScanEvent =>
  ({
    eventType: "done",
    total: 1,
    scanned: 1,
    cueFiles: [],
    removedPaths: [],
    unavailableDirs: [],
    ...over,
  }) as JsScanEvent;

/** 排空微任务队列，让 finishScan 的异步链走完 */
const flush = async (): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

describe("扫描代次守卫与 CUE 音频印章复核", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.scanHandler = null;
    state.getCueTrackPathsByDirs.mockReturnValue([]);
    state.getAllTracks.mockReturnValue([]);
    state.extractCuePath.mockReturnValue(null);
  });
  afterEach(() => {
    cancelScan();
  });

  it("取消后迟到的 done 收尾不写回任何数据，也不广播完成", async () => {
    state.getAllTracks.mockReturnValue([container()]);
    state.readFileAutoEncoding.mockResolvedValue("CONTENT");
    state.getCueAudioPath.mockReturnValue(AUDIO);
    state.parseCueSheet.mockReturnValue([cueTrack()]);
    // stat 挂起，制造「收尾进行到一半时取消」的窗口
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    state.stat.mockImplementation(async () => {
      await gate;
      return { mtimeMs: 5, size: 1, ctimeMs: 1 };
    });

    startScan(["C:\\music"]);
    state.scanHandler!(doneEvent({ cueFiles: [CUE] }));
    cancelScan();
    release();
    await flush();

    expect(state.upsertTracks).not.toHaveBeenCalled();
    expect(state.deleteTracksByPaths).not.toHaveBeenCalled();
    expect(state.broadcast).not.toHaveBeenCalledWith(
      "library:scanProgress",
      expect.objectContaining({ phase: "done" }),
    );
    expect(isScanning()).toBe(false);
  });

  it("取消后开启新一轮扫描：旧收尾既不复位扫描状态也不写回", async () => {
    state.getAllTracks.mockReturnValue([container()]);
    state.readFileAutoEncoding.mockResolvedValue("CONTENT");
    state.getCueAudioPath.mockReturnValue(AUDIO);
    state.parseCueSheet.mockReturnValue([cueTrack()]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    state.stat.mockImplementation(async () => {
      await gate;
      return { mtimeMs: 5, size: 1, ctimeMs: 1 };
    });

    startScan(["C:\\music"]);
    state.scanHandler!(doneEvent({ cueFiles: [CUE] }));
    cancelScan();
    startScan(["C:\\music2"]);
    expect(isScanning()).toBe(true);
    release();
    await flush();

    // 旧收尾被代次作废：新扫描不受影响
    expect(state.upsertTracks).not.toHaveBeenCalled();
    expect(isScanning()).toBe(true);

    // 新扫描正常收尾
    state.scanHandler!(doneEvent({ total: 0, scanned: 0 }));
    await flush();
    expect(isScanning()).toBe(false);
    expect(state.broadcast).toHaveBeenCalledWith("library:scanProgress", {
      phase: "done",
      total: 0,
      scanned: 0,
    });
    expect(state.upsertTracks).not.toHaveBeenCalled();
  });

  it("取消后的滞后 progress 批次被丢弃，取消前的批次照常写库", () => {
    startScan(["C:\\music"]);
    state.scanHandler!({
      eventType: "progress",
      total: 1,
      scanned: 0,
      tracks: [scanned()],
    } as JsScanEvent);
    expect(state.upsertTracks).toHaveBeenCalledTimes(1);
    expect(state.broadcast).toHaveBeenCalledWith(
      "library:scanProgress",
      expect.objectContaining({ phase: "scanning", scanned: 0 }),
    );

    cancelScan();
    state.scanHandler!({
      eventType: "progress",
      total: 1,
      scanned: 1,
      tracks: [scanned({ path: "C:\\music\\b.flac" })],
    } as JsScanEvent);
    expect(state.upsertTracks).toHaveBeenCalledTimes(1);
    expect(state.broadcast).toHaveBeenCalledTimes(1);
  });

  it("收尾抛错时由当前代次复位扫描状态", async () => {
    state.stat.mockRejectedValue(new Error("boom"));
    state.getAllTracks.mockReturnValue([container()]);
    startScan(["C:\\music"]);
    state.scanHandler!(doneEvent({ cueFiles: [CUE] }));
    await flush();
    expect(isScanning()).toBe(false);
  });

  it("cue 未变且音频印章一致时跳过解析", async () => {
    state.getAllTracks.mockReturnValue([container(), segment()]);
    state.stat.mockResolvedValue({ mtimeMs: 5, size: 1, ctimeMs: 1 });
    startScan(["C:\\music"]);
    state.scanHandler!(doneEvent({ cueFiles: [CUE] }));
    await flush();
    expect(state.readFileAutoEncoding).not.toHaveBeenCalled();
    expect(state.upsertTracks).not.toHaveBeenCalled();
    expect(state.deleteTracksByPaths).not.toHaveBeenCalled();
    expect(isScanning()).toBe(false);
  });

  it("cue 未变但音频已被替换（时长/大小与分轨解析时不符）时重新解析分轨", async () => {
    // 容器行已被本次扫描刷新为新音频（时长 600000 / 大小 200），旧分轨还是旧音频的印章（500000 / 100）
    state.getAllTracks.mockReturnValue([
      container({ duration: 600000, fileSize: 200 }),
      segment({ cueEndMs: 500000, duration: 500000, fileSize: 100 }),
    ]);
    state.stat.mockResolvedValue({ mtimeMs: 5, size: 1, ctimeMs: 1 });
    state.readFileAutoEncoding.mockResolvedValue("CONTENT");
    state.getCueAudioPath.mockReturnValue(AUDIO);
    state.parseCueSheet.mockReturnValue([cueTrack({ cueEndMs: 600000, duration: 600000 })]);
    startScan(["C:\\music"]);
    state.scanHandler!(doneEvent({ cueFiles: [CUE] }));
    await flush();

    expect(state.readFileAutoEncoding).toHaveBeenCalledWith(CUE);
    expect(state.upsertTracks).toHaveBeenCalledTimes(1);
    const [upsert] = state.upsertTracks.mock.calls[0][0] as Array<Record<string, unknown>>;
    expect(upsert).toMatchObject({ path: `${CUE}||T1`, duration: 600000, fileSize: 200, mtime: 5 });
    expect(state.deleteTracksByPaths).not.toHaveBeenCalled();
  });

  it("cue 未变且容器行缺失时按原样保留分轨", async () => {
    state.getAllTracks.mockReturnValue([segment({ cueAudioPath: "C:\\gone\\x.flac" })]);
    state.stat.mockResolvedValue({ mtimeMs: 5, size: 1, ctimeMs: 1 });
    startScan(["C:\\music"]);
    state.scanHandler!(doneEvent({ cueFiles: [CUE] }));
    await flush();
    expect(state.readFileAutoEncoding).not.toHaveBeenCalled();
    expect(state.upsertTracks).not.toHaveBeenCalled();
  });
});
