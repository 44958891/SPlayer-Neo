// @vitest-environment node
import fsp from "node:fs/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DownloadTask } from "@shared/types/download";

const state = vi.hoisted(() => ({
  db: null as Database.Database | null,
  downloadDir: "",
  cacheDir: "",
  warn: vi.fn(),
}));
vi.mock("@main/database/index", () => ({ getDb: () => state.db }));
vi.mock("electron", () => ({ app: { on: vi.fn() } }));
vi.mock("@main/store", () => ({ store: { get: () => null } }));
vi.mock("@main/utils/config", () => ({
  getDownloadDir: () => state.downloadDir,
  getCoverCacheDir: () => state.cacheDir,
  getAppCacheDir: () => state.cacheDir,
}));
vi.mock("@main/utils/broadcast", () => ({ broadcast: vi.fn() }));
vi.mock("@main/utils/logger", () => ({
  downloadLog: { info: vi.fn(), warn: state.warn, error: vi.fn() },
}));
vi.mock("@main/services/engine", () => ({ getEngine: () => ({}) }));
vi.mock("@main/utils/fetchBytes", () => ({ fetchBytes: vi.fn() }));
vi.mock("@main/services/streaming/mediaSource", () => ({
  resolveStreamingMediaSource: vi.fn(),
}));

import * as db from "@main/database/downloads";
import { remove } from "./downloadManager";

/** 插入一条已完成任务，filePath 指向真实临时文件 */
const insertDone = (taskId: string, filePath: string): DownloadTask => ({
  taskId,
  status: "done",
  qualityLevel: "lossless",
  received: 1,
  total: 1,
  createdAt: 1,
  finishedAt: 2,
  filePath,
  track: { source: "netease", id: taskId, title: "song", artists: [], duration: 1000 },
});

/** 排空微任务，让 remove 触发的异步删除走完 */
const flush = async (): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

describe("下载记录删除与共享文件保留", () => {
  beforeEach(async () => {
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
    state.downloadDir = await fsp.mkdtemp(path.join(os.tmpdir(), "splayer-dl-remove-"));
    state.cacheDir = await fsp.mkdtemp(path.join(os.tmpdir(), "splayer-dl-cache-"));
    state.warn.mockClear();
  });
  afterEach(async () => {
    await fsp.rm(state.downloadDir, { recursive: true, force: true });
    await fsp.rm(state.cacheDir, { recursive: true, force: true });
  });

  it("两个任务共享同一落盘路径时，删除一条只移记录，文件与歌词附档保留", async () => {
    const shared = path.join(state.downloadDir, "shared.flac");
    await fsp.writeFile(shared, "audio");
    const lrc = path.join(state.downloadDir, "shared.lrc");
    await fsp.writeFile(lrc, "lyric");
    db.upsert(insertDone("t-a", shared));
    db.upsert(insertDone("t-b", shared));

    remove("t-a");
    await flush();

    // 记录删除，另一条记录与物理文件/附档原样保留
    expect(db.findById("t-a")).toBeNull();
    expect(db.findById("t-b")?.status).toBe("done");
    expect(fs.existsSync(shared)).toBe(true);
    expect(fs.existsSync(lrc)).toBe(true);
  });

  it("无共享引用时删除记录会连带删除音频与歌词附档", async () => {
    const audio = path.join(state.downloadDir, "solo.flac");
    const lrc = path.join(state.downloadDir, "solo.lrc");
    const ttml = path.join(state.downloadDir, "solo.ttml");
    await fsp.writeFile(audio, "audio");
    await fsp.writeFile(lrc, "lyric");
    await fsp.writeFile(ttml, "ttml");
    db.upsert(insertDone("t-c", audio));

    remove("t-c");
    await flush();

    await vi.waitFor(() => {
      expect(db.findById("t-c")).toBeNull();
      expect(fs.existsSync(audio)).toBe(false);
      expect(fs.existsSync(lrc)).toBe(false);
      expect(fs.existsSync(ttml)).toBe(false);
    });
  });

  it("文件被占用删除失败时记录告警且记录照常移除，不静默当成功", async () => {
    const audio = path.join(state.downloadDir, "busy.flac");
    await fsp.writeFile(audio, "audio");
    db.upsert(insertDone("t-d", audio));
    const realUnlink = fsp.unlink.bind(fsp);
    const spy = vi.spyOn(fsp, "unlink").mockImplementation(async (target: unknown) => {
      if (target === audio) {
        throw Object.assign(new Error("EBUSY: resource busy"), { code: "EBUSY" });
      }
      return realUnlink(target as Parameters<typeof realUnlink>[0]);
    });

    remove("t-d");
    await flush();

    spy.mockRestore();
    expect(fs.existsSync(audio)).toBe(true);
    expect(db.findById("t-d")).toBeNull();
    expect(state.warn).toHaveBeenCalledWith(
      expect.stringContaining("删除文件失败"),
      expect.anything(),
    );
  });
});
