<script setup lang="ts">
import type {
  Artist,
  AudioQuality,
  PlaybackContext,
  Track,
  TrackSource,
} from "@shared/types/player";
import type { QualityProvenance } from "@shared/types/quality";
import type { CollectionType } from "@/types/collection";
import type { SortField } from "@/types/list";
import { sortTracks } from "@/utils/trackSort";
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";
import { useTrackMenu } from "@/composables/useTrackMenu";
import { useMultiSelect } from "@/composables/useMultiSelect";
import { useDownload } from "@/composables/useDownload";
import { useFavorite } from "@/composables/useFavorite";
import { usePlaylistPicker } from "@/composables/usePlaylistPicker";
import { useFloatingPlayerBar } from "@/composables/useFloatingPlayerBar";
import { formatTime } from "@/utils/time";
import { formatFileSize } from "@/utils/format";
import { buildLocalMatchIndex, findLocalMatch, type LocalMatchIndex } from "@/utils/localMatch";
import { buildAlbumDiscs, buildDiscLayout, discItemHeights } from "@/utils/albumDiscs";
import { useLibraryStore } from "@/stores/library";
import QualityTag from "@/components/ui/QualityTag.vue";
import { openMv } from "@/services/mvNavigation";
import { navigateToAlbum, navigateToArtist } from "@/utils/navigate";
import type { SVirtualListExposed } from "@/components/ui/SVirtualList.vue";
import * as player from "@/core/player";
import IconArrowUpDown from "~icons/lucide/arrow-up-down";
import IconArrowUpAz from "~icons/lucide/arrow-up-az";
import IconLucideDisc3 from "~icons/lucide/disc-3";
import IconLucideListEnd from "~icons/lucide/list-end";
import IconLucideListPlus from "~icons/lucide/list-plus";
import IconLucideListMinus from "~icons/lucide/list-minus";
import IconLucideDownload from "~icons/lucide/download";
import IconLucideTrash2 from "~icons/lucide/trash-2";
import IconLucideArrowLeftRight from "~icons/lucide/arrow-left-right";
import IconLucideX from "~icons/lucide/x";
import IconLucideCloud from "~icons/lucide/cloud";
import IconLucideCloudOff from "~icons/lucide/cloud-off";
import IconFavorite from "~icons/material-symbols/favorite-rounded";
import IconFavoriteOutline from "~icons/material-symbols/favorite-outline-rounded";

const props = withDefaults(
  defineProps<{
    /** 歌曲列表数据 */
    items: Track[];
    /** 搜索关键词 */
    searchQuery?: string;
    /** 显示序号 */
    showIndex?: boolean;
    /** 显示专辑 */
    showAlbum?: boolean;
    /** 显示时长 */
    showDuration?: boolean;
    /** 显示文件大小 */
    showSize?: boolean;
    /** 是否启用排序交互 */
    enableSort?: boolean;
    /** 列表来源 */
    source?: TrackSource;
    /** 集合类型 */
    collectionType?: CollectionType;
    /** 集合 ID */
    collectionId?: string;
    /** 播放来源上下文 */
    playbackContext?: PlaybackContext;
    /** 是否有权从集合移除曲目 */
    canRemove?: boolean;
    /** 在线列表中标出「本地已有」（本地库同曲） */
    showLocalBadge?: boolean;
    /** 是否还能继续触底加载 */
    hasMore?: boolean;
    /** 触底加载中 */
    loadingMore?: boolean;
  }>(),
  {
    searchQuery: "",
    showIndex: true,
    showAlbum: true,
    showDuration: true,
    showSize: false,
    enableSort: false,
    source: "local",
    collectionType: undefined,
    collectionId: undefined,
    playbackContext: undefined,
    canRemove: true,
    showLocalBadge: false,
    hasMore: false,
    loadingMore: false,
  },
);

const { t } = useI18n();
const route = useRoute();
const media = useMediaStore();
const status = useStatusStore();
const settings = useSettingsStore();
const libraryStore = useLibraryStore();
const fav = useFavorite();

const { isFloatingBar: isFloatingPlayerBar, PLAYER_BAR_GAP } = useFloatingPlayerBar();

/** 当前播放歌曲 ID */
const playingId = computed(() => media.track?.id);

/** 播放身份键：来源、平台 id、服务器与插件来源一致才算同一首歌 */
const identityKey = (track: Track): string =>
  `${track.source}:${track.id}:${track.serverId ?? ""}:${track.plugin?.pluginId ?? ""}:${track.plugin?.source ?? ""}`;

/** 行内音质徽标数据 */
interface RowQuality {
  quality?: AudioQuality;
  provenance?: QualityProvenance;
  measured?: boolean;
}

/**
 * 取行内音质徽标数据：播放中行且详情身份一致时用实测详情，避免换曲瞬间混入旧详情；
 * 其余行用曲目目录数据（本地曲库的扫描参数视为实测）
 * @param item - 当前行曲目
 * @returns 徽标数据
 */
const rowQuality = (item: Track): RowQuality => {
  const track = media.track;
  const detail = media.detail;
  if (track && detail && identityKey(track) === identityKey(item)) {
    return { quality: detail.quality, provenance: detail.qualityProvenance, measured: true };
  }
  return {
    quality: item.quality,
    provenance: item.qualityProvenance,
    measured: item.source === "local",
  };
};

// 需要标「本地已有」时确保本地库已加载（用户可能直接进搜索页，没进过音乐库）
watch(
  () => props.showLocalBadge,
  (on) => {
    if (on && !libraryStore.initialized) void libraryStore.load();
  },
  { immediate: true },
);

/** 本地曲目索引：仅在需要标「本地已有」且当前是在线列表时构建 */
const localIndex = computed<LocalMatchIndex | null>(() => {
  if (!props.showLocalBadge) return null;
  if (props.source === "local" || props.source === "streaming") return null;
  return buildLocalMatchIndex(libraryStore.tracks);
});

/**
 * 该行是否已存在于本地音乐库
 * @param track - 当前行曲目
 */
const localMatchOf = (track: Track): Track | null =>
  localIndex.value ? findLocalMatch(localIndex.value, track) : null;

/** 专辑是否可跳转：本地不要求 id，其他源需要 album.id */
const isAlbumLinkable = (item: Track): boolean => {
  if (!item.album?.name || item.source === "plugin") return false;
  return item.source === "local" || !!item.album.id;
};

/** 歌手是否可跳转：本地不要求 id，其他源需要 artist.id */
const isArtistLinkable = (item: Track, artist: Artist): boolean => {
  if (!artist.name || item.source === "plugin") return false;
  return item.source === "local" || !!artist.id;
};

/**
 * 跳转到歌曲所属服务器的歌手页
 * @param item - 当前歌曲
 * @param artist - 歌手信息
 */
const goArtist = (item: Track, artist: Artist): void => {
  if (!isArtistLinkable(item, artist)) return;
  navigateToArtist(artist.name, {
    source: item.source,
    artistId: artist.id,
    serverId: item.serverId,
  });
};

/**
 * 跳转到歌曲所属服务器的专辑页
 * @param item - 当前歌曲
 */
const goAlbum = (item: Track): void => {
  if (!isAlbumLinkable(item)) return;
  navigateToAlbum(item.album?.name, {
    source: item.source,
    albumId: item.album?.id,
    serverId: item.serverId,
  });
};

/** 排序字段 */
const { sortField, sortOrder } = storeToRefs(status);

/** 字段文案 key 映射 */
const sortFieldLabelKeyMap: Record<SortField, string> = {
  none: "songList.sort.default",
  title: "songList.sort.byTitle",
  artist: "songList.sort.byArtist",
  album: "songList.sort.byAlbum",
  path: "songList.sort.byPath",
  duration: "songList.sort.byDuration",
  size: "songList.sort.bySize",
  mtime: "songList.sort.byMtime",
  ctime: "songList.sort.byCtime",
  track: "songList.sort.byTrack",
};

/** 表头显示的当前排序文案 */
const sortTitleText = computed(() => {
  if (!props.enableSort) return t("songList.title");
  if (sortField.value === "none") return t("songList.title");
  const arrow = sortOrder.value === "asc" ? "↑" : "↓";
  return `${t("songList.title")}（ ${t(sortFieldLabelKeyMap[sortField.value])} ${arrow} ）`;
});

/** 根据搜索关键词过滤后的列表 */
const filteredItems = computed(() => {
  const query = props.searchQuery.trim().toLowerCase();
  if (!query) return props.items;
  return props.items.filter((track) => {
    const title = (track.title ?? "").toLowerCase();
    const artists = (track.artists ?? [])
      .map((artist) => (artist.name ?? "").toLowerCase())
      .join(" ");
    const album = track.album?.name?.toLowerCase() ?? "";
    return title.includes(query) || artists.includes(query) || album.includes(query);
  });
});

/** 多碟分组信息：仅专辑上下文且存在至少两个有效碟号时启用 */
const albumDiscs = computed(() =>
  props.collectionType === "album" ? buildAlbumDiscs(props.items) : null,
);

/** 分碟布局：用户排序激活时不分组，不打乱标题序/自定义序 */
const discLayout = computed(() =>
  albumDiscs.value
    ? buildDiscLayout(
        albumDiscs.value,
        filteredItems.value,
        props.enableSort && sortField.value !== "none",
      )
    : null,
);

/** 排序后列表（分碟态直接采用分组顺序，与播放全部/批量队列一致） */
const sortedItems = computed(() => {
  if (discLayout.value) return discLayout.value.items;
  return props.enableSort
    ? sortTracks(filteredItems.value, sortField.value, sortOrder.value)
    : filteredItems.value;
});

/** 当前播放歌曲在过滤后列表中的索引 */
const playingIndex = computed(() => {
  if (!playingId.value) return -1;
  return sortedItems.value.findIndex((track) => track.id === playingId.value);
});

/** 虚拟列表引用 */
const virtualListRef = shallowRef<SVirtualListExposed | null>(null);

/** 定位到当前播放歌曲 */
const scrollToPlaying = (): void => {
  if (playingIndex.value < 0) return;
  const list = virtualListRef.value;
  if (!list) return;
  // 非 header 行上移一个标题行高度，避免被吸顶标题遮挡
  if (discLayout.value && !discLayout.value.headers.has(playingIndex.value)) {
    list.scrollTo(Math.max(0, list.getItemTop(playingIndex.value) - DISC_HEADER_HEIGHT));
    return;
  }
  list.scrollToIndex(playingIndex.value);
};

/** 当前滚动位置 */
const scrollTop = ref(0);

/** 回顶按钮显示阈值 */
const canScrollTop = computed(() => scrollTop.value > 100);

const onScroll = (event: Event): void => {
  scrollTop.value = (event.target as HTMLElement).scrollTop;
  emit("scroll", event);
};

/** 各碟片区块在列表坐标系中的顶部偏移，驱动滚动吸顶 */
const discSections = computed(() => {
  const layout = discLayout.value;
  if (!layout) return [];
  const sections: Array<{ disc: number | null; count: number; top: number }> = [];
  let order = 0;
  for (const [startIndex, header] of layout.headers) {
    sections.push({
      disc: header.disc,
      count: header.count,
      top: startIndex * rowHeight.value + order * DISC_HEADER_HEIGHT,
    });
    order++;
  }
  return sections;
});

/** 当前吸顶的碟片序号，-1 表示无吸顶 */
const stickyDiscIndex = computed(() => {
  const sections = discSections.value;
  if (!sections.length || scrollTop.value <= 0) return -1;
  for (let i = sections.length - 1; i >= 0; i--) {
    if (sections[i].top <= scrollTop.value) return i;
  }
  return 0;
});

/** 吸顶标题被下一碟推挤时的上移偏移，仅下一碟进入顶部区间时非零 */
const stickyDiscOffset = computed(() => {
  const index = stickyDiscIndex.value;
  if (index < 0) return 0;
  const next = discSections.value[index + 1];
  if (!next) return 0;
  const distance = next.top - scrollTop.value;
  return distance < DISC_HEADER_HEIGHT ? distance - DISC_HEADER_HEIGHT : 0;
});

/** 当前吸顶显示的碟片信息 */
const stickyDiscHeader = computed(() =>
  stickyDiscIndex.value >= 0 ? discSections.value[stickyDiscIndex.value] : null,
);

/** 批量操作 */
const batch = useMultiSelect(sortedItems, {
  source: computed(() => props.source),
  collectionType: computed(() => props.collectionType),
  collectionId: computed(() => props.collectionId),
  canRemove: computed(() => props.canRemove),
  playbackContext: computed(() => props.playbackContext),
  onChanged: (removedIds) => emit("change", removedIds),
});
const { deleteConfirmOpen, deleteDialogTitle, deleteDialogContent } = batch;

/** 是否使用紧凑列表样式 */
const isCompactList = computed(() => settings.appearance.songListStyle === "compact");

/** 歌曲行高（与模板行样式一致：紧凑 56px，常规 76px + 12px 底距） */
const rowHeight = computed(() => (isCompactList.value ? 56 : 88));

/** 碟片标题行高度（h-8 + pb-1） */
const DISC_HEADER_HEIGHT = 36;

/** 分碟态每行精确高度（每碟首曲行额外含标题行） */
const discRowHeights = computed(() =>
  discLayout.value
    ? discItemHeights(discLayout.value, rowHeight.value, DISC_HEADER_HEIGHT)
    : undefined,
);

/** 碟片标题行样式（与歌曲行左右结构对齐） */
const discHeaderClass = computed(() =>
  isCompactList.value
    ? "mx-3 pl-3 pr-4 h-8 rounded-lg bg-on-surface/[0.04] flex items-center gap-3 text-on-surface-variant"
    : "mx-3 pl-3 pr-6 h-8 rounded-lg bg-on-surface/[0.04] flex items-center gap-3 text-on-surface-variant border-2 border-solid border-transparent",
);

/**
 * 碟片标题文案
 * @param disc - 碟号（null 表示未知碟号）
 */
const discTitle = (disc: number | null): string =>
  disc === null ? t("collection.discUnknown") : t("collection.disc", { disc });

/**
 * 计算歌曲行样式
 * @param item - 歌曲数据
 * @returns 行容器的 class 列表
 */
const trackRowClass = (item: Track): string[] => {
  const selected = batch.active.value && batch.selectedIds.value.has(item.id);
  const playing = playingId.value === item.id;

  if (isCompactList.value) {
    return [
      "group flex items-center gap-3 pl-3 pr-4 h-14 rounded-lg cursor-pointer transition-colors duration-150",
      batch.active.value
        ? selected
          ? "bg-primary/10"
          : "hover:bg-on-surface/5"
        : playing
          ? "bg-primary/14"
          : "hover:bg-on-surface/6 active:bg-on-surface/10",
    ];
  }

  return [
    `group flex items-center gap-3 pl-3 ${
      props.showSize ? "pr-14" : "pr-6"
    } h-19 rounded-xl cursor-pointer border-2 border-solid transition-[background-color,border-color] duration-200`,
    batch.active.value
      ? selected
        ? "bg-primary/10 border-primary/30"
        : "bg-surface-panel border-primary/12 hover:border-primary/20 hover:bg-on-surface/5"
      : playing
        ? "bg-primary/16 border-primary/40"
        : "bg-surface-panel border-primary/12 hover:border-primary/30 hover:bg-on-surface/8 active:bg-on-surface/12",
  ];
};

/** 添加到歌单相关 */
const {
  open: pickerOpen,
  tracks: pickerTracks,
  mode: pickerMode,
  openPicker,
} = usePlaylistPicker();

/** 标签编辑弹窗 */
const tagEditorOpen = ref(false);
const tagEditorTrack = shallowRef<Track | null>(null);

/** 云盘歌曲信息纠错弹窗 */
const cloudMatchOpen = ref(false);
const cloudMatchTrack = shallowRef<Track | null>(null);

/** 手动换源弹窗 */
const sourceSwitchOpen = ref(false);
const sourceSwitchTrack = shallowRef<Track | null>(null);

/** 下载 */
const { enqueue: enqueueDownload } = useDownload();

/** 右键菜单 */
const contextTrack = shallowRef<Track | undefined>();
const { items: contextMenuItems, handleSelect: onContextMenu } = useTrackMenu(contextTrack, {
  collectionType: props.collectionType,
  canRemove: props.canRemove,
  playbackContext: computed(() => props.playbackContext),
  onAddToPlaylist: (track) => openPicker([track]),
  onRemove: (track) => batch.requestDelete([track], "remove"),
  onDeleteFile: (track) => batch.requestDelete([track], "file"),
  onRemoveFromCloud: (track) => batch.requestDelete([track], "cloud"),
  onCloudMatch: (track) => {
    cloudMatchTrack.value = track;
    cloudMatchOpen.value = true;
  },
  onSwitchSource: (track) => {
    sourceSwitchTrack.value = track;
    sourceSwitchOpen.value = true;
  },
  onEditTags: (track) => {
    tagEditorTrack.value = track;
    tagEditorOpen.value = true;
  },
  onDownload: (track, opts) => void enqueueDownload(track, opts ?? {}),
});

/** 仅当右键命中歌曲行时放行上下文菜单 */
const onListContextMenu = (event: MouseEvent): void => {
  const target = event.target as HTMLElement | null;
  if (!target?.closest("[data-song-item]")) {
    event.preventDefault();
    event.stopPropagation();
  }
};

/**
 * 双击歌曲项播放
 * @param item - 歌曲数据
 * @param index - 列表索引
 */
const onTrackDblClick = (item: Track, index: number): void => {
  if (batch.active.value) return;
  if (route.name === "search" && settings.player.searchPlayBehavior !== "all") {
    void player.playNow(item, props.playbackContext);
    return;
  }
  void player.playFrom(sortedItems.value, index, props.playbackContext);
};

/**
 * 是否显示 MV 入口：已知标识直接播放，其余曲目点击后才按需匹配
 * @param item - 曲目
 * @returns 是否显示
 */
const hasMvEntry = (item: Track): boolean =>
  Boolean(item.title.trim() || item.mvRef?.vid || item.mvVid);

const emit = defineEmits<{
  scroll: [event: Event];
  reachBottom: [];
  change: [removedIds: string[]];
}>();

onActivated(batch.exit);

defineExpose({
  /** 进入批量管理模式 */
  enterBatch: batch.enter,
});
</script>

<template>
  <div class="relative h-full" @contextmenu.capture="onListContextMenu">
    <SContextMenu :items="contextMenuItems" @select="onContextMenu">
      <template #header>
        <div v-if="contextTrack">
          <div class="flex items-center gap-1.5 px-1 py-1">
            <SImg :src="contextTrack.cover" class="size-9 rounded-md shrink-0" />
            <div class="flex-1 min-w-0">
              <div class="text-xs font-medium truncate">
                {{ contextTrack.title }}
              </div>
              <div class="text-[11px] text-on-surface-variant/60 truncate">
                {{ contextTrack.artists.map((a) => a.name).join(" / ") }}
              </div>
            </div>
          </div>
        </div>
      </template>
      <SVirtualList
        ref="virtualListRef"
        :items="sortedItems"
        :item-height="rowHeight"
        :item-fixed="!discLayout"
        :exact-item-heights="discRowHeights"
        :padding-bottom="isFloatingPlayerBar ? PLAYER_BAR_GAP : 80"
        :get-item-key="(item: Track) => item.id"
        height="100%"
        @scroll="onScroll"
        @reach-bottom="emit('reachBottom')"
      >
        <!-- 搜索无结果 -->
        <template #empty>
          <div
            v-if="searchQuery"
            class="flex flex-col items-center gap-2 text-on-surface-variant/40"
          >
            <IconLucideSearchX class="size-8" />
            <span class="text-sm">{{ t("songList.noResults") }}</span>
          </div>
        </template>
        <!-- 固定表头 -->
        <template #header>
          <!-- 可选信息行 -->
          <slot name="topInfo" />
          <!-- 补偿滚动条占据的边缘 -->
          <div class="pr-1.5">
            <!-- 批量模式 -->
            <div
              v-if="batch.active.value"
              class="flex items-center gap-2 pl-3 pr-3 mx-3 h-10 text-sm"
            >
              <div v-if="showIndex" class="w-8 shrink-0 flex items-center justify-center">
                <SCheckbox
                  :checked="batch.isAllSelected.value"
                  :indeterminate="batch.isPartial.value"
                  size="small"
                  @update:checked="batch.toggleSelectAll"
                  @click.stop
                />
              </div>
              <span class="text-on-surface-variant tabular-nums shrink-0">
                {{ t("songList.batch.selected", { count: batch.selectedCount.value }) }}
              </span>
              <SDivider vertical />
              <SButton
                variant="ghost"
                size="small"
                :disabled="batch.selectedCount.value === 0"
                @click="batch.invertSelection"
              >
                <template #icon><IconLucideArrowLeftRight class="size-3.5" /></template>
                <span>{{ t("songList.batch.invert") }}</span>
              </SButton>
              <SButton
                variant="ghost"
                size="small"
                :disabled="batch.selectedCount.value === 0"
                @click="batch.addToQueue"
              >
                <template #icon><IconLucideListEnd class="size-3.5" /></template>
                <span>{{ t("songList.batch.addToQueue") }}</span>
              </SButton>
              <SButton
                v-if="source !== 'local' && source !== 'plugin' && settings.system.download.enabled"
                variant="ghost"
                size="small"
                :disabled="batch.selectedCount.value === 0"
                @click="batch.batchDownload"
              >
                <template #icon><IconLucideDownload class="size-3.5" /></template>
                <span>{{ t("songList.batch.download") }}</span>
              </SButton>
              <SButton
                v-if="source === 'local' || source === 'netease'"
                variant="ghost"
                size="small"
                :disabled="batch.selectedCount.value === 0"
                @click="openPicker(batch.selectedItems.value)"
              >
                <template #icon><IconLucideListPlus class="size-3.5" /></template>
                <span>{{ t("collection.addTo", { type: t("collection.playlist") }) }}</span>
              </SButton>
              <SButton
                v-if="batch.canRemove.value"
                variant="ghost"
                size="small"
                :disabled="batch.selectedCount.value === 0"
                @click="batch.batchRemove"
              >
                <template #icon><IconLucideListMinus class="size-3.5" /></template>
                <span>
                  {{ t("collection.removeFrom", { type: batch.collectionTypeLabel.value }) }}
                </span>
              </SButton>
              <SButton
                v-if="batch.canRemoveFromCloud.value"
                type="error"
                variant="ghost"
                size="small"
                :disabled="batch.selectedCount.value === 0"
                @click="batch.batchRemoveFromCloud"
              >
                <template #icon><IconLucideCloudOff class="size-3.5" /></template>
                <span>{{ t("cloud.removeAction") }}</span>
              </SButton>
              <SButton
                v-if="source === 'local'"
                type="error"
                variant="ghost"
                size="small"
                :disabled="batch.selectedCount.value === 0"
                @click="batch.batchDelete"
              >
                <template #icon><IconLucideTrash2 class="size-3.5" /></template>
                <span>{{ t("songList.context.deleteFile") }}</span>
              </SButton>
              <SDivider vertical />
              <SButton variant="ghost" size="small" @click="batch.exit">
                <template #icon><IconLucideX class="size-3.5" /></template>
                <span>{{ t("songList.batch.exit") }}</span>
              </SButton>
            </div>
            <!-- 普通模式 -->
            <div
              v-else
              class="flex items-center gap-3 text-sm text-on-surface-variant/60"
              :class="
                isCompactList
                  ? 'pl-3 pr-4 mx-3 h-9'
                  : 'pl-3 pr-6 mx-3 h-10 border-2 border-solid border-transparent'
              "
            >
              <div v-if="showIndex" class="w-8 shrink-0 flex items-center justify-center">
                <span>#</span>
              </div>
              <div class="flex-1 min-w-0">
                <SPopover
                  v-if="enableSort"
                  :side-offset="6"
                  trigger="click"
                  side="bottom"
                  align="start"
                  block
                >
                  <template #trigger>
                    <div
                      class="w-full h-full px-1.5 py-1 rounded-md cursor-pointer transition-colors hover:bg-on-surface/8"
                    >
                      {{ sortTitleText }}
                    </div>
                  </template>
                  <div class="w-60 flex flex-col gap-3 text-sm">
                    <div class="flex items-center gap-2 text-xs">
                      <IconArrowUpDown class="size-3.5" />
                      <span>{{ t("songList.sort.mode") }}</span>
                    </div>
                    <SRadioGroup v-model:value="sortField" size="small">
                      <SRadio value="none" :label="t('songList.sort.default')" />
                      <SRadio value="title" :label="t('songList.sort.byTitle')" />
                      <SRadio value="artist" :label="t('songList.sort.byArtist')" />
                      <SRadio value="album" :label="t('songList.sort.byAlbum')" />
                      <SRadio value="path" :label="t('songList.sort.byPath')" />
                      <SRadio value="duration" :label="t('songList.sort.byDuration')" />
                      <SRadio value="size" :label="t('songList.sort.bySize')" />
                      <SRadio value="mtime" :label="t('songList.sort.byMtime')" />
                      <SRadio value="ctime" :label="t('songList.sort.byCtime')" />
                      <SRadio value="track" :label="t('songList.sort.byTrack')" />
                    </SRadioGroup>

                    <div class="h-px bg-outline-variant/25" />

                    <div class="flex items-center gap-2 text-xs">
                      <IconArrowUpAz class="size-3.5" />
                      <span>{{ t("songList.sort.order") }}</span>
                    </div>
                    <SRadioGroup
                      v-model:value="sortOrder"
                      size="small"
                      :disabled="sortField === 'none'"
                    >
                      <SRadio value="asc" :label="t('songList.sort.asc')" />
                      <SRadio value="desc" :label="t('songList.sort.desc')" />
                    </SRadioGroup>
                  </div>
                </SPopover>
                <div v-else class="w-full h-full px-1.5 py-1">
                  {{ t("songList.title") }}
                </div>
              </div>
              <div v-if="showAlbum" class="flex-1 min-w-0">{{ t("songList.album") }}</div>
              <div class="w-7 shrink-0 text-center">{{ t("songList.actions") }}</div>
              <div v-if="showDuration" class="w-16 shrink-0 text-center">
                {{ t("songList.duration") }}
              </div>
              <div v-if="showSize" class="w-16 shrink-0 text-center">{{ t("songList.size") }}</div>
            </div>
          </div>
        </template>
        <!-- 滚动吸顶碟片标题 -->
        <template v-if="stickyDiscHeader" #sticky>
          <div
            class="mr-1.5 pb-1 bg-app"
            :style="
              stickyDiscOffset ? { transform: `translateY(${stickyDiscOffset}px)` } : undefined
            "
          >
            <div :class="discHeaderClass">
              <div v-if="showIndex" class="w-8 shrink-0" />
              <IconLucideDisc3 class="size-4 shrink-0 text-primary/70" aria-hidden="true" />
              <h2 class="min-w-0 flex-1 truncate text-sm font-semibold leading-4">
                {{ discTitle(stickyDiscHeader.disc) }}
              </h2>
              <span
                class="shrink-0 text-xs leading-4 whitespace-nowrap tabular-nums text-on-surface-variant/50"
                :class="showDuration || showSize ? 'w-16 text-center' : ''"
              >
                {{ t("common.totalSongs", { count: stickyDiscHeader.count }) }}
              </span>
            </div>
          </div>
        </template>
        <!-- 列表项 -->
        <template #default="{ item, index }: { item: Track; index: number }">
          <div v-if="discLayout?.headers.has(index)" class="pb-1">
            <div :class="discHeaderClass">
              <div v-if="showIndex" class="w-8 shrink-0" />
              <IconLucideDisc3 class="size-4 shrink-0 text-primary/70" aria-hidden="true" />
              <h2 class="min-w-0 flex-1 truncate text-sm font-semibold leading-4">
                {{ discTitle(discLayout.headers.get(index)!.disc) }}
              </h2>
              <span
                class="shrink-0 text-xs leading-4 whitespace-nowrap tabular-nums text-on-surface-variant/50"
                :class="showDuration || showSize ? 'w-16 text-center' : ''"
              >
                {{ t("common.totalSongs", { count: discLayout.headers.get(index)!.count }) }}
              </span>
            </div>
          </div>
          <div :class="isCompactList ? 'px-3' : 'px-3 pb-3'">
            <div
              data-song-item
              :class="trackRowClass(item)"
              @click="batch.active.value ? batch.toggle(item.id) : undefined"
              @dblclick="onTrackDblClick(item, index)"
              @contextmenu="contextTrack = item"
            >
              <!-- 序号 / 多选 -->
              <div
                v-if="showIndex"
                class="w-8 shrink-0 flex items-center justify-center relative"
                :class="
                  batch.active.value
                    ? ''
                    : playingId === item.id
                      ? 'text-primary'
                      : 'text-on-surface-variant'
                "
                @click.stop="
                  batch.active.value
                    ? batch.toggle(item.id)
                    : playingId === item.id
                      ? player.togglePlay()
                      : player.playNow(item, props.playbackContext)
                "
              >
                <!-- 多选模式 -->
                <SCheckbox
                  v-if="batch.active.value"
                  :checked="batch.selectedIds.value.has(item.id)"
                  size="small"
                  @update:checked="batch.toggle(item.id)"
                  @click.stop
                />
                <!-- 普通模式 -->
                <template v-else>
                  <span
                    v-if="playingId !== item.id"
                    class="font-bold tabular-nums group-hover:opacity-0 transition-opacity duration-300"
                    :class="isCompactList ? 'text-xs' : 'text-sm'"
                  >
                    {{
                      discLayout ? (albumDiscs?.trackNumbers.get(item.id) ?? index + 1) : index + 1
                    }}
                  </span>
                  <IconLucideMusic
                    v-else
                    class="size-5 group-hover:opacity-0 transition-opacity duration-300"
                  />
                  <div
                    class="absolute inset-0 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-[opacity,transform] duration-300 group-hover:scale-100 scale-80 cursor-pointer"
                  >
                    <IconLucidePause
                      v-if="playingId === item.id && status.isPlaying"
                      class="size-5"
                    />
                    <IconLucidePlay v-else class="size-5" />
                  </div>
                </template>
              </div>
              <!-- 信息 -->
              <div class="flex-1 min-w-0 flex items-center gap-3">
                <SImg
                  :src="item.cover"
                  :class="['shrink-0', isCompactList ? 'size-9 rounded-md' : 'size-12 rounded-lg']"
                />
                <div class="flex-1 min-w-0">
                  <div class="flex items-center gap-1.5 min-w-0">
                    <span
                      :class="[
                        'font-medium truncate',
                        isCompactList ? 'text-sm' : 'text-base',
                        playingId === item.id ? 'text-primary' : '',
                      ]"
                    >
                      {{ item.title }}
                    </span>
                    <IconSpExplicit
                      v-if="item.explicit && !settings.preset.hideExplicitTag"
                      :aria-label="t('songList.explicitTagLabel')"
                      class="shrink-0 self-center"
                      :class="[
                        isCompactList ? 'size-3.5' : 'size-4',
                        playingId === item.id ? 'text-primary/60' : 'text-on-surface-variant/55',
                      ]"
                    />
                    <IconLucideCloud
                      v-if="item.cloud"
                      class="size-3.5 shrink-0 self-center"
                      :class="
                        playingId === item.id ? 'text-primary/60' : 'text-on-surface-variant/60'
                      "
                    />
                    <button
                      v-if="hasMvEntry(item)"
                      type="button"
                      :aria-label="t('mv.open')"
                      class="inline-flex h-4.5 shrink-0 self-center cursor-pointer items-center justify-center rounded border border-solid border-current bg-transparent px-1 text-[10px] font-semibold leading-none transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
                      :class="
                        playingId === item.id
                          ? 'text-primary/60 hover:text-primary'
                          : 'text-on-surface-variant/60 hover:text-primary'
                      "
                      @click.stop="openMv(item)"
                    >
                      MV
                    </button>
                    <span
                      v-if="item.comment && settings.preset.showSubtitle"
                      class="flex-1 min-w-0 text-base truncate"
                      :class="
                        playingId === item.id ? 'text-primary/60' : 'text-on-surface-variant/60'
                      "
                    >
                      ({{ item.comment }})
                    </span>
                  </div>
                  <div
                    :class="[
                      'truncate flex items-center gap-1',
                      isCompactList ? 'text-xs mt-0.5' : 'text-sm mt-1',
                      playingId === item.id ? 'text-primary/70' : 'text-on-surface-variant',
                    ]"
                  >
                    <span
                      v-if="localMatchOf(item)"
                      v-tooltip="t('songList.localExists')"
                      class="inline-flex h-[18px] shrink-0 items-center rounded px-1 text-[10px] font-bold leading-none text-sky-500 ring-1 ring-inset ring-sky-500/35 dark:text-sky-300 dark:ring-sky-300/40"
                    >
                      {{ t("songList.localExists") }}
                    </span>
                    <QualityTag
                      v-if="rowQuality(item).quality && !settings.preset.hideQualityTag"
                      v-bind="rowQuality(item)"
                      class="h-[18px]"
                    />
                    <span
                      v-if="item.fee === 1 && !settings.preset.hideVipTag"
                      class="inline-flex h-[18px] shrink-0 items-center rounded border border-solid border-red-400/40 px-1 text-[10px] font-bold leading-none text-red-400"
                    >
                      VIP
                    </span>
                    <span
                      v-else-if="item.fee === 4 && !settings.preset.hideVipTag"
                      class="inline-flex h-[18px] shrink-0 items-center rounded border border-solid border-red-400/40 px-1 text-[10px] font-bold leading-none text-red-400"
                    >
                      EP
                    </span>
                    <span class="truncate">
                      <template v-for="(artist, i) in item.artists" :key="artist.id ?? i">
                        <span
                          class="transition-opacity"
                          :class="
                            isArtistLinkable(item, artist)
                              ? 'cursor-pointer hover:opacity-70'
                              : 'opacity-50'
                          "
                          @click.stop="goArtist(item, artist)"
                        >
                          {{ artist.name }}
                        </span>
                        <span v-if="i < item.artists.length - 1" class="mx-0.5 opacity-50">/</span>
                      </template>
                      <span v-if="!item.artists?.length" class="opacity-50">
                        {{ t("playlist.unknownArtist") }}
                      </span>
                    </span>
                  </div>
                </div>
              </div>
              <!-- 专辑 -->
              <div
                v-if="showAlbum"
                class="flex-1 min-w-0 truncate text-sm"
                :class="playingId === item.id ? 'text-primary/70' : 'text-on-surface'"
              >
                <span
                  class="transition-opacity"
                  :class="isAlbumLinkable(item) ? 'cursor-pointer hover:opacity-70' : 'opacity-50'"
                  @click.stop="goAlbum(item)"
                >
                  {{ item.album?.name || t("collection.unknownAlbum") }}
                </span>
              </div>
              <!-- 收藏 -->
              <div
                v-if="!batch.active.value && item.source !== 'plugin'"
                class="w-7 shrink-0 flex items-center justify-center"
                @click.stop
              >
                <SButton
                  type="primary"
                  variant="text"
                  circle
                  :size="28"
                  :icon-size="20"
                  :disabled="!fav.isSupported(item)"
                  @click="fav.toggle(item)"
                >
                  <template #icon>
                    <SIconSwap :active="fav.isLiked(item)">
                      <template #on><IconFavorite /></template>
                      <template #off><IconFavoriteOutline /></template>
                    </SIconSwap>
                  </template>
                </SButton>
              </div>
              <div v-else class="w-7 shrink-0" />
              <!-- 时长 -->
              <div
                v-if="showDuration"
                class="w-16 shrink-0 text-center text-sm tabular-nums"
                :class="playingId === item.id ? 'text-primary/60' : 'text-on-surface-variant'"
              >
                {{ formatTime(item.duration) }}
              </div>
              <!-- 文件大小 -->
              <div
                v-if="showSize"
                class="w-16 shrink-0 text-center text-sm tabular-nums"
                :class="playingId === item.id ? 'text-primary/60' : 'text-on-surface-variant'"
              >
                {{ item.fileSize ? formatFileSize(item.fileSize) : "" }}
              </div>
            </div>
          </div>
        </template>
        <template #footer>
          <slot name="footer">
            <div
              v-if="sortedItems.length > 0 && loadingMore"
              class="py-3 flex items-center justify-center gap-2 text-sm text-on-surface-variant/50"
            >
              <SLoading class="size-3.5 text-primary/70 shrink-0" />
              <span>{{ t("common.loading") }}</span>
            </div>
            <div
              v-else-if="sortedItems.length > 0 && !hasMore"
              class="py-3 text-center text-sm text-on-surface-variant/40"
            >
              {{ t("common.noMore") }}
            </div>
          </slot>
        </template>
      </SVirtualList>
    </SContextMenu>
    <!-- 浮动按钮 -->
    <div
      class="absolute right-6 z-20 flex flex-col gap-3 transition-[bottom] duration-300"
      :class="isFloatingPlayerBar ? 'bottom-26' : 'bottom-5'"
    >
      <!-- 回到顶部 -->
      <Transition name="fade">
        <div
          v-if="canScrollTop && !batch.active.value"
          class="rounded-full bg-surface-panel backdrop-blur-2xl backdrop-saturate-150 shadow-lg border border-solid border-primary/10"
        >
          <SButton
            type="primary"
            variant="bordered"
            circle
            :size="40"
            @click="virtualListRef?.scrollTo(0)"
          >
            <template #icon>
              <IconLucideArrowUp class="size-4.5" />
            </template>
          </SButton>
        </div>
      </Transition>
      <!-- 定位歌曲 -->
      <Transition name="fade">
        <div
          v-if="playingIndex >= 0 && !batch.active.value"
          class="rounded-full bg-surface-panel backdrop-blur-2xl backdrop-saturate-150 shadow-lg border border-solid border-primary/10"
        >
          <SButton type="primary" variant="bordered" circle :size="40" @click="scrollToPlaying">
            <template #icon>
              <IconLucideLocate class="size-4.5" />
            </template>
          </SButton>
        </div>
      </Transition>
    </div>
    <!-- 删除确认弹窗 -->
    <SDialog v-model:open="deleteConfirmOpen" :title="deleteDialogTitle">
      <p class="text-sm text-on-surface-variant">{{ deleteDialogContent }}</p>
      <template #footer>
        <SButton variant="secondary" @click="batch.cancelDelete">{{ t("common.cancel") }}</SButton>
        <SButton type="error" @click="batch.confirmDelete">{{ t("common.confirm") }}</SButton>
      </template>
    </SDialog>
    <!-- 添加到歌单 -->
    <PlaylistPickerDialog v-model:open="pickerOpen" :mode="pickerMode" :tracks="pickerTracks" />
    <!-- 编辑元数据 -->
    <TagEditorDialog v-model:open="tagEditorOpen" :track="tagEditorTrack" />
    <!-- 手动换源 -->
    <SourceSwitchDialog v-model:open="sourceSwitchOpen" :track="sourceSwitchTrack" />
    <!-- 云盘歌曲信息纠错 -->
    <CloudMatchDialog v-model:open="cloudMatchOpen" :track="cloudMatchTrack" />
  </div>
</template>
