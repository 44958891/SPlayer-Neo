<script setup lang="ts">
defineOptions({ inheritAttrs: false });

/** 目录数量上限 */
const MAX_DIR_COUNT = 16;

const model = defineModel<string[]>({ default: () => [] });

const { t } = useI18n();

const open = ref(false);
const draft = ref<string[]>([]);
/** 添加失败原因提示，如目录重复、选择失败 */
const notice = ref("");
/** 目录选择进行中，期间禁用再次添加与确认 */
const busy = ref(false);

/** 选择请求代次，弹窗关闭后使在途结果作废 */
let pickSeq = 0;

const isWindows = window.api.system.platform === "win32";

/**
 * 生成目录的去重比较键
 * @param dir - 原始目录路径
 * @returns 统一分隔符、去掉末尾分隔符，Windows 下再转小写后的比较键
 */
const dedupeKey = (dir: string): string => {
  const unified = dir.replace(/\//g, "\\").replace(/\\+$/, "");
  return isWindows ? unified.toLowerCase() : unified;
};

/**
 * 提取末级目录名用于列表展示
 * @param dir - 原始目录路径
 * @returns 末级目录名，取不到时回退原路径
 */
const folderName = (dir: string): string => {
  const parts = dir.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] || dir;
};

/** 打开弹窗时从配置复制草稿列表；关闭时作废在途选择结果 */
watch(open, (val) => {
  if (val) {
    draft.value = [...model.value];
    notice.value = "";
  } else {
    pickSeq++;
  }
});

/** 选择目录追加到草稿；重复或超上限时提示，弹窗已关闭时丢弃结果 */
const choose = async (): Promise<void> => {
  if (busy.value) return;
  busy.value = true;
  const token = ++pickSeq;
  try {
    const dir = await window.api.lyrics.pickLyricRepoDir();
    if (token !== pickSeq || !open.value) return;
    if (!dir) return;
    if (draft.value.length >= MAX_DIR_COUNT) {
      notice.value = t("settings.localLyricRepoDirs.limit");
      return;
    }
    if (draft.value.some((existing) => dedupeKey(existing) === dedupeKey(dir))) {
      notice.value = t("settings.localLyricRepoDirs.duplicate");
      return;
    }
    draft.value.push(dir);
    notice.value = "";
  } catch {
    notice.value = t("settings.localLyricRepoDirs.pickFailed");
  } finally {
    busy.value = false;
  }
};

/**
 * 删除指定位置的目录
 * @param idx - 草稿列表下标
 */
const remove = (idx: number): void => {
  draft.value.splice(idx, 1);
  notice.value = "";
};

/**
 * 上移或下移目录调整优先级，序号靠前优先匹配
 * @param idx - 草稿列表下标
 * @param delta - 移动步长，-1 上移，1 下移
 */
const move = (idx: number, delta: -1 | 1): void => {
  const target = idx + delta;
  if (target < 0 || target >= draft.value.length) return;
  [draft.value[idx], draft.value[target]] = [draft.value[target], draft.value[idx]];
};

/** 按草稿顺序写回配置 */
const handleConfirm = (): void => {
  model.value = [...draft.value];
  open.value = false;
};
</script>

<template>
  <SButton type="primary" variant="secondary" size="small" @click="open = true">
    {{ t("common.configure") }}
  </SButton>
  <SDialog
    v-model:open="open"
    :title="t('settings.localLyricRepoDirs.label')"
    :description="t('settings.localLyricRepoDirs.description')"
    width="520px"
  >
    <div class="flex flex-col gap-2">
      <div v-if="draft.length === 0" class="py-6 text-center text-sm text-on-surface-variant/50">
        {{ t("settings.localLyricRepoDirs.unset") }}
      </div>

      <template v-else>
        <SCard
          v-for="(dir, idx) in draft"
          :key="dedupeKey(dir)"
          variant="settings"
          class="flex items-center gap-3"
        >
          <span class="w-5 text-center text-xs text-on-surface-variant/60 font-medium">
            {{ idx + 1 }}
          </span>
          <IconLucideFolder class="size-4 shrink-0 text-on-surface-variant" />
          <div class="min-w-0 flex-1">
            <div class="truncate text-sm text-on-surface">{{ folderName(dir) }}</div>
            <div class="truncate text-xs text-on-surface-variant/60">{{ dir }}</div>
          </div>
          <SButton
            variant="ghost"
            size="small"
            :disabled="idx === 0"
            :aria-label="t('settings.localLyricRepoDirs.moveUp')"
            @click="move(idx, -1)"
          >
            <template #icon><IconLucideChevronUp /></template>
          </SButton>
          <SButton
            variant="ghost"
            size="small"
            :disabled="idx === draft.length - 1"
            :aria-label="t('settings.localLyricRepoDirs.moveDown')"
            @click="move(idx, 1)"
          >
            <template #icon><IconLucideChevronDown /></template>
          </SButton>
          <SButton
            v-tooltip="t('settings.localLyricRepoDirs.clear')"
            variant="ghost"
            size="small"
            :aria-label="t('settings.localLyricRepoDirs.clear')"
            @click="remove(idx)"
          >
            <template #icon><IconLucideTrash2 /></template>
          </SButton>
        </SCard>
      </template>

      <div v-if="notice" class="text-xs text-on-surface-variant/70">{{ notice }}</div>
      <div v-else class="text-xs text-on-surface-variant/50">
        {{ t("settings.localLyricRepoDirs.hint") }}
      </div>

      <SButton
        class="mt-1"
        variant="secondary"
        block
        :disabled="draft.length >= MAX_DIR_COUNT || busy"
        @click="choose"
      >
        <template #icon><IconLucideFolderPlus /></template>
        {{ t("settings.localLyricRepoDirs.choose") }}
      </SButton>
    </div>
    <template #footer="{ close }">
      <SButton variant="secondary" @click="close">{{ t("common.cancel") }}</SButton>
      <SButton type="primary" :disabled="busy" @click="handleConfirm">
        {{ t("common.confirm") }}
      </SButton>
    </template>
  </SDialog>
</template>
