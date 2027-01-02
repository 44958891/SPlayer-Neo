// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const { ipcOns, refreshTrayMock, refreshLocaleMock } = vi.hoisted(() => ({
  /** ipcMain.on 捕获表 */
  ipcOns: new Map<string, (...args: unknown[]) => void>(),
  refreshTrayMock: vi.fn(),
  refreshLocaleMock: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { getPath: (name: string) => `/fake-${name}`, relaunch: vi.fn(), exit: vi.fn() },
  clipboard: { writeBuffer: vi.fn(), writeText: vi.fn() },
  dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
  ipcMain: {
    handle: vi.fn(),
    on: (channel: string, handler: (...args: unknown[]) => void) => {
      ipcOns.set(channel, handler);
    },
  },
  net: { fetch: vi.fn() },
  shell: { showItemInFolder: vi.fn(), openPath: vi.fn() },
}));

vi.mock("node:fs/promises", () => ({ readFile: vi.fn(), stat: vi.fn(), writeFile: vi.fn() }));
vi.mock("node:fs", () => ({ existsSync: vi.fn(() => false) }));
vi.mock("font-list", () => ({ getFonts: vi.fn(async () => [] as string[]) }));
// 语言模块保持真实实现，验证白名单在 IPC 入口的行为
vi.mock("@main/utils/logger", () => ({
  systemLog: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@main/utils/config", () => ({ isWin: true, isMac: false }));
vi.mock("@main/services/tray", () => ({ refreshTray: refreshTrayMock }));
vi.mock("@main/services/thumbar", () => ({
  getThumbar: () => ({ refreshLocale: refreshLocaleMock }),
}));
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
import { setLocale } from "@main/utils/i18n";

/** system:setLocale 已注册的真实 handler */
const setLocaleHandler = (): ((evt: unknown, locale: unknown) => void) => {
  const handler = ipcOns.get("system:setLocale");
  if (!handler) throw new Error("system:setLocale handler 未注册");
  return handler as (evt: unknown, locale: unknown) => void;
};

describe("system:setLocale 运行时校验", () => {
  beforeEach(() => {
    ipcOns.clear();
    refreshTrayMock.mockReset();
    refreshLocaleMock.mockReset();
    setLocale("zh-CN");
    registerSystemIpc();
  });

  it("合法语言切换触发托盘与缩略栏刷新", () => {
    const handler = setLocaleHandler();
    handler({}, "en-US");
    expect(refreshTrayMock).toHaveBeenCalledOnce();
    expect(refreshLocaleMock).toHaveBeenCalledOnce();
    handler({}, "en-US");
    expect(refreshTrayMock).toHaveBeenCalledOnce();
  });

  it("非法语言值静默忽略，不刷新托盘也不抛异常", () => {
    const handler = setLocaleHandler();
    for (const value of ["fr-FR", "en-us", "", null, 42, { locale: "en-US" }, ["en-US"]]) {
      expect(() => handler({}, value)).not.toThrow();
    }
    expect(refreshTrayMock).not.toHaveBeenCalled();
    expect(refreshLocaleMock).not.toHaveBeenCalled();
    // 非法值不污染状态，后续合法切换仍生效
    handler({}, "en-US");
    expect(refreshTrayMock).toHaveBeenCalledOnce();
  });
});
