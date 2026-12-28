<script setup lang="ts">
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import { useMotionCover } from "@/composables/useMotionCover";

const media = useMediaStore();
const status = useStatusStore();
const settings = useSettingsStore();

const { motionSrc, motionReady, setVideoRef, onVideoReady, onVideoError, releaseVideo } =
  useMotionCover();

/** 加载中的歌曲使用队列当前项作为封面兜底 */
const displayTrack = computed(() => media.track ?? status.currentTrack);

/** 高清封面缓存 */
const hdCache = shallowRef<{ id: string; data: string } | null>(null);

/** 高清封面请求序号，防止切歌后晚到的旧图覆盖 */
let hdEpoch = 0;

const coverSrc = computed(() =>
  hdCache.value && hdCache.value.id === displayTrack.value?.id
    ? hdCache.value.data
    : displayTrack.value?.coverOriginal || displayTrack.value?.cover,
);

watchEffect(async () => {
  const id = displayTrack.value?.id;
  if (!status.isPlayerExpanded || status.trackLoading || !id) return;
  if (displayTrack.value?.source !== "local" || hdCache.value?.id === id) return;
  const reqEpoch = ++hdEpoch;
  const r = await window.api.player.getCoverRaw();
  if (reqEpoch !== hdEpoch || displayTrack.value?.id !== id || !r.success || !r.data) return;
  hdCache.value = { id, data: r.data };
});

let layerId = 0;

const createLayer = () => ({
  id: ++layerId,
  src: coverSrc.value,
  fallback: displayTrack.value?.cover,
});

const layers = shallowRef([createLayer()]);

// 新图解码后才淡入，淡入结束前底层旧图保持不动，最多两层
watch([coverSrc, () => displayTrack.value?.cover], async () => {
  const layer = createLayer();
  const decodes = [layer.src, layer.fallback].filter(Boolean).map((src) => {
    const image = new Image();
    image.src = src!;
    return image.decode();
  });
  await Promise.any(decodes).catch(() => {});
  if (layer.id === layerId) layers.value = [layers.value[0], layer];
});
</script>

<template>
  <!-- 外观由布局决定，这里只负责高清封面加载与共享过渡标记 -->
  <div data-player-cover="full" class="relative overflow-hidden shrink-0">
    <!-- 切歌交叉淡入 -->
    <TransitionGroup
      :css="!settings.reducedMotion"
      enter-active-class="transition-opacity duration-500 ease-linear"
      enter-from-class="opacity-0"
      @after-enter="layers = layers.slice(-1)"
    >
      <DetailCover
        v-for="layer in layers"
        :key="layer.id"
        :src="layer.src"
        :fallback="layer.fallback"
        class="absolute! inset-0 size-full"
      />
    </TransitionGroup>
    <!-- 无声动态封面：未命中或音轨校验不过时保持静态封面 -->
    <Transition
      leave-active-class="transition-opacity duration-500"
      leave-to-class="opacity-0"
      @after-leave="releaseVideo"
    >
      <video
        v-if="motionSrc && status.isPlayerExpanded"
        :ref="setVideoRef"
        :key="motionSrc"
        :src="motionSrc"
        muted
        loop
        playsinline
        class="absolute inset-0 z-2 size-full object-cover transition-opacity duration-500"
        :class="motionReady ? 'opacity-100' : 'opacity-0'"
        @loadeddata="onVideoReady"
        @error="onVideoError"
      />
    </Transition>
  </div>
</template>
