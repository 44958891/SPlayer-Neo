import { ipcMain } from "electron";
import { getStatus } from "@main/services/neteaseScrobble";

/** 注册只读网易云打卡状态 IPC */
export const registerNeteaseScrobbleIpc = (): void => {
  ipcMain.handle("neteaseScrobble:getStatus", () => getStatus());
};
