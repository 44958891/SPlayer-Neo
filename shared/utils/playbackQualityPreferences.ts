/**
 * 各平台独立播放音质偏好
 *
 * 播放音质按在线平台分别保存（player.qualityByPlatform），与下载目标及
 * 旧全局 songLevel/songQualitySelection 完全隔离：未配置的平台读取 HQ
 * 缺省；本地 / 流媒体 / 插件等非平台来源不消费任何平台偏好，也不回退
 * 旧全局配置，保证五平台互不影响。
 */
import { isPlatform, type Platform } from "../types/platform";
import type { TrackSource } from "../types/player";
import type { QualityLevel } from "../types/quality";
import { QUALITY_ORDER } from "./quality";
import { findPlatformQuality, normalizeStoredQualitySelection } from "./platformQuality";

/** 单个平台的播放音质偏好：通用档位与可选的具体选择 */
export interface PlaybackQualityPreference {
  /** 播放目标档位；选择存在时与目录档位一致，否则按保存的通用档位 */
  level: QualityLevel;
  /** 平台具体选择标识（如 netease:hires）；缺省时按通用档位映射目录项 */
  selection?: string;
}

/** 平台 → 播放音质偏好；未出现的平台读取 HQ 缺省 */
export type PlaybackQualityPreferences = Partial<Record<Platform, PlaybackQualityPreference>>;

/** 未配置平台与非平台来源的缺省偏好：极高（HQ），不带具体选择 */
export const DEFAULT_PLAYBACK_PREFERENCE: PlaybackQualityPreference = { level: "hq" };

/** 当前目录认识的通用档位集合，用于拒绝非法存档档位 */
const KNOWN_LEVELS: ReadonlySet<string> = new Set(QUALITY_ORDER);

/** 校验存档档位是否为目录认识的通用档位 */
const isKnownLevel = (value: unknown): value is QualityLevel =>
  typeof value === "string" && KNOWN_LEVELS.has(value);

/**
 * 读取某来源当前生效的播放音质偏好
 *
 * 非在线平台（本地 / 流媒体 / 插件）固定返回 HQ 缺省，不回退旧全局配置；
 * 平台未配置或存档档位非法时同样按 HQ 缺省处理
 * @param player - 播放器设置（至少包含 qualityByPlatform 字段）
 * @param source - 曲目来源
 * @returns 生效的播放音质偏好（全新对象，可安全持有）
 */
export const getPlaybackQualityPreference = (
  player: { qualityByPlatform?: PlaybackQualityPreferences },
  source: TrackSource,
): PlaybackQualityPreference => {
  if (!isPlatform(source)) return { ...DEFAULT_PLAYBACK_PREFERENCE };
  const stored = player.qualityByPlatform?.[source];
  if (!stored) return { ...DEFAULT_PLAYBACK_PREFERENCE };
  const level = isKnownLevel(stored.level) ? stored.level : DEFAULT_PLAYBACK_PREFERENCE.level;
  return stored.selection ? { level, selection: stored.selection } : { level };
};

/**
 * 规范化单个平台的存档偏好
 *
 * 具体选择经 normalizeStoredQualitySelection 升级旧别名；已退休的同平台选择
 * 原样保留（由源入口显式报错，禁止静默换档），目录缺失时档位回落 HQ。选择
 * 必须归属该平台自身，跨平台的选择连同整条存档视为非法清除；无选择时仅接受
 * 目录认识的通用档位，非法档位视为未配置（读取 HQ 缺省）
 * @param platform - 该条目归属的平台
 * @param stored - 存档条目（可为任意历史数据）
 * @returns 规范化后的偏好；整条非法时返回空
 */
const normalizePreference = (
  platform: Platform,
  stored: unknown,
): PlaybackQualityPreference | undefined => {
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return undefined;
  const record = stored as { level?: unknown; selection?: unknown };
  if (typeof record.selection === "string" && record.selection) {
    const selection = normalizeStoredQualitySelection(record.selection);
    if (!selection || !selection.startsWith(`${platform}:`)) return undefined;
    return {
      level: findPlatformQuality(selection)?.level ?? DEFAULT_PLAYBACK_PREFERENCE.level,
      selection,
    };
  }
  return isKnownLevel(record.level) ? { level: record.level } : undefined;
};

/**
 * 规范化各平台播放音质存档并迁移旧全局具体选择
 *
 * - 仅保留已知平台且结构合法的条目；旧别名升级为规范档，退休的同平台选择
 *   原样保留供源入口显式报错；非法条目整条清除，该平台回到 HQ 缺省
 * - 旧全局 songQualitySelection 只迁移到其归属平台，且不覆盖该平台已保存的
 *   配置（已存条目优先）；未知标识或不带具体选择的旧全局档位不迁移，
 *   五个平台全部保持 HQ 缺省
 * @param stored - 存档的 qualityByPlatform（可为任意历史数据）
 * @param legacySelection - 旧全局 songQualitySelection（可选；仅具体选择参与迁移）
 * @returns 规范化后的各平台偏好（全新对象，可安全写入 store）
 */
export const normalizePlaybackQualityPreferences = (
  stored: unknown,
  legacySelection?: unknown,
): PlaybackQualityPreferences => {
  const result: PlaybackQualityPreferences = {};
  if (stored && typeof stored === "object" && !Array.isArray(stored)) {
    for (const [key, value] of Object.entries(stored)) {
      if (!isPlatform(key)) continue;
      const preference = normalizePreference(key, value);
      if (preference) result[key] = preference;
    }
  }
  const legacy =
    typeof legacySelection === "string" && legacySelection
      ? normalizeStoredQualitySelection(legacySelection)
      : undefined;
  if (!legacy) return result;
  const platform = legacy.split(":", 1)[0];
  if (isPlatform(platform) && !result[platform]) {
    result[platform] = {
      level: findPlatformQuality(legacy)?.level ?? DEFAULT_PLAYBACK_PREFERENCE.level,
      selection: legacy,
    };
  }
  return result;
};
