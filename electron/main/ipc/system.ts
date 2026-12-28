import { app, clipboard, dialog, ipcMain, net, shell } from "electron";
import { readFile, stat, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, basename, normalize, extname } from "node:path";
import { pathToFileURL } from "node:url";
import type { Track } from "@shared/types/player";
import { getFonts } from "font-list";
import type { LocaleCode } from "@shared/types/settings";
import { setLocale } from "@main/utils/i18n";
import { systemLog } from "@main/utils/logger";
import { isWin, isMac } from "@main/utils/config";
import { refreshTray } from "@main/services/tray";
import { getThumbar } from "@main/services/thumbar";
import { getMainWindow, focusMainWindow } from "@main/window";
import { fetchBytes } from "@main/utils/fetchBytes";
import { logsDir } from "@main/utils/paths";
import { consumePendingOrpheusUrl } from "@main/services/orpheus";
import { consumePendingAudioFiles } from "@main/services/externalFile";
import { testNetworkProxy } from "@main/utils/proxy";
import { store } from "@main/store";
import { lookupDownloadedFile } from "@main/services/downloadManager";

/**
 * 注册系统相关的 IPC 事件
 */
export const registerSystemIpc = (): void => {
  ipcMain.on("ping", () => systemLog.debug("pong"));

  // 渲染层拉取冷启动暂存的 orpheus 唤起 URL
  ipcMain.handle("system:consumePendingProtocolUrl", () => consumePendingOrpheusUrl());

  // 渲染层拉取冷启动暂存的外部音频文件列表
  ipcMain.handle("system:consumePendingAudioFiles", () => consumePendingAudioFiles());

  // 切换开发者工具
  ipcMain.handle("system:toggleDevTools", () => {
    const win = getMainWindow();
    if (win) {
      const wc = win.webContents;
      wc.isDevToolsOpened() ? wc.closeDevTools() : wc.openDevTools({ mode: "detach" });
    }
  });

  // 在文件管理器中显示文件
  ipcMain.handle("system:showInExplorer", (_event, filePath: string) => {
    shell.showItemInFolder(filePath);
  });

  ipcMain.handle("system:copyTrackFile", async (_event, track: Track): Promise<boolean> => {
    try {
      const filePath =
        track.source === "local"
          ? (track.cueAudioPath ?? track.path)
          : await lookupDownloadedFile(track);
      if (!filePath) return false;
      if (track.source === "local") {
        const file = await stat(filePath);
        if (!file.isFile() || file.size === 0) return false;
      }

      if (isWin) {
        clipboard.writeBuffer("FileNameW", Buffer.from(`${normalize(filePath)}\0`, "utf16le"));
      } else {
        const url = pathToFileURL(filePath).href;
        clipboard.writeBuffer(
          isMac ? "public.file-url" : "text/uri-list",
          Buffer.from(isMac ? url : `${url}\r\n`),
        );
      }
      return true;
    } catch (error) {
      systemLog.error("复制歌曲文件失败", error);
      return false;
    }
  });

  // 打开日志目录
  ipcMain.handle("system:openLogsDir", () => shell.openPath(logsDir));

  // 切换主进程语言
  ipcMain.on("system:setLocale", (_event, locale: LocaleCode) => {
    if (setLocale(locale)) {
      refreshTray();
      getThumbar()?.refreshLocale();
    }
  });

  // 显示并聚焦主窗口
  ipcMain.handle("system:focusMainWindow", () => focusMainWindow());

  // 在主窗口打开设置弹窗
  ipcMain.handle("system:openSettings", (_event, category?: string, highlight?: string) => {
    focusMainWindow();
    getMainWindow()?.webContents.send("system:openSettings", { category, highlight });
  });

  // 获取系统已安装字体
  let fontsCache: Promise<string[]> | null = null;
  ipcMain.handle("system:listFonts", (): Promise<string[]> => {
    if (!fontsCache) {
      fontsCache = getFonts({ disableQuoting: true }).catch((err) => {
        systemLog.error("[system] listFonts failed", err);
        fontsCache = null;
        return [];
      });
    }
    return fontsCache;
  });

  // 重启应用
  ipcMain.handle("system:relaunch", () => {
    store.flushImmediate();
    app.relaunch();
    app.exit(0);
  });

  // 测试当前网络代理
  ipcMain.handle("system:testNetworkProxy", () => testNetworkProxy());

  // 把封面图 URL 拉成字节回渲染层
  // 用于 canvas 取色等需要绕过跨域 tainted 的场景；限定 image/* 响应
  ipcMain.handle("system:fetchRemoteBytes", async (_event, url: string) => {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
      return { success: false, error: "无效的 URL" };
    }
    const buf = await fetchBytes(url, { requireImage: true });
    return { success: true, data: buf };
  });

  // 解析短链跳转：跟随重定向拿最终地址（163cn.tv 等），最多 5 跳
  ipcMain.handle("system:resolveRedirect", async (_event, url: string) => {
    if (typeof url !== "string" || !/^https?:\/\//i.test(url)) {
      return { success: false, error: "invalid url" };
    }
    try {
      let current = url;
      for (let hop = 0; hop < 5; hop++) {
        const res = await net.fetch(current, { redirect: "follow" });
        const final = res.url;
        if (!final || final === current) break;
        current = final;
      }
      return { success: true, url: current };
    } catch (error) {
      systemLog.error("[system] resolveRedirect failed", error);
      return { success: false, error: String(error) };
    }
  });

  // 打开并读取文本文件（歌单备份导入）；返回文本内容
  ipcMain.handle(
    "system:openTextFile",
    async (_event, filters?: { name: string; exts: string[] }) => {
      try {
        const result = await dialog.showOpenDialog({
          properties: ["openFile"],
          filters: filters?.exts?.length
            ? [{ name: filters.name, extensions: filters.exts }]
            : undefined,
        });
        if (result.canceled || result.filePaths.length === 0)
          return { success: false, canceled: true };
        const content = await readFile(result.filePaths[0], "utf-8");
        return { success: true, content, path: result.filePaths[0] };
      } catch (error) {
        systemLog.error("[system] openTextFile failed", error);
        return { success: false, error: String(error) };
      }
    },
  );

  // 保存文件：传入 title 时弹出保存对话框让用户选择位置，否则直接写入下载目录
  ipcMain.handle(
    "system:saveFile",
    async (
      _event,
      data: ArrayBuffer,
      fileName: string,
      options?: { title?: string },
    ): Promise<{ success: boolean; path?: string; canceled?: boolean; error?: string }> => {
      try {
        // 只取末段并清洗非法字符
        const safeName = basename(fileName)
          .replace(/[\\/:*?"<>|]/g, " ")
          .trim();
        if (!safeName || safeName === "." || safeName === "..") {
          return { success: false, error: "invalid file name" };
        }
        if (options?.title) {
          const ext = extname(safeName).slice(1);
          const result = await dialog.showSaveDialog({
            title: options.title,
            defaultPath: join(app.getPath("downloads"), safeName),
            filters: ext ? [{ name: ext.toUpperCase(), extensions: [ext] }] : undefined,
          });
          if (result.canceled || !result.filePath) return { success: false, canceled: true };
          await writeFile(result.filePath, Buffer.from(data));
          return { success: true, path: result.filePath };
        }
        const dir = app.getPath("downloads");
        const dot = safeName.lastIndexOf(".");
        const base = dot > 0 ? safeName.slice(0, dot) : safeName;
        const ext = dot > 0 ? safeName.slice(dot) : "";
        let target = join(dir, safeName);
        for (let seq = 2; existsSync(target); seq++) {
          target = join(dir, `${base} (${seq})${ext}`);
        }
        await writeFile(target, Buffer.from(data));
        return { success: true, path: target };
      } catch (error) {
        systemLog.error("[system] saveFile failed", error);
        return { success: false, error: String(error) };
      }
    },
  );
};
