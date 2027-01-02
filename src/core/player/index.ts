import type {
  IpcResponse,
  LoadResult,
  PlaybackContext,
  PlaybackSourceInfo,
  Track,
  TrackDetail,
} from "@shared/types/player";
import { AUTOMIX_LOOKAHEAD_MS, TRANSITION_LOOKAHEAD_MS } from "@shared/constants/playback";
import type { PlaybackQualityStatus } from "@shared/types/playbackQuality";
import type { TagEditRequest, TagWriteOutcome } from "@shared/types/tagEditor";
import type { PersonalFmOptions } from "@/types/netease";
import { assessPlaybackQuality } from "@shared/utils/playbackQuality";
import {
  findPlatformQuality,
  PLATFORM_QUALITY_OPTIONS,
  resolvePlatformQuality,
} from "@shared/utils/platformQuality";
import { isPlatform } from "@shared/types/platform";
import { getPlaybackQualityPreference } from "@shared/utils/playbackQualityPreferences";
import { qualityRank } from "@shared/utils/quality";
import { handleEvent } from "./events";
import type { RepeatMode, ShuffleMode } from "@/stores/status";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import { flushPersistedPosition, useStatusStore } from "@/stores/status";
import { useStreamingStore } from "@/stores/streaming";
import { usePluginsStore } from "@/stores/plugins";
import { useHistoryStore } from "@/stores/history";
import { useLibraryStore } from "@/stores/library";
import * as queue from "@/stores/queue";
import * as shuffle from "./shuffle";
import * as fm from "./fm";
import * as playback from "@/services/playback";
import * as lyricLoader from "@/services/lyric/loader";
import * as coverLoader from "@/services/coverLoader";
import * as abLoop from "@/services/abLoop";
import * as autoClose from "@/services/autoClose";
import * as cacheScheduler from "@/services/cacheScheduler";
import { getDeviceVolume, setDeviceVolume } from "@/services/deviceVolume";
import { resolveTrackSource, type ResolvedTrackSource } from "@/services/audioSource";
import {
  consumePreloadedTrack,
  disposeNextTrackPreload,
  invalidateNextTrackPreload,
  installNextTrackPreloadWatchers,
  beginPreparedTransition,
  peekPreparedTrack,
  finishPreparedTransition,
  scheduleNextTrackPreload,
} from "@/services/nextTrackPreloader";
import { getNextTrackCandidate } from "./candidate";
import { installPlayStats, onTrackEnded } from "./stats";
import {
  registerMvAudioGateway,
  registerMvOpEpoch,
  noteUserAudioAction,
  isActiveMvSession,
  applyMvVolume,
  disposeMvPlaybackSession,
} from "@/services/mvPlaybackSession";
import { useFavorite } from "@/composables/useFavorite";
import { extractColorFromUrl } from "@/utils/color";
import { handleError, isSkippableError } from "@/utils/errors";
import { ErrorCode } from "@shared/types/errors";
import { shouldSkipKeywordTrack } from "@/utils/preset/skipKeywords";
import { QUALITY_LABELS } from "@/utils/quality";
import { toast } from "@/composables/useToast";
import i18n from "@/i18n";
import type { QualityProvenance } from "@shared/types/quality";

/** 加载运行时选项 */
interface LoadRuntimeOptions {
  /** 提交结果前检查所属播放操作是否仍有效 */
  shouldContinue?: () => boolean;
  playbackSource?: PlaybackSourceInfo;
  /** 在线曲目命中的本地音源及分轨范围 */
  localTrack?: Track;
  /** 待消费的原生预载槽位标识，仅用于首次加载尝试 */
  preparedId?: string;
  /** 是否抑制错误提示 */
  suppressErrorToast?: boolean;
  /** 本次播放的来源上下文 */
  context?: PlaybackContext;
  /** 原生交叉过渡已经完成时直接应用其元数据 */
  transitionResult?: IpcResponse<LoadResult>;
  /** 仅本次取链确认的来源，不能复用上次播放的声明 */
  qualityProvenance?: QualityProvenance;
  /** 本次请求的具体平台音质选择标识，随 IPC 下发供主进程对照校验 */
  qualitySelection?: string;
}

/** 单次音源兜底过程的重试状态 */
interface SourceRetryState {
  /** 本轮本地同曲读取失败后不再重复匹配 */
  skipLocalMatch: boolean;
  /** 已下载文件加载失败后不再重复命中 */
  skipDownloaded: boolean;
  /** 显式切换音质时跳过已有歌曲缓存 */
  skipCache: boolean;
  /** 是否已放弃官方在线接口，后续仅尝试插件 */
  skipOfficialOnline: boolean;
  /** 已尝试且需跳过的插件 ID */
  skippedPluginIds: Set<string>;
}

/**
 * 单次解析并加载音源的结果
 * - loaded: 已拿到解析结果，并完成一次 load（成功或失败都算）
 * - unresolved: 当前重试策略下没有可用音源
 * - cancelled: 加载期间被新的切歌/重载请求接管
 * loaded 附带 qualityShortfall 表示交付可播但未达到显式选择的档位目标
 */
type LoadSourceResult =
  | {
      status: "loaded";
      result: LoadOutcome;
      resolved: ResolvedTrackSource;
      qualityShortfall?: PlaybackQualityStatus;
    }
  | { status: "unresolved"; error?: string }
  | { status: "cancelled" };

/** 引擎 load 竞态 token */
let loadToken = 0;
/** 当前成功加载的本地同曲范围，用于显式切档失败时恢复 */
let loadedLocalTrack: Track | undefined;
/** loadTrack 竞态 token */
let trackToken = 0;
let transitionInFlight = false;
let lastLoggedTransitionId: string | null = null;
/** 连续加载失败计数，成功时重置 */
let consecutiveFailures = 0;
/** 连续失败硬上限 */
const MAX_CONSECUTIVE_FAILURES = 5;
/** 失败后跳下一首的节流延迟（毫秒） */
const SKIP_ON_ERROR_DELAY_MS = 1000;
/** 参与播放档位校验的在线提供者；下载 / 本地 / 流媒体保持无硬性要求 */
const QUALITY_ASSESSABLE_PROVIDERS: ReadonlySet<string> = new Set(["official", "plugin", "cache"]);

/**
 * 单曲级失败兜底
 * 达到连续失败上限 / 队列长度则交 onQueueEnded 停下；私人 FM 不写队列，只用硬上限
 * @param myToken - 调用方进入失败路径时的 token 快照
 * @param getCurrentToken - 取该 token 的最新值，setTimeout 触发时再次比对
 * @param autoPlay - 跳曲后是否自动播放
 */
const skipOnFailure = async (
  myToken: number,
  getCurrentToken: () => number,
  autoPlay = true,
): Promise<void> => {
  consecutiveFailures++;
  const reachedQueueEnd =
    !useStatusStore().fmMode && consecutiveFailures >= queue.queueLength.value;
  if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES || reachedQueueEnd) {
    const reachedMax = consecutiveFailures >= MAX_CONSECUTIVE_FAILURES;
    consecutiveFailures = 0;
    await onQueueEnded();
    if (reachedMax) {
      handleError(ErrorCode.MAX_CONSECUTIVE_FAILURES);
    }
    return;
  }
  setTimeout(() => {
    if (myToken === getCurrentToken()) nextTrack(autoPlay);
  }, SKIP_ON_ERROR_DELAY_MS);
};

/** load() 的结果；失败时附带错误码，跳曲决策交给调用方 */
export type LoadOutcome =
  | {
      ok: true;
      track: Track | null;
      /** 主进程回传的请求与实际档位对照结论；未校验时缺省 */
      qualityStatus?: PlaybackQualityStatus;
      /** 本次加载详情，供换源循环用解码参数复验档位 */
      detail?: TrackDetail;
    }
  | { ok: false; error?: string };

/**
 * 切歌通用前置
 * @param duration - 新歌时长（毫秒），未知时传 0
 * @param anchor - 已经播放的新曲锚点，交接时保持源时间连续
 */
const resetForLoad = (duration: number, anchor?: LoadResult["playback"]): void => {
  const status = useStatusStore();
  status.trackLoading = true;
  status.transitioning = false;
  const position = anchor
    ? anchor.position +
      (anchor.state === "playing" ? Math.max(0, Date.now() - anchor.timestamp) * anchor.speed : 0)
    : 0;
  status.position = Math.min(position, duration > 0 ? duration : Infinity);
  status.duration = duration;
  playback.setDuration(duration);
  if (anchor) playback.setSpeed(anchor.speed);
  playback.setPlaying(anchor?.state === "playing");
  playback.setCurrentTime(status.position, { force: true });
  // 上一首未达到缓存触发阈值的请求丢弃
  cacheScheduler.cancel();
};

/**
 * 加载音频源
 * @param source - 音频文件路径或网络地址
 * @param autoPlay - 是否自动播放
 * @param meta - 渲染层下发给主进程的权威 Track（用于 SMTC/托盘）
 * @param options - 加载时的内部控制项，可携带待消费的预载槽位标识
 * @returns 加载成功时返回更新后的歌曲，失败时返回错误信息
 */
export const load = async (
  source: string,
  autoPlay = true,
  meta?: Track,
  options: LoadRuntimeOptions = {},
): Promise<LoadOutcome> => {
  const status = useStatusStore();
  const token = ++loadToken;
  const operationToken = trackToken;
  // 切歌即清空 AB 循环（per-song 状态）
  abLoop.reset();
  // 清除上一次 seek 残留
  seekTarget = null;
  playback.setSeeking(false);
  resetForLoad(
    options.localTrack?.duration ?? meta?.duration ?? 0,
    options.transitionResult?.data?.playback,
  );
  // 非本地并行歌词与取色
  const isOnline = meta?.source !== "local";
  if (isOnline) {
    void lyricLoader.loadForTrack(null);
    extractColorFromUrl(meta?.cover ?? meta?.coverOriginal ?? null);
    if (meta) void coverLoader.loadCoverForTrack(meta);
  }
  try {
    const result =
      options.transitionResult ??
      (await window.api.player.load(source, {
        autoPlay,
        meta,
        context: options.context,
        preparedId: options.preparedId,
        playbackSource: options.playbackSource,
        localTrack: options.localTrack,
        qualityProvenance: options.qualityProvenance,
        qualitySelection: options.qualitySelection,
      }));
    // 竞态保护
    if (
      token !== loadToken ||
      operationToken !== trackToken ||
      options.shouldContinue?.() === false
    )
      return { ok: false };
    if (result.success && result.data) {
      loadedLocalTrack = options.localTrack;
      const { detail, mediaInfo } = result.data;
      consecutiveFailures = 0;
      const media = useMediaStore();
      // 把引擎提取的 mediaInfo 与已有 Track 合并；身份字段保留
      media.enrichTrack(mediaInfo, detail);
      const enriched = media.track;
      // 更新队列中的 Track 元数据
      if (enriched) {
        queue.updateQueueTracks([enriched]);
      }
      // 避免重复请求
      if (!isOnline) {
        lyricLoader.loadForTrack(detail);
        extractColorFromUrl(enriched?.cover ?? null);
        if (enriched) void coverLoader.loadCoverForTrack(enriched);
      }
      const dur = options.localTrack
        ? mediaInfo.duration
        : (enriched?.duration ?? mediaInfo.duration);
      status.duration = dur;
      status.state = result.data.playback?.state ?? (autoPlay ? "playing" : "paused");
      status.currentSource = source;
      playback.setDuration(dur);
      playback.setPlaying(status.state === "playing");
      if (result.data.playback) {
        status.speed = result.data.playback.speed;
        status.position = playback.getCurrentTime();
        media.updateLyricIndex(status.position + status.lyricOffsetMs);
      }
      return {
        ok: true,
        track: enriched,
        qualityStatus: detail?.playbackQuality,
        detail,
      };
    }
    status.state = "idle";
    lyricLoader.loadForTrack(null);
    if (result.error && !options.suppressErrorToast) handleError(result.error);
    return { ok: false, error: result.error };
  } finally {
    if (
      token === loadToken &&
      operationToken === trackToken &&
      options.shouldContinue?.() !== false
    )
      status.trackLoading = false;
  }
};

/** 创建音源重试状态 */
const createSourceRetryState = (): SourceRetryState => ({
  skipLocalMatch: false,
  skipDownloaded: false,
  skipCache: false,
  skipOfficialOnline: false,
  skippedPluginIds: new Set<string>(),
});

/**
 * 根据当前重试状态解析音源
 * @param track - 要解析的 Track
 * @param retry - 当前重试状态
 * @param onError - 解析失败原因回调
 * @param qualitySelection - 本轮请求档位
 * @param onPluginBlocked - 本次播放中应跳过的权限或额度失败插件
 * @param shouldContinue - 当前播放操作是否仍有效
 * @returns 当前档位的音源
 */
const resolveTrackSourceWithRetry = (
  track: Track,
  retry: SourceRetryState,
  onError: (error: string) => void,
  qualitySelection?: string,
  onPluginBlocked?: (pluginId: string) => void,
  shouldContinue?: () => boolean,
): Promise<ResolvedTrackSource | null> =>
  resolveTrackSource(track, {
    silent: true,
    onError,
    qualitySelection,
    onPluginBlocked,
    shouldContinue,
    skipLocalMatch: retry.skipLocalMatch,
    skipDownloaded: retry.skipDownloaded,
    skipCache: retry.skipCache,
    skipOfficialOnline: retry.skipOfficialOnline,
    skipPluginIds: [...retry.skippedPluginIds],
  });

/**
 * 记录可继续兜底的音源失败
 * @param resolved - 本次加载使用的音源
 * @param retry - 当前重试状态
 * @returns 是否还有可尝试的后续音源
 */
const markRetryableSourceFailure = (
  resolved: ResolvedTrackSource,
  retry: SourceRetryState,
): boolean => {
  if (resolved.provider === "local" && resolved.localTrack && !retry.skipLocalMatch) {
    retry.skipLocalMatch = true;
    return true;
  }
  if (resolved.provider === "download" && !retry.skipDownloaded) {
    retry.skipDownloaded = true;
    return true;
  }
  if (resolved.provider === "official" && !retry.skipOfficialOnline) {
    retry.skipOfficialOnline = true;
    return true;
  }
  if (resolved.provider === "plugin" && resolved.pluginId) {
    retry.skippedPluginIds.add(resolved.pluginId);
    return true;
  }
  return false;
};

/** 同一曲同一降档结论只提示一次的键 */
let lastQualityWarnKey: string | null = null;

/**
 * 取请求音质目标的展示文案
 * @param selectionId - 具体平台音质选择标识
 * @returns 选项菜单文案，未知选择回退为通用档位短码
 */
const requestedQualityLabel = (selectionId: string): string => {
  const option = findPlatformQuality(selectionId);
  if (!option) return selectionId;
  const { t, te } = i18n.global;
  return te(option.labelKey) ? t(option.labelKey) : QUALITY_LABELS[option.level];
};

/**
 * 正常播放拿到明确降档 / 未确认来源时提示一次
 * 属于可播兜底而非错误，不打断播放，也不触发跳曲
 * @param track - 当前曲目
 * @param status - 请求与实际交付的对照结论
 */
const warnQualityShortfall = (track: Track, status: PlaybackQualityStatus): void => {
  const media = useMediaStore();
  // 主进程未随详情下发结论（本地复验路径）时补写，保证界面能看到降档标注
  if (!media.detail?.playbackQuality) media.setPlaybackQuality(status);
  const key = `${track.id}:${status.selection}:${status.state}`;
  if (lastQualityWarnKey === key) return;
  lastQualityWarnKey = key;
  const { t } = i18n.global;
  const params = {
    requested: requestedQualityLabel(status.selection),
    actual: status.actualLevel ? QUALITY_LABELS[status.actualLevel] : "—",
  };
  const message =
    status.state === "below"
      ? t("quality.playback.below", params)
      : t("quality.playback.unconfirmed", params);
  toast.warning(message);
};

/**
 * 取本次加载的请求与实际交付对照结论
 * 主进程随 LoadResult 下发结论时直接采用；缺失时按解析来源与解码参数本地复验
 * @param resolved - 本次加载使用的音源
 * @param outcome - 已成功的加载结果
 * @returns 对照结论；无具体选择、提供者不参与校验或缺解码依据时返回 undefined
 */
const assessLoadedQuality = (
  resolved: ResolvedTrackSource,
  outcome: { qualityStatus?: PlaybackQualityStatus; detail?: TrackDetail },
): PlaybackQualityStatus | undefined => {
  const selectionId = resolved.qualitySelection;
  if (!selectionId || !QUALITY_ASSESSABLE_PROVIDERS.has(resolved.provider)) return undefined;
  if (outcome.qualityStatus) return outcome.qualityStatus;
  const selection = findPlatformQuality(selectionId);
  if (!selection || !outcome.detail?.quality) return undefined;
  return assessPlaybackQuality({
    selection: selection.id,
    source: resolved.provider,
    quality: outcome.detail.quality,
    provenance: resolved.qualityProvenance,
  });
};

/**
 * 解析并加载 Track，遇到可兜底的音源失败时继续尝试下一个来源
 * @param track - 要加载的 Track
 * @param context - 本次播放的来源上下文
 * @param autoPlay - 是否自动播放
 * @param shouldContinue - 竞态检查，返回 false 时放弃本轮加载
 * @param retryOnAnyFailure - 是否对任意加载失败继续换源
 * @param initialResolved - 已解析的预载音源，首次尝试时优先使用
 * @param preparedId - 与首次尝试音源对应的原生预载槽位标识
 * @param forceNewQuality - 显式选择音质时重新取链，跳过已下载文件和缓存
 * @param qualitySelection - 本轮取链目标，缺省时使用保存的设置
 * @param originalSelection - 降档请求保留的原始目标，用于实际音质提示
 * @param blockedPlugins - 本次播放中权限或额度失败的插件，跨档不再请求
 * @param localRetry - 本次播放共享的本地失败状态，降档时不重复尝试坏文件
 * @returns 本轮加载结果，包含取消、无法解析或已完成加载的状态
 */
const loadTrackAtQuality = async (
  track: Track,
  context: PlaybackContext | undefined,
  autoPlay: boolean,
  shouldContinue: () => boolean,
  retryOnAnyFailure = false,
  initialResolved?: ResolvedTrackSource | null,
  preparedId?: string,
  forceNewQuality = false,
  qualitySelection?: string,
  originalSelection?: string,
  blockedPlugins = new Set<string>(),
  localRetry = { skip: false },
): Promise<LoadSourceResult> => {
  const retry = createSourceRetryState();
  retry.skipLocalMatch = forceNewQuality || localRetry.skip;
  retry.skipDownloaded = forceNewQuality;
  retry.skipCache = forceNewQuality || Boolean(qualitySelection);
  retry.skipDownloaded ||= Boolean(qualitySelection);
  retry.skippedPluginIds = new Set(blockedPlugins);
  let firstTry = initialResolved ?? null;
  let lastFailure: Extract<LoadSourceResult, { status: "loaded" }> | undefined;
  /** 加载成功但未达显式选择档位的最近一次结果；换源耗尽时作为可播兜底返回 */
  let lastPlayableShortfall: Extract<LoadSourceResult, { status: "loaded" }> | undefined;
  /** 兜底结果之后是否还有过失败的加载；返回前需要重载才能恢复引擎状态 */
  let shortfallNeedsReload = false;

  /**
   * 换源耗尽后落定可播降档兜底；期间引擎已被后续失败加载重置时先重载该音源
   * @param entry - 待返回的降档兜底结果
   * @returns 重载后的兜底结果；恢复失败时按失败结果返回
   */
  const finalizeShortfall = async (
    entry: Extract<LoadSourceResult, { status: "loaded" }>,
  ): Promise<LoadSourceResult> => {
    if (!shortfallNeedsReload) return entry;
    const restored = await load(entry.resolved.source, autoPlay, track, {
      suppressErrorToast: true,
      shouldContinue,
      playbackSource: entry.resolved.playbackSource,
      localTrack: entry.resolved.localTrack,
      qualityProvenance: entry.resolved.qualityProvenance,
      qualitySelection: entry.resolved.qualitySelection,
      context,
    });
    if (!shouldContinue()) return { status: "cancelled" };
    if (!restored.ok) return { status: "loaded", result: restored, resolved: entry.resolved };
    return { ...entry, result: restored };
  };

  /**
   * 硬上限：防止「解析器反复给出同一个源」时死循环。
   * 正常情况下每个 provider 只会被 markRetryableSourceFailure 消费一次，
   * 循环 3~4 次内必然收敛；这里只是保险。
   */
  const MAX_ATTEMPTS = 6;
  let attempts = 0;
  while (attempts++ < MAX_ATTEMPTS) {
    const usingInitial = firstTry !== null;
    let resolutionError: string | undefined;
    let resolved =
      firstTry ??
      (await resolveTrackSourceWithRetry(
        track,
        retry,
        (error) => {
          resolutionError = error;
        },
        qualitySelection,
        (pluginId) => {
          blockedPlugins.add(pluginId);
          retry.skippedPluginIds.add(pluginId);
        },
        shouldContinue,
      ));
    firstTry = null;
    if (!shouldContinue()) return { status: "cancelled" };
    // 没有可用插件不代表原音源失败原因，可播降档结果与实际加载错误优先于无音源
    if (!resolved) {
      if (lastPlayableShortfall) return await finalizeShortfall(lastPlayableShortfall);
      return lastFailure ?? { status: "unresolved", error: resolutionError };
    }
    if (
      qualitySelection &&
      originalSelection &&
      resolved.provider !== "local" &&
      resolved.provider !== "download"
    ) {
      resolved = { ...resolved, qualitySelection: originalSelection, cacheRequest: undefined };
    }
    const result = await load(resolved.source, autoPlay, track, {
      preparedId: usingInitial ? preparedId : undefined,
      suppressErrorToast: true,
      shouldContinue,
      playbackSource: resolved.playbackSource,
      localTrack: resolved.localTrack,
      qualityProvenance: resolved.qualityProvenance,
      qualitySelection: resolved.qualitySelection,
      context,
    });
    if (!shouldContinue()) return { status: "cancelled" };
    if (!result.ok) {
      lastFailure = { status: "loaded", result, resolved };
      shortfallNeedsReload = true;
    }
    // 显式选择的档位校验：未达标或未确认时先换下一个来源，耗尽后如实带结论返回
    if (result.ok) {
      const qualityStatus = assessLoadedQuality(resolved, result);
      if (qualityStatus && qualityStatus.state !== "met") {
        const shortfall: LoadSourceResult = {
          status: "loaded",
          result,
          resolved,
          qualityShortfall: qualityStatus,
        };
        if (qualitySelection) return shortfall;
        if (resolved.provider === "cache" && !retry.skipCache) {
          // 缓存内容与请求档位不符：作废本次缓存读取，重新解析新鲜音源
          retry.skipCache = true;
          lastPlayableShortfall = shortfall;
          shortfallNeedsReload = false;
          continue;
        }
        if (markRetryableSourceFailure(resolved, retry)) {
          lastPlayableShortfall = shortfall;
          shortfallNeedsReload = false;
          continue;
        }
        return shortfall;
      }
    }
    // 预载 URL 可能已经过期，非本地来源失败后重新解析一次最新地址
    if (
      usingInitial &&
      !result.ok &&
      resolved.provider !== "local" &&
      resolved.provider !== "download" &&
      (resolved.provider !== "cache" || Boolean(result.error && isSkippableError(result.error)))
    ) {
      continue;
    }
    // 同档位的网络或单曲失败仍尝试其他来源，设备错误保持停止
    // 失败码（成功时为 undefined），后续判断统一用 errorCode 避免联合类型收窄问题
    const errorCode = result.ok ? undefined : result.error;
    const isNetworkFailure =
      errorCode === ErrorCode.NETWORK_ERROR || errorCode === ErrorCode.NETWORK_TIMEOUT;
    const shouldTryNextSource =
      retryOnAnyFailure ||
      resolved.provider === "download" ||
      Boolean(errorCode && isSkippableError(errorCode)) ||
      isNetworkFailure;
    const canRetry =
      !result.ok && shouldTryNextSource && markRetryableSourceFailure(resolved, retry);
    if (canRetry) {
      localRetry.skip ||= retry.skipLocalMatch;
      continue;
    }
    return { status: "loaded", result, resolved };
  }
  // 达到尝试上限：可播降档兜底（必要时重载恢复引擎状态）与最后一次失败优先
  if (lastPlayableShortfall) return await finalizeShortfall(lastPlayableShortfall);
  return lastFailure ?? { status: "unresolved" };
};

/**
 * 普通点播在目标档位无可播来源时逐档尝试，手动切档保持严格目标
 * @param track - 当前曲目
 * @param context - 播放来源上下文
 * @param autoPlay - 是否自动播放
 * @param shouldContinue - 竞态检查
 * @param retryOnAnyFailure - 是否继续尝试其他加载来源
 * @param initialResolved - 首轮已准备的来源
 * @param preparedId - 首轮预载槽位
 * @param forceNewQuality - 是否为用户手动切档
 * @param skipLocalMatch - 恢复失败音源时跳过本地匹配
 * @returns 可播结果或保留具体原因的失败
 */
const loadTrackSourceWithFallback = async (
  track: Track,
  context: PlaybackContext | undefined,
  autoPlay: boolean,
  shouldContinue: () => boolean,
  retryOnAnyFailure = false,
  initialResolved?: ResolvedTrackSource | null,
  preparedId?: string,
  forceNewQuality = false,
  skipLocalMatch = false,
): Promise<LoadSourceResult> => {
  const blockedPlugins = new Set<string>();
  const localRetry = { skip: skipLocalMatch };
  const settings = useSettingsStore();
  const preference = getPlaybackQualityPreference(settings.player, track.source);
  const target = isPlatform(track.source)
    ? resolvePlatformQuality(track.source, preference.level, preference.selection)
    : undefined;
  let result = await loadTrackAtQuality(
    track,
    context,
    autoPlay,
    shouldContinue,
    retryOnAnyFailure,
    initialResolved,
    preparedId,
    forceNewQuality,
    undefined,
    undefined,
    blockedPlugins,
    localRetry,
  );
  if (forceNewQuality || !target || !isPlatform(track.source)) return result;
  const lowerOptions = PLATFORM_QUALITY_OPTIONS[track.source]
    .filter(
      (option) =>
        !option.requiresDeclaration &&
        ["standard", "higher", "hq", "lossless", "hi-res"].includes(option.family) &&
        qualityRank(option.level) < qualityRank(target.level),
    )
    .sort((a, b) => qualityRank(b.level) - qualityRank(a.level));
  const retryable = new Set<string>([
    ErrorCode.URL_RESOLVE_FAILED,
    ErrorCode.SOURCE_PROBE_REJECTED,
    ErrorCode.PLUGIN_QUALITY_UNSUPPORTED,
    ErrorCode.PLUGIN_ACCESS_DENIED,
    ErrorCode.PLUGIN_RATE_LIMITED,
    ErrorCode.FILE_DECODE_ERROR,
    ErrorCode.FILE_NO_AUDIO_STREAM,
    ErrorCode.NETEASE_UNAVAILABLE,
    ErrorCode.NETEASE_VIP_REQUIRED,
    ErrorCode.NETEASE_TRIAL_DISABLED,
  ]);
  let preferredError: string | undefined;
  for (const option of lowerOptions) {
    if (result.status === "cancelled" || (result.status === "loaded" && result.result.ok))
      return result;
    const error =
      result.status === "unresolved"
        ? result.error
        : result.result.ok
          ? undefined
          : result.result.error;
    if (!error || !retryable.has(error)) {
      if (
        result.status === "unresolved" &&
        error === ErrorCode.NO_PLUGIN_AVAILABLE &&
        preferredError
      ) {
        return { ...result, error: preferredError };
      }
      return result;
    }
    if (
      !preferredError ||
      error === ErrorCode.PLUGIN_ACCESS_DENIED ||
      (error === ErrorCode.PLUGIN_RATE_LIMITED && preferredError !== ErrorCode.PLUGIN_ACCESS_DENIED)
    )
      preferredError = error;
    result = await loadTrackAtQuality(
      track,
      context,
      autoPlay,
      shouldContinue,
      retryOnAnyFailure,
      undefined,
      undefined,
      false,
      option.id,
      target.id,
      blockedPlugins,
      localRetry,
    );
  }
  if (
    result.status === "unresolved" &&
    preferredError &&
    [
      ErrorCode.NO_PLUGIN_AVAILABLE,
      ErrorCode.PLUGIN_QUALITY_UNSUPPORTED,
      ErrorCode.URL_RESOLVE_FAILED,
    ].includes(result.error as ErrorCode)
  ) {
    return { ...result, error: preferredError };
  }
  return result;
};

/**
 * 加载指定 Track 到播放器
 * 乐观更新：立即显示歌曲信息，快速切歌时只有最后一次 load 生效
 * @param track - 要播放的 Track，为 null 时忽略
 * @param context - 本次播放的来源上下文
 * @param autoPlay - 是否自动播放，暂停态恢复（如源失效跳曲）时传 false，全程不发声
 */
const loadTrack = async (
  track: Track | null,
  context?: PlaybackContext,
  autoPlay = true,
  transitionResult?: IpcResponse<LoadResult>,
  transitionSource?: ResolvedTrackSource,
): Promise<void> => {
  if (!track) return;
  // 跳过指定关键词歌曲
  const settings = useSettingsStore();
  if (
    settings.preset.skipKeywordsSongs &&
    shouldSkipKeywordTrack(track, settings.preset.skipTrackKeywords)
  ) {
    await nextTrack(autoPlay);
    return;
  }
  const myToken = ++trackToken;
  // 新曲尚未加载成功时，不能保留上一曲的音源用于切档恢复
  loadedLocalTrack = undefined;
  useStatusStore().currentSource = null;
  // 消费预载结果
  const preloaded = transitionResult ? null : consumePreloadedTrack(track);
  // 乐观更新
  const media = useMediaStore();
  media.setTrack(track, null);
  media.setPlaybackContext(context);
  lyricLoader.beginLoad();
  resetForLoad(track.duration ?? 0, transitionResult?.data?.playback);
  // 已准备的槽位由原生 load 接管；提前 stop 会连同备用槽一起释放
  if (!transitionResult && !preloaded?.preparedId) void window.api.player.stop();
  // 是否可跳曲
  let shouldSkip = false;
  try {
    const loaded: LoadSourceResult =
      transitionResult && transitionSource
        ? {
            status: "loaded",
            result: await load(transitionSource.source, true, track, {
              context,
              transitionResult,
              shouldContinue: () => myToken === trackToken,
              playbackSource: transitionSource.playbackSource,
              localTrack: transitionSource.localTrack,
              qualityProvenance: transitionSource.qualityProvenance,
              qualitySelection: transitionSource.qualitySelection,
            }),
            resolved: transitionSource,
          }
        : await loadTrackSourceWithFallback(
            track,
            context,
            autoPlay,
            () => myToken === trackToken,
            false,
            preloaded?.source,
            preloaded?.preparedId,
          );
    if (myToken !== trackToken || loaded.status === "cancelled") return;
    if (loaded.status === "unresolved") {
      const status = useStatusStore();
      status.currentSource = null;
      status.state = "idle";
      void window.api.player.stop();
      useMediaStore().setLyric(null, null);
      if (loaded.error) handleError(loaded.error);
      shouldSkip = Boolean(loaded.error && isSkippableError(loaded.error));
    } else {
      const { result, resolved } = loaded;
      if (!result.ok && result.error && isSkippableError(result.error)) {
        handleError(result.error);
        shouldSkip = true;
      } else if (result.ok) {
        // 用户主动触发的成功播放记入历史；initPlayer 的恢复路径走 load() 不经此处
        void useHistoryStore().record(track);
        if (loaded.qualityShortfall) {
          // 明确降档 / 未确认的可播兜底：如实提示一次，不按请求档位写入缓存
          warnQualityShortfall(track, loaded.qualityShortfall);
        } else if (resolved.cacheRequest) {
          cacheScheduler.schedule(track.id, resolved.cacheRequest);
        }
        if (isActiveMvSession()) return;
        scheduleNextTrackPreload();
      } else if (result.error) {
        handleError(result.error);
      }
    }
  } finally {
    if (myToken === trackToken) {
      const status = useStatusStore();
      if (shouldSkip || status.state !== "playing") {
        status.trackLoading = false;
      }
    }
  }
  if (shouldSkip) await skipOnFailure(myToken, () => trackToken, autoPlay);
};

/**
 * 显式音质切换失败后回载先前已接受的音源
 * 只对已知地址做一次有界恢复，不重新解析网络来源；失败则保持停止并已提示
 * @param track - 当前曲目
 * @param previousSource - 切换前正在使用的音源地址
 * @param resumePosition - 切换时的播放位置（毫秒）
 * @param shouldPlay - 先前是否处于播放状态
 * @param provenance - 先前已经接受的实际音源依据
 * @param selection - 当前未满足的请求目标，仍保留用于差异提示
 * @param playbackSource - 先前已接受的播放方式和原提供者
 * @param shouldContinue - 当前操作是否仍持有提交权
 * @param localTrack - 切档前实际播放的本地分轨信息
 * @returns 是否恢复成功
 */
const restorePreviousSource = async (
  track: Track,
  previousSource: string,
  resumePosition: number,
  shouldPlay: boolean,
  provenance: QualityProvenance | undefined,
  selection: string | undefined,
  playbackSource: PlaybackSourceInfo | undefined,
  shouldContinue: () => boolean,
  localTrack?: Track,
): Promise<boolean> => {
  if (!shouldContinue()) return false;
  const restored = await load(previousSource, false, track, {
    suppressErrorToast: true,
    playbackSource,
    localTrack,
    shouldContinue,
    qualityProvenance: provenance,
    qualitySelection:
      localTrack || playbackSource?.provider === "local" || playbackSource?.provider === "download"
        ? undefined
        : selection,
  });
  if (!shouldContinue() || !restored.ok) return false;
  if (resumePosition > 0) await seek(resumePosition, trackToken);
  if (!shouldContinue()) return false;
  if (shouldPlay) await play();
  if (isActiveMvSession()) return false;
  scheduleNextTrackPreload();
  return true;
};

/**
 * 热替换当前播放
 * 切换在线音质、或在线 URL 过期时调用：重新解析 URL 并从当前进度续播
 * @param forcePlay - 重载后强制播放
 * @param forceNewQuality - 显式切换音质时忽略本地匹配、旧下载和缓存
 * @param resumeMs - 可选的恢复位置，毫秒
 * @param skipLocalMatch - 音源失效恢复时跳过已经失败的本地同曲
 * @returns 是否完成（成功或被更新的加载接管）；解析/加载失败返回 false，调用方据此决定是否跳曲
 */
export const reloadCurrentTrack = async (
  forcePlay?: boolean,
  forceNewQuality = false,
  resumeMs?: number,
  skipLocalMatch = false,
): Promise<boolean> => {
  const media = useMediaStore();
  const track = media.track;
  if (!track || track.source === "local") return false;
  const status = useStatusStore();
  const shouldPlay = forcePlay ?? status.isPlaying;
  // 显式传入恢复进度时不读插值时间（独占释放后已归零）
  const resumePosition = Math.round(resumeMs ?? playback.getCurrentTime());
  // 快照当前已接受的音源：显式切换失败时恢复，避免用户被留在停止态或无声降档
  const previousSource = status.currentSource;
  const previousProvenance = media.detail?.qualityProvenance;
  const previousPlaybackSource = media.detail?.playbackSource;
  const previousLocalTrack = loadedLocalTrack;
  const previousQualityStatus = media.detail?.playbackQuality;
  // 抢占加载令牌，与 loadTrack 互相取消
  const myToken = ++trackToken;
  invalidateNextTrackPreload();
  // resolveTrackSource 联网解析较慢，先置加载态，让播放键立即给出反馈
  status.trackLoading = true;
  const loaded = await loadTrackSourceWithFallback(
    track,
    media.playbackContext,
    false,
    () => myToken === trackToken,
    true,
    undefined,
    undefined,
    forceNewQuality,
    skipLocalMatch,
  );
  // 被更新的加载接管：由它负责结果，不算本次失败
  if (loaded.status === "cancelled") return true;
  // MV 恢复在途期间新会话进入：立即中止，恢复由新会话的音频接管
  if (isActiveMvSession()) return false;
  /** 显式切换失败：明确告知目标不可达并恢复先前音源，不做无声降档 */
  const failExplicitSwitch = async (): Promise<boolean> => {
    toast.error(i18n.global.t("quality.playback.targetUnavailable"));
    if (previousSource) {
      const requested =
        loaded.status === "loaded"
          ? loaded.resolved.qualitySelection
          : previousQualityStatus?.selection;
      await restorePreviousSource(
        track,
        previousSource,
        resumePosition,
        shouldPlay,
        previousProvenance,
        requested,
        previousPlaybackSource,
        () => myToken === trackToken,
        previousLocalTrack,
      );
    } else status.trackLoading = false;
    return false;
  };
  if (loaded.status === "unresolved") {
    if (forceNewQuality) return await failExplicitSwitch();
    if (loaded.error) handleError(loaded.error);
    status.trackLoading = false;
    return false;
  }
  if (!loaded.result.ok) {
    if (forceNewQuality) return await failExplicitSwitch();
    if (loaded.result.error) handleError(loaded.result.error);
    return false;
  }
  // 没有任何提供者能交付所选目标：恢复先前音源并明确告知，不做无声降档
  if (loaded.qualityShortfall && forceNewQuality) return await failExplicitSwitch();
  if (resumePosition > 0) await seek(resumePosition, myToken);
  // seek 在途期间新 MV 会话进入：不再续播，交由新会话
  if (isActiveMvSession() || myToken !== trackToken) return true;
  if (shouldPlay) await play();
  if (loaded.qualityShortfall) {
    // 非显式切换拿到可播降档来源：如实提示，不按请求档位写入缓存
    warnQualityShortfall(track, loaded.qualityShortfall);
  } else if (loaded.resolved.cacheRequest) {
    cacheScheduler.schedule(track.id, loaded.resolved.cacheRequest);
  }
  if (isActiveMvSession()) return false;
  scheduleNextTrackPreload();
  return true;
};

/** 同一首歌因源失效连续重载的次数，换歌时归零 */
let sourceRecoveryCount = 0;
/** sourceRecoveryCount 对应的 track id */
let sourceRecoveryTrackId: string | null = null;

/**
 * 源失效恢复
 * 重载一次后仍失败则放弃跳曲，保持恢复前的播放 / 暂停态
 */
export const recoverFromSourceFailure = async (
  failure?: import("@shared/types/player").PlaybackFailure,
): Promise<void> => {
  const track = useMediaStore().track;
  if (!track) return;
  const wasPlaying = useStatusStore().isPlaying;
  // 本地文件源失效（文件被删/磁盘错误）没有重载意义，直接跳曲
  if (track.source === "local") {
    await nextTrack(wasPlaying);
    return;
  }
  if (sourceRecoveryTrackId !== track.id) {
    sourceRecoveryTrackId = track.id;
    sourceRecoveryCount = 0;
  }
  // 最多重载一次
  if (sourceRecoveryCount >= 1) {
    sourceRecoveryCount = 0;
    await nextTrack(wasPlaying);
    return;
  }
  sourceRecoveryCount++;
  // 重载失败（重新解析的 URL 仍失效 / 加载报错，且不会再有 sourceError 兜底）→ 立即跳曲
  // 不传 forcePlay：遵从当前播放状态，暂停态下重载后保持暂停
  const ok = await reloadCurrentTrack(
    undefined,
    false,
    failure?.position,
    Boolean(loadedLocalTrack),
  );
  if (!ok) {
    sourceRecoveryCount = 0;
    await nextTrack(wasPlaying);
  }
};

/** 是否正在执行冷启动恢复上次播放 */
let isRestoringLastTrack = false;
/** 冷启动恢复期间用户是否请求了播放 */
let pendingPlayAfterRestore = false;

// 向 MV 会话暴露播放操作代次：leave 在途的用户音频操作以此判定放弃恢复
registerMvOpEpoch(() => trackToken);

/**
 * MV 独占模式退出后的原曲恢复执行器
 *
 * 本地曲走"暂停加载 → seek 回进度 → 按快照续播"；在线曲复用 reloadCurrentTrack
 * 从暂停点重载，加载与 seek 均持有 trackToken，期间任何新操作会自然取消恢复
 */
registerMvAudioGateway({
  restore: async ({ token, positionMs, autoPlay }) => {
    const track = useMediaStore().track;
    // 代次信息由会话持有；会话仍活跃即说明已被新 MV 取代，放弃恢复
    if (!track || isActiveMvSession()) return false;
    void token;
    const myToken = ++trackToken;
    // 恢复受专用操作代次与新会话双重约束：期间任何用户操作或新 MV 进入都会中止
    const shouldContinue = () => myToken === trackToken && !isActiveMvSession();
    if (track.source === "local") {
      if (!track.path) return false;
      invalidateNextTrackPreload();
      lyricLoader.beginLoad();
      const result = await load(track.path, false, track, {
        playbackSource: { provider: "local" },
        shouldContinue,
      });
      if (!shouldContinue() || !result.ok) return false;
      if (positionMs > 0) await seek(positionMs, myToken);
      if (!shouldContinue()) return true;
      if (autoPlay) await play();
      return true;
    }
    // 在线曲显式回快照进度：独占 stop 后引擎时间已归零，不能取当前插值
    return await reloadCurrentTrack(autoPlay, false, positionMs);
  },
});

/** 恢复播放 */
export const play = async (): Promise<void> => {
  if (isActiveMvSession()) noteUserAudioAction();
  const status = useStatusStore();
  if (isRestoringLastTrack) {
    pendingPlayAfterRestore = true;
    return;
  }
  if ((status.state === "stopped" || status.state === "idle") && status.currentTrack) {
    // 队列播完后记忆位置停在曲尾，重播回退到开头，避免加载后立即再次结束
    const memoryPos =
      status.duration > 0 && status.position >= status.duration ? 0 : status.position;
    await loadTrack(status.currentTrack, status.currentPlaybackContext);
    if (useSettingsStore().system.player.rememberLastTrack && memoryPos > 0) {
      await seek(memoryPos);
    }
    return;
  }
  const prev = status.state;
  status.state = "playing";
  playback.setPlaying(true);
  const result = await window.api.player.play();
  if (!result.success) {
    status.state = prev;
    playback.setPlaying(false);
    handleError(result.error ?? "UNKNOWN");
  }
};

/** 切换播放/暂停 */
export const togglePlay = (): void => {
  const status = useStatusStore();
  if (isRestoringLastTrack) {
    pendingPlayAfterRestore = !pendingPlayAfterRestore;
    return;
  }
  if (status.isPlaying) {
    pause();
  } else {
    play();
  }
};

/** 暂停播放 */
export const pause = async (): Promise<void> => {
  if (isActiveMvSession()) noteUserAudioAction();
  const status = useStatusStore();
  const prev = status.state;
  status.state = "paused";
  playback.setPlaying(false);
  const result = await window.api.player.pause();
  if (!result.success) {
    status.state = prev;
    playback.setPlaying(true);
  }
};

/** 作废在途加载和交接，防止迟到响应覆盖用户的新操作。 */
export const invalidatePlaybackOperation = (): number => {
  loadToken++;
  useStatusStore().transitioning = false;
  return ++trackToken;
};

/** 停止播放并重置进度 */
export const stop = async (): Promise<void> => {
  if (isActiveMvSession()) noteUserAudioAction();
  const token = invalidatePlaybackOperation();
  invalidateNextTrackPreload();
  const status = useStatusStore();
  status.trackLoading = false;
  const result = await window.api.player.stop();
  if (token !== trackToken) return;
  if (result.success) {
    status.state = "stopped";
    status.position = 0;
    playback.reset();
  }
};

/**
 * seek 目标位置（毫秒），非 null 表示正在 seek，
 * 后端推送的 position 必须接近此值才会被接受
 */
let seekTarget: number | null = null;

/**
 * 判断后端推送的 position 是否已到达 seek 目标附近
 * @param position - 后端推送的播放位置（毫秒）
 * @returns 是否已到达 seek 目标
 */
export const hasReachedSeekTarget = (position: number): boolean => {
  if (seekTarget === null) return true;
  // 容差：后端推送的位置在 seek 目标 ±1s 内视为已到达
  if (Math.abs(position - seekTarget) < 1000) {
    seekTarget = null;
    playback.setSeeking(false);
    return true;
  }
  return false;
};

/** 当前是否正在 seek */
export const isSeeking = (): boolean => seekTarget !== null;

/**
 * 跳转到指定播放位置
 * @param posMs - 目标位置（毫秒）
 * @param operationToken - 内部恢复操作持有的令牌，省略时视为用户主动跳转
 */
export const seek = async (posMs: number, operationToken?: number): Promise<void> => {
  // 内部恢复持有的 seek 不算用户操作；用户主动 seek 先退出 MV
  if (operationToken === undefined && isActiveMvSession()) noteUserAudioAction();
  const status = useStatusStore();
  // 歌曲加载中 seek 无意义：引擎此刻没有可 seek 的解码线程，
  // 且 seekTarget 残留会让加载完成后的 position 推送被持续丢弃
  if (status.trackLoading) return;
  if (operationToken !== undefined && operationToken !== trackToken) return;
  const token = operationToken ?? invalidatePlaybackOperation();
  // 先冻结插值，再写入位置
  playback.setSeeking(true);
  status.position = posMs;
  playback.setCurrentTime(posMs);

  // 设置 seek 目标，屏蔽旧 position 推送
  seekTarget = posMs;

  const result = await window.api.player.seek(posMs);
  if (token !== trackToken) return;
  if (result.success) {
    status.position = posMs;
    playback.setCurrentTime(posMs);
    flushPersistedPosition();
  }
};

/**
 * 标记一次非渲染层发起的 seek
 * @param posMs - 目标位置（毫秒）
 */
export const markSeek = (posMs: number): void => {
  if (isActiveMvSession()) noteUserAudioAction();
  const status = useStatusStore();
  if (status.trackLoading) return;
  invalidatePlaybackOperation();
  playback.setSeeking(true);
  status.position = posMs;
  playback.setCurrentTime(posMs);
  seekTarget = posMs;
  flushPersistedPosition();
};

/**
 * 获取当前活跃音频输出设备的 ID
 * 若用户锁定了特定设备，返回该设备 ID；若跟随系统默认，返回当前默认设备的 ID
 */
export const getActiveDeviceId = (): string | null => {
  const settings = useSettingsStore();
  if (settings.player.outputDevice) {
    return settings.player.outputDevice;
  }
  const defaultDevice = useStatusStore().outputDevices.find((device) => device.isDefault);
  return defaultDevice?.id ?? null;
};

/**
 * 为当前活跃设备恢复已保存的音量
 * 若开启了独立记忆且该设备有记录，恢复并下发；若为新设备，则将当前音量保存为初始记忆
 */
export const applySavedVolumeForActiveDevice = async (): Promise<void> => {
  const settings = useSettingsStore();
  if (!settings.player.rememberDeviceVolume) return;
  const activeId = getActiveDeviceId();
  if (!activeId) return;

  const savedVolume = getDeviceVolume(activeId);
  const status = useStatusStore();
  if (savedVolume !== null) {
    if (Math.abs(savedVolume - status.volume) > 0.001) {
      await setVolume(savedVolume);
    }
  } else {
    setDeviceVolume(activeId, status.volume);
  }
};

/**
 * 设置音量
 * @param vol - 音量值（0.0 ~ 1.0）
 */
export const setVolume = async (vol: number): Promise<void> => {
  if (isActiveMvSession()) {
    // MV 期间音量作用于视频，不触碰已静音的引擎快照
    useStatusStore().volume = vol;
    applyMvVolume(vol);
    return;
  }
  const result = await window.api.player.setVolume(vol);
  if (result.success) {
    useStatusStore().volume = vol;
    const settings = useSettingsStore();
    if (settings.player.rememberDeviceVolume) {
      const activeId = getActiveDeviceId();
      if (activeId) setDeviceVolume(activeId, vol);
    }
  }
};

/**
 * 设置播放速度
 * @param v - 速度（0.5 ~ 2.0）
 */
export const setSpeed = async (v: number): Promise<void> => {
  const safe = Number.isFinite(v) ? Math.max(0.5, Math.min(2.0, v)) : 1.0;
  const result = await window.api.player.setSpeed(safe);
  if (result.success) {
    useStatusStore().speed = safe;
    // 同步给 playback 时间源，让墙钟插值正确换算到源时间
    playback.setSpeed(safe);
  }
};

/**
 * 设置音调偏移（半音 -12 ~ 12）
 */
export const setPitch = async (n: number): Promise<void> => {
  const safe = Number.isFinite(n) ? Math.max(-12, Math.min(12, Math.round(n))) : 0;
  const result = await window.api.player.setPitch(safe);
  if (result.success) useStatusStore().pitch = safe;
};

/**
 * 设置"音调同步"开关
 * @param on - true = 变速保音调，false = 变速变调
 */
export const setPitchSync = async (on: boolean): Promise<void> => {
  const result = await window.api.player.setPitchSync(on);
  if (result.success) useStatusStore().pitchSync = on;
};

/** 刷新音频输出设备列表 */
export const refreshDevices = async (): Promise<void> => {
  const result = await window.api.player.getOutputDevices();
  if (result.success && result.data) useStatusStore().outputDevices = result.data;
};

/**
 * 切换音频输出设备
 * @param deviceId - 设备 ID，传 null 跟随系统默认
 */
export const switchDevice = async (deviceId: string | null): Promise<void> => {
  const settings = useSettingsStore();
  const pauseBeforeSwitch =
    settings.player.pauseOnDeviceSwitch && useStatusStore().state === "playing";
  const result = await window.api.player.setOutputDevice(deviceId, pauseBeforeSwitch);
  if (result.success) {
    settings.player.outputDevice = deviceId;
    if (settings.player.rememberDeviceVolume) {
      await applySavedVolumeForActiveDevice();
    }
  }
};

/**
 * 设置队列并从指定位置开始播放
 * @param items - 歌曲列表
 * @param startIndex - 起始播放位置，默认 0
 * @param context - 队列中曲目共用的播放来源上下文
 */
export const playFrom = async (
  items: readonly Track[],
  startIndex = 0,
  context?: PlaybackContext,
): Promise<void> => {
  if (items.length === 0) return;
  if (isActiveMvSession()) noteUserAudioAction();
  const status = useStatusStore();
  const media = useMediaStore();
  // 退出特殊模式
  status.heartMode = false;
  status.fmMode = false;
  const idx = Math.max(0, Math.min(startIndex, items.length - 1));
  const isSameTrack = media.track?.id === items[idx]?.id;
  queue.setQueue(items, context);
  status.playIndex = idx;
  // 播放列表顺序保持不动：随机开启时只开新一轮（当前曲记为已播），由 nextTrack 决定随机跳转
  if (status.shuffleMode === "on") {
    shuffle.resetShuffleRound(items[idx]?.id);
  }
  if (isSameTrack) {
    if (!status.isPlaying) play();
  } else {
    await loadTrack(status.currentTrack, status.currentPlaybackContext);
  }
};

/** 标签写入后恢复当前曲：暂停态加载 → seek 回原进度 → 视情况恢复播放 */
const resumeAfterTagWrite = async (
  track: Track,
  resumeMs: number,
  wasPlaying: boolean,
): Promise<void> => {
  if (!track.path) return;
  const myToken = ++trackToken;
  invalidateNextTrackPreload();
  useMediaStore().setTrack(track, null);
  lyricLoader.beginLoad();
  const result = await load(track.path, false, track, {
    playbackSource: { provider: "local" },
    shouldContinue: () => myToken === trackToken,
  });
  if (myToken !== trackToken || !result.ok) return;
  if (resumeMs > 0) await seek(resumeMs, myToken);
  if (myToken !== trackToken) return;
  if (wasPlaying) await play();
  if (isActiveMvSession()) return;
  scheduleNextTrackPreload();
};

/**
 * 写入本地文件标签并同步各处缓存
 * 目标包含当前播放曲时：记录进度 → 停止释放文件句柄 → 写入 → 重载并恢复进度
 * @param edits - 标签编辑请求（按文件路径）
 * @returns 逐项写入结果；IPC 层失败时返回 null
 */
export const saveTrackTags = async (edits: TagEditRequest[]): Promise<TagWriteOutcome[] | null> => {
  if (edits.length === 0) return [];
  const media = useMediaStore();
  const status = useStatusStore();
  const current = media.track;
  const currentPath = current?.source === "local" ? current.path : undefined;
  const touchesCurrent = !!currentPath && edits.some((edit) => edit.path === currentPath);

  let resumeMs = 0;
  let wasPlaying = false;
  if (touchesCurrent) {
    resumeMs = Math.round(playback.getCurrentTime());
    wasPlaying = status.isPlaying;
    // Windows 下引擎持有文件句柄，必须先停止才能写入
    await stop();
  }

  const result = await window.api.library.writeTags(edits);
  if (!result.success || !result.data) {
    if (result.error) handleError(result.error);
    // 写入失败也要恢复被停掉的当前曲
    if (touchesCurrent && current) await resumeAfterTagWrite(current, resumeMs, wasPlaying);
    return null;
  }

  const updated = result.data
    .filter((outcome) => outcome.success && outcome.track)
    .map((outcome) => outcome.track!);
  if (updated.length > 0) {
    useLibraryStore().applyTrackUpdates(updated);
    queue.updateQueueTracks(updated);
  }

  if (touchesCurrent && current) {
    const newTrack = updated.find((track) => track.path === currentPath) ?? current;
    await resumeAfterTagWrite(newTrack, resumeMs, wasPlaying);
  }
  return result.data;
};

/**
 * 进入心动模式：用智能推荐列表替换队列并从头播放
 * @param tracks - 网易云智能推荐曲目
 */
export const playHeartMode = async (tracks: readonly Track[]): Promise<void> => {
  if (isActiveMvSession()) noteUserAudioAction();
  if (tracks.length === 0) return;
  const status = useStatusStore();
  queue.setQueue(tracks);
  status.playIndex = 0;
  status.shuffleMode = "off";
  status.heartMode = true;
  // 心动 / FM 互斥
  status.fmMode = false;
  syncPlayMode();
  await loadTrack(status.currentTrack, status.currentPlaybackContext);
};

/** 退出心动模式，保留当前队列继续播放 */
export const exitHeartMode = (): void => {
  useStatusStore().heartMode = false;
};

/**
 * 启动私人 FM 播放
 * @param options - 可选的 FM 模式与场景选项
 * @returns 是否成功进入并开始播放
 */
export const playPersonalFm = async (options?: PersonalFmOptions): Promise<boolean> => {
  if (isActiveMvSession()) noteUserAudioAction();
  const status = useStatusStore();
  const track = await fm.start(options);
  if (!track) return false;
  status.fmMode = true;
  // 心动 / FM 互斥
  status.heartMode = false;
  await loadTrack(track);
  return true;
};

/**
 * 标记当前私人 FM 曲目为不喜欢并切到下一首
 */
export const dislikeFmTrack = async (): Promise<void> => {
  if (!useStatusStore().fmMode) return;
  const playedSec = Math.max(0, Math.round(playback.getCurrentTime() / 1000));
  const next = await fm.dislikeCurrent(playedSec);
  if (next) await loadTrack(next);
};

/**
 * 播放下一首
 * @param autoPlay - 是否自动播放
 */
export const nextTrack = async (autoPlay = true): Promise<void> => {
  if (isActiveMvSession()) noteUserAudioAction();
  const status = useStatusStore();
  // 私人 FM
  if (status.fmMode) {
    const next = await fm.next();
    if (next) await loadTrack(next, undefined, autoPlay);
    return;
  }
  if (queue.queueLength.value === 0) return;
  const settings = useSettingsStore();
  if (status.shuffleMode === "on") {
    // 随机：队列顺序不动，只随机决定下一首（一轮内不重复，播完自动开新一轮）
    const next = shuffle.consumeShuffleNext(queue.queue.value, status.currentTrack?.id, {
      skipKeywordsSongs: settings.preset.skipKeywordsSongs,
      skipTrackKeywords: settings.preset.skipTrackKeywords,
    });
    if (!next) return;
    shuffle.pushShuffleHistory(status.playIndex);
    status.playIndex = next.index;
  } else if (status.playIndex >= queue.queueLength.value - 1) {
    // 到末尾了，回绕
    status.playIndex = 0;
  } else {
    status.playIndex++;
  }
  await loadTrack(status.currentTrack, status.currentPlaybackContext, autoPlay);
};

/** 当前曲目是否已提交原生交叉过渡 */
export const isSmartTransitionActive = (): boolean => transitionInFlight;

/**
 * 以可靠对拍计划或现有交叉过渡交接备用槽位
 * @param positionMs - 当前曲目的展示位置
 * @param preparedId - 后台通知对应的槽位，用于拒绝迟到通知
 * @param endPositionMs - 后台确认的当前曲目有效终点
 */
export const trySmartTransition = async (
  positionMs: number,
  preparedId?: string,
  endPositionMs?: number,
): Promise<void> => {
  const settings = useSettingsStore();
  const status = useStatusStore();
  if (
    transitionInFlight ||
    isActiveMvSession() ||
    settings.player.transitionMode === "none" ||
    !status.isPlaying ||
    status.trackLoading ||
    status.fmMode ||
    status.repeatMode === "one" ||
    status.abLoop.enable ||
    autoClose.shouldStopAfterCurrentTrack()
  ) {
    return;
  }
  const remainingMs = (endPositionMs ?? status.duration) - positionMs;
  const remainingWallMs = remainingMs / Math.max(status.speed, 0.1);
  if (
    !Number.isFinite(remainingWallMs) ||
    remainingWallMs >
      (settings.player.transitionMode === "automix"
        ? AUTOMIX_LOOKAHEAD_MS
        : TRANSITION_LOOKAHEAD_MS[settings.player.transitionPreference]) ||
    remainingWallMs < 1000
  )
    return;
  const candidate = getNextTrackCandidate({
    playIndex: status.playIndex,
    queue: queue.queue.value,
    fmMode: status.fmMode,
    skipKeywordsSongs: settings.preset.skipKeywordsSongs,
    skipTrackKeywords: settings.preset.skipTrackKeywords,
    shuffleMode: status.shuffleMode,
    shuffleNextIndex: shuffle.peekShuffleNext(
      queue.queue.value,
      status.currentTrack?.id,
      settings.preset,
    )?.index,
  });
  if (!candidate) return;
  const slot = peekPreparedTrack(candidate.track);
  const autoMix = settings.player.transitionMode === "automix" && slot?.autoMixStartMs != null;
  // 不适合 AutoMix 的曲目对按设置改用交叉过渡，关闭时交给曲尾正常切歌
  if (
    (!autoMix &&
      settings.player.transitionMode === "automix" &&
      !settings.player.automixCrossfadeFallback) ||
    (autoMix && (Math.abs(status.speed - 1) >= 0.0001 || status.pitch !== 0)) ||
    (!autoMix && remainingWallMs > TRANSITION_LOOKAHEAD_MS[settings.player.transitionPreference])
  )
    return;
  const prepared = beginPreparedTransition(candidate.track, preparedId, positionMs);
  if (!prepared?.preparedId || !prepared.source) return;
  const shouldLog = lastLoggedTransitionId !== prepared.preparedId;
  if (shouldLog) lastLoggedTransitionId = prepared.preparedId;
  const oldIndex = status.playIndex;
  const oldTrackId = status.currentTrack?.id;
  const token = trackToken;
  transitionInFlight = true;
  let completed = false;
  try {
    const result = await window.api.player.transitionPrepared(
      prepared.preparedId,
      prepared.source.source,
      remainingMs / Math.max(status.speed, 0.1),
      settings.player.transitionPreference,
      {
        meta: candidate.track,
        context: status.currentPlaybackContext,
        playbackSource: prepared.source.playbackSource,
        localTrack: prepared.source.localTrack,
        qualityProvenance: prepared.source.qualityProvenance,
        qualitySelection: prepared.source.qualitySelection,
        autoPlay: true,
      },
      ...(autoMix ? ["automix" as const] : []),
    );
    if (token !== trackToken) return;
    if (!result.success || !result.data) {
      if (shouldLog) {
        console.warn(
          "[player:transition] 未能完成交叉过渡，等待正常切歌",
          result.error ?? "备用槽位未命中或播放器状态已变化",
        );
      }
      if (result.error) await nextTrack();
      return;
    }
    if (
      status.playIndex !== oldIndex ||
      status.currentTrack?.id !== oldTrackId ||
      queue.queue.value[candidate.index]?.id !== candidate.track.id
    ) {
      console.warn("[player:transition] 队列或预载槽位已变化，重新加载下一曲");
      await nextTrack();
      return;
    }
    if (status.shuffleMode === "on") {
      shuffle.pushShuffleHistory(oldIndex);
      shuffle.markShufflePlayed(candidate.track.id);
    }
    onTrackEnded(false);
    const stopAfterTrack = autoClose.onTrackEnded();
    status.playIndex = candidate.index;
    await loadTrack(candidate.track, status.currentPlaybackContext, true, result, prepared.source);
    completed = true;
    if (stopAfterTrack) await pause();
  } finally {
    transitionInFlight = false;
    if (completed || token !== trackToken) finishPreparedTransition(prepared.preparedId);
    else finishPreparedTransition(prepared.preparedId, prepared);
  }
};

/**
 * 跳到队列指定位置并播放
 * 同一首则不重新加载，仅在暂停时恢复播放
 * @param index - 队列位置
 */
export const playAtIndex = async (index: number): Promise<void> => {
  if (isActiveMvSession()) noteUserAudioAction();
  const status = useStatusStore();
  if (index < 0 || index >= queue.queueLength.value) return;
  if (index === status.playIndex) {
    if (!status.isPlaying && useMediaStore().track) play();
    return;
  }
  // 退出 FM
  status.fmMode = false;
  if (status.shuffleMode === "on") {
    shuffle.pushShuffleHistory(status.playIndex);
    shuffle.markShufflePlayed(status.currentTrack?.id);
  }
  status.playIndex = index;
  shuffle.markShufflePlayed(status.currentTrack?.id);
  shuffle.invalidateShuffleIfUpcoming(status.currentTrack?.id);
  await loadTrack(status.currentTrack, status.currentPlaybackContext);
};

/** 播放上一首，首位时回绕到末尾 */
export const prevTrack = async (): Promise<void> => {
  if (isActiveMvSession()) noteUserAudioAction();
  const status = useStatusStore();
  if (status.fmMode) return;
  if (queue.queueLength.value === 0) return;
  if (status.shuffleMode === "on") {
    // 随机：沿前进历史回退；没有历史（刚开随机）则回绕到末尾
    const prev = shuffle.popShuffleHistory(queue.queueLength.value);
    status.playIndex = prev ?? queue.queueLength.value - 1;
    await loadTrack(status.currentTrack, status.currentPlaybackContext);
    return;
  }
  status.playIndex = status.playIndex > 0 ? status.playIndex - 1 : queue.queueLength.value - 1;
  await loadTrack(status.currentTrack, status.currentPlaybackContext);
};

/** 队列播放结束，通知主进程停止并更新状态 */
const onQueueEnded = async (): Promise<void> => {
  const token = invalidatePlaybackOperation();
  invalidateNextTrackPreload();
  const status = useStatusStore();
  status.trackLoading = false;
  playback.setPlaying(false);
  playback.reset();
  // 通知主进程停止音频引擎
  await window.api.player.stop();
  if (token !== trackToken) return;
  status.state = "stopped";
  status.position = status.duration;
};

/**
 * 同步播放模式到主进程，特殊模式下回推实际生效的模式
 * 私人 FM 持续播放且不随机，心动模式不随机
 */
const syncPlayMode = (): void => {
  const status = useStatusStore();
  const shuffleLocked = status.heartMode || status.fmMode;
  window.api.player.syncPlayMode(
    status.fmMode ? "list" : status.repeatMode,
    shuffleLocked ? "off" : status.shuffleMode,
  );
};

/**
 * 设置循环模式
 * @param mode - list（列表循环）、one（单曲循环）
 */
export const setRepeatMode = (mode: RepeatMode): void => {
  const status = useStatusStore();
  // 私人 FM 无循环，忽略切换并回推真实模式纠正系统媒体控件
  if (status.fmMode) {
    syncPlayMode();
    return;
  }
  const changed = status.repeatMode !== mode;
  status.repeatMode = mode;
  // 无变化时也回推：系统媒体控件可能请求了应用不支持的模式，需要把真实模式纠正回去
  syncPlayMode();
  if (changed) toast.info(i18n.global.t(`player.repeatMode.${mode}`), { icon: false });
};

/** 循环切换循环模式：list → one → list */
export const cycleRepeatMode = (): void => {
  const status = useStatusStore();
  const cycle: RepeatMode[] = ["list", "one"];
  const nextIndex = (cycle.indexOf(status.repeatMode) + 1) % cycle.length;
  setRepeatMode(cycle[nextIndex]);
};

/** 切换随机模式 */
export const toggleShuffleMode = (): void => {
  const status = useStatusStore();
  setShuffleMode(status.shuffleMode === "on" ? "off" : "on");
};

/**
 * 设置随机模式，开启时洗牌队列，关闭时恢复原始顺序
 * @param mode - off（顺序）、on（随机）
 */
export const setShuffleMode = (mode: ShuffleMode): void => {
  const status = useStatusStore();
  // 心动 / 私人 FM 禁止随机、模式无变化时不必洗牌，但都要回推真实模式纠正系统媒体控件
  if (status.heartMode || status.fmMode || status.shuffleMode === mode) {
    syncPlayMode();
    return;
  }
  status.shuffleMode = mode;
  if (mode === "on") {
    // 队列顺序保持不动：只开新一轮随机（当前曲记为已播），播放位置无需移动
    shuffle.resetShuffleRound(status.currentTrack?.id);
  } else {
    // 关闭随机：队列本来就是原始顺序，位置依旧正确，清掉随机历史即可
    shuffle.clearShuffleHistory();
  }
  syncPlayMode();
  toast.info(i18n.global.t(`player.shuffleMode.${mode}`), { icon: false });
};

/**
 * 从队列移除指定位置的歌曲，自动调整 playIndex
 * @param index - 要移除的队列位置
 */
export const removeFromQueue = async (index: number): Promise<void> => {
  const status = useStatusStore();
  if (index < 0 || index >= queue.queueLength.value) return;
  const isCurrentPlaying = index === status.playIndex;
  queue.removeFromQueue(index);
  shuffle.clearShuffleHistory();
  if (index < status.playIndex) {
    // 移除的在当前歌之前，索引前移
    status.playIndex--;
  } else if (isCurrentPlaying) {
    // 移除的就是当前歌
    if (queue.queueLength.value === 0) {
      status.playIndex = -1;
      await onQueueEnded();
      return;
    }
    // 索引越界则回到首位
    if (status.playIndex >= queue.queueLength.value) status.playIndex = 0;
    await loadTrack(status.currentTrack, status.currentPlaybackContext);
  }
};

/**
 * 文件删除后同步队列：移除被删曲目，当前播放曲被删则切下一首（队列空则停止）
 * @param ids - 被删除的 Track id 列表
 */
export const purgeDeletedTracks = async (ids: readonly string[]): Promise<void> => {
  const currentId = useMediaStore().track?.id;
  // 先移除非当前曲：若先删当前曲，自动切到的下一首可能也在删除列表里，造成连环重载
  for (const id of ids) {
    if (id === currentId) continue;
    const index = queue.findTrackIndex(id);
    if (index !== -1) await removeFromQueue(index);
  }
  if (currentId && ids.includes(currentId)) {
    const index = queue.findTrackIndex(currentId);
    if (index !== -1) await removeFromQueue(index);
  }
};

/**
 * 插入歌曲到队列指定位置，自动调整 playIndex
 * 队列中已有同 ID 歌曲时移动到目标位置
 * @param item - 要插入的歌曲
 * @param afterIndex - 插入到此索引之后，默认为当前播放位置之后
 * @param context - 播放来源上下文
 * @returns 歌曲在队列中的实际索引
 */
export const insertToQueue = (
  item: Track,
  afterIndex?: number,
  context?: PlaybackContext,
): number => {
  const status = useStatusStore();
  const len = queue.queue.value.length;
  const raw = afterIndex ?? status.playIndex + 1;
  const existingIdx = queue.findTrackIndex(item.id);
  if (existingIdx !== -1) {
    queue.updateQueueItem(existingIdx, item, context);
    // 移动：目标需 clamp 到 length-1
    const safeAt = Math.max(0, Math.min(raw, len - 1));
    if (existingIdx === safeAt) return existingIdx;
    moveInQueue(existingIdx, safeAt);
    return safeAt;
  }
  // 插入：可以追加到末尾，clamp 到 length
  const safeAt = Math.max(0, Math.min(raw, len));
  queue.insertToQueue(item, safeAt, context);
  if (safeAt <= status.playIndex) status.playIndex++;
  shuffle.clearShuffleHistory();
  return safeAt;
};

/**
 * 批量插入曲目，一次性切片落盘，避免逐首插入的卡顿
 * 跳过队列中已存在的（含当前播放曲目）与传入列表内部的重复
 * @param items - 要插入的曲目
 * @param position - 插入到当前曲目之后或队列末尾
 * @param context - 播放来源上下文
 * @returns 实际插入的数量
 */
export const insertManyToQueue = (
  items: readonly Track[],
  position: "next" | "end" = "next",
  context?: PlaybackContext,
): number => {
  if (items.length === 0) return 0;
  const status = useStatusStore();
  const seen = new Set(queue.queue.value.map((track) => track.id));
  const fresh: Track[] = [];
  for (const item of items) {
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    fresh.push(item);
  }
  if (fresh.length === 0) return 0;
  const insertAt = position === "end" ? queue.queue.value.length : status.playIndex + 1;
  queue.insertManyToQueue(fresh, insertAt, context);
  return fresh.length;
};

/**
 * 插入歌曲到当前位置之后并立即播放
 * 如果是当前正在播放的歌曲则继续播放，不重新加载
 */
export const playNow = async (item: Track, context?: PlaybackContext): Promise<void> => {
  if (isActiveMvSession()) noteUserAudioAction();
  const status = useStatusStore();
  const media = useMediaStore();
  // 同一首歌且已成功加载
  if (media.track?.id === item.id && status.currentSource) {
    if (!status.isPlaying) play();
    return;
  }
  // 退出 FM
  status.fmMode = false;
  status.playIndex = insertToQueue(item, undefined, context);
  await loadTrack(item, context);
};

/**
 * 将本地音频文件路径转为轻量 Track 对象
 * @param filePath - 本地音频绝对路径
 */
export const createLocalTrack = (filePath: string): Track => {
  const fileName = filePath.split(/[/\\]/).pop() || filePath;
  const title = fileName.replace(/\.[^/.]+$/, "");
  return {
    id: `local:${filePath}`,
    title,
    artists: [],
    source: "local",
    path: filePath,
    duration: 0,
  };
};

/**
 * 直接播放一个本地音频文件
 * @param filePath - 本地音频绝对路径
 */
export const playFile = async (filePath: string): Promise<void> => {
  if (isActiveMvSession()) noteUserAudioAction();
  const item = createLocalTrack(filePath);
  await playNow(item, {
    originId: "local-file",
    originType: "track",
    originName: "本地文件",
  });
};

/**
 * 批量播放多个本地音频文件
 * @param filePaths - 本地音频绝对路径列表
 */
export const playFiles = async (filePaths: string[]): Promise<void> => {
  if (isActiveMvSession()) noteUserAudioAction();
  if (filePaths.length === 0) return;
  const tracks = filePaths.map(createLocalTrack);
  await playFrom(tracks, 0, {
    originId: "local-files",
    originType: "track",
    originName: "本地文件",
  });
};

/**
 * 移动队列中的歌曲位置，自动调整 playIndex
 * @param fromIndex - 原位置
 * @param toIndex - 目标位置
 */
export const moveInQueue = (fromIndex: number, toIndex: number): void => {
  const status = useStatusStore();
  queue.moveInQueue(fromIndex, toIndex);
  shuffle.clearShuffleHistory();
  // 根据移动方向调整 playIndex
  if (status.playIndex === fromIndex) {
    status.playIndex = toIndex;
  } else if (fromIndex < status.playIndex && toIndex >= status.playIndex) {
    status.playIndex--;
  } else if (fromIndex > status.playIndex && toIndex <= status.playIndex) {
    status.playIndex++;
  }
};

let unsubscribe: (() => void) | null = null;
let stopPlayModeSync: (() => void) | null = null;
let initialized = false;

/** 初始化播放器 */
export const initPlayer = async (): Promise<void> => {
  if (initialized) return;
  initialized = true;
  console.log("[player] init");
  // 先从主进程同步后端配置，确保 system 设置可用
  const settings = useSettingsStore();
  await settings.syncSystem();
  // 流媒体 store 必须在恢复队列前就绪，否则队列里的 streaming track 拿不到 cfg
  await useStreamingStore().init();
  await queue.restoreQueue();
  const status = useStatusStore();
  // 独立来源曲目恢复前等待所属插件，其余插件继续在后台启动。
  await usePluginsStore().load(
    status.currentTrack?.source === "plugin" ? status.currentTrack.plugin?.pluginId : undefined,
  );
  // 兼容移除“不循环”前持久化的旧状态
  if ((status.repeatMode as string) === "off") status.repeatMode = "list";
  // 恢复上次的音量和播放模式到主进程
  await window.api.player.setVolume(status.volume);
  syncPlayMode();
  // 应用渐入渐出配置
  const { fadeEnabled, fadeDuration, loudnessNormalization, equalizer } = settings.system.player;
  await window.api.player.setFadeDuration(fadeEnabled ? fadeDuration : 0);
  // 应用音量均衡配置
  await window.api.player.setNormalizationEnabled(loudnessNormalization ?? false);
  // 应用均衡器配置
  if (equalizer) {
    await window.api.player.setEqualizerBands([...equalizer.bands]);
    await window.api.player.setPreampGain(equalizer.preamp);
    await window.api.player.setEqualizerEnabled(equalizer.enabled);
  }
  // 刷新设备列表并恢复上次选择的输出设备
  await refreshDevices();
  await window.api.player.setPauseOnDeviceSwitch(settings.player.pauseOnDeviceSwitch);
  if (settings.player.outputDevice) {
    // 1.0.0 及更早版本存的是显示名，就地换成稳定 ID；设备当前不在线时保留原值等下次启动
    const legacy = useStatusStore().outputDevices.find(
      (device) => device.name === settings.player.outputDevice,
    );
    if (legacy) settings.player.outputDevice = legacy.id;
    await window.api.player.setOutputDevice(settings.player.outputDevice);
  }
  // 若启用独立设备音量记忆，恢复当前活跃设备的记忆音量
  if (settings.player.rememberDeviceVolume) {
    await applySavedVolumeForActiveDevice();
  }
  // 先订阅事件，确保 load 触发播放后 position 事件能被接收
  if (unsubscribe) unsubscribe();
  unsubscribe = window.api.player.onEvent(handleEvent);
  // 安装播放统计累加器
  installPlayStats();
  // 订阅主进程下发的歌词偏移变化
  const media = useMediaStore();
  // 当前歌曲喜欢状态变化时同步到托盘菜单
  const fav = useFavorite();
  watch(
    () => fav.isLiked(media.track),
    (liked) => window.api.player.syncLikeState(liked),
    { immediate: true },
  );
  // 进入或退出心动 / 私人 FM 时生效的随机、循环模式随之变化
  stopPlayModeSync = watch([() => status.heartMode, () => status.fmMode], () => syncPlayMode());
  window.api.nowPlaying.onLyricOffsetChange(({ offsetMs }) => {
    status.lyricOffsetMs = offsetMs;
    media.updateLyricIndex(playback.getCurrentTime() + offsetMs);
  });
  // 获取歌曲偏移
  try {
    const snap = await window.api.nowPlaying.requestSnapshot();
    status.lyricOffsetMs = snap.lyricOffsetMs;
  } catch (error) {
    console.error("[player] requestSnapshot failed", error);
  }
  // 下一首预载的监听器
  installNextTrackPreloadWatchers();
  if (isActiveMvSession()) return;
  scheduleNextTrackPreload();
};

/** 恢复上次播放状态 */
export const restoreLastTrack = async (): Promise<void> => {
  const status = useStatusStore();
  const settings = useSettingsStore();
  const media = useMediaStore();
  const lastTrack = status.currentTrack;
  if (!lastTrack) {
    status.state = "idle";
    return;
  }
  const myToken = ++trackToken;
  isRestoringLastTrack = true;
  pendingPlayAfterRestore = false;
  const lastPosition = status.position;
  media.setTrack(lastTrack, null);
  media.setPlaybackContext(status.currentPlaybackContext);
  lyricLoader.beginLoad();
  try {
    const loaded = await loadTrackSourceWithFallback(
      lastTrack,
      status.currentPlaybackContext,
      settings.system.player.autoPlay,
      () => myToken === trackToken,
    );
    if (myToken !== trackToken || loaded.status === "cancelled") return;
    if (loaded.status === "loaded" && loaded.result.ok) {
      if (settings.system.player.rememberLastTrack && lastPosition > 0) {
        await seek(lastPosition, myToken);
        if (myToken !== trackToken) return;
      }
      if (loaded.qualityShortfall) {
        // 未达请求档位的可播恢复：如实提示，不按请求档位写入缓存
        warnQualityShortfall(lastTrack, loaded.qualityShortfall);
      } else if (loaded.resolved.cacheRequest) {
        cacheScheduler.schedule(lastTrack.id, loaded.resolved.cacheRequest);
      }
      if (pendingPlayAfterRestore) {
        pendingPlayAfterRestore = false;
        await play();
      }
    } else {
      status.state = "idle";
      // 恢复失败时保留记忆位置，防止被 resetForLoad 置 0 抹去
      if (lastPosition > 0) {
        status.position = lastPosition;
        playback.setCurrentTime(lastPosition);
      }
    }
  } finally {
    isRestoringLastTrack = false;
    pendingPlayAfterRestore = false;
  }
};

/** 清理事件订阅 */
export const disposePlayer = (): void => {
  disposeMvPlaybackSession();
  disposeNextTrackPreload();
  stopPlayModeSync?.();
  stopPlayModeSync = null;
  if (unsubscribe) {
    unsubscribe();
    unsubscribe = null;
  }
};
