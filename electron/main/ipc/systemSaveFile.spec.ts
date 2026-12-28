// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import { basename, dirname, join } from "node:path";

const { ipcHandles, ipcOns, existingFiles, writeFileMock, showSaveDialogMock, downloadsDir } =
  vi.hoisted(() => ({
    /** ipcMain.handle 捕获表 */
    ipcHandles: new Map<string, (...args: unknown[]) => unknown>(),
    /** ipcMain.on 捕获表 */
    ipcOns: new Map<string, (...args: unknown[]) => void>(),
    /** 模拟磁盘上已存在的文件集合，驱动 existsSync 与去重 */
    existingFiles: new Set<string>(),
    /** fs/promises writeFile 捕获 */
    writeFileMock: vi.fn(),
    /** dialog.showSaveDialog 捕获 */
    showSaveDialogMock: vi.fn(),
    /** 模拟下载目录，全程不触达真实磁盘 */
    downloadsDir: "/fake-downloads",
  }));

vi.mock("electron", () => ({
  app: {
    getPath: (name: string) => (name === "downloads" ? downloadsDir : `/fake-${name}`),
    relaunch: vi.fn(),
    exit: vi.fn(),
  },
  clipboard: { writeBuffer: vi.fn(), writeText: vi.fn() },
  dialog: { showSaveDialog: showSaveDialogMock, showOpenDialog: vi.fn() },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      ipcHandles.set(channel, handler);
    },
    on: (channel: string, handler: (...args: unknown[]) => void) => {
      ipcOns.set(channel, handler);
    },
  },
  net: { fetch: vi.fn() },
  shell: { showItemInFolder: vi.fn(), openPath: vi.fn() },
}));

vi.mock("node:fs/promises", () => ({
  readFile: vi.fn(),
  stat: vi.fn(),
  writeFile: writeFileMock,
}));

vi.mock("node:fs", () => ({
  existsSync: (target: string) => existingFiles.has(target),
}));

vi.mock("font-list", () => ({ getFonts: vi.fn(async () => [] as string[]) }));
vi.mock("@main/utils/i18n", () => ({ setLocale: vi.fn(() => true) }));
vi.mock("@main/utils/logger", () => ({
  systemLog: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@main/utils/config", () => ({ isWin: true, isMac: false }));
vi.mock("@main/services/tray", () => ({ refreshTray: vi.fn() }));
vi.mock("@main/services/thumbar", () => ({ getThumbar: () => undefined }));
vi.mock("@main/window", () => ({ getMainWindow: () => undefined, focusMainWindow: vi.fn() }));
vi.mock("@main/utils/fetchBytes", () => ({ fetchBytes: vi.fn() }));
vi.mock("@main/utils/paths", () => ({ logsDir: "/fake-logs" }));
vi.mock("@main/services/orpheus", () => ({ consumePendingOrpheusUrl: () => null }));
vi.mock("@main/services/externalFile", () => ({ consumePendingAudioFiles: () => [] }));
vi.mock("@main/utils/proxy", () => ({ testNetworkProxy: vi.fn() }));
vi.mock("@main/store", () => ({
  store: { get: vi.fn(), set: vi.fn(), flushImmediate: vi.fn() },
}));
vi.mock("@main/services/downloadManager", () => ({ lookupDownloadedFile: vi.fn() }));

import { registerSystemIpc } from "./system";
import { systemLog } from "@main/utils/logger";

/** 模拟 IPC 事件占位，仅承载 sender 元数据 */
const event = { sender: { id: 1 } };

/**
 * 构造待写入的 ArrayBuffer
 * @param text - 文本内容
 * @returns 对应的 ArrayBuffer
 */
const toArrayBuffer = (text: string): ArrayBuffer => {
  const view = new TextEncoder().encode(text);
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
};

/**
 * 取 system:saveFile 已注册的真实 handler
 * @returns handler 函数
 */
const saveFileHandler = () => {
  const handler = ipcHandles.get("system:saveFile");
  if (!handler) throw new Error("system:saveFile handler 未注册");
  return handler as (
    evt: unknown,
    data: ArrayBuffer,
    fileName: string,
    options?: { title?: string },
  ) => Promise<{ success: boolean; path?: string; canceled?: boolean; error?: string }>;
};

/**
 * 最近一次 writeFile 的目标路径
 * @returns 目标路径
 */
const lastWriteTarget = (): string => {
  const calls = writeFileMock.mock.calls;
  return calls[calls.length - 1]?.[0] as string;
};

/**
 * 最近一次 writeFile 的内容
 * @returns utf8 文本
 */
const lastWriteContent = (): string =>
  Buffer.from(writeFileMock.mock.calls.at(-1)?.[1] as ArrayBuffer).toString("utf8");

describe("system:saveFile", () => {
  beforeEach(() => {
    ipcHandles.clear();
    ipcOns.clear();
    existingFiles.clear();
    writeFileMock.mockReset();
    writeFileMock.mockResolvedValue(undefined);
    showSaveDialogMock.mockReset();
    registerSystemIpc();
  });

  it("旧签名 saveFile(data, filename) 直写下载目录且不弹对话框", async () => {
    const result = await saveFileHandler()(event, toArrayBuffer("hello"), "song.mp3");
    expect(result).toEqual({ success: true, path: join(downloadsDir, "song.mp3") });
    expect(showSaveDialogMock).not.toHaveBeenCalled();
    expect(writeFileMock).toHaveBeenCalledTimes(1);
    expect(lastWriteTarget()).toBe(join(downloadsDir, "song.mp3"));
    expect(lastWriteContent()).toBe("hello");
  });

  it("直写模式下同名文件去重为 (2) (3) 后缀", async () => {
    existingFiles.add(join(downloadsDir, "song.mp3"));
    const first = await saveFileHandler()(event, toArrayBuffer("a"), "song.mp3");
    expect(first).toEqual({ success: true, path: join(downloadsDir, "song (2).mp3") });
    expect(lastWriteTarget()).toBe(join(downloadsDir, "song (2).mp3"));

    existingFiles.add(join(downloadsDir, "song (2).mp3"));
    const second = await saveFileHandler()(event, toArrayBuffer("b"), "song.mp3");
    expect(second).toEqual({ success: true, path: join(downloadsDir, "song (3).mp3") });
    expect(lastWriteTarget()).toBe(join(downloadsDir, "song (3).mp3"));
    expect(lastWriteContent()).toBe("b");
    expect(writeFileMock).toHaveBeenCalledTimes(2);
  });

  it("options.title 弹出保存对话框并把内容写到用户选择路径", async () => {
    const chosen = join(downloadsDir, "chosen", "lyrics.srt");
    showSaveDialogMock.mockResolvedValue({ canceled: false, filePath: chosen });
    const result = await saveFileHandler()(event, toArrayBuffer("[00:01]hi"), "lyrics.srt", {
      title: "导出歌词",
    });
    expect(result).toEqual({ success: true, path: chosen });
    expect(showSaveDialogMock).toHaveBeenCalledTimes(1);
    expect(showSaveDialogMock.mock.calls[0][0]).toEqual({
      title: "导出歌词",
      defaultPath: join(downloadsDir, "lyrics.srt"),
      filters: [{ name: "SRT", extensions: ["srt"] }],
    });
    expect(writeFileMock).toHaveBeenCalledTimes(1);
    expect(lastWriteTarget()).toBe(chosen);
    expect(lastWriteContent()).toBe("[00:01]hi");
  });

  it("title 模式下无扩展名的文件名不传 filters", async () => {
    showSaveDialogMock.mockResolvedValue({ canceled: false, filePath: join(downloadsDir, "x") });
    await saveFileHandler()(event, toArrayBuffer("d"), "README", { title: "保存" });
    expect(showSaveDialogMock.mock.calls[0][0]).toMatchObject({ filters: undefined });
  });

  it("用户取消对话框时不写盘且返回 canceled", async () => {
    showSaveDialogMock.mockResolvedValue({ canceled: true, filePath: undefined });
    const result = await saveFileHandler()(event, toArrayBuffer("x"), "song.mp3", {
      title: "保存",
    });
    expect(result).toEqual({ success: false, canceled: true });
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("对话框未返回 filePath 时同样按取消处理", async () => {
    showSaveDialogMock.mockResolvedValue({ canceled: false, filePath: undefined });
    const result = await saveFileHandler()(event, toArrayBuffer("x"), "song.mp3", {
      title: "保存",
    });
    expect(result).toEqual({ success: false, canceled: true });
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("非法文件名直接失败且不写盘", async () => {
    for (const name of ["", ".", "..", "   "]) {
      const result = await saveFileHandler()(event, toArrayBuffer("x"), name);
      expect(result).toEqual({ success: false, error: "invalid file name" });
    }
    expect(writeFileMock).not.toHaveBeenCalled();
    expect(showSaveDialogMock).not.toHaveBeenCalled();
  });

  it("路径清洗：剥离目录段与非法字符，写入始终落在下载目录内", async () => {
    const result = await saveFileHandler()(event, toArrayBuffer("x"), "../../evil.txt");
    expect(result.success).toBe(true);
    expect(lastWriteTarget()).toBe(join(downloadsDir, "evil.txt"));

    const cleaned = await saveFileHandler()(event, toArrayBuffer("x"), "re:port*?.txt");
    expect(cleaned.success).toBe(true);
    expect(lastWriteTarget()).toBe(join(downloadsDir, "re port  .txt"));

    const nested = await saveFileHandler()(event, toArrayBuffer("x"), "a/b/../../c.mp3");
    expect(nested.success).toBe(true);
    expect(lastWriteTarget()).toBe(join(downloadsDir, "c.mp3"));

    for (const name of ["..\\..\\evil.txt", "dir\\sub\\x.mp3", "../../again.txt"]) {
      const res = await saveFileHandler()(event, toArrayBuffer("x"), name);
      expect(res.success).toBe(true);
      const target = lastWriteTarget();
      expect(dirname(target)).toBe(dirname(join(downloadsDir, "placeholder")));
      expect(basename(target)).not.toMatch(/[/\\]/);
    }
    if (process.platform === "win32") {
      const res = await saveFileHandler()(event, toArrayBuffer("x"), "..\\..\\evil.txt");
      expect(lastWriteTarget()).toBe(join(downloadsDir, "evil.txt"));
      expect(res.path).toBe(join(downloadsDir, "evil.txt"));
    }
  });

  it("直写 writeFile 抛错时返回失败并记录日志，不伪成功", async () => {
    writeFileMock.mockRejectedValueOnce(new Error("EACCES: permission denied"));
    const result = await saveFileHandler()(event, toArrayBuffer("x"), "song.mp3");
    expect(result.success).toBe(false);
    expect(result.path).toBeUndefined();
    expect(result.error).toContain("EACCES");
    expect(vi.mocked(systemLog.error)).toHaveBeenCalled();
  });

  it("title 模式 writeFile 抛错时同样返回失败", async () => {
    showSaveDialogMock.mockResolvedValue({
      canceled: false,
      filePath: join(downloadsDir, "y.mp3"),
    });
    writeFileMock.mockRejectedValueOnce(new Error("EACCES: permission denied"));
    const result = await saveFileHandler()(event, toArrayBuffer("x"), "song.mp3", {
      title: "保存",
    });
    expect(result.success).toBe(false);
    expect(result.canceled).toBeUndefined();
    expect(result.error).toContain("EACCES");
  });

  it("showSaveDialog 抛错时返回失败且不写盘", async () => {
    showSaveDialogMock.mockRejectedValue(new Error("dialog boom"));
    const result = await saveFileHandler()(event, toArrayBuffer("x"), "song.mp3", {
      title: "保存",
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain("dialog boom");
    expect(writeFileMock).not.toHaveBeenCalled();
  });
});
