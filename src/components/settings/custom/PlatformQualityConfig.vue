<script setup lang="ts">
import type { Platform } from "@shared/types/platform";
import { ALL_PLATFORMS, PLATFORM_NAME, isPlatform } from "@shared/types/platform";
import { useMediaStore } from "@/stores/media";
import { useSettingsStore } from "@/stores/settings";
import QualityIcon from "@/components/ui/QualityIcon.vue";
import {
  PLATFORM_QUALITY_OPTIONS,
  findPlatformQuality,
  getPlaybackQualityPreference,
  resolvePlatformQuality,
} from "@/utils/platformQuality";

const props = defineProps<{ mode: "playback" | "download" }>();

const { t } = useI18n();
const media = useMediaStore();
const settings = useSettingsStore();

/**
 * 编辑面板查看的平台：优先正在播放歌曲的平台，缺省网易（目录最全）。
 * 播放偏好按该平台独立读写（qualityByPlatform[platform]），下载目标仍是
 * 原有全局单份配置，两套互不影响
 */
const viewingPlatform = ref<Platform>(
  isPlatform(media.track?.source) ? media.track.source : "netease",
);

/** 当前模式在该平台保存的目标映射为目录选项（播放读独立偏好，下载读全局配置） */
const currentOption = computed(() => {
  const platform = viewingPlatform.value;
  if (props.mode === "playback") {
    const preference = getPlaybackQualityPreference(settings.player, platform);
    return resolvePlatformQuality(platform, preference.level, preference.selection);
  }
  const download = settings.system.download;
  return resolvePlatformQuality(platform, download.quality, download.qualitySelection);
});

/** 该平台的只读目录选项；插件专属档位附提示（设置里不禁用，偏好允许离线先配置） */
const qualityOptions = computed(() =>
  PLATFORM_QUALITY_OPTIONS[viewingPlatform.value].map((option) => ({
    value: option.id,
    label: option.official
      ? t(option.labelKey)
      : `${t(option.labelKey)} · ${t("quality.selection.pluginRequired")}`,
    icon: () => h(QualityIcon, { family: option.family }),
  })),
);

const platformOptions = ALL_PLATFORMS.map((platform) => ({
  value: platform,
  label: PLATFORM_NAME[platform],
}));

/** 底部提示：播放为各平台独立保存，下载保持原有全局默认说明 */
const hintKey = computed(() =>
  props.mode === "playback" ? "quality.selection.perPlatformHint" : "quality.selection.defaultHint",
);

/** 选择目录项：播放只写当前平台的独立偏好；下载走 setSystem IPC（顺序写入，配置不变） */
const onSelect = async (value: string | number | boolean): Promise<void> => {
  const option = findPlatformQuality(String(value), viewingPlatform.value);
  if (!option) return;
  if (props.mode === "playback") {
    (settings.player.qualityByPlatform ??= {})[viewingPlatform.value] = {
      level: option.level,
      selection: option.id,
    };
    return;
  }
  await settings.setSystem("download.quality", option.level);
  await settings.setSystem("download.qualitySelection", option.id);
};
</script>

<template>
  <div class="flex flex-col gap-2 w-full">
    <div>
      <div class="mb-1 text-xs text-on-surface-variant/70">
        {{ t("quality.selection.platform") }}
      </div>
      <SSelect
        :model-value="viewingPlatform"
        :options="platformOptions"
        @update:model-value="viewingPlatform = String($event) as Platform"
      />
    </div>
    <div>
      <div class="mb-1 text-xs text-on-surface-variant/70">
        {{
          t(
            props.mode === "playback"
              ? "quality.selection.playbackDefault"
              : "quality.selection.downloadDefault",
          )
        }}
      </div>
      <SSelect
        :model-value="currentOption?.id ?? ''"
        :options="qualityOptions"
        :placeholder="t('quality.selection.unavailable')"
        @update:model-value="onSelect"
      />
    </div>
    <div class="text-xs leading-snug text-on-surface-variant/60">
      {{ t(hintKey) }}
    </div>
  </div>
</template>
