/**
 * 动态封面 IPC
 *
 * 使用方键由渲染进程 sender.id 与 requestId 组成，实现窗口间隔离；
 * 窗口销毁时自动取消该窗口未退出的请求
 */

import { ipcMain } from "electron";
import type { WebContents } from "electron";
import {
  cancelMotionCover,
  cancelMotionCoverByPrefix,
  clearMotionCover,
  motionCoverStats,
  resolveMotionCover,
} from "@main/services/motionCover";
import type { Track } from "@shared/types/player";

/** 已挂接销毁清理的 sender id */
const watchedSenders = new Set<number>();

/** requestId 最大长度 */
const MAX_REQUEST_ID_LENGTH = 128;

/**
 * 归一化请求标识：非空字符串且不超过上限，否则回退默认组
 * @param requestId - 请求标识
 * @returns 有效标识
 */
const normalizeRequestId = (requestId: unknown): string =>
  typeof requestId === "string" && requestId.length > 0 && requestId.length <= MAX_REQUEST_ID_LENGTH
    ? requestId
    : "default";

/**
 * 组合使用方键
 * @param senderId - 渲染进程 sender id
 * @param requestId - 请求标识
 * @returns 使用方键
 */
const ownerKey = (senderId: number, requestId: unknown): string =>
  `${senderId}|${normalizeRequestId(requestId)}`;

/**
 * 首次使用时挂接 sender 销毁清理
 * @param sender - 渲染进程 WebContents
 */
const watchSender = (sender: WebContents): void => {
  if (watchedSenders.has(sender.id)) return;
  watchedSenders.add(sender.id);
  sender.once("destroyed", () => {
    cancelMotionCoverByPrefix(`${sender.id}|`);
    watchedSenders.delete(sender.id);
  });
};

/**
 * 曲目入参基本校验，主进程不信任渲染进程数据
 * @param track - 曲目
 * @returns 是否可用
 */
const isUsableTrack = (track: unknown): track is Track => {
  if (!track || typeof track !== "object") return false;
  const value = track as Partial<Track>;
  return (
    typeof value.id === "string" && typeof value.title === "string" && Array.isArray(value.artists)
  );
};

export const registerMotionCoverIpc = (): void => {
  ipcMain.handle("motionCover:resolve", (evt, track: unknown, requestId?: unknown) => {
    watchSender(evt.sender);
    if (!isUsableTrack(track)) return null;
    return resolveMotionCover(track, ownerKey(evt.sender.id, requestId));
  });
  ipcMain.handle("motionCover:cancel", (evt, requestId?: unknown) => {
    watchSender(evt.sender);
    cancelMotionCover(ownerKey(evt.sender.id, requestId));
  });
  ipcMain.handle("motionCover:stats", () => motionCoverStats());
  ipcMain.handle("motionCover:clear", () => clearMotionCover());
};
