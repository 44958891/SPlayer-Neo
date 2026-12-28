import { describe, expect, it } from "vitest";
import { defaultSystemConfig } from "@shared/defaults/settings";
import type { SystemConfig } from "@shared/types/settings";
import { deepMerge } from "./utils";
import { migrations } from "./migrations";

/** 与 store init 相同的流程：合并默认值后按 __configVersion 应用待执行迁移 */
const runInit = (raw: Record<string, unknown>) => {
  const data = deepMerge(structuredClone(defaultSystemConfig), raw) as SystemConfig;
  const metaKey = "__configVersion";
  let currentVersion = (raw[metaKey] as number) ?? 0;
  const pending = migrations
    .filter((m) => m.version > currentVersion)
    .sort((a, b) => a.version - b.version);
  for (const m of pending) {
    m.migrate(data, raw);
    currentVersion = m.version;
  }
  return { data, version: currentVersion, ran: pending.length };
};

describe("localLyric repoDirs 迁移", () => {
  it("仅旧配置：单目录并入列表，旧开关启用状态保留", () => {
    const { data, version } = runInit({
      localLyric: { repoDir: "D:/lyrics", enableLocalTTMLOverride: true },
    });
    expect(data.localLyric.repoDirs).toEqual(["D:/lyrics"]);
    expect(data.localLyric.enableLocalLyricOverride).toBe(true);
    expect(data.localLyric).not.toHaveProperty("repoDir");
    expect(data.localLyric).not.toHaveProperty("enableLocalTTMLOverride");
    expect(version).toBe(1);
  });

  it("旧开关为 false 时同样保留关闭状态", () => {
    const { data } = runInit({
      localLyric: { repoDir: "D:/lyrics", enableLocalTTMLOverride: false },
    });
    expect(data.localLyric.repoDirs).toEqual(["D:/lyrics"]);
    expect(data.localLyric.enableLocalLyricOverride).toBe(false);
  });

  it("新旧混合：显式空数组与新开关优先，旧值退役不回填", () => {
    const { data } = runInit({
      localLyric: {
        repoDir: "D:/old",
        repoDirs: [],
        enableLocalTTMLOverride: true,
        enableLocalLyricOverride: false,
      },
    });
    expect(data.localLyric.repoDirs).toEqual([]);
    expect(data.localLyric.enableLocalLyricOverride).toBe(false);
    expect(data.localLyric).not.toHaveProperty("repoDir");
    expect(data.localLyric).not.toHaveProperty("enableLocalTTMLOverride");
  });

  it("已有新列表时旧单目录不覆盖", () => {
    const { data } = runInit({
      localLyric: { repoDir: "D:/old", repoDirs: ["D:/new"] },
    });
    expect(data.localLyric.repoDirs).toEqual(["D:/new"]);
  });

  it("版本门生效：重启后不再重跑迁移，用户清空列表不会从旧 repoDir 复活", () => {
    const first = runInit({ localLyric: { repoDir: "D:/lyrics" } });
    expect(first.ran).toBe(1);
    expect(first.data.localLyric.repoDirs).toEqual(["D:/lyrics"]);
    // 用户随后清空列表并落盘，配置带上已推进的版本号
    const persisted: Record<string, unknown> = {
      ...first.data,
      localLyric: { enableLocalLyricOverride: true, repoDirs: [] },
      __configVersion: first.version,
    };
    const second = runInit(persisted);
    expect(second.ran).toBe(0);
    expect(second.data.localLyric.repoDirs).toEqual([]);
  });
});
