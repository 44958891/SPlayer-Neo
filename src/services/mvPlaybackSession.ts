/**
 * MV 互斥播放会话（渲染层）
 *
 * MvPage 进入时调用 enterMvPlayback 释放音频并快照原曲，
 * 离开时按会话代次决定是否恢复；真实用户音频操作（core/player 各入口）
 * 会使快照失效并先退出 MV 再执行。
 *
 * 依赖方向：本模块不反向依赖 core/player；音频恢复执行器由 core/player
 * 通过 registerMvAudioGateway 注册，避免循环引用与令牌竞态
 */

import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";
import { invalidateNextTrackPreload } from "@/services/nextTrackPreloader";
import type { Track } from "@shared/types/player";
import type { Platform } from "@shared/types/platform";

/** MvPage 提供的反向视频控制集合（SMTC/托盘/音量键） */
export interface MvVideoControls {
  /** 要求播放 */
  play: () => void;
  /** 要求暂停 */
  pause: () => void;
  /** 要求跳转（毫秒） */
  seek?: (positionMs: number) => void;
  /** 要求调整视频音量（0~1） */
  setVolume?: (volume: number) => void;
}

/** 会话令牌，离开时校验属主与代次；携带视频初始音量 */
export interface MvSessionToken {
  readonly generation: number;
  /**
   * 进入请求属主 ID（渲染层自增）
   * 同一主进程代次可能被先后两个页面请求共用，generation 无法区分所有权，
   * 迟到的旧页面 leave/重入必须凭 ownerId 让位于最新 owner
   */
  readonly ownerId: number;
  /** 快照时引擎音量，页面在视频就绪前缓存、就绪后经 controls.setVolume 应用 */
  readonly initialVolume: number;
}

/** 独占模式退出后由 core/player 执行的原曲恢复请求 */
export interface MvRestoreRequest {
  token: MvSessionToken;
  /** 快照位置（毫秒） */
  positionMs: number;
  /** 快照时是否在播放 */
  autoPlay: boolean;
}

/** 音频恢复执行器，由 core/player 注册 */
export interface MvAudioGateway {
  /** 按快照恢复原曲，返回是否已接管恢复 */
  restore: (request: MvRestoreRequest) => Promise<boolean>;
}

/** 视频状态上报载荷 */
export interface MvVideoState {
  playing: boolean;
  positionMs: number;
  durationMs: number;
}

interface ActiveMvSession {
  /** 当前属主请求 ID，enterMvPlayback 自增分配 */
  ownerId: number;
  generation: number;
  shared: boolean;
  stale: boolean;
  controls: MvVideoControls;
  snapshot: {
    track: Track | null;
    positionMs: number;
    playing: boolean;
    volume: number;
    fullPlayerOpen: boolean;
  };
  /** 进入 MV 前的路由位置，用户音频操作退出时返回 */
  backPath: string;
}

let session: ActiveMvSession | null = null;
let gateway: MvAudioGateway | null = null;

/** 进入请求属主 ID 发生器：单调递增，晚启动的请求是最新 owner */
let ownerSeq = 0;

/**
 * 播放操作代次源（core/player 注册 trackToken）
 *
 * leave 的 mvLeave IPC 在途期间用户音频操作会推进代次，
 * 借此判定"离开过程中用户已接管音频"并放弃恢复
 */
let opEpoch: (() => number) | null = null;

/**
 * 注册播放操作代次源（core/player 初始化时调用一次）
 * @param fn - 返回当前操作代次的函数
 */
export const registerMvOpEpoch = (fn: () => number): void => {
  opEpoch = fn;
};

/**
 * mvEnter IPC 在途时捕获的进入上下文
 *
 * 主进程在独占模式会立即 stop 并广播状态事件，
 * 快照必须先于 IPC 捕获；期间发生用户音频操作则放弃建立会话
 */
const pendingEnters = new Set<{ invalid: boolean }>();

/**
 * 注册音频恢复执行器（core/player 初始化时调用一次）
 * @param impl - 恢复实现
 */
export const registerMvAudioGateway = (impl: MvAudioGateway): void => {
  gateway = impl;
};

/** 当前是否处于 MV 互斥会话 */
export const isActiveMvSession = (): boolean =>
  Boolean(session && !session.stale) || [...pendingEnters].some((entry) => !entry.invalid);

/**
 * 清空会话状态（播放器销毁与应用退出时调用；测试用于隔离）
 * 不做任何恢复：调用方保证音频已由其他路径接管
 */
export const disposeMvPlaybackSession = (): void => {
  session = null;
  for (const pending of pendingEnters) pending.invalid = true;
  pendingEnters.clear();
};

/** 为会话生成对外令牌 */
const tokenOf = (current: ActiveMvSession): MvSessionToken => ({
  generation: current.generation,
  ownerId: current.ownerId,
  initialVolume: current.snapshot.volume,
});

/**
 * 进入 MV 互斥会话：先快照原曲，再请求主进程释放音频
 *
 * 快照在 IPC 前捕获，避免独占 stop 的状态广播污染进度；
 * IPC 在途期间发生用户音频操作则放弃会话并立即解除门控。
 * 已有同代次会话时幂等：仅更新 MV 元数据与 controls（页面重挂载产生新闭包），
 * 不重复快照、不恢复上首
 * @param mv - MV 身份
 * @param controls - 反向视频控制集合
 * @returns 会话令牌（含视频初始音量）；进入失败返回 null（页面不应自动播放）
 */
export const enterMvPlayback = async (
  mv: { source?: Platform; vid: string; title: string; artists: string[] },
  controls: MvVideoControls,
): Promise<MvSessionToken | null> => {
  // 属主 ID 在调用时即分配：晚启动的请求是最新 owner
  const requestId = ++ownerSeq;
  const media = useMediaStore();
  const status = useStatusStore();
  const entered = session;
  // 全屏播放器状态在 IPC 前捕获（主进程不感知 UI 层）
  const fullPlayerOpenAtStart = entered ? entered.snapshot.fullPlayerOpen : status.isPlayerExpanded;
  // 每次进入持有独立标记对象：并发进入互不覆盖
  const myPending = { invalid: false };
  pendingEnters.add(myPending);
  try {
    const result = await window.api.player.mvEnter(
      mv,
      entered ? entered.snapshot.track : media.track,
      requestId,
    );
    const abandoned = myPending.invalid;
    pendingEnters.delete(myPending);
    if (!result.success || !result.data) return null;
    const { generation, shared, snapshot: authoritative } = result.data;
    const existing = session;
    if (abandoned) {
      await window.api.player.mvLeave(generation, requestId, false);
      return null;
    }
    if (requestId !== ownerSeq) {
      return { generation, ownerId: requestId, initialVolume: authoritative.volume };
    }
    if (existing && existing.generation === generation) {
      // 同代次（主进程幂等放行）：音频快照必须沿用首次进入的权威值，绝不重拍
      if (existing.ownerId > requestId) {
        // 更晚启动的请求已完成接管：本次是迟到的旧请求，返回惰性令牌
        // （其 leave 会因 ownerId 不匹配被拒绝，不得触碰新 owner 的会话）
        return { generation, ownerId: requestId, initialVolume: existing.snapshot.volume };
      }
      existing.controls = controls;
      existing.ownerId = requestId;
      return tokenOf(existing);
    }

    session = {
      ownerId: requestId,
      generation,
      shared,
      stale: false,
      controls,
      // 进度/播放/音量以主进程建门时的权威快照为准（IPC 在途的 stop 广播不可信）
      snapshot: {
        track: authoritative.track ?? media.track,
        positionMs: authoritative.positionMs,
        playing: authoritative.playing,
        volume: authoritative.volume,
        fullPlayerOpen: fullPlayerOpenAtStart,
      },
      backPath: readBackPath(),
    };
    // MV 期间禁用下一曲预载与曲尾交接
    invalidateNextTrackPreload();
    // 全屏播放器收起，让位 MV 页面
    if (status.isPlayerExpanded) status.isPlayerExpanded = false;
    return tokenOf(session);
  } finally {
    pendingEnters.delete(myPending);
  }
};

/**
 * 离开 MV 互斥会话并按需恢复原曲
 *
 * 仅当令牌仍是当前代次且期间没有真实用户音频操作时恢复；
 * 先等主进程确认解除门控，再校验期间没有新会话进入，独占模式才经 gateway
 * 重载原曲回进度，避免新会话的音频被旧恢复覆盖
 * @param token - 进入时返回的会话令牌
 */
export const leaveMvPlayback = async (token: MvSessionToken | null): Promise<void> => {
  if (!token) return;
  const current = session;
  if (current && (current.ownerId !== token.ownerId || current.generation !== token.generation)) {
    // 最新 owner 已接管（同代次并发重入/快速重开 MV）：旧页面清理不得触碰门控与快照
    return;
  }
  if (!current) {
    // 会话已不存在（用户音频操作已被主进程自动解除）：兜底转发，主进程按 ownerId 校验
    await window.api.player.mvLeave(token.generation, token.ownerId, false);
    return;
  }
  const restore = !current.stale ? current.snapshot : null;
  session = null;
  // 已有更晚启动的进入请求（含在途）：本 owner 已过期，只解除门控不恢复；
  // 主进程按 ownerId 判定：若其 active owner 仍是本请求则解除，已是新请求则忽略
  const staleOwner = token.ownerId !== ownerSeq;
  // 捕获离开前的播放操作代次：mvLeave 在途的用户音频操作会推进它
  const epochBefore = opEpoch?.() ?? -1;
  await window.api.player.mvLeave(
    token.generation,
    token.ownerId,
    restore != null && restore.playing && !staleOwner,
  );
  // mvLeave 在途期间新会话进入、更新请求启动或用户音频操作已接管：放弃恢复
  const superseded =
    session !== null ||
    token.ownerId !== ownerSeq ||
    staleOwner ||
    [...pendingEnters].some((entry) => !entry.invalid) ||
    (opEpoch != null && opEpoch() !== epochBefore);
  if (restore && !current.shared && !superseded) {
    await gateway?.restore({ token, positionMs: restore.positionMs, autoPlay: restore.playing });
  }
  if (restore && !superseded) {
    const status = useStatusStore();
    status.isPlayerExpanded = restore.fullPlayerOpen;
  }
};

/**
 * 标记一次真实用户音频操作：使快照失效并退出 MV 页面
 *
 * 只负责失效与导航；门控解除由随后的音频 IPC 在主进程自动完成。
 * 若发生在 mvEnter IPC 在途期间，标记放弃进入
 */
export const noteUserAudioAction = (): void => {
  const current = session;
  const hadPending = [...pendingEnters].some((entry) => !entry.invalid);
  for (const pending of pendingEnters) pending.invalid = true;
  if (!current) {
    if (hadPending) exitMvRoute();
    return;
  }
  if (current.stale) return;
  current.stale = true;
  current.controls.pause();
  exitMvRoute();
};

/**
 * MV 期间的托盘/SMTC 播放暂停指令转发给视频
 * @param playing - 是否要求播放
 */
export const applyMvTransport = (playing: boolean): void => {
  if (!session) return;
  if (playing) session.controls.play();
  else session.controls.pause();
};

/**
 * MV 期间的进度指令转发给视频
 * @param positionMs - 目标位置（毫秒）
 */
export const applyMvSeek = (positionMs: number): void => {
  session?.controls.seek?.(positionMs);
};

/**
 * MV 期间的音量指令转发给视频
 * @param volume - 0~1
 */
export const applyMvVolume = (volume: number): void => {
  session?.controls.setVolume?.(volume);
};

/**
 * MvPage 上报视频播放状态与进度，同步 SMTC/托盘
 * @param state - 视频状态
 */
export const notifyMvVideoState = (state: MvVideoState): void => {
  if (!session) return;
  window.api.player.mvUpdateState(state.playing, state.positionMs, state.durationMs);
};

/** MvPage 上报视频自然播完，SMTC/托盘转为暂停态 */
export const notifyMvVideoEnded = (): void => {
  if (!session) return;
  window.api.player.mvUpdateState(false, 0, 0);
};

/**
 * 路由内切换 MV 时更新 SMTC/托盘元数据（不触碰音频快照）
 * @param mv - 新 MV 身份
 */
export const updateMvMetadata = async (mv: {
  source?: Platform;
  vid: string;
  title: string;
  artists: string[];
}): Promise<void> => {
  if (!session) return;
  const media = useMediaStore();
  await window.api.player.mvEnter(mv, media.track, session.ownerId);
};

/** 读取进入 MV 前的路由位置，无历史时回主页（不依赖 router 实例，避免循环引入） */
const readBackPath = (): string => {
  const state = window.history.state as { back?: string } | null;
  return state?.back ?? "/";
};

/** 退出 MV 路由：返回进入前的条目（vue-router 响应 popstate 完成页面卸载） */
const exitMvRoute = (): void => {
  window.history.back();
};
