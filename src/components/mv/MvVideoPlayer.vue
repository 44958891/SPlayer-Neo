<script setup lang="ts">
import type { MvPlayback, MvStream } from "@shared/types/mv";
import type { Option } from "artplayer";
import Artplayer from "artplayer";

const props = defineProps<{
  /** 解析得到的播放地址与实际清晰度流；null 表示尚未解析 */
  playback: MvPlayback | null;
  /** 视频封面（加载前的海报） */
  poster?: string;
  /** mv_url 解析进行中 */
  loading?: boolean;
  /** mv_url 解析错误文案（覆盖层展示，重试由父页负责） */
  error?: string;
}>();

const emit = defineEmits<{
  /** 用户点击重试（父页重新解析 mv_url） */
  retry: [];
  /** 播放器内加载出错（父页可决定重新解析 mv_url） */
  error: [message: string];
  /** 播放状态变化（playing、进度与时长，毫秒） */
  stateChange: [state: { playing: boolean; positionMs: number; durationMs: number }];
  /** 播放结束 */
  ended: [];
}>();

const { t, locale } = useI18n();

const containerRef = ref<HTMLDivElement | null>(null);
/** Artplayer 实例用 shallowRef 持有，避免深层代理实例内部状态 */
const art = shallowRef<Artplayer | null>(null);
/** 同 vid 换源重建后待恢复的进度（秒）；新 vid 一律从 0 */
let pendingSeekSec = 0;

/** 默认音量 */
const DEFAULT_VOLUME = 0.7;
/** 用户请求音量：实例创建前也可设置，创建时随 option 生效并跨重建保留 */
let requestedVolume = DEFAULT_VOLUME;

/** 中央状态按钮图标：lucide 线框三角（替代 artplayer 默认实心圆），圆底由 CSS 承担 */
const STATE_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 5a2 2 0 0 1 3.008-1.728l11.997 6.998a2 2 0 0 1 .003 3.458l-12 7A2 2 0 0 1 5 19z"/></svg>';

/**
 * 过滤出当前环境可播放的流：mp4 直接可用；hls 仅在原生支持时保留
 * @param streams - mv_url 返回的清晰度流列表
 * @returns 可播放的流列表
 */
const playableStreams = (streams: MvStream[]): MvStream[] => {
  const canHls = document.createElement("video").canPlayType("application/vnd.apple.mpegurl");
  return streams.filter((stream) => stream.format === "mp4" || (stream.format === "hls" && canHls));
};

/**
 * 用当前 playback 构建 Artplayer 配置；quality 直接采用实际流列表，
 * Artplayer 内置清晰度切换自带保进度能力
 * @param playback - 播放地址数据
 * @returns Artplayer 配置
 */
const buildOption = (playback: MvPlayback): Option => {
  const streams = playableStreams(playback.streams);
  const first = streams[0];
  if (!first) throw new Error(t("mv.noStream"));
  return {
    container: containerRef.value!,
    url: first.url,
    type: first.format === "hls" ? "m3u8" : "mp4",
    poster: props.poster ?? "",
    lang: locale.value.startsWith("zh") ? "zh-cn" : "en",
    // 进度条/指示器主题色跟随应用主色，替代 artplayer 默认刺眼红
    theme: "rgb(var(--s-primary))",
    icons: { state: STATE_ICON },
    volume: requestedVolume,
    autoplay: true,
    autoSize: false,
    autoMini: false,
    loop: false,
    flip: false,
    playbackRate: false,
    aspectRatio: false,
    screenshot: false,
    setting: true,
    hotkey: false,
    pip: true,
    mutex: true,
    backdrop: true,
    fullscreen: true,
    fullscreenWeb: true,
    miniProgressBar: true,
    playsInline: true,
    quality: streams.map((stream, index) => ({
      default: index === 0,
      html: stream.label,
      url: stream.url,
    })),
  };
};

/**
 * 去除错误文案中可能携带的签名 URL，避免播放地址外显
 * @param message - 原始错误消息
 * @returns 清理后的文案；清空后回退通用错误提示
 */
const sanitizeError = (message: string): string => {
  const text = (message || "").replace(/https?:\/\/\S+/g, "").trim();
  return text || t("mv.urlError");
};

/**
 * 绑定实例事件，向父页转发播放状态；
 * playing 以真实元素状态为准（未暂停且未结束且不在缓冲），
 * 缓冲 waiting 不得误报播放中
 * @param instance - Artplayer 实例
 */
const bindEvents = (instance: Artplayer): void => {
  /** 实例是否仍为当前持有者：destroy 后迟到的 error/ready 等事件不得串扰新实例 */
  const alive = (): boolean => art.value === instance;
  const state = (playing: boolean) => {
    if (!alive()) return;
    emit("stateChange", {
      playing,
      positionMs: Math.round(instance.currentTime * 1000),
      durationMs: Math.round(instance.duration * 1000),
    });
  };
  let buffering = false;
  /** 汇总真实播放状态（暂停/播完/缓冲任一成立即非播放中） */
  const syncState = (): void => {
    state(instance.playing && !instance.video.ended && !buffering);
  };
  instance.on("video:play", syncState);
  instance.on("video:playing", () => {
    buffering = false;
    syncState();
  });
  instance.on("video:canplay", () => {
    buffering = false;
  });
  instance.on("video:waiting", () => {
    buffering = true;
    syncState();
  });
  instance.on("video:pause", syncState);
  instance.on("video:timeupdate", syncState);
  instance.on("video:seeked", syncState);
  instance.on("video:ended", () => {
    buffering = false;
    if (!alive()) return;
    syncState();
    emit("ended");
  });
  instance.on("error", (error: Error) => {
    if (!alive()) return;
    emit("error", sanitizeError(error?.message));
  });
  instance.on("ready", () => {
    if (!alive()) return;
    if (pendingSeekSec > 0) instance.seek = pendingSeekSec;
    pendingSeekSec = 0;
  });
};

/**
 * 创建播放器实例；容器与流就绪是前置条件，流不可播放时回传错误给父页
 * @param playback - 播放地址数据
 */
const createPlayer = (playback: MvPlayback): void => {
  if (!containerRef.value) return;
  try {
    const instance = new Artplayer(buildOption(playback));
    bindEvents(instance);
    art.value = instance;
  } catch (err) {
    art.value = null;
    emit("error", sanitizeError(err instanceof Error ? err.message : ""));
  }
};

/** 销毁实例并复位换源进度；先暂停确保旧音轨立即停止 */
const destroyPlayer = (): void => {
  const instance = art.value;
  if (!instance) return;
  art.value = null;
  pendingSeekSec = 0;
  try {
    instance.pause();
  } catch {
    // 实例已失效时忽略暂停失败
  }
  instance.destroy();
};

watch(
  () => props.playback,
  (playback, prev) => {
    // 解析失败/切 vid 清空时：停掉旧实例，避免旧音轨残留
    if (!playback) {
      destroyPlayer();
      return;
    }
    if (!art.value) {
      createPlayer(playback);
      return;
    }
    // 同 vid 重新解析（重试/过期刷新）：重建实例并恢复进度；
    // 换新 vid 从 0 起播；同一 playback 内的清晰度切换走内置 quality，不经过这里
    const sameVid = prev?.source === playback.source && prev?.vid === playback.vid;
    pendingSeekSec = sameVid && Number.isFinite(art.value.currentTime) ? art.value.currentTime : 0;
    art.value.destroy();
    art.value = null;
    createPlayer(playback);
  },
);

onMounted(() => {
  if (props.playback) createPlayer(props.playback);
});

onBeforeUnmount(() => {
  destroyPlayer();
});

defineExpose({
  /** 播放（吞掉 autoplay/play 的拒绝，避免 unhandled rejection） */
  play: (): void => {
    art.value?.play().catch(() => {});
  },
  /** 暂停 */
  pause: (): void => art.value?.pause(),
  /**
   * 跳转进度
   * @param positionMs - 目标进度，毫秒
   */
  seek: (positionMs: number): void => {
    if (art.value) art.value.seek = positionMs / 1000;
  },
  /**
   * 设置音量；实例未创建时先记忆，创建时随 option 生效
   * @param volume - 0..1
   */
  setVolume: (volume: number): void => {
    requestedVolume = volume;
    if (art.value) art.value.volume = volume;
  },
});
</script>

<template>
  <div class="relative aspect-video w-full overflow-hidden rounded-lg bg-black">
    <div ref="containerRef" class="absolute inset-0" />
    <div
      v-if="loading && !playback"
      class="absolute inset-0 flex flex-col items-center justify-center gap-3 text-white/70"
    >
      <SLoading class="text-4xl" />
      <div class="text-sm">{{ t("common.loading") }}</div>
    </div>
    <div
      v-else-if="error"
      class="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/70 px-6 text-center"
    >
      <div class="text-sm text-white/80">{{ error }}</div>
      <SButton variant="outline" round @click="emit('retry')">
        {{ t("common.retry") }}
      </SButton>
    </div>
    <div
      v-else-if="!playback"
      class="absolute inset-0 flex flex-col items-center justify-center gap-3 text-white/50"
    >
      <div class="text-sm">{{ t("mv.noStream") }}</div>
    </div>
  </div>
</template>

<style scoped>
/* 中央播放钮：主题 surface-panel 半透明圆底 + on-surface 细描边，与主题按钮一致 */
:deep(.art-video-player .art-mask .art-state) {
  --art-state-size: 56px;
  color: rgb(var(--s-on-surface));
  background-color: rgb(var(--s-surface-panel) / 0.45);
  border: 1px solid rgb(var(--s-on-surface) / 0.2);
  border-radius: 9999px;
}

/* 线框三角：压掉 artplayer 默认 svg fill 规则，保持描边线条 */
:deep(.art-video-player .art-mask .art-state svg) {
  width: 30px;
  height: 30px;
  fill: none;
  stroke: currentColor;
}

:deep(.art-video-player) {
  --art-tip-background: var(--s-tooltip-bg);
}

:deep(.art-video-player [class*="hint--"]::after),
:deep(.art-video-player .art-progress-tip) {
  max-width: var(--s-tooltip-max-width);
  padding: var(--s-tooltip-padding);
  border: 1px solid var(--s-tooltip-border);
  border-radius: var(--s-tooltip-radius);
  background: var(--s-tooltip-bg);
  color: var(--s-tooltip-fg);
  box-shadow: var(--s-tooltip-shadow);
  font-family: inherit;
  font-size: var(--s-tooltip-font-size);
  font-weight: 500;
  line-height: var(--s-tooltip-line-height);
  text-shadow: none;
}

:deep(.art-video-player [class*="hint--"]::before) {
  display: none;
}
</style>
