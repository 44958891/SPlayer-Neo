/**
 * 下一首歌曲预载服务
 */

import type { Track } from "@shared/types/player";
import type { ResolvedTrackSource } from "@/services/audioSource";
import { resolveTrackSource } from "@/services/audioSource";
import { getPlaybackQualityPreference } from "@shared/utils/playbackQualityPreferences";
import { createPlaybackSourceInfo } from "@shared/utils/playbackSource";
import { validateQualityProvenance } from "@shared/utils/qualityProvenance";
import { getNextTrackCandidate } from "@/core/player/candidate";
import { peekShuffleNext } from "@/core/player/shuffle";
import { invalidatePreloadedLyric, preloadLyricForTrack } from "@/services/lyric/preload";
import { isAutoMixReady, connectAutoMixComponents } from "@/services/automix";
import { AUTOMIX_ARM_LEAD_MS } from "@shared/constants/playback";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import { useStreamingStore } from "@/stores/streaming";
import { usePluginsStore } from "@/stores/plugins";
import { useLibraryStore } from "@/stores/library";
import { useMediaStore } from "@/stores/media";
import * as queue from "@/stores/queue";

/** 预载结果 */
export interface NextTrackPreloadResult {
  trackId: string;
  /** 已就绪的原生槽位标识，缺省表示仅解析或缓存了音源 */
  preparedId?: string;
  /** 仅在 AutoMix 就绪时存在，使用当前曲的展示时间轴 */
  autoMixStartMs?: number;
  source: ResolvedTrackSource | null;
  contextKey: string;
}

let currentToken = 0;
let nativePreloadId: string | null = null;
let preloadAbort: AbortController | null = null;
let cachedResult: NextTrackPreloadResult | null = null;
let currentContextKey: string | null = null;
let pendingCover: HTMLImageElement | null = null;
let transitionPreparedId: string | null = null;
let stopContextWatch: (() => void) | null = null;
let stopAutoMixComponents: (() => void) | null = null;
/** 最近一次参与指纹的本地库 tracks 引用（库整体浅替换时变化） */
let lastLibraryTracks: Track[] | null = null;
/** 本地库代次：tracks 引用变化时递增，用于指纹失效本地同曲匹配类预载 */
let libraryRevision = 0;

/**
 * 拼装上下文指纹，用于去重与作废
 * @param track - 下一曲候选及其本地文件或 CUE 信息
 * @returns 包含音源、音质和解析环境的上下文指纹
 */
const buildContextKey = (track: Track): string => {
  const settings = useSettingsStore();
  const streaming = useStreamingStore();
  const plugins = usePluginsStore();
  const status = useStatusStore();

  // 本地库代次：只比较 tracks 引用（库为整体浅替换），变化即递增；不序列化整个大库
  const libraryTracks = useLibraryStore().tracks;
  if (libraryTracks !== lastLibraryTracks) {
    lastLibraryTracks = libraryTracks;
    libraryRevision++;
  }
  // 候选来源自己的独立平台偏好；无关平台变更不改变指纹，已有预载可复用
  const preference = getPlaybackQualityPreference(settings.player, track.source);

  const parts = [
    track.id,
    track.source,
    track.serverId ?? "",
    track.originalId ?? "",
    track.path ?? "",
    track.cueAudioPath ?? "",
    track.cueStartMs ?? "",
    track.cueEndMs ?? "",
    preference.level,
    preference.selection ?? "",
    libraryRevision,
    settings.player.transitionMode,
    settings.player.transitionPreference,
    ...(settings.player.transitionMode === "automix"
      ? [isAutoMixReady(), status.speed, status.pitch, status.currentTrack?.id]
      : []),
    settings.player.allowTrialPlay,
    streaming.activeServerId ?? "",
    plugins.list
      .map((plugin) =>
        JSON.stringify([
          plugin.manifest.id,
          plugin.enabled,
          plugin.status.state,
          plugin.status.state === "ready" ? plugin.status.sources : null,
        ]),
      )
      .join(";"),
  ];

  return parts.join("::");
};

/**
 * 提前解码封面图片，仅利用 Chromium 渲染引擎缓存
 * @param url - 要预载的封面地址
 */
const preloadCover = async (url: string): Promise<void> => {
  if (!url) return;
  if (pendingCover) pendingCover.src = "";
  const image = new Image();
  pendingCover = image;
  try {
    image.decoding = "async";
    image.src = url;
    await image.decode();
  } catch {
    // ignore
  } finally {
    if (pendingCover === image) pendingCover = null;
  }
};

/**
 * 作废当前的预载缓存
 */
export const invalidateNextTrackPreload = (): void => {
  currentToken++;
  preloadAbort?.abort();
  preloadAbort = null;
  if (nativePreloadId) void window.api.player.cancelPrepared(nativePreloadId).catch(console.warn);
  nativePreloadId = null;
  cachedResult = null;
  currentContextKey = null;
  if (pendingCover) {
    pendingCover.src = "";
    pendingCover = null;
  }
  invalidatePreloadedLyric();
};

/**
 * 消费预载结果
 * @param track - 正在切入播放的目标歌曲
 * @returns 匹配的预载结果，未命中或已作废则返回 null
 */
export const consumePreloadedTrack = (track: Track): NextTrackPreloadResult | null => {
  if (!useSettingsStore().player.preloadNextTrack) {
    invalidateNextTrackPreload();
    return null;
  }
  const currentKey = buildContextKey(track);
  if (!cachedResult) {
    invalidateNextTrackPreload();
    return null;
  }
  if (cachedResult.trackId !== track.id) {
    invalidateNextTrackPreload();
    return null;
  }
  if (cachedResult.contextKey !== currentKey) {
    // 上下文已改变（如切换了音质），当前缓存作废
    invalidateNextTrackPreload();
    return null;
  }
  const result = cachedResult;
  nativePreloadId = null;
  preloadAbort = null;
  currentToken++;
  cachedResult = null;
  currentContextKey = null;
  return result;
};

/**
 * 查询与候选曲目匹配的原生备用槽位，不改变其所有权
 * @param track - 即将交接的目标曲目
 * @returns 仍有效且原生 PCM 已就绪的预载结果
 */
export const peekPreparedTrack = (track: Track): NextTrackPreloadResult | null => {
  if (!useSettingsStore().player.preloadNextTrack) return null;
  if (cachedResult?.trackId !== track.id || !cachedResult.preparedId) return null;
  return cachedResult.contextKey === buildContextKey(track) ? cachedResult : null;
};

/**
 * 将可交接槽位交给在途过渡，无对拍计划时由调用方安排交叉过渡
 * @param track - 本次交接的目标曲目
 * @param expectedId - 后台通知对应的槽位标识
 * @param positionMs - 当前曲展示时间，用于只在入场前提交变速
 * @returns 已接管的预载结果，迟到通知或槽位失效时返回 null
 */
export const beginPreparedTransition = (
  track: Track,
  expectedId?: string,
  positionMs?: number,
): NextTrackPreloadResult | null => {
  if (transitionPreparedId) return null;
  const prepared = peekPreparedTrack(track);
  if (!prepared?.source || (expectedId && prepared.preparedId !== expectedId)) return null;
  if (
    positionMs != null &&
    prepared.autoMixStartMs != null &&
    positionMs < prepared.autoMixStartMs - AUTOMIX_ARM_LEAD_MS
  )
    return null;
  const result = consumePreloadedTrack(track);
  if (!result?.preparedId) return null;
  transitionPreparedId = result.preparedId;
  return result;
};

/**
 * 释放交接所有权，再按最新设置调度下一曲
 * @param id - 本次交接持有的槽位标识
 * @param rejected - 交接失败时保留的音源缓存，同一上下文不再重建 PCM 重试
 */
export const finishPreparedTransition = (id: string, rejected?: NextTrackPreloadResult): void => {
  if (transitionPreparedId !== id) return;
  transitionPreparedId = null;
  if (rejected) {
    cachedResult = { ...rejected, preparedId: undefined, autoMixStartMs: undefined };
    currentContextKey = rejected.contextKey;
  }
  void window.api.player.cancelPrepared(id).catch(console.warn);
  scheduleNextTrackPreload();
};

/**
 * 调度下一首预载任务
 */
export const scheduleNextTrackPreload = (): void => {
  if (transitionPreparedId) return;
  const settings = useSettingsStore();
  if (!settings.player.preloadNextTrack) {
    invalidateNextTrackPreload();
    return;
  }

  const status = useStatusStore();
  if (status.state === "stopped" || status.state === "idle") {
    invalidateNextTrackPreload();
    return;
  }
  if (status.trackLoading || status.state === "loading") return;
  const currentTrack = status.currentTrack;
  if (!currentTrack || useMediaStore().track?.id !== currentTrack.id) {
    invalidateNextTrackPreload();
    return;
  }
  const candidateResult = getNextTrackCandidate({
    playIndex: status.playIndex,
    queue: queue.queue.value,
    fmMode: status.fmMode,
    skipKeywordsSongs: settings.preset.skipKeywordsSongs,
    skipTrackKeywords: settings.preset.skipTrackKeywords,
    shuffleMode: status.shuffleMode,
    shuffleNextIndex: peekShuffleNext(queue.queue.value, status.currentTrack?.id, settings.preset)
      ?.index,
  });

  if (!candidateResult) {
    invalidateNextTrackPreload();
    return;
  }

  const candidateTrack = candidateResult.track;
  // 缓存不可用时的在线候选降级为仅本地匹配：命中本地同曲仍预载，未命中不发起任何在线/插件请求
  const localOnly =
    candidateTrack.source !== "local" &&
    (!settings.system.cache.songCache.enabled || !settings.system.cache.songCache.cacheStreaming);
  const contextKey = buildContextKey(candidateTrack);
  // 上下文指纹一致且已有缓存，避免重复触发
  if (cachedResult && cachedResult.contextKey === contextKey) {
    preloadLyricForTrack(candidateTrack);
    return;
  }

  // 避免在异步生成过程中重复调度同一 contextKey
  if (currentContextKey === contextKey && !cachedResult) {
    preloadLyricForTrack(candidateTrack);
    return;
  }

  invalidateNextTrackPreload();
  preloadLyricForTrack(candidateTrack);
  const token = ++currentToken;
  const id = crypto.randomUUID();
  const abort = new AbortController();
  preloadAbort = abort;
  nativePreloadId = id;
  currentContextKey = contextKey;
  cachedResult = null;

  void (async () => {
    try {
      if (candidateTrack.cover) {
        void preloadCover(candidateTrack.cover);
      }
      // 候选来源自己的独立音质偏好；本地等非平台来源按缺省 HQ 且不带具体选择，不会被排除
      const preference = getPlaybackQualityPreference(settings.player, candidateTrack.source);
      // 音源预拉取；带上与播放一致的具体音质选择，预载结果才不会与实际请求档位错位
      // onlyLocalMatch：缓存不可用时的在线候选仅做本地同曲匹配，未命中由 audioSource 直接返回 null
      let source = await resolveTrackSource(candidateTrack, {
        silent: true,
        qualitySelection: preference.selection,
        onlyLocalMatch: localOnly,
        // 库查找等待期间预载可能已失效，交给音源解析在挂起点自行退出
        shouldContinue: () => token === currentToken,
      });
      if (token !== currentToken) return;
      if (!source) {
        invalidateNextTrackPreload();
        return;
      }
      // 具体音质选择生效时缓存写入推迟到播放校验通过之后：预载只预解析地址，不落完整缓存文件
      const deferCacheWrite = Boolean(preference.selection);
      if (source.cacheRequest && !deferCacheWrite) {
        const cachedPath = await source.cacheRequest(id, abort.signal);
        if (token !== currentToken) return;
        if (cachedPath) {
          // fetch 可能命中旧文件，必须按同一缓存键回读并核对实际返回路径
          const file = source.cacheKey
            ? await window.api.cache.song.lookupInfo(source.cacheKey).catch(() => null)
            : null;
          if (token !== currentToken) return;
          const provenance =
            file?.path === cachedPath
              ? validateQualityProvenance(file.qualityProvenance)
              : undefined;
          const pluginId = provenance?.provider === "plugin" ? provenance.pluginId : undefined;
          const manifest = pluginId
            ? usePluginsStore().list.find((plugin) => plugin.manifest.id === pluginId)?.manifest
            : undefined;
          source = {
            ...source,
            source: cachedPath,
            fromCache: true,
            provider: "cache",
            pluginId,
            level: provenance?.evidence === "request" ? undefined : provenance?.level,
            qualityProvenance: provenance,
            playbackSource: createPlaybackSourceInfo("cache", provenance, pluginId, manifest),
            cacheRequest: undefined,
          };
        }
      }
      let preparedId: string | undefined;
      let autoMixStartMs: number | undefined;
      if (source.provider === "local" || source.provider === "download" || source.fromCache) {
        const result = await window.api.player.prepareNext(
          id,
          source.source,
          // 命中本地同曲时按解析结果携带的本地 CUE 范围准备，未命中回退候选自身起点
          source.localTrack?.cueStartMs ?? candidateTrack.cueStartMs,
          settings.player.transitionMode !== "none"
            ? settings.player.transitionPreference
            : undefined,
          settings.player.transitionMode === "automix"
            ? { mode: "automix", endMs: source.localTrack?.cueEndMs ?? candidateTrack.cueEndMs }
            : undefined,
        );
        if (token !== currentToken) return;
        if (result.ready) preparedId = id;
        autoMixStartMs = result.autoMixStartMs;
      }
      if (!preparedId) {
        await window.api.player.cancelPrepared(id);
        if (token !== currentToken) return;
        nativePreloadId = null;
      }
      cachedResult = {
        trackId: candidateTrack.id,
        source,
        contextKey,
        preparedId,
        autoMixStartMs,
      };
    } catch (err) {
      if (token !== currentToken) return;
      console.warn("[player:preload] 下一曲预载失败", {
        trackId: candidateTrack.id,
        title: candidateTrack.title,
        error: err,
      });
      invalidateNextTrackPreload();
    }
  })();
};

/** 安装预载上下文监听 */
export const installNextTrackPreloadWatchers = (): void => {
  if (stopContextWatch) return;
  const settings = useSettingsStore();
  if (settings.player.transitionMode === "automix")
    stopAutoMixComponents = connectAutoMixComponents();
  const status = useStatusStore();
  const streaming = useStreamingStore();
  const plugins = usePluginsStore();
  const library = useLibraryStore();
  const stopMainContext = watch(
    () => [
      settings.player.preloadNextTrack,
      settings.player.transitionMode,
      settings.player.transitionPreference,
      ...(settings.player.transitionMode === "automix"
        ? [isAutoMixReady(), status.speed, status.pitch]
        : []),
      settings.system.cache.songCache.enabled,
      settings.system.cache.songCache.cacheStreaming,
      // 独立平台偏好：watch 整个小映射（5 平台），任一平台变更都重算；是否复用由指纹按候选平台决定
      JSON.stringify(settings.player.qualityByPlatform),
      settings.player.allowTrialPlay,
      status.playIndex,
      status.state,
      status.fmMode,
      status.shuffleMode,
      settings.preset.skipKeywordsSongs,
      settings.preset.skipTrackKeywords.join(","),
      queue.queue.value,
      streaming.activeServerId,
      settings.lyric.lyricSourcePreference,
      settings.lyric.lyricSourceOrder.join(","),
      settings.lyric.lyricFormatOrder.join(","),
      settings.lyric.smartPreferOnline,
      settings.lyric.preferPluginLyric,
      settings.system.lyric.enableOnlineTTMLLyric,
      settings.system.localLyric.enableLocalLyricOverride,
      JSON.stringify(settings.system.localLyric.repoDirs),
      plugins.list
        .map((plugin) =>
          JSON.stringify([
            plugin.manifest.id,
            plugin.enabled,
            plugin.status.state,
            plugin.status.state === "ready" ? plugin.status.sources : null,
          ]),
        )
        .join(";"),
    ],
    () => {
      if (settings.player.transitionMode === "automix") {
        stopAutoMixComponents ??= connectAutoMixComponents();
      } else {
        stopAutoMixComponents?.();
        stopAutoMixComponents = null;
      }
      scheduleNextTrackPreload();
    },
    { flush: "post" },
  );
  // 本地库变更：只追踪 tracks 引用（库整体浅替换），变化后重算并由指纹代次作废旧预载，不序列化整个库
  const stopLibraryTracks = watch(() => library.tracks, scheduleNextTrackPreload, {
    flush: "post",
  });
  stopContextWatch = () => {
    stopMainContext();
    stopLibraryTracks();
  };
};

/** 清理预载上下文监听 */
export const disposeNextTrackPreload = (): void => {
  stopContextWatch?.();
  stopContextWatch = null;
  stopAutoMixComponents?.();
  stopAutoMixComponents = null;
  invalidateNextTrackPreload();
};
