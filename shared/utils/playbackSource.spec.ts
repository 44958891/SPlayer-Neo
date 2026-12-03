import { describe, expect, it } from "vitest";
import { createPlaybackSourceInfo, validatePlaybackSourceInfo } from "./playbackSource";

describe("播放来源白名单", () => {
  it("请求证据不影响已确认的插件身份，manifest只保留名称和版本", () => {
    const source = createPlaybackSourceInfo(
      "cache",
      {
        provider: "plugin",
        pluginId: "actual",
        evidence: "request",
      },
      undefined,
      { name: "Current", version: "2.0", url: "https://secret", keys: "secret" } as never,
    );
    expect(source).toEqual({
      provider: "cache",
      originProvider: "plugin",
      pluginId: "actual",
      pluginManifest: { name: "Current", version: "2.0" },
    });
    expect(JSON.stringify(source)).not.toMatch(/secret|url|keys|path/);
  });
  it("旧缓存与本地文件不按目录猜测原提供者", () => {
    expect(createPlaybackSourceInfo("cache")).toEqual({ provider: "cache" });
    expect(createPlaybackSourceInfo("local")).toEqual({ provider: "local" });
    expect(createPlaybackSourceInfo("streaming")).toEqual({
      provider: "streaming",
      originProvider: "streaming",
    });
  });
  it("IPC校验剔除地址和任意附加字段", () => {
    expect(
      validatePlaybackSourceInfo({
        provider: "plugin",
        pluginId: "p",
        url: "secret",
        path: "secret",
        pluginManifest: { name: "Name", version: "1", key: "secret" },
      }),
    ).toEqual({
      provider: "plugin",
      originProvider: "plugin",
      pluginId: "p",
      pluginManifest: { name: "Name", version: "1" },
    });
    expect(validatePlaybackSourceInfo({ provider: "spoofed" })).toBeUndefined();
  });
});
