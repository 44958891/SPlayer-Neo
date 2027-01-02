import {
  prepareNextTrack,
  cancelPreparedTrack,
  takeTransitionReady,
  setCurrentTransitionRange,
  getTransitionEndMs,
  getPreparedAutoMixPlan,
  installPreparedAutoMixStems,
} from "@main/services/playerPreload";
import { extname, isAbsolute, win32 } from "node:path";
import { app, ipcMain, powerMonitor } from "electron";
import { sendToMain } from "@main/utils/broadcast";
import { readFileAutoEncoding } from "@main/utils/encoding";
import { wsBroadcast } from "@main/server/broadcast";
import { toCacheUrl } from "@main/utils/protocol";
import { toMs } from "@main/utils/time";
import * as mediaService from "@main/services/media";
import * as mvSession from "@main/services/mvSession";
import type { MvEnterPayload, MvLeavePayload, MvStatePayload } from "@main/services/mvSession";
import * as nowPlaying from "@main/services/nowPlaying";
import * as lastfm from "@main/services/lastfm";
import * as neteaseScrobble from "@main/services/neteaseScrobble";
import * as streamingPlayback from "@main/services/streaming/playback";
import { invalidateStreamingSession } from "@main/services/streaming/adapters/resolve";
import { fetchBytes } from "@main/utils/fetchBytes";
import { getPlayer, resetPlayer, onPlayerCreated, onPlayerReset } from "@main/services/engine";
import {
  cancelPendingReinit,
  setPauseOnDeviceSwitch,
  startDeviceMonitoring,
  stopDeviceMonitoring,
  requestReinit,
} from "@main/services/device";
import { getThumbar } from "@main/services/thumbar";
import {
  setTraySongName,
  setTrayPlayState,
  setTrayPlayMode,
  getTrayPlayMode,
  setTrayLikeState,
} from "@main/services/tray";
import { playerControl } from "@main/services/playerControl";
import { setTaskbarThumbnailCover } from "@main/services/thumbnail";
import { getMainWindow, setTaskbarProgress } from "@main/window";
import { store } from "@main/store";
import { appName, getSongCacheDir } from "@main/utils/config";
import * as songCache from "@main/services/songCache";
import { validateQualityProvenance } from "@shared/utils/qualityProvenance";
import { createPlaybackSourceInfo, validatePlaybackSourceInfo } from "@shared/utils/playbackSource";
import { assessPlaybackQuality } from "@shared/utils/playbackQuality";
import { findPlatformQuality } from "@shared/utils/platformQuality";
import { parseArtists, parseAlbum, formatArtists, artistNames } from "@main/utils/metadata";
import { playerLog } from "@main/utils/logger";
import { updatePowerBlocker, releasePowerBlocker } from "@main/utils/powerBlocker";
import { ErrorCode } from "@shared/types/errors";
import type {
  Artist,
  LoadOptions,
  RepeatMode,
  ShuffleMode,
  PlayerState,
  Track,
  TransitionPreference,
  PreparedTrackResult,
} from "@shared/types/player";
import type { MediaEvent } from "@main/services/media";
import { JsPlayerEvent } from "@splayer/audio-engine";
import type { JsMusicMetadata } from "@splayer/audio-engine";
import type { AutoMixPrepareOptions, TransitionMode } from "@shared/types/automix";
import { canAutoMix } from "@main/services/automix/planner";

type AudioEngineModule = typeof import("@splayer/audio-engine");

interface CueRange {
  startMs: number;
  durationMs: number;
}

/** 当前加载的 CUE 分轨范围 */
let activeCueRange: CueRange | null = null;

/**
 * 从 Track 元数据提取 CUE 分轨范围
 * 只接受有限数值且起点非负的范围，避免 NaN/Infinity/负值进入原生 seek
 * @param track - 携带 CUE 字段的曲目元数据
 * @returns 有效的分轨范围，缺失或非法时返回 null
 */
const cueRangeFromTrack = (track: LoadOptions["meta"] | null | undefined): CueRange | null => {
  const start = track?.cueStartMs;
  const end = track?.cueEndMs;
  if (
    start == null ||
    end == null ||
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    end <= start
  ) {
    return null;
  }
  return { startMs: start, durationMs: end - start };
};

/**
 * 判断音源是否为本地文件绝对路径
 * 同时接受 POSIX 绝对路径与 Windows 盘符/UNC 路径（测试与运行环境可能跨平台）；
 * http/ftp/streaming/file URI 及自定义协议、相对路径一律按远程或无效处理
 * @param source - 本次实际加载的音源
 * @returns 是否可当作本地文件路径采信
 */
const isLocalAudioPath = (source: string): boolean =>
  isAbsolute(source) || win32.isAbsolute(source);

/**
 * 本地路径归一化比较，Windows 忽略分隔符与大小写差异
 * @param a - 待比较路径
 * @param b - 待比较路径
 * @returns 归一化后是否指向同一路径
 */
const sameLocalPath = (a: string, b: string): boolean => {
  const normalize = (p: string) => p.replace(/\\/g, "/");
  return process.platform === "win32"
    ? normalize(a).toLowerCase() === normalize(b).toLowerCase()
    : normalize(a) === normalize(b);
};

/**
 * 校验渲染层下发的本轮本地命中曲目
 * 仅当其声明为本地源，且 path/cueAudioPath 与本次实际音源一致时才采信；
 * 在线权威 meta 不受影响，远程 URL 一律拒绝套用本地 CUE 信息
 * @param source - 本次实际加载的音源路径
 * @param options - player:load / transitionPrepared 参数
 * @returns 校验通过的本地曲目；缺失、来源非本地或路径不符时返回 null
 */
const resolveLocalPlaybackTrack = (source: string, options: LoadOptions): Track | null => {
  const local = options.localTrack;
  if (!local || local.source !== "local") return null;
  if (!isLocalAudioPath(source)) return null;
  const matched =
    (local.cueAudioPath != null && sameLocalPath(source, local.cueAudioPath)) ||
    (local.path != null && sameLocalPath(source, local.path));
  return matched ? local : null;
};

/**
 * 解析本次加载生效的 CUE 分轨范围
 * 优先采信校验通过的 localTrack，其次保留本地队列 meta 的原有行为；
 * 远程 URL 一律不套用 CUE 范围
 * @param source - 本次实际加载的音源路径
 * @param options - player:load / transitionPrepared 参数
 * @returns 生效的 CUE 范围，无分轨时返回 null
 */
const cueRangeForLoad = (source: string, options: LoadOptions): CueRange | null => {
  const local = resolveLocalPlaybackTrack(source, options);
  if (local) return cueRangeFromTrack(local);
  if (!isLocalAudioPath(source)) return null;
  return cueRangeFromTrack(options.meta);
};

/** 引擎绝对时间转换为当前曲目展示时间 */
const toDisplayPositionMs = (positionMs: number): number => {
  if (!activeCueRange) return positionMs;
  return Math.max(0, Math.min(activeCueRange.durationMs, positionMs - activeCueRange.startMs));
};

/** 当前曲目展示时长 */
const toDisplayDurationMs = (durationMs: number): number =>
  activeCueRange?.durationMs ?? durationMs;

/** 展示时间转换为引擎绝对时间 */
const toEnginePositionMs = (positionMs: number): number =>
  activeCueRange ? activeCueRange.startMs + positionMs : positionMs;

/** 返回失败响应，附带日志 */
const fail = (code: ErrorCode, error?: unknown) => {
  if (error) playerLog.error(`${code}:`, error);
  const httpStatus = String(error ?? "").match(/\[HttpStatus:(\d{3})\]/)?.[1];
  return {
    success: false as const,
    error: code,
    ...(httpStatus ? { httpStatus: Number(httpStatus) } : {}),
  };
};

/** 判断原生错误是否为设备错误 */
const isNativeDeviceError = (error: unknown): boolean => String(error).includes("[Device]");
const isNativeSourceNotFoundError = (error: unknown): boolean =>
  String(error).includes("[SourceNotFound]");
const isNativeNetworkError = (error: unknown): boolean =>
  String(error).includes("[NetworkUnreachable]");
const isNativeCancelledError = (error: unknown): boolean => String(error).includes("[Cancelled]");

/** 根据原生错误特征和音源类型，将异常分类为标准 ErrorCode */
const classifyLoadError = (error: unknown, source: string): ErrorCode => {
  const msg = error instanceof Error ? error.message : String(error);
  if (isNativeCancelledError(error)) {
    return ErrorCode.LOAD_SUPERSEDED;
  }
  if (isNativeDeviceError(error) || /output device|NoDevice|DeviceNotAvailable/i.test(msg)) {
    return ErrorCode.DEVICE_NOT_FOUND;
  }
  if (isNativeSourceNotFoundError(error)) {
    return ErrorCode.FILE_NOT_FOUND;
  }
  if (isNativeNetworkError(error) || /^https?:\/\//i.test(source)) {
    return ErrorCode.NETWORK_ERROR;
  }
  return ErrorCode.FILE_DECODE_ERROR;
};

/**
 * 播放器原生事件回调
 * @param inst 播放器实例
 */
const registerNativeEvents = (inst: InstanceType<AudioEngineModule["AudioPlayer"]>): void => {
  inst.onEvent((event: JsPlayerEvent) => {
    if (
      typeof inst.getPlaybackGeneration === "function" &&
      event.generation !== inst.getPlaybackGeneration()
    )
      return;
    switch (event.type) {
      case "stateChanged": {
        const state = (event.state ?? "idle") as PlayerState;
        // 播放中阻止系统休眠，暂停/停止时释放唤醒锁，保证系统可正常休眠
        updatePowerBlocker(state === "playing" || state === "loading");
        // 更新缩略图工具栏和托盘菜单
        getThumbar()?.updateThumbar(state === "playing");
        setTrayPlayState(state === "playing" ? "playing" : "paused");
        if (state === "playing") {
          mediaService.setPlayState({ status: "Playing" });
        } else if (state === "paused") {
          mediaService.setTimeline({
            currentMs: toDisplayPositionMs(toMs(inst.getPosition())),
            totalMs: toDisplayDurationMs(toMs(inst.getDuration())),
          });
          mediaService.setPlayState({ status: "Paused" });
          if (store.get("system.taskbarProgress")) {
            const dur = toDisplayDurationMs(toMs(inst.getDuration()));
            const pos = toDisplayPositionMs(toMs(inst.getPosition()));
            if (dur > 0) setTaskbarProgress(pos / dur, true);
          }
        } else if (state === "stopped") {
          mediaService.setPlayState({ status: "Paused" });
          setTaskbarProgress(-1);
        }
        nowPlaying.onPlayStateChange(state);
        lastfm.onState(state === "playing");
        neteaseScrobble.onState(state === "playing");
        streamingPlayback.onStreamingState(state);
        const statusEvent = {
          type: "status",
          data: {
            state,
            position: toDisplayPositionMs(toMs(inst.getPosition())),
            duration: toDisplayDurationMs(toMs(inst.getDuration())),
            volume: inst.getVolume(),
            speed: inst.getSpeed(),
            isFinished: false,
          },
        };
        sendToMain("player:event", statusEvent);
        wsBroadcast(statusEvent);
        break;
      }
      case "ended": {
        sendToMain("player:event", { type: "ended", generation: event.generation });
        wsBroadcast({ type: "ended" });
        mediaService.setPlayState({ status: "Paused" });
        lastfm.onEnded();
        neteaseScrobble.onEnded();
        void streamingPlayback.stopStreamingPlayback();
        setTaskbarProgress(-1);
        break;
      }
      case "sourceError": {
        // 音源失效（网络中断 / URL 过期）
        const error = event.reason ?? "SourceReadFailed";
        const httpStatus = error.match(/\[HttpStatus:(\d{3})\]/)?.[1];
        sendToMain("player:event", {
          type: "sourceError",
          data: {
            error,
            position: toDisplayPositionMs(toMs(event.position ?? inst.getPosition())),
            generation: event.generation,
            ...(httpStatus ? { httpStatus: Number(httpStatus) } : {}),
          },
        });
        mediaService.setPlayState({ status: "Paused" });
        neteaseScrobble.onState(false);
        void streamingPlayback.stopStreamingPlayback();
        setTaskbarProgress(-1);
        break;
      }
      case "position": {
        const posMs = toDisplayPositionMs(toMs(event.position ?? 0));
        const durMs = toDisplayDurationMs(toMs(event.duration ?? 0));
        const endPosition = toDisplayPositionMs(
          getTransitionEndMs(
            activeCueRange ? activeCueRange.startMs + durMs : durMs,
            toMs(event.position ?? 0),
            inst.getSpeed(),
          ),
        );
        const readyId = takeTransitionReady(endPosition - posMs, inst.getSpeed(), inst.getPitch());
        if (readyId) {
          sendToMain("player:event", {
            type: "transitionReady",
            data: { id: readyId, position: posMs, endPosition },
          });
        }
        const positionEvent = {
          type: "position",
          data: { position: posMs, duration: durMs },
        };
        // 主窗口隐藏时跳过高频推送
        if (getMainWindow()?.isVisible()) sendToMain("player:event", positionEvent);
        wsBroadcast(positionEvent);
        mediaService.setTimeline({ currentMs: posMs, totalMs: durMs }, false);
        nowPlaying.onPosition(posMs, true);
        lastfm.onPosition();
        neteaseScrobble.onPosition(posMs);
        streamingPlayback.onStreamingPosition(posMs);
        if (store.get("system.taskbarProgress") && durMs > 0) setTaskbarProgress(posMs / durMs);
        break;
      }
      case "transitionChanged": {
        if (event.transitionActive) {
          playerLog.info("曲尾交接点识别", {
            reason:
              event.transitionReason === "quiet"
                ? "持续低能量"
                : event.transitionReason === "planned"
                  ? "AutoMix 计划落点"
                  : "最迟交接边界",
            plannedFadeSeconds: event.transitionFadeSeconds,
          });
        }
        const transitionEvent = {
          type: "transition",
          data: {
            active: event.transitionActive ?? false,
            mode: event.transitionMode === "automix" ? "automix" : "crossfade",
          },
        } as const;
        sendToMain("player:event", transitionEvent);
        wsBroadcast(transitionEvent);
        break;
      }
      case "fftData": {
        const fftEvent = { type: "fftData", data: event.fftData ?? { ldata: [], rdata: [] } };
        if (getMainWindow()?.isVisible()) sendToMain("player:event", fftEvent);
        wsBroadcast(fftEvent);
        break;
      }
      case "outputFailed": {
        // 运行期流错误（CPAL/Rodio），重建输出流恢复播放
        playerLog.warn("检测到音频输出流错误，触发恢复");
        requestReinit(inst);
        break;
      }
      case "outputStalled": {
        // 看门狗：无流错误但长期未消费样本
        playerLog.warn("检测到音频输出停滞，触发恢复");
        requestReinit(inst);
        break;
      }
      case "outputFallback": {
        // 独占模式打开失败已自动回退共享模式，转发原因给渲染端提示
        const reason = event.reason ?? "unavailable";
        playerLog.warn(`独占模式不可用，已回退共享模式: ${reason}`);
        sendToMain("player:event", { type: "outputFallback", data: { reason } });
        break;
      }
    }
  });
};

/** 播放操作代次，加载、停止、跳转和实例重置都会作废旧响应 */
let loadSeq = 0;
let streamingServerId: string | undefined;
onPlayerReset(() => {
  loadSeq++;
  void streamingPlayback.stopStreamingPlayback();
});

/**
 * 服务器断开或身份变化时停止对应曲目，并作废在途加载
 * @param serverId - 服务器 ID
 * @returns 服务端停止通知完成
 */
export const stopStreamingPlayer = (serverId: string): Promise<void> => {
  if (streamingServerId === serverId) {
    loadSeq++;
    streamingServerId = undefined;
    cancelPreparedTrack();
    getPlayer().stop();
  }
  return streamingPlayback.stopStreamingPlayback(serverId);
};

/**
 * 在原生加载或交叉交接完成后统一更新媒体信息与播放统计
 * @param source - 当前曲目的实际音源
 * @param options - 当前曲目的权威元数据和播放上下文
 * @param meta - 原生解码器返回的音频信息
 * @param seq - 用于忽略迟到的高清封面请求
 * @returns 渲染进程使用的曲目信息
 */
const completeTrackLoad = async (
  source: string,
  options: LoadOptions,
  meta: JsMusicMetadata,
  seq: number,
) => {
  const authoritative = options.meta ?? null;
  const localTrack = resolveLocalPlaybackTrack(source, options);
  let qualityProvenance = validateQualityProvenance(options.qualityProvenance);
  let playbackSource = validatePlaybackSourceInfo(options.playbackSource);
  if (localTrack) {
    // 在线同曲直读本地文件：播放方式与档位只依据真实文件重新确认，在线身份保持权威
    const knownFile = !localTrack.cuePath
      ? await (
          await import("@main/services/downloadManager")
        ).lookupDownloadedFileInfoByPath(source)
      : null;
    qualityProvenance = validateQualityProvenance(knownFile?.qualityProvenance);
    playbackSource = createPlaybackSourceInfo("local", qualityProvenance);
  } else if (authoritative?.source === "local") {
    // 本地队列中的来源可能已过期，必须按当前文件重新匹配下载记录
    const knownFile = !authoritative.cuePath
      ? await (
          await import("@main/services/downloadManager")
        ).lookupDownloadedFileInfoByPath(source)
      : null;
    qualityProvenance = validateQualityProvenance(knownFile?.qualityProvenance);
    playbackSource = createPlaybackSourceInfo("local", qualityProvenance);
  } else if (authoritative?.source === "streaming" && !playbackSource) {
    playbackSource = createPlaybackSourceInfo("streaming");
  }
  if (seq !== loadSeq) return null;
  const autoPlay = options.autoPlay ?? true;
  const isRemote = authoritative != null && authoritative.source !== "local";
  const remoteCover = isRemote ? (authoritative.coverOriginal ?? authoritative.cover) : undefined;
  const coverFetchUrl =
    remoteCover && /^(https?|streaming-cover):\/\//i.test(remoteCover) ? remoteCover : undefined;
  const coverUrl = coverFetchUrl && /^https?:\/\//i.test(coverFetchUrl) ? coverFetchUrl : undefined;
  const durationMs = toDisplayDurationMs(toMs(meta.duration));
  const startMs = activeCueRange?.startMs ?? 0;
  setCurrentTransitionRange(startMs, startMs + durationMs, source);
  const displayTitle =
    authoritative?.title ?? (meta.title || source.split(/[/\\]/).pop() || source);
  const displayArtists = authoritative
    ? (authoritative.artists ?? [])
    : parseArtists(meta.artist ?? "");
  const displayAlbum = authoritative?.album?.name ?? parseAlbum(meta.album ?? "")?.name ?? "";
  const localCover = isRemote ? null : (getPlayer().getCoverRaw() ?? null);
  const artistText = formatArtists(displayArtists);
  const header = artistText ? `${displayTitle} - ${artistText}` : displayTitle || appName;
  mediaService.setMetadata({
    title: displayTitle,
    artists: artistNames(displayArtists),
    album: displayAlbum,
    coverData: localCover ?? undefined,
    coverUrl,
    durationMs,
  });
  mediaService.setTimeline({
    currentMs: toDisplayPositionMs(toMs(getPlayer().getPosition())),
    totalMs: durationMs,
  });
  mediaService.setPlayState({ status: autoPlay ? "Playing" : "Paused" });
  getMainWindow()?.setTitle(header);
  setTraySongName(header);
  setTrayPlayState(autoPlay ? "playing" : "paused");
  if (!isRemote) setTaskbarThumbnailCover(meta.cover);
  lastfm.onTrackLoaded({
    title: displayTitle,
    artist: displayArtists[0]?.name ?? "",
    album: displayAlbum,
    durationMs,
    autoPlay,
  });
  neteaseScrobble.onTrackLoaded(authoritative, options.context, durationMs, autoPlay);
  if (coverFetchUrl) {
    void fetchBytes(coverFetchUrl).then((buf) => {
      if (!buf || seq !== loadSeq) return;
      mediaService.setMetadata({
        title: displayTitle,
        artists: artistNames(displayArtists),
        album: displayAlbum,
        coverData: buf,
        coverUrl,
        durationMs,
      });
      setTaskbarThumbnailCover(buf);
    });
  }
  const quality = {
    sampleRate: meta.originalSampleRate,
    channels: meta.channels,
    bitsPerSample: meta.bitsPerSample,
    bitRate: meta.bitRate,
    codec: meta.codec,
  };
  const selection = findPlatformQuality(options.qualitySelection);
  // 本地直读（localTrack 命中）显示真实解码文件的档位，不按在线音质目标校验
  const playbackQuality =
    selection &&
    !localTrack &&
    authoritative?.source !== "local" &&
    authoritative?.source !== "streaming"
      ? assessPlaybackQuality({
          selection: selection.id,
          source: qualityProvenance?.provider ?? "cache",
          quality,
          provenance: qualityProvenance,
        })
      : undefined;
  return {
    success: true as const,
    data: {
      detail: {
        playbackSource,
        quality,
        qualityProvenance,
        playbackQuality,
        embeddedLyric: meta.embeddedLyric,
        externalLyrics: meta.externalLyrics,
      },
      mediaInfo: {
        title: meta.title || displayTitle,
        artists: authoritative?.artists?.length
          ? authoritative.artists
          : parseArtists(meta.artist ?? ""),
        album: authoritative?.album ?? parseAlbum(meta.album ?? ""),
        disc: authoritative?.disc ?? meta.disc,
        year: authoritative?.year ?? meta.year,
        genre: authoritative?.genre ?? meta.genre,
        duration: durationMs,
        cover: isRemote ? undefined : toCacheUrl(meta.cover),
        quality,
        qualityProvenance,
      },
    },
  };
};

/** 播放器相关 IPC */
export const registerPlayerIpc = (): void => {
  ipcMain.handle(
    "player:prepareNext",
    async (
      _event,
      id: string,
      source: string,
      startMs?: number,
      preference?: TransitionPreference,
      options?: AutoMixPrepareOptions,
    ): Promise<PreparedTrackResult> => {
      const ready = await prepareNextTrack(id, source, startMs, preference, options);
      const plan = ready ? getPreparedAutoMixPlan(id) : undefined;
      return {
        ready,
        autoMixStartMs: plan ? toDisplayPositionMs(plan.outStartMs) : undefined,
      };
    },
  );
  ipcMain.handle("player:cancelPrepared", (_event, id: string) => cancelPreparedTrack(id));
  ipcMain.handle(
    "player:transitionPrepared",
    async (
      _event,
      id: string,
      source: string,
      remainingMs: number,
      preference: TransitionPreference,
      options: LoadOptions = {},
      mode: TransitionMode = "crossfade",
    ) => {
      const seq = loadSeq;
      const current = getPlayer();
      try {
        const automix = mode === "automix" ? getPreparedAutoMixPlan(id) : undefined;
        if (
          mode === "automix" &&
          (!automix ||
            !canAutoMix(current.getSpeed(), current.getPitch()) ||
            !(await installPreparedAutoMixStems(id)))
        )
          return { success: false };
        const streamingSource =
          options.meta?.source === "streaming"
            ? await streamingPlayback.prepareStreamingPlayback(options.meta, source)
            : undefined;
        if (seq !== loadSeq || current !== getPlayer()) return { success: false };
        playerLog.info("开始寻找曲尾交接点", {
          to: options.meta?.title,
          preference,
          remainingMs: Math.round(remainingMs),
        });
        const endMs = getTransitionEndMs(
          activeCueRange
            ? activeCueRange.startMs + activeCueRange.durationMs
            : toMs(current.getDuration()),
          toMs(current.getPosition()),
          current.getSpeed(),
        );
        const remainingSeconds =
          Math.max(0, endMs - toMs(current.getPosition())) / 1000 / current.getSpeed();
        // 交接目标为本地命中文件时，CUE 结束边界只从校验通过的 localTrack 读取
        const cueTrack =
          resolveLocalPlaybackTrack(source, options) ??
          (isLocalAudioPath(source) ? options.meta : null);
        const cueEndMs = cueTrack?.cueEndMs;
        const meta = await current.transitionToPrepared(
          id,
          source,
          remainingSeconds,
          preference,
          cueEndMs == null ? undefined : cueEndMs / 1000,
          endMs / 1000,
          automix
            ? {
                outStartSeconds: automix.outStartMs / 1000,
                inStartSeconds: automix.inStartMs / 1000,
                durationSeconds: automix.durationMs / 1000,
                outgoingRate: automix.outgoingRate,
                levelRatio: store.get("player.loudnessNormalization") ? 1 : automix.levelRatio,
                envelopes: automix.envelopes.map((span) => ({
                  startSeconds: span.startMs / 1000,
                  endSeconds: span.endMs / 1000,
                })),
              }
            : undefined,
        );
        if (seq !== loadSeq || current !== getPlayer()) return { success: false };
        if (!meta) {
          playerLog.info("交叉过渡未启动，等待正常切歌");
          return { success: false };
        }
        activeCueRange = cueRangeForLoad(source, options);
        streamingServerId =
          options.meta?.source === "streaming" ? options.meta.serverId : undefined;
        void streamingPlayback.stopStreamingPlayback();
        const completedSeq = ++loadSeq;
        cancelPreparedTrack(id);
        const inst = getPlayer();
        const state = inst.getStatus().state as PlayerState;
        const result = await completeTrackLoad(
          source,
          { ...options, autoPlay: state === "playing" },
          meta,
          completedSeq,
        );
        if (!result || completedSeq !== loadSeq || inst !== getPlayer()) return { success: false };
        streamingPlayback.startStreamingPlayback(
          options.meta,
          streamingSource,
          result.data.mediaInfo.duration,
          state === "playing",
        );
        const playback = {
          position: toDisplayPositionMs(toMs(inst.getPosition())),
          state,
          speed: inst.getSpeed(),
          timestamp: Date.now(),
        };
        if (options.meta) nowPlaying.prepareTransition(options.meta.id, playback);
        mediaService.setTimeline({
          currentMs: playback.position,
          totalMs: result.data.mediaInfo.duration,
        });
        return {
          ...result,
          data: {
            ...result.data,
            playback,
          },
        };
      } catch (error) {
        cancelPreparedTrack(id);
        if (seq !== loadSeq || current !== getPlayer()) return { success: false };
        return fail(ErrorCode.UNKNOWN, error);
      }
    },
  );
  // 注册实例创建/重建时的回调
  onPlayerCreated(registerNativeEvents);
  onPlayerCreated(startDeviceMonitoring);
  // 启动时同步独占模式开关到引擎（默认共享，无需处理）
  onPlayerCreated((inst) => {
    if (store.get("player.audioOutputMode") === "exclusive") {
      inst.setExclusiveMode(true).catch((error) => {
        playerLog.warn("应用独占模式配置失败:", error);
      });
    }
  });
  // 加载音频文件
  ipcMain.handle("player:load", async (_event, source: string, options: LoadOptions = {}) => {
    mvSession.autoReleaseForUserAudio();
    cancelPendingReinit();
    const autoPlay = options.autoPlay ?? true;
    const authoritative = options.meta ?? null;
    // CUE 范围优先采信本轮校验通过的本地命中曲目，本地队列 meta 行为保持不变
    const cueRange = cueRangeForLoad(source, options);
    const preparedAutoMix = options.preparedId
      ? getPreparedAutoMixPlan(options.preparedId)
      : undefined;
    activeCueRange = cueRange;
    setCurrentTransitionRange();
    const seq = ++loadSeq;
    streamingServerId = authoritative?.source === "streaming" ? authoritative.serverId : undefined;
    void streamingPlayback.stopStreamingPlayback();
    if (!options.preparedId) cancelPreparedTrack();
    try {
      const inst = getPlayer();
      if (authoritative?.source === "streaming" && !options.preparedId) inst.stop();
      let streamingSource =
        options.meta?.source === "streaming"
          ? await streamingPlayback.prepareStreamingPlayback(options.meta, source)
          : undefined;
      if (seq !== loadSeq || inst !== getPlayer()) return fail(ErrorCode.LOAD_SUPERSEDED);
      source = streamingSource?.url ?? source;
      const loadingEvent = {
        type: "status",
        data: {
          state: "loading",
          position: 0,
          duration: 0,
          volume: inst.getVolume(),
          speed: inst.getSpeed(),
          isFinished: false,
        },
      };
      sendToMain("player:event", loadingEvent);
      wsBroadcast(loadingEvent);
      // 在线封面原图 URL
      const remoteCover =
        authoritative && authoritative.source !== "local"
          ? (authoritative.coverOriginal ?? authoritative.cover)
          : undefined;
      const coverFetchUrl =
        remoteCover && /^(https?|streaming-cover):\/\//i.test(remoteCover)
          ? remoteCover
          : undefined;
      const coverUrl =
        coverFetchUrl && /^https?:\/\//i.test(coverFetchUrl) ? coverFetchUrl : undefined;
      // 写一次 SMTC/托盘/标题
      const applyDisplay = (
        title: string,
        artists: Artist[],
        album: string,
        coverData: Buffer | undefined,
        durationMs: number,
      ): void => {
        const artistText = formatArtists(artists);
        const header = artistText ? `${title} - ${artistText}` : title || appName;
        mediaService.setMetadata({
          title,
          artists: artistNames(artists),
          album,
          coverData,
          coverUrl,
          durationMs,
        });
        mediaService.setPlayState({ status: autoPlay ? "Playing" : "Paused" });
        getMainWindow()?.setTitle(header);
        setTraySongName(header);
        setTrayPlayState(autoPlay ? "playing" : "paused");
      };
      // 流媒体乐观更新
      if (authoritative) {
        applyDisplay(
          authoritative.title || source.split(/[/\\]/).pop() || source,
          authoritative.artists ?? [],
          authoritative.album?.name ?? "",
          undefined,
          authoritative.duration ?? 0,
        );
      } else {
        applyDisplay(source.split(/[/\\]/).pop() || source, [], "", undefined, 0);
      }
      const meta = await (async () => {
        try {
          return await inst.load(
            source,
            cueRange || preparedAutoMix ? false : autoPlay,
            options.preparedId,
          );
        } catch (error) {
          if (
            !streamingSource ||
            !authoritative?.serverId ||
            !/401|Unauthorized/i.test(String(error)) ||
            seq !== loadSeq
          )
            throw error;
          invalidateStreamingSession(authoritative.serverId);
          streamingSource = await streamingPlayback.prepareStreamingPlayback(authoritative, source);
          if (seq !== loadSeq) throw new Error("[Cancelled]");
          source = streamingSource!.url;
          return inst.load(source, cueRange ? false : autoPlay);
        }
      })().finally(() => {
        if (options.preparedId) cancelPreparedTrack(options.preparedId);
      });
      if (seq !== loadSeq || inst !== getPlayer()) return fail(ErrorCode.LOAD_SUPERSEDED);
      if (cueRange || preparedAutoMix) {
        const expectedStart = (cueRange?.startMs ?? 0) / 1000;
        if (meta.preparedPosition !== expectedStart) await inst.seek(expectedStart);
        if (seq !== loadSeq || inst !== getPlayer()) return fail(ErrorCode.LOAD_SUPERSEDED);
        if (autoPlay) await inst.play();
      }
      if (seq !== loadSeq || inst !== getPlayer()) return fail(ErrorCode.LOAD_SUPERSEDED);
      playerLog.debug(`加载成功: ${authoritative?.title ?? meta.title ?? source}`);
      const result = await completeTrackLoad(source, options, meta, seq);
      if (!result || seq !== loadSeq || inst !== getPlayer())
        return fail(ErrorCode.LOAD_SUPERSEDED);
      streamingPlayback.startStreamingPlayback(
        options.meta,
        streamingSource,
        result.data.mediaInfo.duration,
        inst.getStatus().state === "playing",
      );
      return result;
    } catch (error) {
      if (seq === loadSeq) activeCueRange = null;
      const code = classifyLoadError(error, source);
      // 解码失败的源指向歌曲缓存目录 → 文件已损坏，把这条缓存项作废
      if (
        [
          ErrorCode.FILE_DECODE_ERROR,
          ErrorCode.FILE_NOT_FOUND,
          ErrorCode.FILE_NO_AUDIO_STREAM,
        ].includes(code) &&
        source.startsWith(getSongCacheDir())
      ) {
        await songCache.invalidate(source);
      }
      return fail(code, error);
    }
  });

  // 恢复播放
  ipcMain.handle("player:play", async () => {
    mvSession.autoReleaseForUserAudio();
    try {
      await getPlayer().play();
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.DEVICE_NOT_FOUND, error);
    }
  });

  // 暂停播放
  ipcMain.handle("player:pause", () => {
    mvSession.autoReleaseForUserAudio();
    try {
      getPlayer().pause();
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  /**
   * 按输出模式为 MV 会话释放音频
   * 共享模式静音保流，独占模式按 player:stop 同等语义彻底释放
   * @param shared - 是否共享输出模式
   */
  const releaseAudioForMv = (shared: boolean): void => {
    const inst = getPlayer();
    if (shared) {
      inst.pause();
      inst.setVolume(0);
      return;
    }
    loadSeq++;
    void streamingPlayback.stopStreamingPlayback();
    cancelPreparedTrack();
    cancelPendingReinit();
    activeCueRange = null;
    setCurrentTransitionRange();
    inst.stop();
  };

  /**
   * MV 会话进入：快照原曲并按输出模式释放音频
   * @param _event - IPC 事件
   * @param payload - MV 身份与快照曲目
   */
  ipcMain.handle("player:mvEnter", (_event, payload: MvEnterPayload) => {
    try {
      return { success: true, data: mvSession.enter(payload, releaseAudioForMv) };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  /**
   * MV 会话离开：解除门控并按需恢复音量/续播
   * @param _event - IPC 事件
   * @param payload - 会话代次与是否续播
   */
  ipcMain.handle("player:mvLeave", (_event, payload: MvLeavePayload) => {
    try {
      mvSession.leave(payload);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  /**
   * MV 视频状态同步到 SMTC/托盘
   * @param _event - IPC 事件
   * @param payload - 播放状态与进度（毫秒）
   */
  ipcMain.on("player:mvUpdateState", (_event, payload: MvStatePayload) => {
    mvSession.updateState(payload);
  });

  // 停止播放并释放资源
  ipcMain.handle("player:stop", () => {
    mvSession.autoReleaseForUserAudio();
    loadSeq++;
    void streamingPlayback.stopStreamingPlayback();
    try {
      cancelPreparedTrack();
      cancelPendingReinit();
      activeCueRange = null;
      setCurrentTransitionRange();
      getPlayer().stop();
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  // 跳转到指定播放位置
  ipcMain.handle("player:seek", async (_event, positionMs: number) => {
    mvSession.autoReleaseForUserAudio();
    const seq = ++loadSeq;
    try {
      const enginePositionMs = toEnginePositionMs(positionMs);
      const positionSecs = enginePositionMs / 1000;
      await getPlayer().seek(positionSecs);
      if (seq !== loadSeq) return { success: false };
      streamingPlayback.onStreamingSeek(positionMs);
      mediaService.setTimeline({
        currentMs: positionMs,
        totalMs: toDisplayDurationMs(toMs(getPlayer().getDuration())),
        seeked: true,
      });
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  // 设置音量（0.0 ~ 1.0）
  ipcMain.handle("player:setVolume", (_event, volume: number) => {
    mvSession.autoReleaseForUserAudio();
    try {
      getPlayer().setVolume(volume);
      mediaService.setVolume(volume);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  ipcMain.handle("player:setPauseOnDeviceSwitch", (_event, enabled: boolean) => {
    setPauseOnDeviceSwitch(enabled);
    return { success: true };
  });

  // 获取当前音量
  ipcMain.handle("player:getVolume", () => {
    return { success: true, data: getPlayer().getVolume() };
  });

  // 设置暂停/恢复时的渐变时长（毫秒），0 表示禁用
  ipcMain.handle("player:setFadeDuration", (_event, durationMs: number) => {
    try {
      getPlayer().setFadeDuration(durationMs);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  // 获取当前渐变时长（毫秒）
  ipcMain.handle("player:getFadeDuration", () => {
    return { success: true, data: getPlayer().getFadeDuration() };
  });

  // 获取当前播放状态快照（转毫秒）
  ipcMain.handle("player:getStatus", () => {
    const raw = getPlayer().getStatus();
    return {
      success: true,
      data: {
        state: raw.state,
        position: toDisplayPositionMs(toMs(raw.position)),
        duration: toDisplayDurationMs(toMs(raw.duration)),
        volume: raw.volume,
        speed: getPlayer().getSpeed(),
        isFinished: raw.isFinished,
      },
    };
  });

  // 获取当前真实的音频流与输出参数
  ipcMain.handle("player:getStreamInfo", () => {
    try {
      return { success: true, data: getPlayer().getStreamInfo() };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  // 重建音频输出设备
  ipcMain.handle("player:reinit", async () => {
    try {
      await getPlayer().reinitOutput();
      return { success: true };
    } catch (error) {
      return fail(
        isNativeDeviceError(error) ? ErrorCode.DEVICE_INIT_FAILED : ErrorCode.UNKNOWN,
        error,
      );
    }
  });

  // 启用/禁用音量均衡
  ipcMain.handle("player:setNormalizationEnabled", (_event, enabled: boolean) => {
    try {
      getPlayer().setNormalizationEnabled(enabled);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  // 启用/禁用均衡器
  ipcMain.handle("player:setEqualizerEnabled", (_event, enabled: boolean) => {
    try {
      getPlayer().setEqualizerEnabled(enabled);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  // 更新均衡器频段增益（dB 数组，长度 10）
  ipcMain.handle("player:setEqualizerBands", (_event, gainsDb: number[]) => {
    try {
      getPlayer().setEqualizerBands(gainsDb);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  // 设置前级增益（dB）
  ipcMain.handle("player:setPreampGain", (_event, preampDb: number) => {
    try {
      getPlayer().setPreampGain(preampDb);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  // 设置播放速度（0.5 ~ 2.0），引擎侧自动 clamp
  ipcMain.handle("player:setSpeed", (_event, speed: number) => {
    try {
      getPlayer().setSpeed(speed);
      mediaService.setRate(speed);
      nowPlaying.onSpeedChange(speed);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  // 设置音调偏移（半音 -12 ~ 12），引擎侧自动 clamp
  ipcMain.handle("player:setPitch", (_event, semitones: number) => {
    try {
      getPlayer().setPitch(semitones);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  // 设置"音调同步"开关（true = 变速保音调）
  ipcMain.handle("player:setPitchSync", (_event, sync: boolean) => {
    try {
      getPlayer().setPitchSync(sync);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  // 启用/禁用 FFT 频谱推送（前端组件挂载时启用，卸载时禁用）
  ipcMain.handle("player:setFftEnabled", (_event, enabled: boolean) => {
    try {
      getPlayer().setFftEnabled(enabled);
      return { success: true };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  // 获取 FFT 频谱数据（128 个频段，值域 0.0 ~ 1.0）
  ipcMain.handle("player:getFftData", () => {
    return { success: true, data: getPlayer().getFftData() };
  });

  // 按需读取外部歌词文件内容
  // 后缀白名单：该通道只服务歌词文件，防止被当成任意文件读取接口
  // 必须与引擎扫描列表一致（native/audio-engine/src/metadata.rs 的 LYRIC_EXTENSIONS）
  const LYRIC_FILE_EXTS = new Set([
    ".ttml",
    ".lys",
    ".qrc",
    ".krc",
    ".yrc",
    ".lrc",
    ".ass",
    ".srt",
  ]);
  ipcMain.handle("player:readLyricFile", async (_event, filePath: string) => {
    try {
      const ext = extname(filePath).toLowerCase();
      if (!LYRIC_FILE_EXTS.has(ext)) {
        return fail(ErrorCode.UNKNOWN, new Error(`不支持的歌词文件类型: ${ext}`));
      }
      const content = await readFileAutoEncoding(filePath);
      return { success: true, data: content };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  // 获取当前歌曲的原始高清封面（base64 data URL）
  // 用于全屏播放器等需要高清封面的场景，按需调用，不缓存
  ipcMain.handle("player:getCoverRaw", () => {
    try {
      const inst = getPlayer();
      const raw = inst.getCoverRaw();
      if (!raw) return { success: true, data: null };
      // 转为 base64 data URL，用完即丢，不持有引用
      const base64 = Buffer.from(raw).toString("base64");
      return { success: true, data: `data:image/jpeg;base64,${base64}` };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  // 获取所有音频输出设备
  ipcMain.handle("player:getOutputDevices", () => {
    try {
      return { success: true, data: getPlayer().getOutputDevices() };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  // 获取系统默认输出设备名称
  ipcMain.handle("player:getDefaultDeviceName", () => {
    try {
      return { success: true, data: getPlayer().getDefaultDeviceName() ?? null };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  // 切换输出设备（传设备 ID，null 使用系统默认）
  ipcMain.handle(
    "player:setOutputDevice",
    async (_event, deviceId: string | null, pauseBeforeSwitch = false) => {
      try {
        cancelPendingReinit();
        if (pauseBeforeSwitch) getPlayer().pauseImmediately();
        await getPlayer().setOutputDevice(deviceId ?? undefined);
        return { success: true };
      } catch (error) {
        return fail(
          isNativeDeviceError(error) ? ErrorCode.DEVICE_INIT_FAILED : ErrorCode.UNKNOWN,
          error,
        );
      }
    },
  );

  // 获取当前选择的输出设备名称
  ipcMain.handle("player:getSelectedDeviceName", () => {
    try {
      return { success: true, data: getPlayer().getSelectedDeviceName() ?? null };
    } catch (error) {
      return fail(ErrorCode.UNKNOWN, error);
    }
  });

  // 渲染进程同步播放模式到托盘与系统媒体控件
  ipcMain.on("player:syncPlayMode", (_event, repeat: RepeatMode, shuffle: ShuffleMode) => {
    setTrayPlayMode(repeat, shuffle);
    mediaService.setPlayMode({
      shuffle: shuffle === "on",
      repeat: repeat === "one" ? "Track" : "List",
    });
  });

  // 渲染进程同步当前歌曲喜欢状态到托盘、缩略图工具栏与外部 API 快照
  ipcMain.on("player:syncLikeState", (_event, liked: boolean) => {
    setTrayLikeState(liked);
    getThumbar()?.updateLike(liked);
    nowPlaying.onLikeStateChange(liked);
  });

  // 转发渲染端发起的播放控制
  ipcMain.on("player:dispatch", (_event, type: string) => {
    sendToMain("player:event", { type });
  });

  // 系统媒体事件处理
  mediaService.onEvent((event: MediaEvent) => {
    try {
      // MV 会话期间 SMTC 转发给视频，真实切曲先退出 MV
      if (mvSession.isActive()) {
        switch (event.type) {
          case "Play":
            mvSession.forwardPlay();
            break;
          case "Pause":
            mvSession.forwardPause();
            break;
          case "Stop":
            mvSession.notifyUserAudioExit();
            mvSession.autoReleaseForUserAudio();
            loadSeq++;
            void streamingPlayback.stopStreamingPlayback();
            cancelPreparedTrack();
            cancelPendingReinit();
            activeCueRange = null;
            setCurrentTransitionRange();
            getPlayer().stop();
            break;
          case "Seek":
            if (event.positionMs != null) mvSession.forwardSeek(event.positionMs);
            break;
          case "SetVolume":
            if (event.volume != null && 0 <= event.volume && event.volume <= 1) {
              mvSession.forwardVolume(event.volume);
            }
            break;
          case "NextTrack":
            sendToMain("player:event", { type: "next" });
            break;
          case "PrevTrack":
            sendToMain("player:event", { type: "prev" });
            break;
        }
        return;
      }
      const inst = getPlayer();
      switch (event.type) {
        case "Play":
          void inst.play().catch(() => {});
          break;
        case "Pause":
          inst.pause();
          break;
        case "Stop":
          loadSeq++;
          void streamingPlayback.stopStreamingPlayback();
          cancelPreparedTrack();
          activeCueRange = null;
          setCurrentTransitionRange();
          inst.stop();
          break;
        case "Seek":
          if (event.positionMs != null) {
            const seq = ++loadSeq;
            const targetMs = event.positionMs;
            sendToMain("player:event", { type: "seek", data: { position: targetMs } });
            void inst.seek(toEnginePositionMs(targetMs) / 1000).then(() => {
              if (seq !== loadSeq || inst !== getPlayer()) return;
              streamingPlayback.onStreamingSeek(targetMs);
              mediaService.setTimeline({
                currentMs: targetMs,
                totalMs: toMs(inst.getDuration()),
                seeked: true,
              });
            });
          }
          break;
        case "SetVolume":
          if (event.volume != null) {
            if (0 <= event.volume && event.volume <= 1) {
              inst.setVolume(event.volume);
              mediaService.setVolume(event.volume);
              sendToMain("player:event", {
                type: "status",
                data: {
                  state: inst.getStatus().state as PlayerState,
                  position: toDisplayPositionMs(toMs(inst.getPosition())),
                  duration: toDisplayDurationMs(toMs(inst.getDuration())),
                  volume: event.volume,
                  speed: inst.getSpeed(),
                  isFinished: false,
                },
              });
            } else {
              playerLog.warn(`无效的音量值: ${event.volume}`);
            }
          }
          break;
        case "SetRate":
          if (event.rate != null) {
            if (0.5 <= event.rate && event.rate <= 2.0) {
              inst.setSpeed(event.rate);
              mediaService.setRate(event.rate);
              nowPlaying.onSpeedChange(event.rate);
              sendToMain("player:event", {
                type: "status",
                data: {
                  state: inst.getStatus().state as PlayerState,
                  position: toDisplayPositionMs(toMs(inst.getPosition())),
                  duration: toDisplayDurationMs(toMs(inst.getDuration())),
                  volume: inst.getVolume(),
                  speed: event.rate,
                  isFinished: false,
                },
              });
            } else {
              playerLog.warn(`无效的播放速率值: ${event.rate}`);
            }
          }
          break;
        case "NextTrack":
          sendToMain("player:event", { type: "next" });
          break;
        case "PrevTrack":
          sendToMain("player:event", { type: "prev" });
          break;
        case "SetShuffle":
          if (event.shuffle != null) playerControl.setShuffle(event.shuffle ? "on" : "off");
          break;
        case "SetRepeat":
          if (event.repeat === "Track") playerControl.setRepeat("one");
          else if (event.repeat === "List") playerControl.setRepeat("list");
          // 应用没有"不循环"，系统循环按钮切到 None 时视为在两种模式间切换，避免卡在列表循环
          else if (event.repeat === "None")
            playerControl.setRepeat(getTrayPlayMode().repeat === "one" ? "list" : "one");
          break;
      }
    } catch {}
  });
  // 系统进入睡眠时暂停播放
  powerMonitor.on("suspend", () => {
    try {
      getPlayer().pause();
      playerLog.info("系统进入睡眠，已暂停播放");
    } catch (error) {
      playerLog.warn("睡眠时暂停播放失败:", error);
    }
  });
  // 系统休眠唤醒后重建音频输出设备
  const resumeHandler = async (): Promise<void> => {
    const inst = getPlayer();
    // 延迟重试：系统唤醒后音频子系统可能需要时间恢复
    const MAX_RETRIES = 3;
    const RETRY_DELAYS = [500, 1500, 3000];
    for (let i = 0; i < MAX_RETRIES; i++) {
      await new Promise((r) => setTimeout(r, RETRY_DELAYS[i]));
      try {
        await inst.reinitOutput();
        playerLog.info(`唤醒后重建音频输出成功（第 ${i + 1} 次尝试）`);
        return;
      } catch (error) {
        playerLog.warn(`重建音频输出第 ${i + 1} 次失败:`, error);
      }
    }
    // 全部重试失败，销毁损坏的实例
    playerLog.error("重建音频输出全部失败，销毁播放器实例");
    resetPlayer();
    stopDeviceMonitoring();
    const stoppedEvent = {
      type: "status",
      data: { state: "stopped", position: 0, duration: 0, volume: 1, speed: 1, isFinished: false },
    };
    sendToMain("player:event", stoppedEvent);
    wsBroadcast(stoppedEvent);
  };
  powerMonitor.on("resume", resumeHandler);
  // 退出前停止设备监听并释放休眠抑制
  app.on("before-quit", () => {
    stopDeviceMonitoring();
    releasePowerBlocker();
  });
  let quitting = false;
  app.on("before-quit", (event) => {
    if (quitting) return;
    quitting = true;
    event.preventDefault();
    void Promise.race([
      streamingPlayback.stopStreamingPlayback(),
      new Promise<void>((resolve) => setTimeout(resolve, 2000)),
    ]).finally(() => app.quit());
  });
};
