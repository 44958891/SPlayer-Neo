import type { SystemConfig } from "@shared/types/settings";

export interface Migration {
  /** 版本号，递增整数 */
  version: number;
  /**
   * 迁移函数，直接修改 data 对象
   * @param data - 与默认值合并后的配置
   * @param raw - 磁盘上的原始配置，用于区分用户显式写入与默认补全
   */
  migrate: (data: SystemConfig, raw?: Record<string, unknown>) => void;
}

/**
 * 迁移列表，按 version 递增排列
 * 新增字段已由 deepMerge 自动补全，此处仅用于字段重命名、数据转换等
 */
export const migrations: Migration[] = [
  {
    // 本地歌词库扩展为通用歌词库：单目录改为多目录，旧开关改名并保留启用状态
    version: 1,
    migrate: (data, raw) => {
      const prev = (raw?.localLyric ?? {}) as Record<string, unknown> as {
        repoDir?: string;
        repoDirs?: string[];
        enableLocalTTMLOverride?: boolean;
        enableLocalLyricOverride?: boolean;
      };
      const next = data.localLyric as typeof data.localLyric & {
        repoDir?: string;
        enableLocalTTMLOverride?: boolean;
      };
      // 新键优先：用户已写入新列表或新开关（含显式空值）时旧值不回填
      if (prev.repoDir && !Array.isArray(prev.repoDirs)) next.repoDirs = [prev.repoDir];
      if (
        prev.enableLocalTTMLOverride !== undefined &&
        prev.enableLocalLyricOverride === undefined
      ) {
        next.enableLocalLyricOverride = prev.enableLocalTTMLOverride;
      }
      delete next.repoDir;
      delete next.enableLocalTTMLOverride;
    },
  },
];
