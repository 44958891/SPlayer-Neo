import type { MvInfo } from "@shared/types/mv";
import type { MvSessionToken, MvVideoControls, MvVideoState } from "@/services/mvPlaybackSession";
import {
  enterMvPlayback,
  leaveMvPlayback,
  notifyMvVideoEnded,
  notifyMvVideoState,
  updateMvMetadata,
} from "@/services/mvPlaybackSession";

export type { MvSessionToken, MvVideoControls, MvVideoState };

/**
 * MV 播放互斥会话桥
 *
 * 仅转发到 src/services/mvPlaybackSession（主进程互斥契约实现）：
 * enter 携带 MV 元数据与播放控制句柄并持有会话令牌；
 * 同页切换 vid 时不主动 leave（服务侧按代次接管元数据），
 * 仅在离开 MV 路由/卸载时 leave
 */
export const useMvPlaybackSession = () => {
  /** 当前会话令牌；null 表示未在会话中 */
  let token: MvSessionToken | null = null;
  /** enter/leave 各自计数，用于判定晚完成的 enter 是被取代还是被放弃 */
  let enterSeq = 0;
  let leaveSeq = 0;

  /**
   * 进入 MV 播放会话；同页切换 vid 再次 enter 不先 leave，由服务侧新 enter 接管。
   * 晚完成的 enter 分两类处理：
   * - 进入期间发生过 leave（卸载/离开路由）：令牌立即释放，防主进程播放 gate 遗留
   * - 仅被更新的 enter 取代：不在此处 leave（同代次重复 enter 时误 leave 会杀掉新会话），
   *   旧 gate 由服务/主进程的新 mvEnter 接管释放
   * @param mv - MV 身份（vid、标题、歌手）
   * @param controls - 播放控制句柄（play/pause/seek/setVolume）
   * @returns 会话令牌；被互斥拒绝、被取代或已放弃时为 null
   */
  const enter = async (
    mv: Pick<MvInfo, "vid" | "title" | "artists"> & Partial<Pick<MvInfo, "source">>,
    controls: MvVideoControls,
  ): Promise<MvSessionToken | null> => {
    const seq = ++enterSeq;
    const leftBefore = leaveSeq;
    const result = await enterMvPlayback(
      {
        ...(mv.source ? { source: mv.source } : {}),
        vid: mv.vid,
        title: mv.title,
        artists: mv.artists.map((artist) => artist.name),
      },
      controls,
    );
    if (leftBefore !== leaveSeq) {
      if (result) await leaveMvPlayback(result);
      return null;
    }
    if (seq !== enterSeq) return null;
    token = result;
    return result;
  };

  /**
   * 退出当前 MV 播放会话（按令牌代次校验恢复快照）；
   * 同时使在途 enter 标记为已放弃（其晚完成令牌会被立即释放）
   */
  const leave = async (): Promise<void> => {
    leaveSeq += 1;
    if (!token) return;
    const current = token;
    token = null;
    await leaveMvPlayback(current);
  };

  /**
   * 路由内切换 MV 时同步元数据给互斥会话（SMTC/托盘展示）
   * @param mv - MV 身份
   */
  const syncMetadata = async (
    mv: Pick<MvInfo, "vid" | "title" | "artists"> & Partial<Pick<MvInfo, "source">>,
  ): Promise<void> => {
    await updateMvMetadata({
      ...(mv.source ? { source: mv.source } : {}),
      vid: mv.vid,
      title: mv.title,
      artists: mv.artists.map((artist) => artist.name),
    });
  };

  /**
   * 上报播放状态变化
   * @param state - 播放状态快照（是否播放中、进度与时长，毫秒）
   */
  const notifyState = (state: MvVideoState): void => notifyMvVideoState(state);

  /** 上报视频自然播完 */
  const notifyEnded = (): void => notifyMvVideoEnded();

  return { enter, leave, syncMetadata, notifyState, notifyEnded };
};
