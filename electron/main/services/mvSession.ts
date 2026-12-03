/**
 * MV 互斥会话（主进程门控）
 *
 * MV 播放期间音频引擎处于静音保流（共享）或已释放（独占）状态，
 * SMTC/托盘/窗口标题临时切换为 MV 元数据；
 * 外部直控（SMTC/托盘/HTTP 插件）经 playerControl 的 gate 转发为 mv* 事件，
 * 渲染层真实用户音频操作通过 player:* IPC 到达时在这里自动解除门控
 */

import { sendToMain } from "@main/utils/broadcast";
import { getPlayer } from "@main/services/engine";
import * as mediaService from "@main/services/media";
import { setTrayPlayState, setTraySongName } from "@main/services/tray";
import { getThumbar } from "@main/services/thumbar";
import { getMainWindow } from "@main/window";
import { artistNames } from "@main/utils/metadata";
import { toMs } from "@main/utils/time";
import { playerLog } from "@main/utils/logger";
import { store } from "@main/store";
import type { Track } from "@shared/types/player";
import type { Platform } from "@shared/types/platform";

/** 进入会话所需的 MV 身份 */
export interface MvIdentity {
  source?: Platform;
  vid: string;
  title: string;
  /** 展示用歌手名列表 */
  artists: string[];
}

/** 渲染层进入 MV 会话的载荷 */
export interface MvEnterPayload {
  /** 渲染层进入请求属主 ID（自增），主进程在请求接收时更新 active owner */
  ownerId: number;
  mv: MvIdentity;
  /** 快照权威曲目元数据，退出时用于恢复 SMTC；本地无元数据场景可为 null */
  track: Track | null;
}

/** 渲染层离开 MV 会话的载荷 */
export interface MvLeavePayload {
  /** 进入时下发的会话代次 */
  generation: number;
  /** 进入令牌的属主 ID；与当前 active owner 不符的迟到清理直接忽略 */
  ownerId: number;
  /** 是否按快照恢复播放（用户音频操作已使其失效时为 false） */
  resume: boolean;
}

/** MV 视频播放状态同步载荷 */
export interface MvStatePayload {
  playing: boolean;
  positionMs: number;
  durationMs: number;
}

/** 主进程建门时捕获的音频快照（权威值，渲染层恢复以此为准） */
export interface MvSnapshotView {
  /** 快照位置（毫秒） */
  positionMs: number;
  /** 快照时是否在播放 */
  playing: boolean;
  /** 快照音量（0~1） */
  volume: number;
  /** 快照曲目元数据 */
  track: Track | null;
}

/** 进入结果 */
export interface MvEnterResult {
  /** 会话代次，离开时回传校验 */
  generation: number;
  /** 是否共享模式（静音保流）；独占模式为 false */
  shared: boolean;
  /** 快照时引擎音量，供 MV 视频初始化音量 */
  volume: number;
  /** 建门时的音频快照；同代次幂等放行时返回首次快照 */
  snapshot: MvSnapshotView;
}

/** 音频释放回调，由 ipc/player 注入以复用 loadSeq/streaming/preload 清理 */
export type ReleaseAudioHook = (shared: boolean) => void;

interface MvSnapshot {
  volume: number;
  playing: boolean;
  positionMs: number;
  durationMs: number;
  track: Track | null;
  /** 进入时的窗口标题，用于原样恢复 */
  header: string;
}

interface ActiveMvSession {
  /** 当前属主请求 ID（渲染层自增），请求接收时更新为最新 */
  ownerId: number;
  generation: number;
  shared: boolean;
  snapshot: MvSnapshot;
  mv: MvIdentity;
}

let active: ActiveMvSession | null = null;

/** 会话代次发生器：单调递增，避免同毫秒 Date.now 碰撞 */
let generationSeq = 0;

/** 当前是否处于 MV 互斥会话 */
export const isActive = (): boolean => active !== null;

/**
 * 清空门控状态（应用退出时调用；测试用于隔离）
 * 不做任何音频/SMTC 恢复：调用方保证退出路径自行收尾
 */
export const disposeMvSession = (): void => {
  active = null;
};

/** 当前会话代次，未激活时为 null */
export const activeGeneration = (): number | null => active?.generation ?? null;

/**
 * 进入 MV 会话：快照原曲状态并释放音频、SMTC 切为 MV 元数据
 *
 * 已有会话时幂等：仅更新 MV 元数据并沿用原代次（路由内切 vid 不重置快照）
 * @param payload - MV 身份与快照曲目
 * @param releaseAudio - 按模式释放音频的回调（共享=静音保流，独占=stop）
 * @returns 会话代次与模式
 */
export const enter = (payload: MvEnterPayload, releaseAudio: ReleaseAudioHook): MvEnterResult => {
  const inst = getPlayer();
  if (active) {
    // 幂等放行：ownership 仍按请求接收顺序更新为最新，迟到页面的 leave 将被拒绝
    active.ownerId = payload.ownerId;
    active.mv = payload.mv;
    applyMvMedia(active);
    return {
      generation: active.generation,
      shared: active.shared,
      volume: active.snapshot.volume,
      snapshot: snapshotView(active),
    };
  }
  const status = inst.getStatus();
  const shared = store.get("player.audioOutputMode") !== "exclusive";
  const snapshot: MvSnapshot = {
    volume: inst.getVolume(),
    playing: status.state === "playing",
    positionMs: toMs(status.position),
    durationMs: toMs(inst.getDuration()),
    track: payload.track,
    header: getMainWindow()?.getTitle() ?? "",
  };
  const generation = ++generationSeq;
  active = { ownerId: payload.ownerId, generation, shared, snapshot, mv: payload.mv };
  releaseAudio(shared);
  playerLog.info(`MV 会话进入（${shared ? "共享静音保流" : "独占释放"}）vid=${payload.mv.vid}`);
  applyMvMedia(active);
  return { generation, shared, volume: snapshot.volume, snapshot: snapshotView(active) };
};

/**
 * 离开 MV 会话并按需恢复原曲
 *
 * 代次不匹配的迟到 leave 直接忽略，不触碰新会话的门控与音量；
 * 匹配时解除门控并恢复音量，渲染层以 resume=false 表示用户音频已接管；
 * 独占模式的曲目重载由渲染层完成
 * @param payload - 会话代次与是否续播
 * @returns 是否确实存在过活动会话
 */
export const leave = (payload: MvLeavePayload): boolean => {
  const session = active;
  if (!session) return false;
  // 代次或属主不匹配：迟到的旧页面 leave 不得解除新会话的门控或恢复音量
  // （同代次下先后两个页面请求共用代次，只有 active owner 的 leave 有效）
  if (payload.generation !== session.generation || payload.ownerId !== session.ownerId) {
    return false;
  }
  active = null;
  const inst = getPlayer();
  try {
    if (session.shared) inst.setVolume(session.snapshot.volume);
    // 独占模式流已释放，续播由渲染层重载完成，这里只处理共享模式
    const shouldResume = session.shared && payload.resume && session.snapshot.playing;
    if (shouldResume) void inst.play().catch(() => {});
    restoreSnapshotMedia(session, undefined);
  } catch (error) {
    playerLog.warn("MV 会话恢复原曲状态失败:", error);
  }
  playerLog.info(`MV 会话离开（resume=${payload.resume}）vid=${session.mv.vid}`);
  return true;
};

/**
 * 渲染层发起真实音频操作（load/play/pause/stop/seek/setVolume）时的自动解除
 *
 * 关闭门控并恢复音量，SMTC 元数据交由随后的正常播放流程重写
 */
export const autoReleaseForUserAudio = (): void => {
  const session = active;
  if (!session) return;
  active = null;
  try {
    if (session.shared) getPlayer().setVolume(session.snapshot.volume);
  } catch (error) {
    playerLog.warn("MV 会话自动解除时恢复音量失败:", error);
  }
  playerLog.info("MV 会话因用户音频操作自动解除");
};

/**
 * MV 视频状态同步到 SMTC/托盘
 * @param payload - 播放状态与进度（毫秒）
 */
export const updateState = (payload: MvStatePayload): void => {
  if (!active) return;
  mediaService.setPlayState({ status: payload.playing ? "Playing" : "Paused" });
  mediaService.setTimeline({
    currentMs: payload.positionMs,
    totalMs: payload.durationMs,
  });
  getThumbar()?.updateThumbar(payload.playing);
  setTrayPlayState(payload.playing ? "playing" : "paused");
};

/** 提取会话音频快照的对外视图 */
const snapshotView = (session: ActiveMvSession): MvSnapshotView => ({
  positionMs: session.snapshot.positionMs,
  playing: session.snapshot.playing,
  volume: session.snapshot.volume,
  track: session.snapshot.track,
});

/** SMTC 元数据切换为 MV 身份（标题/歌手/时长），封面暂缺省 */
const applyMvMedia = (session: ActiveMvSession): void => {
  const header = session.mv.artists.length
    ? `${session.mv.title} - ${session.mv.artists.join("/")}`
    : session.mv.title;
  mediaService.setMetadata({
    title: session.mv.title,
    artists: session.mv.artists,
    album: "",
    durationMs: undefined,
  });
  mediaService.setPlayState({ status: "Paused" });
  getMainWindow()?.setTitle(header);
  setTraySongName(header);
};

/**
 * 恢复进入前的 SMTC/托盘/窗口标题
 * @param session - 已结束的活动会话
 * @param resumePlaying - undefined 表示按快照播放状态恢复；null 表示不改动播放状态
 */
const restoreSnapshotMedia = (
  session: ActiveMvSession,
  resumePlaying: boolean | undefined | null,
): void => {
  const track = session.snapshot.track;
  if (track) {
    const header = formatArtistsHeader(track);
    mediaService.setMetadata({
      title: track.title,
      artists: artistNames(track.artists),
      album: track.album?.name ?? "",
      coverUrl: /^(https?):\/\//i.test(track.coverOriginal ?? track.cover ?? "")
        ? (track.coverOriginal ?? track.cover)
        : undefined,
      durationMs: session.snapshot.durationMs,
    });
    getMainWindow()?.setTitle(header || session.snapshot.header);
    setTraySongName(header || session.snapshot.header);
  } else {
    getMainWindow()?.setTitle(session.snapshot.header);
    setTraySongName(session.snapshot.header);
  }
  if (resumePlaying !== null) {
    const playing = resumePlaying ?? session.snapshot.playing;
    mediaService.setPlayState({ status: playing ? "Playing" : "Paused" });
    mediaService.setTimeline({
      currentMs: session.snapshot.positionMs,
      totalMs: session.snapshot.durationMs,
    });
    getThumbar()?.updateThumbar(playing);
    setTrayPlayState(playing ? "playing" : "paused");
  }
};

/** 拼接"标题 - 歌手"窗口标题 */
const formatArtistsHeader = (track: Track): string => {
  const artistText = artistNames(track.artists).join("/");
  return artistText ? `${track.title} - ${artistText}` : track.title;
};

/** 外部来源（SMTC 等）要求 MV 视频播放 */
export const forwardPlay = (): void => {
  sendToMain("player:event", { type: "mvPlayState", data: { playing: true } });
};

/** 外部来源要求 MV 视频暂停 */
export const forwardPause = (): void => {
  sendToMain("player:event", { type: "mvPlayState", data: { playing: false } });
};

/**
 * 外部来源要求进度跳转，转发给 MV 视频
 * @param positionMs - 目标位置（毫秒）
 */
export const forwardSeek = (positionMs: number): void => {
  sendToMain("player:event", { type: "mvSeek", data: { positionMs } });
};

/**
 * 外部来源要求音量调整，转发给 MV 视频音量
 * @param volume - 0~1
 */
export const forwardVolume = (volume: number): void => {
  sendToMain("player:event", { type: "mvVolume", data: { volume } });
};

/** 通知渲染层发生真实用户音频操作：失效会话（不恢复）并退出 MV */
export const notifyUserAudioExit = (): void => {
  if (!active) return;
  sendToMain("player:event", { type: "mvExit", data: { reason: "user-audio" } });
};
