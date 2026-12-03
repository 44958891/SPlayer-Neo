<script setup lang="ts">
import type { MusicCommentPage, CommentTab } from "@shared/types/comment";
import { fetchMvComments } from "@/apis/mv";
import type { Platform } from "@shared/types/platform";
import { toast } from "@/composables/useToast";
import { formatDate } from "@/utils/time";
import IconLucideThumbsUp from "~icons/lucide/thumbs-up";
import IconLucideMessageCircleOff from "~icons/lucide/message-circle-off";

const props = defineProps<{
  /** MV 视频 ID */
  vid: string;
  /** 当前资源平台 */
  source: Platform;
  /** 是否已确认平台专属 MV 评论能力 */
  supported?: boolean;
}>();

const { t } = useI18n();

/** 单 tab 评论数量上限 */
const PAGE_LIMIT = 20;

const activeTab = ref<CommentTab>("hot");
/** 各 tab 独立的错误信息，hot 失败不影响 new */
const errors = reactive<Record<CommentTab, string>>({ hot: "", new: "" });
const listScrollRef = ref<HTMLElement | null>(null);
/** 打开代数：vid 切换/卸载时递增，丢弃迟到响应 */
let vidEpoch = 0;
/** 在途请求计数（需为响应式，驱动 loading） */
const loadingCount = ref(0);
const pages = reactive<Record<CommentTab, MusicCommentPage>>({
  hot: { list: [], total: 0, page: 1, limit: PAGE_LIMIT },
  new: { list: [], total: 0, page: 1, limit: PAGE_LIMIT },
});
const pageCursors = reactive<Record<CommentTab, Record<number, string>>>({
  hot: { 1: "" },
  new: { 1: "" },
});
const requestTokens = reactive<Record<CommentTab, number>>({ hot: 0, new: 0 });
/** 最近一次请求的页码（失败时重试仍取该页，避免退回上一页丢 cursor） */
const pendingPages = reactive<Record<CommentTab, number>>({ hot: 1, new: 1 });

const tabs = computed(() => [
  { key: "hot" as CommentTab, label: `${t("comments.hot")} (${pages.hot.total})` },
  { key: "new" as CommentTab, label: `${t("comments.new")} (${pages.new.total})` },
]);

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
 * 拉取指定 tab 的指定页；token + vid 代数双重校验，迟到/串 vid 的响应一律丢弃
 * @param type - 目标 tab
 * @param pageNo - 页码，从 1 开始
 */
const loadPage = async (type: CommentTab, pageNo = 1): Promise<void> => {
  if (!props.vid || props.supported === false) return;
  const epoch = vidEpoch;
  const token = requestTokens[type] + 1;
  requestTokens[type] = token;
  pendingPages[type] = pageNo;
  errors[type] = "";
  loadingCount.value += 1;
  try {
    const result = await fetchMvComments({
      source: props.source,
      vid: props.vid,
      type,
      page: pageNo,
      limit: PAGE_LIMIT,
      cursor: pageCursors[type][pageNo],
    });
    if (epoch !== vidEpoch || requestTokens[type] !== token) return;
    if (pageNo > 1 && result.list.length === 0) {
      // 翻到超出末页的空页：保留上一页展示、清除该页起的游标并收紧翻页边界
      const staleCursors = Object.keys(pageCursors[type])
        .map(Number)
        .filter((key) => key >= pageNo);
      for (const key of staleCursors) delete pageCursors[type][key];
      pages[type] = {
        ...pages[type],
        total: (pageNo - 1) * Math.max(1, pages[type].limit),
        hasMore: false,
      };
    } else {
      pages[type] = result;
      if (result.nextCursor) pageCursors[type][pageNo + 1] = result.nextCursor;
    }
    pendingPages[type] = pages[type].page;
  } catch (err) {
    if (epoch !== vidEpoch || requestTokens[type] !== token) return;
    errors[type] = err instanceof Error ? err.message : String(err);
    if (type === activeTab.value) toast.error(errors[type]);
  } finally {
    if (epoch === vidEpoch) loadingCount.value = Math.max(0, loadingCount.value - 1);
  }
};

/** 重试当前 tab 最近一次请求的页码（保留原 cursor） */
const retryPage = (): void => {
  void loadPage(activeTab.value, pendingPages[activeTab.value] || page.value.page);
};

/**
 * 重置两 tab 并重新拉取首页；推进 vidEpoch 并清零计数，
 * 旧 vid 仍在途的慢请求不再吊住 loading
 */
const refresh = async (): Promise<void> => {
  vidEpoch += 1;
  loadingCount.value = 0;
  requestTokens.hot += 1;
  requestTokens.new += 1;
  pages.hot = { list: [], total: 0, page: 1, limit: PAGE_LIMIT };
  pages.new = { list: [], total: 0, page: 1, limit: PAGE_LIMIT };
  pageCursors.hot = { 1: "" };
  pageCursors.new = { 1: "" };
  pendingPages.hot = 1;
  pendingPages.new = 1;
  await Promise.all((["hot", "new"] as CommentTab[]).map((type) => loadPage(type)));
  await nextTick();
  listScrollRef.value?.scrollTo({ top: 0 });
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
  () => [props.source, props.vid, props.supported] as const,
  () => {
    void refresh();
  },
  { immediate: true },
);
onBeforeUnmount(() => {
  vidEpoch += 1;
  requestTokens.hot += 1;
  requestTokens.new += 1;
});
</script>

<template>
  <section v-if="supported !== false" class="flex min-h-0 flex-col gap-3">
    <div class="flex shrink-0 items-center gap-3">
      <div class="min-w-0 flex-1">
        <STabs v-model="activeTab" :tabs="tabs" type="bar" size="medium" />
      </div>
      <SButton variant="ghost" circle size="small" :loading="loading" @click="void refresh()">
        <template #icon><IconLucideRefreshCw /></template>
      </SButton>
    </div>

    <template v-if="activeError && page.list.length === 0">
      <div class="flex flex-col items-center justify-center gap-3 py-10">
        <div class="text-sm text-on-surface-variant">{{ activeError }}</div>
        <SButton variant="outline" @click="retryPage">{{ t("common.retry") }}</SButton>
      </div>
    </template>
    <div
      v-else-if="page.list.length === 0 && loading"
      class="flex items-center justify-center py-10 text-on-surface-variant"
    >
      <div class="text-center text-on-surface-variant/60">
        <SLoading class="mx-auto mb-4 block text-4xl text-primary/70" />
        <div class="text-sm">{{ t("comments.loading") }}</div>
      </div>
    </div>
    <div
      v-else-if="page.list.length === 0"
      class="flex items-center justify-center py-10 text-on-surface-variant"
    >
      <div class="text-center text-on-surface-variant/60">
        <IconLucideMessageCircleOff class="mx-auto mb-4 size-14 opacity-30" />
        <div class="text-sm">{{ t("comments.empty") }}</div>
      </div>
    </div>
    <div v-else ref="listScrollRef" class="max-h-[520px] min-h-0 overflow-y-auto pr-1">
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
              <p class="mt-2 whitespace-pre-wrap break-words text-sm leading-6">{{ item.text }}</p>
              <div v-if="item.reply?.length" class="mt-2 rounded-md bg-on-surface/5 px-3 py-2">
                <div
                  v-for="reply in item.reply"
                  :key="reply.id"
                  class="text-xs leading-5 text-on-surface-variant"
                >
                  <span class="font-medium text-on-surface">{{ reply.userName }}：</span>
                  {{ reply.text }}
                </div>
                <div
                  v-if="item.hasMoreReply && item.replyTotal"
                  class="mt-1 text-xs text-primary/80"
                >
                  {{ t("mv.repliesMore", { count: item.replyTotal - item.reply.length }) }}
                </div>
              </div>
            </div>
          </div>
        </SCard>
      </div>
    </div>

    <div
      v-if="page.list.length > 0"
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
  </section>
  <p v-else class="py-6 text-center text-sm text-on-surface-variant">
    {{ t("mv.commentsUnavailable") }}
  </p>
</template>
