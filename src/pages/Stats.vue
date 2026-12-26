<script setup lang="ts">
defineOptions({ name: "Stats" });

import type {
  DailyPlayStats,
  HourlyPlayStats,
  LibraryStats,
  TopAlbum,
  TopArtist,
  TopTrack,
} from "@shared/types/stats";
import { useFloatingPlayerBar } from "@/composables/useFloatingPlayerBar";
import { toast } from "@/composables/useToast";
import { useLibraryStore } from "@/stores/library";

const { isFloatingBar } = useFloatingPlayerBar();
const { t } = useI18n();
const libraryStore = useLibraryStore();

const libraryStats = ref<LibraryStats | null>(null);
const daily = ref<DailyPlayStats[]>([]);
const hourly = ref<HourlyPlayStats[]>([]);
const topSongs = shallowRef<TopTrack[]>([]);
const topAlbums = shallowRef<TopAlbum[]>([]);
const topArtists = shallowRef<TopArtist[]>([]);
const loading = ref(true);

/** 请求代数：自增使晚到的旧响应作废，避免回页后旧数据覆盖新数据 */
let fetchEpoch = 0;
/** 页面是否处于 KeepAlive 激活态，仅激活期响应库列表变化 */
let pageActive = false;

/**
 * 拉取全部统计；已有数据时保留旧值在途刷新，读取失败保留旧统计，仅当前代数的结果生效
 */
const fetchStats = async (): Promise<void> => {
  const epoch = ++fetchEpoch;
  if (!libraryStats.value) loading.value = true;
  try {
    const [library, history, hourlyHistory, songs, albums, artists] = await Promise.all([
      window.api.stats.getLibraryStats(),
      window.api.stats.getPlayHistoryDaily(90),
      window.api.stats.getPlayHistoryHourly(),
      window.api.stats.getTopTracks(10),
      window.api.stats.getTopAlbums(10),
      window.api.stats.getTopArtists(10),
    ]);
    if (epoch !== fetchEpoch) return;
    libraryStats.value = library;
    daily.value = history;
    hourly.value = hourlyHistory;
    topSongs.value = songs;
    topAlbums.value = albums;
    topArtists.value = artists;
  } catch {
    // 读取失败保留旧统计；仅当前代数且激活中的首载无数据时提示，离页迟到失败不弹
    if (pageActive && epoch === fetchEpoch && !libraryStats.value) {
      toast.warning(t("stats.loadFailed"));
    }
  } finally {
    if (epoch === fetchEpoch) loading.value = false;
  }
};

// KeepAlive 缓存页：挂载与回页统一走激活拉取（白名单内必触发），删歌等库变更后回页即见新值
onActivated(() => {
  pageActive = true;
  void fetchStats();
});

// 离页作废在途请求，防止不可见的旧数据回写
onDeactivated(() => {
  pageActive = false;
  fetchEpoch += 1;
});

// 激活期间库列表替换（扫描完成/删除/标签回写）即时重取，flush: post 合并同批次多次替换，不 immediate 避免与激活拉取重复
watch(
  () => libraryStore.tracks,
  () => {
    if (pageActive) void fetchStats();
  },
  { flush: "post" },
);
</script>

<template>
  <div class="h-full overflow-y-auto [scrollbar-gutter:stable]">
    <div
      class="mx-auto flex max-w-[1400px] flex-col gap-5 px-5 pt-2"
      :class="isFloatingBar ? 'pb-28' : 'pb-10'"
    >
      <!-- 曲库概览 -->
      <StatsOverview :stats="libraryStats" />
      <!-- 聆听足迹、播放时段与音质构成 -->
      <StatsHeatmap :daily="daily" :hourly="hourly" :stats="libraryStats" :loading="loading" />
      <!-- 最常听榜单 -->
      <StatsTopList
        :songs="topSongs"
        :albums="topAlbums"
        :artists="topArtists"
        :loading="loading"
      />
    </div>
  </div>
</template>
