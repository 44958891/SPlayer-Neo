import type { SettingCategory } from "@/types/settings-schema";
import { useSettingsStore } from "@/stores/settings";
import FileCacheManager from "@/components/settings/custom/FileCacheManager.vue";
import DbCacheManager from "@/components/settings/custom/DbCacheManager.vue";
import BackupConfig from "@/components/settings/custom/BackupConfig.vue";
import IconLucideHardDrive from "~icons/lucide/hard-drive";

const localCacheCategory: SettingCategory = {
  id: "localCache",
  icon: IconLucideHardDrive,
  sections: [
    {
      id: "songCache",
      items: [
        {
          key: "enableSongCache",
          type: "switch",
          binding: { store: "settings", path: "system.cache.songCache.enabled" },
          defaultValue: false,
          children: [
            {
              key: "cacheStreaming",
              type: "switch",
              binding: { store: "settings", path: "system.cache.songCache.cacheStreaming" },
              defaultValue: false,
            },
            {
              key: "songCacheSizeLimit",
              type: "slider",
              binding: { store: "settings", path: "system.cache.songCache.sizeLimitGb" },
              min: 0,
              max: 50,
              step: 1,
              marks: {
                0: "∞",
                10: "10G",
                20: "20G",
                50: "50G",
              },
              defaultValue: 10,
            },
          ],
          childrenCondition: () => useSettingsStore().system.cache?.songCache?.enabled === true,
        },
      ],
    },
    {
      id: "cache",
      items: [
        {
          key: "motionCoverCacheLimit",
          type: "select",
          binding: { store: "settings", path: "system.motionCover.cacheLimitMb" },
          options: [
            { value: 128, label: "128 MB" },
            { value: 256, label: "256 MB" },
            { value: 512, label: "512 MB" },
            { value: 1024, label: "1 GB" },
          ],
          defaultValue: 512,
          disabled: () => useSettingsStore().system.motionCover?.enabled !== true,
        },
        {
          key: "fileCacheManager",
          type: "custom",
          component: FileCacheManager,
          fullWidth: true,
          keywords: ["cacheDir.label", "fileClearAll.label"],
        },
      ],
    },
    {
      id: "database",
      items: [
        {
          key: "dbCacheManager",
          type: "custom",
          component: DbCacheManager,
          fullWidth: true,
          keywords: ["dbClearAll.label"],
        },
      ],
    },
    {
      id: "backup",
      items: [
        {
          key: "playlistBackup",
          type: "custom",
          component: BackupConfig,
          fullWidth: true,
          keywords: ["playlistBackup.label"],
        },
      ],
    },
  ],
};

export default localCacheCategory;
