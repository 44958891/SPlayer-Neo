// @vitest-environment node
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCode } from "@shared/types/errors";
import type { DownloadRequest, DownloadResolution, DownloadTask } from "@shared/types/download";

const state = vi.hoisted(() => ({
  db: null as Database.Database | null,
  downloadDir: "",
  cacheDir: "",
  probe: vi.fn(),
}));
vi.mock("@main/database/index", () => ({ getDb: () => state.db }));
vi.mock("electron", () => ({ app: { on: vi.fn() } }));
vi.mock("@main/store", () => ({
  store: {
    get: (key: string) => {
      const table: Record<string, unknown> = {
        "download.folderScheme": "none",
        "download.fileTemplate": "{title}",
        "download.overwritePolicy": "overwrite",
        "download.concurrency": 1,
        "download.skipExistingLocal": false,
      };
      return table[key];
    },
  },
}));
vi.mock("@main/utils/config", () => ({
  getDownloadDir: () => state.downloadDir,
  getCoverCacheDir: () => state.cacheDir,
  getAppCacheDir: () => state.cacheDir,
}));
vi.mock("@main/utils/broadcast", () => ({ broadcast: vi.fn() }));
vi.mock("@main/utils/logger", () => ({
  downloadLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@main/services/engine", () => ({
  getEngine: () => ({ probeTrackFile: state.probe }),
}));
vi.mock("@main/utils/fetchBytes", () => ({ fetchBytes: vi.fn() }));
vi.mock("@main/services/streaming/mediaSource", () => ({
  resolveStreamingMediaSource: vi.fn(),
}));

import * as db from "@main/database/downloads";
import { cancel, enqueue, submitResolution } from "./downloadManager";

/** 构建缺 URL 的下载请求（等待渲染层 download:resolve 解析） */
const buildRequest = (taskId: string, withUrl = false): DownloadRequest => ({
  taskId,
  track: { source: "netease", id: taskId, title: taskId, artists: [], duration: 200000 },
  url: withUrl ? "https://music/audio" : undefined,
  qualityLevel: "lossless",
  tagOptions: {
    embedCover: false,
    embedMeta: false,
    embedLyric: false,
    writeLrc: false,
    saveTtml: false,
  },
  lyricFileFormat: "lrc",
});

/** 轮询等待任务进入指定状态（下载链路含真实 fs I/O，需让事件循环推进） */
const waitStatus = async (taskId: string, ...statuses: string[]): Promise<DownloadTask> => {
  await vi.waitFor(
    () => {
      expect(statuses).toContain(db.findById(taskId)?.status);
    },
    { timeout: 10000 },
  );
  return db.findById(taskId)!;
};

describe("渲染层解析超时释放下载槽位", () => {
  beforeEach(async () => {
    // 只伪造解析超时的定时器；其余走真实事件循环，保证 fs I/O 正常推进
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    state.db = new Database(":memory:");
    state.db.exec(`
      CREATE TABLE download_tasks (
        task_id TEXT PRIMARY KEY, track_json TEXT NOT NULL, quality_level TEXT NOT NULL,
        quality_selection TEXT, target_dir TEXT, replace_source_path TEXT, min_level TEXT,
        status TEXT NOT NULL, received INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0,
        file_path TEXT, error_code TEXT, tag_warning INTEGER NOT NULL DEFAULT 0,
        probed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, finished_at INTEGER
      );
    `);
    state.downloadDir = await fsp.mkdtemp(path.join(os.tmpdir(), "splayer-dl-resolve-"));
    state.cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "splayer-dl-cache-"));
    state.probe.mockReset().mockResolvedValue({
      codec: "flac",
      sampleRate: 44100,
      bitsPerSample: 16,
      bitRate: 900000,
      channels: 2,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(Buffer.alloc(64, 1), {
            headers: { "content-type": "audio/flac", "content-length": "64" },
          }),
      ),
    );
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await fsp.rm(state.downloadDir, { recursive: true, force: true });
    await fsp.rm(state.cacheDir, { recursive: true, force: true });
  });

  it("解析超时按 URL_RESOLVE_FAILED 结算，槽位释放后排队任务继续下载", async () => {
    await enqueue(buildRequest("t-timeout"));
    await waitStatus("t-timeout", "downloading");
    // 并发 1：第二个任务排队，等第一个超时后接续
    await enqueue(buildRequest("t-next", true));

    await vi.advanceTimersByTimeAsync(30000);
    const failed = await waitStatus("t-timeout", "failed");
    expect(failed.errorCode).toBe(ErrorCode.URL_RESOLVE_FAILED);

    const next = await waitStatus("t-next", "done");
    expect(fs.existsSync(next.filePath!)).toBe(true);
  });

  it("超时前回传解析结果则正常完成，超时定时器不再误伤", async () => {
    await enqueue(buildRequest("t-ok"));
    await waitStatus("t-ok", "downloading");
    submitResolution("t-ok", { url: "https://music/audio" } satisfies DownloadResolution);
    await waitStatus("t-ok", "done");
    // 推进过超时点也不改变已完成的任务
    await vi.advanceTimersByTimeAsync(30000);
    expect(db.findById("t-ok")?.status).toBe("done");
  });

  it("取消等待解析的任务立即按取消结算", async () => {
    await enqueue(buildRequest("t-cancel"));
    await waitStatus("t-cancel", "downloading");
    cancel("t-cancel");
    await waitStatus("t-cancel", "canceled");
    // 超时定时器已被中止回调清理，推进超时点不改变状态
    await vi.advanceTimersByTimeAsync(30000);
    expect(db.findById("t-cancel")?.status).toBe("canceled");
  });
});
