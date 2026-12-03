/**
 * MV IPC
 *
 * 检索/详情/取链/评论经中央 mvProviders 按平台分发，错误已在服务层脱敏后抛出；
 * 收藏落 SQLite mv_favorites；下载任务完全独立于音频 downloadManager，
 * 由主进程自行解析取流地址，渲染层只能指定 MV 身份与画质
 */

import { ipcMain, dialog } from "electron";
import { addMvFavorite, listMvFavorites, removeMvFavorite } from "@main/database/mvFavorites";
import * as mvDownloadManager from "@main/services/mvDownloadManager";
import { getMvComments, getMvInfo, getMvPlayback, searchMvs } from "@main/services/mvProviders";
import type { MvCommentQuery, MvDownloadRequest, MvInfo, MvReference } from "@shared/types/mv";
import type { Platform } from "@shared/types/platform";

export const registerMvIpc = (): void => {
  ipcMain.handle("mv:listFavorites", () => listMvFavorites());
  ipcMain.handle("mv:addFavorite", (_evt, info: MvInfo) => addMvFavorite(info));
  ipcMain.handle("mv:removeFavorite", (_evt, ref: MvReference) => removeMvFavorite(ref));

  ipcMain.handle("mv:search", (_evt, source: Platform, keywords: string) =>
    searchMvs(source, keywords),
  );
  ipcMain.handle("mv:info", (_evt, ref: MvReference) => getMvInfo(ref));
  ipcMain.handle("mv:playback", (_evt, ref: MvReference) => getMvPlayback(ref));
  ipcMain.handle("mv:comments", (_evt, query: MvCommentQuery) => getMvComments(query));

  ipcMain.handle("mv:listDownloads", () => mvDownloadManager.list());
  ipcMain.handle("mv:startDownload", (_evt, req: MvDownloadRequest) =>
    mvDownloadManager.startDownload(req),
  );
  ipcMain.handle("mv:cancelDownload", (_evt, id: string) => mvDownloadManager.cancel(id));
  ipcMain.handle("mv:openDownloadFolder", (_evt, id: string) => mvDownloadManager.openFolder(id));

  ipcMain.handle("mv:pickDownloadDir", async () => {
    const result = await dialog.showOpenDialog({
      title: "选择 MV 下载目录",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    return result.filePaths[0];
  });
};
