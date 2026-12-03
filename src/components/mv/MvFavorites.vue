<script setup lang="ts">
import { mvKey, type MvFavorite, type MvReference } from "@shared/types/mv";
import { PLATFORM_NAME } from "@shared/types/platform";
import { useMvFavoritesStore } from "@/stores/mvFavorites";
import { toast } from "@/composables/useToast";
import { dialog } from "@/composables/useDialog";
import { formatDate } from "@/utils/time";
import IconLucideFilm from "~icons/lucide/clapperboard";
import IconLucideTrash2 from "~icons/lucide/trash-2";

const emit = defineEmits<{
  /** 点击收藏项，交给父页跳转 MV 详情 */
  select: [reference: MvReference];
}>();

const { t } = useI18n();
const store = useMvFavoritesStore();

/** 首次加载失败信息（与空态区分，支持重试） */
const loadError = ref("");

/**
 * 加载收藏列表；失败落错误态可重试
 */
const load = async (): Promise<void> => {
  loadError.value = "";
  try {
    await store.load();
  } catch (err) {
    loadError.value = err instanceof Error ? err.message : t("mv.favoritesLoadError");
  }
};

onMounted(() => void load());

/**
 * 二次确认后取消收藏
 * @param item - 待移除的收藏项
 */
const requestRemove = async (item: MvFavorite): Promise<void> => {
  const confirmed = await dialog.confirm({
    title: t("mv.removeConfirmTitle"),
    content: t("mv.removeConfirmContent", { title: item.title }),
    type: "warning",
  });
  if (!confirmed) return;
  try {
    await store.remove(item);
  } catch (err) {
    toast.error(err instanceof Error ? err.message : t("mv.favoriteFailed"));
  }
};
</script>

<template>
  <div class="flex h-full min-h-0 flex-col">
    <div class="flex-1 min-h-0 overflow-y-auto pr-1">
      <div
        v-if="loadError && store.favorites.length === 0"
        class="flex h-full flex-col items-center justify-center gap-3 text-on-surface-variant"
      >
        <div class="text-sm">{{ loadError }}</div>
        <SButton variant="outline" @click="load">{{ t("common.retry") }}</SButton>
      </div>
      <div
        v-else-if="store.favorites.length === 0 && store.loading"
        class="flex h-full flex-col items-center justify-center gap-3 text-on-surface-variant/60"
      >
        <SLoading class="text-4xl text-primary/70" />
        <div class="text-sm">{{ t("common.loading") }}</div>
      </div>
      <div
        v-else-if="store.favorites.length === 0"
        class="flex h-full flex-col items-center justify-center text-on-surface-variant/60"
      >
        <div class="text-center">
          <IconLucideFilm class="mx-auto mb-4 size-14 opacity-30" />
          <div class="text-sm">{{ t("mv.favoritesEmpty") }}</div>
        </div>
      </div>
      <div v-else class="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
        <SCard v-for="item in store.favorites" :key="mvKey(item)" size="small" radius="lg">
          <div
            class="group relative cursor-pointer"
            @click="emit('select', { source: item.source, vid: item.vid })"
          >
            <SImg
              v-if="item.cover"
              :src="item.cover"
              :alt="item.title"
              class="aspect-video w-full rounded-md object-cover ring-1 ring-black/10 dark:ring-white/10"
            />
            <div
              v-else
              class="flex aspect-video w-full items-center justify-center rounded-md bg-on-surface/5 text-on-surface-variant/40"
            >
              <IconLucideFilm class="size-8" />
            </div>
            <div class="mt-2 flex items-start justify-between gap-2">
              <div class="min-w-0">
                <div v-tooltip="item.title" class="truncate text-sm font-medium">
                  {{ item.title }}
                </div>
                <div class="mt-0.5 truncate text-xs text-on-surface-variant">
                  {{ item.artists.map((artist) => artist.name).join(" / ") }}
                </div>
                <div class="mt-0.5 text-xs text-on-surface-variant/60">
                  {{ PLATFORM_NAME[item.source] }} · {{ formatDate(item.createdAt) }}
                </div>
              </div>
              <SButton
                v-tooltip="t('mv.removeFavorite')"
                class="shrink-0 opacity-0 transition-opacity group-hover:opacity-100"
                variant="ghost"
                circle
                size="small"
                :aria-label="t('mv.removeFavorite')"
                @click.stop="requestRemove(item)"
              >
                <template #icon><IconLucideTrash2 /></template>
              </SButton>
            </div>
          </div>
        </SCard>
      </div>
    </div>
  </div>
</template>
