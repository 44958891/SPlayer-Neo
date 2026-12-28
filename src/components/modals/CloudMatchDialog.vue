<script setup lang="ts">
/**
 * 云盘歌曲信息纠错弹窗：搜索目标歌曲，点选即向官方提交纠正
 *
 * 云盘条目身份（文件/上传信息）保持不动，仅纠正云端歌曲匹配；
 * 提交成功与否以官方回包为准，失败明确报错不伪成功，随后由 store 拉官方列表刷新
 *
 * 视觉对齐 SourceSwitchDialog：SInput 搜索框 + 候选行（封面 + 标题/歌手·专辑 + 标签 + 时长）
 */
import type { Track } from "@shared/types/player";
import { searchSongs } from "@/apis/search";
import { useUserStore } from "@/stores/user";
import { toast } from "@/composables/useToast";
import { formatTime } from "@/utils/time";
import IconLucideSearch from "~icons/lucide/search";
import SDialog from "@/components/ui/SDialog.vue";
import SInput from "@/components/ui/SInput.vue";
import SButton from "@/components/ui/SButton.vue";
import SImg from "@/components/ui/SImg.vue";
import STag from "@/components/ui/STag.vue";
import SLoading from "@/components/ui/SLoading.vue";

const props = defineProps<{ open: boolean; track: Track | null }>();
const emit = defineEmits<{ "update:open": [value: boolean] }>();

const { t } = useI18n();
const user = useUserStore();

/** 每次搜索取几条 */
const SEARCH_LIMIT = 20;

const keyword = ref("");
const searching = ref(false);
/** 正在提交纠错的候选 id，防止重复提交 */
const applyingId = ref("");
const items = ref<Track[]>([]);
/** 搜索代次：新搜索或离页即失效，晚到的旧回包直接丢弃 */
let searchToken = 0;

const buildQuery = (track: Track): string => {
  const artist = track.artists
    .map((a) => a.name)
    .filter(Boolean)
    .join("/");
  return artist ? `${track.title} ${artist}` : track.title;
};

/** 站内搜索目标歌曲 */
const searchAll = async (): Promise<void> => {
  const token = ++searchToken;
  const query = keyword.value.trim();
  if (!query) return;
  searching.value = true;
  try {
    const result = await searchSongs("netease", query, 0, SEARCH_LIMIT);
    if (token !== searchToken) return;
    items.value = result.items;
  } catch (err) {
    if (token !== searchToken) return;
    items.value = [];
    toast.error(err instanceof Error && err.message ? err.message : t("cloud.match.failed"));
  } finally {
    if (token === searchToken) searching.value = false;
  }
};

watch(
  () => props.open,
  (open) => {
    // 离页立即使在途搜索与提交作废
    searchToken += 1;
    if (!open) return;
    keyword.value = props.track ? buildQuery(props.track) : "";
    items.value = [];
    searching.value = false;
    applyingId.value = "";
    if (props.track) void searchAll();
  },
);

/** 与原云盘曲目已是同一匹配 */
const isCurrentMatch = (item: Track): boolean => !!props.track && item.id === props.track.id;

/**
 * 点选候选提交纠错，仅传 sid/asid
 * @param item - 选中的候选曲目
 */
const applyMatch = async (item: Track): Promise<void> => {
  const source = props.track;
  if (!source || isCurrentMatch(item) || applyingId.value) return;
  if (!user.isLoggedIn) {
    toast.warning(t("cloud.match.needLogin"));
    return;
  }
  applyingId.value = item.id;
  try {
    await user.matchCloudTrack(source.id, item.id);
    toast.success(t("cloud.match.success"));
    emit("update:open", false);
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : t("cloud.match.failed");
    toast.error(message);
  } finally {
    applyingId.value = "";
  }
};

const reSearch = (): void => {
  if (searching.value) return;
  void searchAll();
};

const close = (): void => emit("update:open", false);
</script>

<template>
  <SDialog
    :open="open"
    :title="t('cloud.match.action')"
    width="560px"
    @update:open="(value) => emit('update:open', value)"
  >
    <div class="flex flex-col gap-3 pb-1">
      <!-- 原云盘曲目 -->
      <div v-if="track" class="flex items-center gap-2.5 p-1.5 rounded-md bg-on-surface/5">
        <SImg :src="track.cover" class="size-10 shrink-0 rounded-md overflow-hidden" />
        <div class="flex flex-col min-w-0 flex-1">
          <span class="text-sm truncate">{{ track.title }}</span>
          <span class="text-xs text-on-surface-variant/70 truncate">
            {{ track.artists.map((artist) => artist.name).join(" / ") }}
            <template v-if="track.album?.name">· {{ track.album.name }}</template>
          </span>
        </div>
        <STag type="default" variant="soft" size="tiny" class="shrink-0">
          {{ t("cloud.match.source") }}
        </STag>
      </div>

      <div class="flex items-center gap-2">
        <SInput
          v-model="keyword"
          :placeholder="t('cloud.match.searchPlaceholder')"
          :disabled="searching"
          clearable
          class="flex-1"
          @keydown.enter="reSearch"
        >
          <template #prefix>
            <IconLucideSearch class="size-4 shrink-0 text-on-surface-variant/50" />
          </template>
        </SInput>
        <SButton variant="secondary" :disabled="searching" @click="reSearch">
          {{ t("common.search") }}
        </SButton>
      </div>

      <div class="h-80 overflow-y-auto flex flex-col gap-0.5 -mx-1 px-1">
        <div v-if="searching && items.length === 0" class="h-full flex items-center justify-center">
          <SLoading class="size-5 text-primary/70" />
        </div>
        <div
          v-else-if="items.length === 0"
          class="h-full flex items-center justify-center text-sm text-on-surface-variant/50"
        >
          {{ t("cloud.match.noResult") }}
        </div>
        <template v-else>
          <div
            v-for="item in items"
            :key="item.id"
            role="button"
            tabindex="0"
            class="flex items-center gap-2.5 p-1.5 rounded-md transition-colors"
            :class="
              isCurrentMatch(item)
                ? 'cursor-default opacity-60'
                : 'cursor-pointer hover:bg-on-surface/8'
            "
            @click="applyMatch(item)"
            @keydown.enter="applyMatch(item)"
          >
            <SImg :src="item.cover" class="size-10 shrink-0 rounded-md overflow-hidden" />
            <div class="flex flex-col min-w-0 flex-1">
              <span class="text-sm truncate">{{ item.title }}</span>
              <span class="text-xs text-on-surface-variant/70 truncate">
                {{ item.artists.map((artist) => artist.name).join(" / ") }}
                <template v-if="item.album?.name">· {{ item.album.name }}</template>
              </span>
            </div>
            <SLoading v-if="applyingId === item.id" class="size-4 text-primary/70 shrink-0" />
            <STag
              v-else-if="isCurrentMatch(item)"
              type="success"
              variant="soft"
              size="tiny"
              class="shrink-0"
            >
              {{ t("cloud.match.current") }}
            </STag>
            <span class="text-xs text-on-surface-variant/70 tabular-nums shrink-0 w-9 text-right">
              {{ formatTime(item.duration) }}
            </span>
          </div>
        </template>
      </div>
    </div>
    <template #footer>
      <SButton variant="tertiary" @click="close">{{ t("common.close") }}</SButton>
    </template>
  </SDialog>
</template>
