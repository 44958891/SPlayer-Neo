// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { ipcHandlers, dirHolder, recordMap, storeGetMock } = vi.hoisted(() => ({
  /** ipcMain.handle 捕获表 */
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  dirHolder: { dir: "" },
  recordMap: new Map<string, string | null>(),
  storeGetMock: vi.fn(),
}));

vi.mock("electron", () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, handler);
    }),
  },
  dialog: { showOpenDialog: vi.fn() },
}));

vi.mock("@main/apis/netease", () => ({
  callNetease: vi.fn(),
  getNeteaseCookies: vi.fn(() => ({})),
}));

vi.mock("@main/database/motionCoverCache", () => ({
  getMotionCoverRecord: vi.fn((key: string) =>
    recordMap.has(key) ? (recordMap.get(key) as string | null) : undefined,
  ),
  setMotionCoverRecord: vi.fn((key: string, value: string | null) => {
    recordMap.set(key, value);
  }),
  clearMotionCoverCache: vi.fn(() => recordMap.clear()),
}));

vi.mock("@main/store", () => ({
  store: { get: storeGetMock, set: vi.fn() },
}));

vi.mock("@main/utils/config", () => ({
  getAppCacheDir: () => path.join(dirHolder.dir, "app"),
  getCoverCacheDir: () => path.join(dirHolder.dir, "covers"),
  getArtistCacheDir: () => path.join(dirHolder.dir, "artists"),
  getBackgroundsDir: () => path.join(dirHolder.dir, "backgrounds"),
  getSongCacheDir: () => path.join(dirHolder.dir, "songs"),
  getMotionCoverCacheDir: () => dirHolder.dir,
}));

vi.mock("@main/utils/logger", () => ({
  systemLog: { info: vi.fn(), error: vi.fn() },
  motionCoverLog: { info: vi.fn(), warn: vi.fn() },
}));

vi.mock("@main/utils/protocol", () => ({
  toCacheUrl: (filePath: string) => `cache://motion-covers/${path.basename(filePath)}`,
}));

vi.mock("@main/utils/paths", () => ({
  defaultCacheDir: path.join(dirHolder.dir, "default"),
}));

vi.mock("@main/services/playerPreload", () => ({ cancelPreparedTrack: vi.fn() }));
vi.mock("@main/services/engine", () => ({ syncCoverCacheDir: vi.fn() }));
vi.mock("@main/database", () => ({
  getDb: () => ({ prepare: () => ({ get: () => ({ total: 0 }) }) }),
}));
vi.mock("@main/database/lyricCache", () => ({ clearLyricCache: vi.fn() }));
vi.mock("@main/database/lyricTtmlCache", () => ({ clearLyricTtmlCache: vi.fn() }));
vi.mock("@main/database/lyricMatchCache", () => ({ clearLyricMatchCache: vi.fn() }));
vi.mock("@main/services/songCache", () => ({
  stats: () => ({ count: 0, size: 0 }),
  clearAll: vi.fn(async () => []),
  reloadDir: vi.fn(),
  lookup: vi.fn(async () => null),
  lookupInfo: vi.fn(async () => null),
  fetchAsync: vi.fn(async () => null),
  cancel: vi.fn(),
}));

import { registerCacheIpc } from "./cache";
import { registerMotionCoverIpc } from "./motionCover";
import { motionCoverStats } from "@main/services/motionCover";
import { clipFileName, writeClipAtomic } from "@main/services/motionCover/cacheStore";
import type { Track } from "@shared/types/player";

/** 仓库根目录 */
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

/**
 * 模拟 IPC 事件占位（仅承载 sender 元数据，不参与被测逻辑）
 * @returns 事件对象
 */
const senderEvent = (): unknown => ({ sender: { id: 1, once: vi.fn() } });

/** 静默 MP4 成品字节（moov 单 vide 轨 + mdat） */
const silentClip = (): Uint8Array => {
  const box = (type: string, body: Uint8Array): Uint8Array => {
    const buf = new Uint8Array(8 + body.length);
    new DataView(buf.buffer).setUint32(0, buf.length);
    for (let i = 0; i < 4; i++) buf[4 + i] = type.charCodeAt(i);
    buf.set(body, 8);
    return buf;
  };
  const u32 = (value: number): Uint8Array => {
    const out = new Uint8Array(4);
    new DataView(out.buffer).setUint32(0, value);
    return out;
  };
  const ascii = (text: string): Uint8Array => Uint8Array.from(text, (ch) => ch.charCodeAt(0));
  return Uint8Array.from([
    ...box("ftyp", Uint8Array.from([...ascii("isom"), ...u32(0)])),
    ...box(
      "moov",
      box(
        "trak",
        box("mdia", box("hdlr", Uint8Array.from([...u32(0), ...u32(0), ...ascii("vide")]))),
      ),
    ),
    ...box("mdat", new Uint8Array(64)),
  ]);
};

/**
 * 递归列出目录下的 .ts 文件
 * @param dir - 目录
 * @returns 文件绝对路径列表
 */
const listTsFiles = async (dir: string): Promise<string[]> => {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await listTsFiles(full)));
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
};

describe("IPC 注册完整性（防漏接回归）", () => {
  it("preload 每个被调用通道都有主进程注册", async () => {
    const preload = await fs.readFile(path.join(repoRoot, "electron/preload/index.ts"), "utf8");
    const invoked = new Set<string>();
    for (const match of preload.matchAll(/ipcRenderer\.invoke(?:<[^>]*>)?\(\s*["']([^"']+)["']/g)) {
      invoked.add(match[1]);
    }
    for (const match of preload.matchAll(/ipcRenderer\.send\(\s*["']([^"']+)["']/g)) {
      invoked.add(match[1]);
    }
    expect(invoked.size).toBeGreaterThan(0);

    const sources = await listTsFiles(path.join(repoRoot, "electron/main"));
    const registered = new Set<string>();
    for (const file of sources) {
      if (file.includes(".spec.")) continue;
      const text = await fs.readFile(file, "utf8");
      for (const match of text.matchAll(/ipcMain\.(?:handle|on)\(\s*["']([^"']+)["']/g)) {
        registered.add(match[1]);
      }
    }
    const missing = [...invoked].filter((channel) => !registered.has(channel));
    expect(missing).toEqual([]);
  });

  it("ipc 目录下每个 register*Ipc 导出都被 index.ts 导入并调用", async () => {
    const files = await fs.readdir(path.join(repoRoot, "electron/main/ipc"));
    const index = await fs.readFile(path.join(repoRoot, "electron/main/ipc/index.ts"), "utf8");
    const names: string[] = [];
    for (const name of files) {
      if (!name.endsWith(".ts") || name.endsWith(".spec.ts")) continue;
      const text = await fs.readFile(path.join(repoRoot, "electron/main/ipc", name), "utf8");
      for (const match of text.matchAll(/export const (register\w*Ipc)\b/g)) {
        names.push(match[1]);
      }
    }
    expect(names.length).toBeGreaterThan(10);
    const missing = names.filter(
      (name) => !index.includes(`import { ${name} }`) || !index.includes(`${name}()`),
    );
    expect(missing).toEqual([]);
  });
});

describe("缓存管理与动态封面 service 集成", () => {
  beforeEach(async () => {
    ipcHandlers.clear();
    recordMap.clear();
    storeGetMock.mockReset();
    storeGetMock.mockImplementation((key: string) =>
      key === "motionCover"
        ? { enabled: false, sourcePriority: ["netease"], cacheLimitMb: 512 }
        : undefined,
    );
    dirHolder.dir = await fs.mkdtemp(path.join(os.tmpdir(), "motion-cover-wiring-"));
    registerCacheIpc();
    registerMotionCoverIpc();
  });

  it("cache:getStats 包含 motionCovers 类别且统计真实字节", async () => {
    const file = await writeClipAtomic(
      dirHolder.dir,
      clipFileName("https://x/y.mp4"),
      silentClip(),
    );
    const stats = (await ipcHandlers.get("cache:getStats")?.()) as {
      id: string;
      path: string;
      size: number;
    }[];
    const motion = stats.find((item) => item.id === "motionCovers");
    expect(motion).toBeTruthy();
    expect(motion?.path).toBe(dirHolder.dir);
    expect(motion?.size).toBeGreaterThan(0);
    await fs.rm(file, { force: true });
  });

  it("cache:clear(motionCovers) 清空文件与匹配记录", async () => {
    await writeClipAtomic(dirHolder.dir, clipFileName("https://x/y.mp4"), silentClip());
    recordMap.set("netease|1", "https://x/y.mp4");
    await ipcHandlers.get("cache:clear")?.(senderEvent(), "motionCovers");
    expect(await fs.readdir(dirHolder.dir)).toEqual([]);
    expect(recordMap.size).toBe(0);
    const after = await motionCoverStats();
    expect(after).toEqual({ count: 0, totalBytes: 0 });
  });

  it("motionCover IPC 通道端到端可用：stats/resolve/cancel/clear", async () => {
    await writeClipAtomic(dirHolder.dir, clipFileName("https://x/y.mp4"), silentClip());
    const stats = (await ipcHandlers.get("motionCover:stats")?.()) as { count: number };
    expect(stats.count).toBe(1);
    const track = {
      id: "1",
      source: "netease",
      title: "t",
      artists: [{ id: "1", name: "a" }],
    } as unknown as Track;
    const sender = { id: 7, once: vi.fn() };
    // 设置未开启：resolve 直接返回 null 且不发网络请求
    const result = await ipcHandlers.get("motionCover:resolve")?.({ sender }, track, "req-1");
    expect(result).toBeNull();
    // cancel 为纯 void 通道，仅确认调用不抛错
    expect(ipcHandlers.get("motionCover:cancel")?.({ sender }, "req-1")).toBeUndefined();
    const removed = (await ipcHandlers.get("motionCover:clear")?.()) as number;
    expect(removed).toBe(1);
    expect(sender.once).toHaveBeenCalledWith("destroyed", expect.any(Function));
  });
});
