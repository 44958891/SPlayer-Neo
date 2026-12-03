import type { PlaybackSourceInfo } from "../types/player";
import type { QualityProvenance } from "../types/quality";

/**
 * 构造不含地址、路径或密钥的播放来源白名单
 * @param provider - 本次实际播放方式
 * @param provenance - 随实际文件或解析结果取得的原提供者依据
 * @param pluginId - 本次插件调用确认的身份，与档位证据分别判断
 * @param manifest - 当前可确认的插件名称和版本，不代表文件生成时的历史版本
 * @returns 可跨进程传递的轻量来源信息
 */
export const createPlaybackSourceInfo = (
  provider: PlaybackSourceInfo["provider"],
  provenance?: QualityProvenance,
  pluginId?: string,
  manifest?: { name?: string; version?: string },
): PlaybackSourceInfo => {
  const originProvider =
    provider === "official" || provider === "plugin" || provider === "streaming"
      ? provider
      : provenance?.provider;
  const id = originProvider === "plugin" ? (pluginId ?? provenance?.pluginId) : undefined;
  return {
    provider,
    ...(originProvider ? { originProvider } : {}),
    ...(id ? { pluginId: id } : {}),
    ...(id && manifest && (manifest.name || manifest.version)
      ? {
          pluginManifest: {
            ...(manifest.name ? { name: manifest.name } : {}),
            ...(manifest.version ? { version: manifest.version } : {}),
          },
        }
      : {}),
  };
};

/**
 * 校验 IPC 来源信息并剔除白名单以外的字段
 * @param value - 待校验的跨进程数据
 * @returns 有效来源，未知结构返回 undefined
 */
export const validatePlaybackSourceInfo = (value: unknown): PlaybackSourceInfo | undefined => {
  if (!value || typeof value !== "object") return undefined;
  const input = value as Record<string, unknown>;
  if (
    !["official", "plugin", "cache", "download", "local", "streaming"].includes(
      String(input.provider),
    )
  )
    return undefined;
  const provider = input.provider as PlaybackSourceInfo["provider"];
  const origin = input.originProvider;
  const provenance: QualityProvenance | undefined =
    origin === "official" || origin === "plugin"
      ? { provider: origin, evidence: "request" as const }
      : undefined;
  const manifest = input.pluginManifest as Record<string, unknown> | undefined;
  return createPlaybackSourceInfo(
    provider,
    provenance,
    typeof input.pluginId === "string" ? input.pluginId : undefined,
    manifest && typeof manifest === "object"
      ? {
          name: typeof manifest.name === "string" ? manifest.name : undefined,
          version: typeof manifest.version === "string" ? manifest.version : undefined,
        }
      : undefined,
  );
};
