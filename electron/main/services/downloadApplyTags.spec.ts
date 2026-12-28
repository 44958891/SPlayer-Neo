import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { DownloadRequest } from "@shared/types/download";
import type { Track } from "@shared/types/player";

/**
 * 下载标签映射（applyTags 经下载任务全链路验证）
 *
 * 关键约束：只写真实已有的信息；数值须为正整数且不超过 native writer 的 u32
 * 上限（越界会被 binding 整体拒绝）；embedMeta 关闭时任何元信息都不写
 */

const mocks = vi.hoisted(() => {
  const tasks = new Map<string, { status: string; errorCode?: string; tagWarning?: boolean }>();
  return {
    tasks,
    storeGet: vi.fn(),
    writeTrackTags: vi.fn(),
    probeTrackFile: vi.fn(),
    upsert: vi.fn((task: { taskId: string }) => tasks.set(task.taskId, task as never)),
    fetch: vi.fn(),
  };
});

vi.mock("electron", () => ({ app: { on: vi.fn() } }));
vi.mock("@main/store", () => ({ store: { get: mocks.storeGet } }));
vi.mock("@main/utils/config", () => ({
  getDownloadDir: () => dirs.download,
  getCoverCacheDir: () => dirs.cache,
  getAppCacheDir: () => dirs.cache,
}));
vi.mock("@main/utils/broadcast", () => ({ broadcast: vi.fn() }));
vi.mock("@main/utils/logger", () => ({
  downloadLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@main/utils/fetchBytes", () => ({ fetchBytes: vi.fn() }));
vi.mock("@main/services/streaming/mediaSource", () => ({ resolveStreamingMediaSource: vi.fn() }));
vi.mock("@main/database/downloads", () => ({
  upsert: mocks.upsert,
  listAll: () => [...mocks.tasks.values()],
  listCompletedByQuality: () => [],
  markInterrupted: vi.fn(),
  remove: vi.fn(),
  clearFinished: vi.fn(),
  findById: () => null,
  listCompletedPaths: () => [],
  listCompletedRecords: () => [],
  findCompletedByPath: () => null,
}));
vi.mock("@main/services/engine", () => ({
  getEngine: () => ({ writeTrackTags: mocks.writeTrackTags, probeTrackFile: mocks.probeTrackFile }),
}));

const dirs = { download: "", cache: "" };

/** 合成音频字节：首字节非 < { [ 即通过启发式，编解码真实性由 mock 探测承担 */
const AUDIO = new Uint8Array(2048);
AUDIO[0] = 0x49;

const makeResponse = (): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(AUDIO);
        controller.close();
      },
    }),
    {
      status: 200,
      headers: { "content-type": "audio/mpeg", "content-length": String(AUDIO.length) },
    },
  );

let enqueue: (req: DownloadRequest) => Promise<{ ok: boolean; reason?: string }>;

beforeAll(async () => {
  dirs.download = fs.mkdtempSync(path.join(os.tmpdir(), "dl-tags-"));
  dirs.cache = fs.mkdtempSync(path.join(os.tmpdir(), "dl-tags-cache-"));
  mocks.storeGet.mockImplementation((key: string) => {
    switch (key) {
      case "download.concurrency":
        return 1;
      case "download.folderScheme":
        return "none";
      case "download.fileTemplate":
        return "{artist} - {title}";
      case "download.overwritePolicy":
        return "rename";
      case "download.skipExistingLocal":
        return false;
      default:
        return undefined;
    }
  });
  mocks.writeTrackTags.mockResolvedValue([{ path: "x", success: true }]);
  mocks.probeTrackFile.mockResolvedValue({
    codec: "flac",
    sampleRate: 44100,
    bitsPerSample: 16,
    bitRate: 900000,
    channels: 2,
  });
  vi.stubGlobal("fetch", mocks.fetch);
  ({ enqueue } = await import("./downloadManager"));
});

afterEach(() => {
  mocks.fetch.mockReset();
});

const baseTrack = (id: string, over: Partial<Track> = {}): Track => ({
  id,
  source: "local",
  title: "测试曲",
  artists: [{ name: "歌手A" }],
  duration: 1000,
  ...over,
});

type ReqOverrides = Omit<Partial<DownloadRequest>, "track"> & { track?: Partial<Track> };

const baseReq = (id: string, over: ReqOverrides = {}): DownloadRequest => ({
  taskId: `task-${id}`,
  url: "https://synthetic.test/audio",
  qualityLevel: "lossless",
  tagOptions: {
    embedCover: false,
    embedMeta: true,
    embedLyric: false,
    writeLrc: false,
    saveTtml: false,
  },
  lyricFileFormat: "lrc",
  declaredFormat: "flac",
  ...over,
  track: baseTrack(id, over.track),
});

const waitForDone = async (id: string): Promise<void> => {
  await vi.waitFor(() => {
    const task = mocks.tasks.get(`task-${id}`);
    expect(task?.status === "done" || task?.status === "failed").toBe(true);
  });
  const task = mocks.tasks.get(`task-${id}`);
  if (task?.status === "failed") throw new Error(`任务失败: ${task.errorCode}`);
  expect(task?.status).toBe("done");
  expect(task?.tagWarning).toBe(false);
};

/** 取 writeTrackTags 收到的首个写请求（不含 path 的完整映射断言用 toEqual 严格匹配） */
const lastWriteRequest = (): Record<string, unknown> => {
  const calls = mocks.writeTrackTags.mock.calls;
  const req = calls[calls.length - 1][0][0] as Record<string, unknown>;
  return req;
};

describe("download applyTags 标签映射", () => {
  it("真实有值字段全部映射，track.year 优先于 album.year", async () => {
    const id = "full";
    mocks.fetch.mockResolvedValue(makeResponse());
    const res = await enqueue(
      baseReq(id, {
        track: {
          album: { name: "专辑名", artist: "专辑歌手", year: 2024 },
          track: 3,
          disc: 2,
          year: 2023,
          genre: "Pop",
        },
      }),
    );
    expect(res.ok).toBe(true);
    await waitForDone(id);
    expect(lastWriteRequest()).toEqual({
      path: expect.any(String),
      title: "测试曲",
      artist: "歌手A",
      album: "专辑名",
      albumArtist: "专辑歌手",
      year: 2023,
      genre: "Pop",
      trackNumber: 3,
      discNumber: 2,
    });
  });

  it("缺省字段不写入（含专辑无歌手/年份、title trim）", async () => {
    const id = "sparse";
    mocks.fetch.mockResolvedValue(makeResponse());
    await enqueue(baseReq(id, { track: { album: { name: "仅专辑名" }, title: "  空白  " } }));
    await waitForDone(id);
    expect(lastWriteRequest()).toEqual({
      path: expect.any(String),
      title: "空白",
      artist: "歌手A",
      album: "仅专辑名",
    });
  });

  it("track.year 缺省回退 album.year", async () => {
    const id = "albumyear";
    mocks.fetch.mockResolvedValue(makeResponse());
    await enqueue(baseReq(id, { track: { album: { name: "旧专辑", year: 1999 } } }));
    await waitForDone(id);
    expect(lastWriteRequest()).toEqual({
      path: expect.any(String),
      title: "测试曲",
      artist: "歌手A",
      album: "旧专辑",
      year: 1999,
    });
  });

  it("u32 越界与非正整数不写入，空 artist/genre 跳过", async () => {
    const id = "overflow";
    mocks.fetch.mockResolvedValue(makeResponse());
    await enqueue(
      baseReq(id, {
        track: { artists: [], year: 4294967296, track: 0, disc: -1, genre: "" },
      }),
    );
    await waitForDone(id);
    expect(lastWriteRequest()).toEqual({ path: expect.any(String), title: "测试曲" });
  });

  it("u32 上边界 4294967295 正常写入", async () => {
    const id = "boundary";
    mocks.fetch.mockResolvedValue(makeResponse());
    await enqueue(baseReq(id, { track: { track: 4294967295 } }));
    await waitForDone(id);
    expect(lastWriteRequest()).toEqual({
      path: expect.any(String),
      title: "测试曲",
      artist: "歌手A",
      trackNumber: 4294967295,
    });
  });

  it("embedMeta=false 时不写任何元信息；embedLyric 独立生效", async () => {
    const id = "nometa";
    mocks.fetch.mockResolvedValue(makeResponse());
    await enqueue(
      baseReq(id, {
        track: { album: { name: "专辑名", artist: "专辑歌手", year: 2024 } },
        tagOptions: {
          embedCover: false,
          embedMeta: false,
          embedLyric: true,
          writeLrc: false,
          saveTtml: false,
        },
        lyricText: "[00:01.000]歌词行",
      }),
    );
    await waitForDone(id);
    expect(lastWriteRequest()).toEqual({
      path: expect.any(String),
      lyrics: "[00:01.000]歌词行",
    });
  });
});
