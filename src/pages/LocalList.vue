<script setup lang="ts">
defineOptions({ name: "LocalList" });

import type { CoverItem } from "@/types/artist";
import type { SSelectOption } from "@/components/ui/SSelect.vue";
import type { DropdownMenuItem } from "@/components/ui/SDropdownMenu.vue";
import type { AlbumSummary, ArtistSummary } from "@shared/types/library";
import { useLibraryStore } from "@/stores/library";
import CoverList from "@/components/list/CoverList.vue";
import ArtistAvatarDialog from "@/components/library/ArtistAvatarDialog.vue";
import { navigateToAlbum, navigateToArtist } from "@/utils/navigate";
import {
  cancelQueue,
  enqueueMissing,
  lookupRecords,
  prioritizeVisible,
  refreshRecord,
  setLocked,
} from "@/services/artistAvatarResolver";
import { toast } from "@/composables/useToast";
import IconLucideUsers from "~icons/lucide/users";
import IconLucideUserRound from "~icons/lucide/user-round";
import IconLucideMusic from "~icons/lucide/music";
import IconLucideDisc3 from "~icons/lucide/disc-3";
import IconLucideArrowUpDown from "~icons/lucide/arrow-up-down";
import IconLucideUserRoundPlus from "~icons/lucide/user-round-plus";
import IconLucideRefreshCw from "~icons/lucide/refresh-cw";
import IconLucideImagePlus from "~icons/lucide/image-plus";
import IconLucideLock from "~icons/lucide/lock";
import IconLucideLockOpen from "~icons/lucide/lock-open";

type Mode = "artist" | "album";
type SortMode = "default" | "name" | "trackCount";

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const libraryStore = useLibraryStore();
const { artistAvatars } = storeToRefs(libraryStore);

const mode: Mode = route.name === "album-list" ? "album" : "artist";

const sortMode = ref<SortMode>("default");
const searchQuery = ref("");

const sortOptions = computed<SSelectOption[]>(() => [
  { value: "default", label: t("songList.sort.default") },
  { value: "name", label: t("songList.sort.byName") },
  { value: "trackCount", label: t("songList.sort.byTrackCount") },
]);

const source = shallowRef<ArtistSummary[] | AlbumSummary[]>([]);

/** 组装最终列表 */
const items = computed<CoverItem[]>(() => {
  const list: CoverItem[] =
    mode === "artist"
      ? source.value.map((item: ArtistSummary) => ({
          id: encodeURIComponent(item.name),
          title: item.name,
          cover: artistAvatars.value[item.name.trim().toLowerCase()] ?? item.cover,
          subtitle: t("common.totalSongs", { count: item.trackCount }),
          trackCount: item.trackCount,
        }))
      : (source.value as AlbumSummary[]).map((item) => ({
          id: encodeURIComponent(item.name),
          title: item.name,
          cover: item.cover,
          subtitle: item.artist || t("song.unknownArtist"),
          trackCount: item.trackCount,
        }));
  if (sortMode.value === "name") {
    list.sort((a, b) => a.title.localeCompare(b.title));
  } else if (sortMode.value === "trackCount") {
    list.sort((a, b) => b.trackCount - a.trackCount || a.title.localeCompare(b.title));
  }
  const query = searchQuery.value.trim().toLowerCase();
  return query ? list.filter((item) => item.title.toLowerCase().includes(query)) : list;
});

const config = computed(() =>
  mode === "artist"
    ? {
        title: t("artist.label"),
        countIcon: IconLucideUsers,
        countLabel: t("artist.totalArtists", { count: items.value.length }),
        emptyIcon: IconLucideUserRound,
        coverType: "artist" as const,
        minSize: 120,
        selectWidth: "w-32",
      }
    : {
        title: t("album.label"),
        countIcon: IconLucideDisc3,
        countLabel: t("common.totalAlbums", { count: items.value.length }),
        emptyIcon: IconLucideDisc3,
        coverType: "default" as const,
        minSize: 140,
        selectWidth: "w-40",
      },
);

const handleClick = (item: CoverItem): void => {
  if (mode === "artist") navigateToArtist(item.title);
  else navigateToAlbum(item.title);
};

/** 歌手名列表（展示顺序） */
const artistNames = computed(() =>
  mode === "artist" ? source.value.map((item) => (item as ArtistSummary).name) : [],
);

/** 当前可见的歌手名（可见优先解析用） */
let visibleNames: string[] = [];

/** 头像对话框状态 */
const avatarDialogOpen = ref(false);
const avatarDialogMode = ref<"batch" | "single">("batch");
const avatarDialogArtist = ref<string | undefined>(undefined);

/** 缺头像的歌手数（批量按钮提示，以图为准，锁定无图与 stale 不算缺失） */
const missingCount = computed(
  () =>
    artistNames.value.filter((name) => {
      const record = libraryStore.getArtistAvatarRecord(name);
      return !record?.avatar && !record?.locked;
    }).length,
);

/** 页面激活态与激活代次：离页不排队，lookup 完成后才入队 */
const isPageActive = ref(true);
let activationEpoch = 0;

/** 可见集合变化：可见项插队并补充入队（只喂可见项，不全量抓取） */
const handleVisibleChange = (visible: CoverItem[]): void => {
  if (mode !== "artist") return;
  visibleNames = visible.map((item) => item.title);
  if (!isPageActive.value) return;
  prioritizeVisible(visibleNames);
  enqueueMissing(visibleNames);
};

/** 歌手列表右键菜单 */
const contextItem = shallowRef<CoverItem | null>(null);
const contextRecord = computed(() =>
  contextItem.value ? libraryStore.getArtistAvatarRecord(contextItem.value.title) : undefined,
);

const contextMenuItems = computed<DropdownMenuItem[]>(() => {
  if (mode !== "artist" || !contextItem.value) return [];
  return [
    {
      key: "refresh",
      label: t("library.artistAvatar.menuRefresh"),
      icon: IconLucideRefreshCw,
    },
    {
      key: "change",
      label: t("library.artistAvatar.menuChange"),
      icon: IconLucideImagePlus,
    },
    {
      key: "lock",
      label: contextRecord.value?.locked
        ? t("library.artistAvatar.menuUnlock")
        : t("library.artistAvatar.menuLock"),
      icon: contextRecord.value?.locked ? IconLucideLockOpen : IconLucideLock,
    },
  ];
});

/** 右键菜单动作（busy 互斥 + 失败明确提示） */
const contextBusy = ref(false);
const handleContextSelect = async (key: string): Promise<void> => {
  const item = contextItem.value;
  if (!item || contextBusy.value) return;
  const name = item.title;
  contextBusy.value = true;
  try {
    if (key === "refresh") {
      const record = await refreshRecord(name);
      if (record?.locked) {
        toast.info(t("library.artistAvatar.lockedNoOverwrite"));
      } else if (record) {
        toast.success(
          record.status === "ready"
            ? t("library.artistAvatar.toastRefreshed")
            : t("library.artistAvatar.toastRefreshMiss"),
        );
      }
    } else if (key === "change") {
      avatarDialogArtist.value = name;
      avatarDialogMode.value = "single";
      avatarDialogOpen.value = true;
    } else if (key === "lock") {
      const next = !(contextRecord.value?.locked ?? false);
      const record = await setLocked(name, next);
      if (record) {
        toast.success(
          next ? t("library.artistAvatar.toastLocked") : t("library.artistAvatar.toastUnlocked"),
        );
      }
    }
  } catch {
    toast.error(t("library.artistAvatar.toastActionFailed"));
  } finally {
    contextBusy.value = false;
  }
};

/** 打开批量补齐对话框 */
const openBatchDialog = (): void => {
  avatarDialogArtist.value = undefined;
  avatarDialogMode.value = "batch";
  avatarDialogOpen.value = true;
};

/**
 * 入场调度：先 lookup 持久记录（不发网络），完成且仍激活才补入队
 *
 * lookup 失败不排队，回页或下次可见时重试
 */
const scheduleVisible = async (): Promise<void> => {
  const epoch = activationEpoch;
  const names = artistNames.value;
  if (names.length === 0) return;
  try {
    await lookupRecords(names);
  } catch {
    return;
  }
  if (!isPageActive.value || epoch !== activationEpoch) return;
  prioritizeVisible(visibleNames);
  enqueueMissing(visibleNames);
};

/** 列表请求代次：离页或新请求使迟到响应失效 */
let listEpoch = 0;

/** 从当前曲库重取聚合列表，激活期间才应用最新结果 */
const refreshList = async (): Promise<void> => {
  const epoch = ++listEpoch;
  try {
    const list =
      mode === "artist" ? await libraryStore.getArtistList() : await libraryStore.getAlbumList();
    if (!isPageActive.value || epoch !== listEpoch) return;
    source.value = list;
    if (mode === "artist") void scheduleVisible();
  } catch {
    if (isPageActive.value && epoch === listEpoch) {
      toast.error(t("stats.loadFailed"));
    }
  }
};

// KeepAlive：首次进入与回页重取聚合列表，避免专辑和歌手数量停留在首次加载值
onActivated(() => {
  activationEpoch += 1;
  isPageActive.value = true;
  void refreshList();
});

watch(
  () => libraryStore.tracks,
  () => {
    if (isPageActive.value) void refreshList();
  },
  { flush: "post" },
);

onDeactivated(() => {
  isPageActive.value = false;
  listEpoch += 1;
  if (mode !== "artist") return;
  avatarDialogOpen.value = false;
  cancelQueue();
});

onBeforeUnmount(() => {
  if (mode === "artist") cancelQueue();
});
</script>

<template>
  <div class="flex flex-col h-full">
    <div class="shrink-0 px-5 pb-2">
      <div class="flex items-center justify-between gap-4 mt-2 mb-4">
        <div class="flex items-baseline gap-4">
          <h1 class="text-3xl font-bold text-on-surface text-balance">{{ config.title }}</h1>
          <span
            v-if="source.length > 0"
            class="flex items-center gap-1 text-sm text-on-surface-variant/50"
          >
            <component :is="config.countIcon" class="size-3.5" />
            {{ config.countLabel }}
          </span>
        </div>
        <div
          v-if="source.length > 0"
          class="flex items-center gap-2 text-sm text-on-surface-variant/70"
        >
          <SInput
            v-model="searchQuery"
            :placeholder="t('common.search')"
            :aria-label="
              t(
                mode === 'artist'
                  ? 'library.artistSearchPlaceholder'
                  : 'library.albumSearchPlaceholder',
              )
            "
            clearable
            round
            class="w-40 focus-within:w-56"
            data-search-input
          >
            <template #prefix>
              <IconLucideSearch class="size-4 text-on-surface-variant/40 shrink-0" />
            </template>
          </SInput>
          <SButton
            v-if="mode === 'artist'"
            variant="secondary"
            class="shrink-0"
            @click="openBatchDialog"
          >
            <template #icon><IconLucideUserRoundPlus /></template>
            {{
              missingCount > 0
                ? t("library.artistAvatar.batchBtnCount", { count: missingCount })
                : t("library.artistAvatar.batchBtn")
            }}
          </SButton>
          <IconLucideArrowUpDown class="size-3.5 shrink-0" />
          <span class="shrink-0">{{ t("songList.sort.mode") }}</span>
          <div :class="[config.selectWidth, 'shrink-0']">
            <SSelect v-model="sortMode" :options="sortOptions" />
          </div>
        </div>
      </div>
    </div>
    <div class="flex-1 min-h-0">
      <SContextMenu
        v-if="items.length > 0 && mode === 'artist'"
        :items="contextMenuItems"
        @select="handleContextSelect"
      >
        <CoverList
          :items="items"
          :type="config.coverType"
          :min-size="config.minSize"
          :padding-x="20"
          :padding-bottom="24"
          @click="handleClick"
          @contextmenu="contextItem = $event"
          @visible-change="handleVisibleChange"
        />
      </SContextMenu>
      <CoverList
        v-else-if="items.length > 0"
        :items="items"
        :type="config.coverType"
        :min-size="config.minSize"
        :padding-x="20"
        :padding-bottom="24"
        @click="handleClick"
      />
      <div
        v-else-if="searchQuery.trim() && source.length > 0"
        class="h-full flex items-center justify-center text-on-surface-variant/50"
      >
        {{ t(mode === "artist" ? "library.artistSearchEmpty" : "library.albumSearchEmpty") }}
      </div>
      <div v-else class="h-full flex items-center justify-center">
        <div class="text-center text-on-surface-variant/50">
          <component :is="config.emptyIcon" class="size-12 mx-auto mb-3 opacity-30" />
          <div class="text-sm mb-1">{{ t("library.noLocalData") }}</div>
          <div class="text-xs mb-4 opacity-70">{{ t("library.noLocalDataHint") }}</div>
          <SButton type="primary" variant="secondary" @click="router.push('/library')">
            <template #icon><IconLucideMusic /></template>
            {{ t("library.goLibrary") }}
          </SButton>
        </div>
      </div>
    </div>
    <ArtistAvatarDialog
      v-model:open="avatarDialogOpen"
      :mode="avatarDialogMode"
      :artist-name="avatarDialogArtist"
      :artists="mode === 'artist' ? (source as ArtistSummary[]) : []"
    />
  </div>
</template>
