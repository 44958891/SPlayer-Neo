/**
 * 播放控制聚合入口
 *
 * 把"外部来源"（系统媒体、HTTP/WS 外部 API、控制类插件）发起的播放控制
 * 收敛到一处：引擎直控 + 必要时通知渲染层补记账。
 * MV 会话期间直控被 gate 拦截：播放/暂停/跳转/音量转发给 MV 视频，
 * 停止先通知渲染层失效 MV 会话再释放音频，避免双音轨
 */

import { getPlayer } from "@main/services/engine";
import * as mvSession from "@main/services/mvSession";
import { sendToMain } from "@main/utils/broadcast";
import { toMs } from "@main/utils/time";
import type { ShuffleMode, RepeatMode, Track } from "@shared/types/player";

/**
 * 跳转（毫秒）
 *
 * 返回的 Promise 透传引擎结果：WS/REST 等外部入口据此反馈失败；插件侧即发即忘，自行忽略即可。
 * MV 会话期间转发给视频，立即完成。
 * @param positionMs - 目标位置（毫秒）
 */
const seek = (positionMs: number): Promise<void> => {
  if (mvSession.isActive()) {
    mvSession.forwardSeek(positionMs);
    return Promise.resolve();
  }
  sendToMain("player:event", { type: "seek", data: { position: positionMs } });
  return getPlayer().seek(positionMs / 1000);
};

export const playerControl = {
  play: (): void => {
    if (mvSession.isActive()) {
      mvSession.forwardPlay();
      return;
    }
    void getPlayer()
      .play()
      .catch(() => {});
  },
  pause: (): void => {
    if (mvSession.isActive()) {
      mvSession.forwardPause();
      return;
    }
    getPlayer().pause();
  },
  stop: (): void => {
    if (mvSession.isActive()) {
      // 真实用户音频操作：先让渲染层失效并退出 MV，再释放音频
      mvSession.notifyUserAudioExit();
      mvSession.autoReleaseForUserAudio();
    }
    getPlayer().stop();
  },
  next: (): void => sendToMain("player:event", { type: "next" }),
  prev: (): void => sendToMain("player:event", { type: "prev" }),
  toggleLike: (): void => sendToMain("player:event", { type: "toggleLike" }),
  setShuffle: (mode: ShuffleMode): void =>
    sendToMain("player:event", { type: "setShuffle", data: { mode } }),
  setRepeat: (mode: RepeatMode): void =>
    sendToMain("player:event", { type: "setRepeat", data: { mode } }),
  playTrack: (track: Track): void =>
    sendToMain("player:event", { type: "playTrack", data: { track } }),
  addToQueue: (tracks: Track[], position: "next" | "end"): void =>
    sendToMain("player:event", { type: "addToQueue", data: { tracks, position } }),
  seek,
  setVolume: (volume: number): void => {
    if (mvSession.isActive()) {
      mvSession.forwardVolume(volume);
      return;
    }
    getPlayer().setVolume(volume);
  },
  /** 当前播放进度（毫秒） */
  getPosition: (): number => toMs(getPlayer().getPosition()),
};
