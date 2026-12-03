<script setup lang="ts">
import type { CommentSource, CommentTab, MusicCommentPage } from "@shared/types/comment";
import { useStatusStore } from "@/stores/status";
import { toast } from "@/composables/useToast";
import { formatDate } from "@/utils/time";
import IconLucideThumbsUp from "~icons/lucide/thumbs-up";

const { t } = useI18n();
const status = useStatusStore();

const sources = shallowRef<CommentSource[]>([]);
const sourceId = ref("");
const activeTab = ref<"hot" | "new">("hot");
const loadingCount = ref(0);
/** 来源列表加载失败信息（与各 tab 的评论错误分开） */
const sourcesError = ref("");
/** 各 tab 独立的错误信息，hot 失败不影响 new */
const errors = reactive<Record<"hot" | "new", string>>({ hot: "", new: "" });
const listScrollRef = ref<HTMLElement | null>(null);
let loadingEpoch = 0;
/** 打开代数：关闭/重开/重载来源时递增，丢弃迟到响应 */
let openEpoch = 0;
let suppressSourceRefresh = false;
const pages = reactive<Record<"hot" | "new", MusicCommentPage>>({
  hot: { list: [], total: 0, page: 1, limit: 20 },
  new: { list: [], total: 0, page: 1, limit: 20 },
});
const pageCursors = reactive<Record<"hot" | "new", Record<number, string>>>({
  hot: { 1: "" },
  new: { 1: "" },
});
const requestTokens = reactive<Record<"hot" | "new", number>>({
  hot: 0,
  new: 0,
});
/** 最近一次请求的页码（失败时重试仍取该页，避免退回上一页丢 cursor） */
const pendingPages = reactive<Record<"hot" | "new", number>>({
  hot: 1,
  new: 1,
});

const sourceOptions = computed(() =>
  sources.value.map((source) => ({ value: source.id, label: source.name })),
);
const selectedSource = computed(() => sources.value.find((source) => source.id === sourceId.value));
const supportedTabs = computed<CommentTab[]>(() => selectedSource.value?.tabs ?? ["hot", "new"]);
const tabs = computed(() =>
  supportedTabs.value.map((key) => ({
    key,
    label: `${t(`comments.${key}`)} (${pages[key].total})`,
  })),
);

const loading = computed(() => loadingCount.value > 0);
const page = computed(() => pages[activeTab.value]);
/** 当前激活 tab 的错误信息 */
const activeError = computed(() => errors[activeTab.value]);
const maxPage = computed(() =>
  Math.max(1, Math.ceil(page.value.total / Math.max(1, page.value.limit))),
);
/** 是否还有下一页：后端显式 hasMore=false 优先关闭，其余按 total/游标判断 */
const canNext = computed(() => {
  if (page.value.hasMore === false) return false;
  return (
    page.value.page < maxPage.value ||
    page.value.hasMore === true ||
    Boolean(pageCursors[activeTab.value][page.value.page + 1])
  );
});

/**
 * 生成请求上下文键（曲目 + 来源），用于丢弃换曲/换源后的迟到响应
 * @param track - 当前曲目
 * @param source - 评论源 id
 * @returns 上下文键字符串
 */
const makeContextKey = (track: { id: string; extId?: string; source: string }, source: string) =>
  `${track.source}\n${track.id}\n${track.extId ?? ""}\n${source}`;

/**
 * 加载评论源列表并选中首选源
 * 先把结果落在本地变量，校验 openEpoch 未过期后才写入状态，避免关闭后的迟到响应改状态
 * @param epoch - 打开时捕获的代数
 * @returns true 表示结果已写入状态；false 表示已过期应丢弃
 */
const loadSources = async (epoch: number): Promise<boolean> => {
  const list = await window.api.comments.sources();
  if (epoch !== openEpoch || !status.commentsOpen) return false;
  const track = status.commentsTrack;
  const preferred = list.find((source) => source.platform === track?.source);
  const nextSource =
    preferred?.id ||
    (list.some((source) => source.id === sourceId.value) ? sourceId.value : "") ||
    list[0]?.id ||
    "";
  suppressSourceRefresh = true;
  sources.value = list;
  sourceId.value = nextSource;
  await nextTick();
  suppressSourceRefresh = false;
  return true;
};

/** 首次打开：加载来源并拉取各 tab 首页；来源失败落 sourcesError */
const openDialog = async (): Promise<void> => {
  const epoch = ++openEpoch;
  sourcesError.value = "";
  try {
    const applied = await loadSources(epoch);
    if (!applied) return;
  } catch (err) {
    if (epoch !== openEpoch) return;
    sourcesError.value = err instanceof Error ? err.message : String(err);
    return;
  }
  await refresh();
};

/** 来源加载失败后的重试入口 */
const reloadSources = (): void => {
  void openDialog().catch(() => {});
};

const resetPages = (): void => {
  requestTokens.hot += 1;
  requestTokens.new += 1;
  pages.hot = { list: [], total: 0, page: 1, limit: 20 };
  pages.new = { list: [], total: 0, page: 1, limit: 20 };
  pageCursors.hot = { 1: "" };
  pageCursors.new = { 1: "" };
};

/**
 * 拉取指定 tab 的指定页；token + 上下文键双重校验，迟到/串源响应一律丢弃
 * @param type - 目标 tab
 * @param pageNo - 页码，从 1 开始
 */
const loadPage = async (type: "hot" | "new", pageNo = 1): Promise<void> => {
  const track = status.commentsTrack;
  if (!track || !sourceId.value) return;
  const token = requestTokens[type] + 1;
  requestTokens[type] = token;
  const contextKey = makeContextKey(track, sourceId.value);
  const epoch = loadingEpoch;
  pendingPages[type] = pageNo;
  errors[type] = "";
  loadingCount.value += 1;
  try {
    const result = await window.api.comments.get({
      sourceId: sourceId.value,
      track: toRaw(track),
      type,
      page: pageNo,
      limit: pages[type].limit,
      cursor: pageCursors[type][pageNo],
    });
    if (!result.ok) throw new Error(result.error);
    if (!status.commentsOpen || requestTokens[type] !== token) return;
    const currentTrack = status.commentsTrack;
    if (!currentTrack || makeContextKey(currentTrack, sourceId.value) !== contextKey) return;
    if (pageNo > 1 && result.data.list.length === 0) {
      // 翻到超出末页的空页：保留上一页展示、清除该页起的游标并收紧翻页边界
      const staleCursors = Object.keys(pageCursors[type])
        .map(Number)
        .filter((key) => key >= pageNo);
      for (const key of staleCursors) delete pageCursors[type][key];
      pages[type] = { ...pages[type], total: (pageNo - 1) * pages[type].limit, hasMore: false };
    } else {
      pages[type] = result.data;
      if (result.data.nextCursor) pageCursors[type][pageNo + 1] = result.data.nextCursor;
    }
    pendingPages[type] = pages[type].page;
  } catch (err) {
    if (!status.commentsOpen || requestTokens[type] !== token) return;
    errors[type] = err instanceof Error ? err.message : String(err);
    toast.error(errors[type]);
  } finally {
    if (epoch === loadingEpoch) loadingCount.value = Math.max(0, loadingCount.value - 1);
  }
};

/** 重试当前 tab 最近一次请求的页码（保留原 cursor） */
const retryPage = (): void => {
  void loadPage(activeTab.value, pendingPages[activeTab.value] || page.value.page);
};

/**
 * 重置两 tab 并重新拉取首页；推进 loadingEpoch 并清零计数，
 * 旧来源仍在途的慢请求不再吊住 loading，也不影响新一轮计数
 */
const refresh = async (): Promise<void> => {
  loadingEpoch += 1;
  loadingCount.value = 0;
  resetPages();
  if (!supportedTabs.value.includes(activeTab.value)) activeTab.value = supportedTabs.value[0];
  await Promise.all(supportedTabs.value.map((type) => loadPage(type)));
  await nextTick();
  listScrollRef.value?.scrollTo({ top: 0 });
};

/** 刷新按钮/来源切换的入口，吞掉异常避免 unhandled rejection */
const safeRefresh = (): void => {
  void refresh().catch(() => {});
};

/**
 * 翻页：向后受 canNext 约束（hasMore=false 时拒绝），向前不低于第 1 页
 * @param delta - 页码增量，1 为下一页，-1 为上一页
 */
const changePage = async (delta: number): Promise<void> => {
  const next =
    delta > 0
      ? canNext.value
        ? page.value.page + 1
        : page.value.page
      : Math.max(1, page.value.page - 1);
  if (next === page.value.page) return;
  await loadPage(activeTab.value, next);
  await nextTick();
  listScrollRef.value?.scrollTo({ top: 0 });
};

watch(
  () => status.commentsOpen,
  (open) => {
    if (!open) {
      openEpoch += 1;
      loadingEpoch += 1;
      loadingCount.value = 0;
      requestTokens.hot += 1;
      requestTokens.new += 1;
      return;
    }
    openDialog().catch(() => {});
  },
);

watch(sourceId, (next, prev) => {
  if (suppressSourceRefresh || !status.commentsOpen || !next || next === prev) return;
  safeRefresh();
});

watch(activeTab, async (next, prev) => {
  if (!status.commentsOpen || next === prev) return;
  await nextTick();
  listScrollRef.value?.scrollTo({ top: 0 });
});
</script>

<template>
  <SDialog
    v-model:open="status.commentsOpen"
    :title="
      status.commentsTrack
        ? t('comments.title', { name: status.commentsTrack.title })
        : t('comments.name')
    "
    width="min(860px, 92vw)"
    height="min(720px, 84vh)"
    destroy-on-close
  >
    <div class="flex h-full min-h-0 flex-col gap-3 px-5 pb-4">
      <div class="flex shrink-0 items-center gap-3">
        <div class="min-w-0 flex-1">
          <STabs v-model="activeTab" :tabs="tabs" type="bar" size="medium" />
        </div>
        <SButton variant="ghost" circle size="small" :loading="loading" @click="safeRefresh">
          <template #icon><IconLucideRefreshCw /></template>
        </SButton>
        <div class="w-28 shrink-0">
          <SSelect v-model="sourceId" :options="sourceOptions" :disabled="sources.length === 0" />
        </div>
      </div>

      <div
        v-if="!sources.length"
        class="flex flex-1 items-center justify-center text-on-surface-variant"
      >
        <div class="text-center text-on-surface-variant/60">
          <IconLucideMessageCircleOff class="mx-auto mb-4 size-14 opacity-30" />
          <template v-if="sourcesError">
            <div class="text-sm">{{ sourcesError }}</div>
            <SButton class="mt-3" variant="outline" @click="reloadSources">
              {{ t("common.retry") }}
            </SButton>
          </template>
          <div v-else class="text-sm">{{ t("comments.noSource") }}</div>
        </div>
      </div>
      <template v-else-if="activeError && page.list.length === 0">
        <div class="flex flex-1 flex-col items-center justify-center gap-3">
          <div class="text-sm text-on-surface-variant">{{ activeError }}</div>
          <SButton variant="outline" @click="retryPage">{{ t("common.retry") }}</SButton>
        </div>
      </template>
      <div
        v-else-if="page.list.length === 0 && page.reason === 'no_match'"
        class="flex flex-1 items-center justify-center text-on-surface-variant"
      >
        <div class="text-center text-on-surface-variant/60">
          <IconLucideMessageCircleOff class="mx-auto mb-4 size-14 opacity-30" />
          <div class="text-sm">{{ t("comments.noMatch") }}</div>
        </div>
      </div>
      <div
        v-else-if="page.list.length === 0 && loading"
        class="flex flex-1 items-center justify-center text-on-surface-variant"
      >
        <div class="text-center text-on-surface-variant/60">
          <SLoading class="mx-auto mb-4 block text-4xl text-primary/70" />
          <div class="text-sm">{{ t("comments.loading") }}</div>
        </div>
      </div>
      <div
        v-else-if="page.list.length === 0"
        class="flex flex-1 items-center justify-center text-on-surface-variant"
      >
        <div class="text-center text-on-surface-variant/60">
          <IconLucideMessageCircleOff class="mx-auto mb-4 size-14 opacity-30" />
          <div class="text-sm">{{ t("comments.empty") }}</div>
        </div>
      </div>
      <div v-else ref="listScrollRef" class="min-h-0 flex-1 overflow-y-auto pr-1">
        <div
          v-if="activeError"
          class="mb-2 flex items-center justify-between gap-3 rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger"
        >
          <span class="min-w-0 truncate">{{ activeError }}</span>
          <SButton size="small" variant="outline" @click="retryPage">
            {{ t("common.retry") }}
          </SButton>
        </div>
        <div class="space-y-1.5">
          <SCard v-for="item in page.list" :key="item.id" size="small" radius="lg">
            <div class="flex gap-3">
              <SImg
                v-if="item.avatar"
                :src="item.avatar"
                class="h-9 w-9 shrink-0 rounded-full ring-1 ring-black/10 dark:ring-white/10"
                alt=""
              />
              <div v-else class="h-9 w-9 shrink-0 rounded-full bg-on-surface/8" />
              <div class="min-w-0 flex-1">
                <div class="flex items-start justify-between gap-3">
                  <div class="min-w-0">
                    <div class="truncate text-sm font-medium">{{ item.userName }}</div>
                    <div class="mt-0.5 flex gap-2 text-xs text-on-surface-variant">
                      <span v-if="item.time">{{ formatDate(item.time) }}</span>
                      <span v-if="item.location">
                        {{ t("comments.location", { location: item.location }) }}
                      </span>
                    </div>
                  </div>
                  <div
                    v-if="item.likedCount != null"
                    class="flex shrink-0 items-center gap-1 text-xs tabular-nums text-on-surface-variant"
                  >
                    <IconLucideThumbsUp class="size-3.5" />
                    <span>{{ item.likedCount }}</span>
                  </div>
                </div>
                <p class="mt-2 whitespace-pre-wrap break-words text-sm leading-6">
                  {{ item.text }}
                </p>
                <div
                  v-if="item.images?.length"
                  class="mt-2 grid w-fit max-w-full grid-cols-3 gap-1.5"
                >
                  <SImg
                    v-for="(image, index) in item.images"
                    :key="image"
                    :src="image"
                    :alt="`${item.userName} ${index + 1}`"
                    :class="[
                      'aspect-square max-w-full rounded-lg ring-1 ring-black/10 dark:ring-white/10',
                      item.images.length === 1 ? 'w-48' : 'w-24',
                    ]"
                  />
                </div>
                <div v-if="item.reply?.length" class="mt-2 rounded-md bg-on-surface/5 px-3 py-2">
                  <div
                    v-for="reply in item.reply"
                    :key="reply.id"
                    class="text-xs leading-5 text-on-surface-variant"
                  >
                    <span class="font-medium text-on-surface">{{ reply.userName }}：</span>
                    {{ reply.text }}
                  </div>
                </div>
              </div>
            </div>
          </SCard>
        </div>
      </div>

      <div
        v-if="sources.length"
        class="flex shrink-0 items-center justify-between text-xs text-on-surface-variant"
      >
        <span>{{ t("comments.page", { page: page.page, total: maxPage }) }}</span>
        <div class="flex gap-2">
          <SButton
            size="small"
            variant="secondary"
            :disabled="page.page <= 1 || loading"
            @click="changePage(-1)"
          >
            {{ t("common.prev") }}
          </SButton>
          <SButton
            size="small"
            variant="secondary"
            :disabled="!canNext || loading"
            @click="changePage(1)"
          >
            {{ t("common.next") }}
          </SButton>
        </div>
      </div>
    </div>
  </SDialog>
</template>
