<script setup lang="ts">
import { useMediaStore } from "@/stores/media";
import { findPlatformQuality } from "@shared/utils/platformQuality";
import { levelOfQuality } from "@shared/utils/quality";
import { QUALITY_LABELS } from "@/utils/quality";

const open = defineModel<boolean>("open", { default: false });
const { t } = useI18n();
const media = useMediaStore();
const source = computed(() => media.playbackSource);
const provenance = computed(() => media.detail?.qualityProvenance);
const requested = computed(() => {
  const selection = findPlatformQuality(
    media.detail?.playbackQuality?.selection ?? provenance.value?.requestedSelection,
  );
  return selection
    ? t(selection.labelKey)
    : (provenance.value?.requestedTier ?? t("player.sourceInfo.unknown"));
});
const actual = computed(() => {
  const detail = media.detail;
  if (!detail) return t("player.sourceInfo.pending");
  const quality = detail.quality;
  if (!quality.codec || quality.codec === "unknown" || quality.sampleRate <= 0)
    return t("player.sourceInfo.unknown");
  return `${QUALITY_LABELS[levelOfQuality(quality)]} · ${quality.codec.toUpperCase()} · ${quality.sampleRate / 1000} kHz · ${quality.bitsPerSample} bit`;
});
const evidence = computed(() => {
  const value = provenance.value?.evidence;
  if (!value) return media.detail ? t("player.sourceInfo.decoded") : t("player.sourceInfo.unknown");
  return t(`player.sourceInfo.evidenceTypes.${value}`);
});

/** 沿用输出信息的摘要卡片，区分歌曲平台、当前播放方式与历史来源 */
const coreCards = computed(() => [
  {
    label: t("player.sourceInfo.platform"),
    value: media.track?.source.toUpperCase() ?? t("player.sourceInfo.unknown"),
  },
  {
    label: t("player.sourceInfo.provider"),
    value: source.value
      ? t(`player.sourceInfo.providers.${source.value.provider}`)
      : t("player.sourceInfo.pending"),
  },
  {
    label: t("player.sourceInfo.originProvider"),
    value: source.value?.originProvider
      ? t(`player.sourceInfo.providers.${source.value.originProvider}`)
      : t("player.sourceInfo.noHistory"),
  },
  { label: t("player.sourceInfo.requested"), value: requested.value },
]);

/** 保留当前插件身份与解码证据，避免把安装版本视为历史版本 */
const sections = computed(() => {
  const items = [
    {
      title: t("quality.details"),
      items: [
        { label: t("player.sourceInfo.actual"), value: actual.value, colSpan: true },
        { label: t("player.sourceInfo.evidence"), value: evidence.value, colSpan: true },
      ],
    },
  ];
  if (source.value?.originProvider === "plugin" || source.value?.provider === "plugin") {
    items.unshift({
      title: t("player.sourceInfo.plugin"),
      items: [
        {
          label: t("player.sourceInfo.plugin"),
          value: source.value.pluginManifest?.name ?? t("player.sourceInfo.unknown"),
          colSpan: true,
        },
        {
          label: t("player.sourceInfo.pluginId"),
          value: source.value.pluginId ?? t("player.sourceInfo.unknown"),
          colSpan: false,
        },
        {
          label: t("player.sourceInfo.pluginVersion"),
          value: source.value.pluginManifest?.version ?? t("player.sourceInfo.unknown"),
          colSpan: false,
        },
      ],
    });
  }
  return items;
});
</script>

<template>
  <SDialog
    v-model:open="open"
    :title="t('player.sourceInfo.title')"
    width="min(460px, calc(100vw - 32px))"
    destroy-on-close
  >
    <div class="flex flex-col gap-4">
      <div class="grid grid-cols-2 xs:grid-cols-4 gap-2">
        <SCard
          v-for="card in coreCards"
          :key="card.label"
          size="small"
          radius="lg"
          variant="settings"
          class="flex flex-col items-center justify-center text-center min-w-0"
        >
          <span class="text-xs text-on-surface-variant w-full break-words [overflow-wrap:anywhere]">
            {{ card.label }}
          </span>
          <span
            class="text-sm font-semibold text-on-surface tabular-nums mt-0.5 w-full break-words [overflow-wrap:anywhere]"
          >
            {{ card.value }}
          </span>
        </SCard>
      </div>
      <section v-for="section in sections" :key="section.title" class="flex flex-col gap-2">
        <div class="flex items-center gap-1.5">
          <span class="w-1 h-3 rounded-full bg-primary" aria-hidden="true" />
          <h4 class="text-sm font-semibold text-on-surface tracking-wide">
            {{ section.title }}
          </h4>
        </div>
        <dl class="grid grid-cols-2 gap-x-4 gap-y-2 text-xs text-on-surface-variant">
          <div
            v-for="item in section.items"
            :key="item.label"
            class="flex items-start gap-2 min-w-0"
            :class="item.colSpan && 'col-span-2'"
          >
            <dt class="text-on-surface-variant min-w-0 break-words [overflow-wrap:anywhere]">
              {{ item.label }}
            </dt>
            <dd
              class="text-on-surface font-medium min-w-0 flex-1 break-words [overflow-wrap:anywhere]"
            >
              {{ item.value }}
            </dd>
          </div>
        </dl>
      </section>
      <p
        v-if="source?.pluginId"
        class="text-xs text-on-surface-variant break-words [overflow-wrap:anywhere]"
      >
        {{ t("player.sourceInfo.currentManifest") }}
      </p>
      <p
        v-if="provenance?.evidence === 'request'"
        class="text-xs text-on-surface-variant break-words [overflow-wrap:anywhere]"
      >
        {{ t("player.sourceInfo.requestOnly") }}
      </p>
    </div>

    <template #footer="{ close }">
      <SButton variant="secondary" @click="close">{{ t("common.close") }}</SButton>
    </template>
  </SDialog>
</template>
