<script setup lang="ts">
import type { LyricLine } from "@shared/types/lyrics";
import { getWordSweepProgress } from "lyric-kit";
import {
  getNowPlayingCurrentMs,
  onNowPlayingTimeChanged,
} from "@windows/shared/composables/useNowPlayingSync";

const props = withDefaults(
  defineProps<{
    line?: LyricLine;
    text?: string;
    wordByWord?: boolean;
    /** 是否播放中——暂停时停止申请动画帧 */
    playing?: boolean;
    /** 窗口实际可见状态（主进程 show/hide 事件下发）——隐藏时停止申请动画帧 */
    visible?: boolean;
    anchor?: "left" | "right";
  }>(),
  { wordByWord: false, playing: false, visible: true, anchor: "left" },
);

const useKaraoke = computed(() => props.wordByWord && !!props.line);
const plainText = computed(() => props.text ?? props.line?.words.map((w) => w.word).join("") ?? "");

const wrapperRef = ref<HTMLElement | null>(null);
const contentRef = ref<HTMLElement | null>(null);
const overflowPx = ref(0);
const isOverflow = computed(() => overflowPx.value > 0);

/** 前 30% 停在开头 */
const SCROLL_START_AT = 0.3;
/** 比 endTime 早多少滚到底 */
const END_MARGIN_MS = 2000;

const measure = (): void => {
  const outer = wrapperRef.value;
  const inner = contentRef.value;
  if (!outer || !inner) {
    overflowPx.value = 0;
    return;
  }
  const diff = inner.getBoundingClientRect().width - outer.getBoundingClientRect().width;
  overflowPx.value = diff > 0.5 ? diff : 0;
};

/** 根据进度计算平移量——溢出时始终向左滚（与桌面歌词一致），不做来回 */
const getScrollTransform = (currentMs: number): string => {
  const overflow = overflowPx.value;
  if (overflow <= 0 || !props.line) return "translateX(0)";
  const { startTime, endTime } = props.line;
  if (endTime <= startTime) return "translateX(0)";
  const end = Math.max(startTime + 1, endTime - END_MARGIN_MS);
  const duration = end - startTime;
  if (duration <= 0) return "translateX(0)";
  const progress = Math.max(0, Math.min(1, (currentMs - startTime) / duration));
  if (progress <= SCROLL_START_AT) return "translateX(0)";
  const ratio = (progress - SCROLL_START_AT) / (1 - SCROLL_START_AT);
  const offset = overflow * ratio;
  return `translateX(-${offset.toFixed(3)}px)`;
};

const wordRefs: HTMLSpanElement[] = [];

const getWordProgress = (
  word: { startTime: number; endTime: number },
  currentMs: number,
): string => {
  const progress = getWordSweepProgress(word, props.line?.startTime ?? 0, currentMs);
  const pct = (progress * 100).toFixed(1);
  const px = progress * 4 - 2;
  const signed = px >= 0 ? `+ ${px.toFixed(2)}px` : `- ${(-px).toFixed(2)}px`;
  return `calc(${pct}% ${signed})`;
};

const setWordRef = (el: Element | { $el?: Element } | null, index: number): void => {
  const target = el instanceof Element ? el : (el?.$el ?? null);
  if (target instanceof HTMLSpanElement) {
    wordRefs[index] = target;
  } else {
    delete wordRefs[index];
  }
};

let resizeObserver: ResizeObserver | null = null;
let rafId = 0;
let lastTransform = "";
let lastWordProgress: string[] = [];
let offTimeChanged: (() => void) | null = null;

/** 重置视觉缓存：滚动平移与逐字进度下次渲染必然重写，词节点集合保持不变 */
const resetRenderCache = (): void => {
  lastTransform = "";
  lastWordProgress = [];
};

/** 仅行更换时连词节点集合一起重置，随模板重建重新收集 */
const resetLineRenderState = (): void => {
  resetRenderCache();
  wordRefs.length = 0;
};

/** 是否存在逐帧动画需求：逐字高亮（需带词时间的行）或带行的溢出滚动进行中 */
const needsContinuousFrames = (): boolean =>
  useKaraoke.value || (overflowPx.value > 0 && !!props.line);

/** 是否允许申请动画帧：窗口可见、播放中且存在逐帧动画需求 */
const canAnimate = (): boolean => props.visible && props.playing && needsContinuousFrames();

/** 渲染单帧：按当前时间源刷新滚动平移与逐字进度，不申请下一帧 */
const renderOnce = (): void => {
  if (!props.visible) return;
  const currentMs = getNowPlayingCurrentMs();

  if (contentRef.value) {
    const transform = getScrollTransform(currentMs);
    if (transform !== lastTransform) {
      lastTransform = transform;
      contentRef.value.style.transform = transform;
    }
  }

  if (useKaraoke.value && props.line) {
    for (let i = 0; i < props.line.words.length; i++) {
      const el = wordRefs[i];
      if (!el) continue;
      const progress = getWordProgress(props.line.words[i], currentMs);
      if (lastWordProgress[i] !== progress) {
        lastWordProgress[i] = progress;
        el.style.setProperty("--p", progress);
      }
    }
  }
};

/** 动画帧回调：门控不满足时停在当前帧并退出循环，否则渲染并自续 */
const renderFrame = (): void => {
  if (!canAnimate()) {
    rafId = 0;
    return;
  }
  renderOnce();
  rafId = requestAnimationFrame(renderFrame);
};

/** 启动动画循环（已在跑或门控不满足时跳过） */
const startRenderLoop = (): void => {
  if (rafId === 0 && canAnimate()) rafId = requestAnimationFrame(renderFrame);
};

/** 停止动画循环 */
const stopRenderLoop = (): void => {
  if (rafId !== 0) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
};

/** 时间源变化（seek / 歌词偏移 / 5Hz 锚点）：循环未跑时补渲染一帧，该跑未跑则续跑 */
const handleTimeChanged = (): void => {
  // 循环运行中由帧回调负责渲染，避免同一帧重复渲染
  if (rafId !== 0) return;
  if (canAnimate()) {
    startRenderLoop();
    return;
  }
  renderOnce();
};

watch(
  () => props.line,
  () => {
    resetLineRenderState();
    nextTick(() => {
      measure();
      renderOnce();
      startRenderLoop();
    });
  },
);
watch(
  () => props.text,
  () =>
    nextTick(() => {
      measure();
      renderOnce();
    }),
);
watch(overflowPx, () => {
  resetRenderCache();
  renderOnce();
  if (canAnimate()) startRenderLoop();
  else stopRenderLoop();
});
watch(
  () => props.wordByWord,
  () => {
    resetRenderCache();
    // 等模板按新开关重建（或清理）词节点后再补一帧，避免引用到旧节点
    nextTick(() => {
      renderOnce();
      if (canAnimate()) startRenderLoop();
      else stopRenderLoop();
    });
  },
);
/** 播放或可见状态翻转：恢复补一帧并续跑，暂停停在最后一帧，隐藏仅停帧 */
watch(
  () => [props.visible, props.playing],
  ([visible, playing]) => {
    if (visible && playing) {
      renderOnce();
      startRenderLoop();
    } else {
      stopRenderLoop();
      renderOnce();
    }
  },
);

onMounted(() => {
  offTimeChanged = onNowPlayingTimeChanged(handleTimeChanged);
  resizeObserver = new ResizeObserver(measure);
  if (wrapperRef.value) resizeObserver.observe(wrapperRef.value);
  if (contentRef.value) resizeObserver.observe(contentRef.value);
  measure();
  renderOnce();
  startRenderLoop();
});

onBeforeUnmount(() => {
  stopRenderLoop();
  offTimeChanged?.();
  offTimeChanged = null;
  resizeObserver?.disconnect();
  resizeObserver = null;
});
</script>

<template>
  <div
    ref="wrapperRef"
    class="scroll-wrapper"
    :data-anchor="anchor"
    :class="{ 'is-overflow': isOverflow }"
  >
    <div ref="contentRef" class="scroll-content">
      <template v-if="useKaraoke">
        <span
          v-for="(word, i) in line!.words"
          :key="i"
          :ref="(el) => setWordRef(el, i)"
          class="tb-word"
        >
          {{ word.word }}
        </span>
      </template>
      <span v-else>{{ plainText }}</span>
    </div>
  </div>
</template>

<style scoped>
.scroll-wrapper {
  width: 100%;
  overflow: hidden;
  white-space: nowrap;
  text-align: left;
}
/* 未溢出时根据锚定方向对齐短文本；溢出时强制左对齐，让滚动从头开始 */
.scroll-wrapper[data-anchor="right"]:not(.is-overflow) {
  text-align: right;
}
.scroll-content {
  display: inline-block;
  pointer-events: auto;
  will-change: transform;
}
.tb-word {
  --p: 0%;
  display: inline;
  color: transparent;
  -webkit-text-fill-color: transparent;
  background: linear-gradient(
    90deg,
    var(--tbl-played) 0%,
    var(--tbl-played) calc(var(--p) - 2px),
    var(--tbl-unplayed) calc(var(--p) + 2px),
    var(--tbl-unplayed) 100%
  );
  -webkit-background-clip: text;
  background-clip: text;
}
</style>
