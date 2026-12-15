import { describe, expect, it } from "vitest";
import type { QualityLevel } from "../types/quality";
import type {
  PlaybackQualityPreference,
  PlaybackQualityPreferences,
} from "./playbackQualityPreferences";
import {
  DEFAULT_PLAYBACK_PREFERENCE,
  getPlaybackQualityPreference,
  normalizePlaybackQualityPreferences,
} from "./playbackQualityPreferences";

describe("getPlaybackQualityPreference 平台隔离", () => {
  it("非平台来源固定返回 HQ 缺省，不读任何平台偏好", () => {
    const player: { qualityByPlatform?: PlaybackQualityPreferences } = {
      qualityByPlatform: { netease: { level: "jymaster", selection: "netease:jymaster" } },
    };
    for (const source of ["local", "streaming", "plugin"] as const) {
      expect(getPlaybackQualityPreference(player, source)).toEqual(DEFAULT_PLAYBACK_PREFERENCE);
    }
  });

  it("平台未配置、字段缺失或档位非法时按 HQ 缺省，不回退旧全局", () => {
    expect(getPlaybackQualityPreference({}, "kuwo")).toEqual(DEFAULT_PLAYBACK_PREFERENCE);
    expect(getPlaybackQualityPreference({ qualityByPlatform: {} }, "migu")).toEqual(
      DEFAULT_PLAYBACK_PREFERENCE,
    );
    expect(
      getPlaybackQualityPreference(
        { qualityByPlatform: { migu: { level: "nope" as never } } },
        "migu",
      ),
    ).toEqual(DEFAULT_PLAYBACK_PREFERENCE);
  });

  it("已配置平台返回档位与具体选择，返回全新对象", () => {
    const player: { qualityByPlatform?: PlaybackQualityPreferences } = {
      qualityByPlatform: {
        netease: { level: "hi-res", selection: "netease:hires" },
        qqmusic: { level: "lossless" },
      },
    };
    expect(getPlaybackQualityPreference(player, "netease")).toEqual({
      level: "hi-res",
      selection: "netease:hires",
    });
    expect(getPlaybackQualityPreference(player, "qqmusic")).toEqual({ level: "lossless" });
    const first: PlaybackQualityPreference = getPlaybackQualityPreference(player, "netease");
    first.level = "lq";
    expect(getPlaybackQualityPreference(player, "netease").level).toBe("hi-res");
    const hq: QualityLevel = DEFAULT_PLAYBACK_PREFERENCE.level;
    expect(hq).toBe("hq");
  });
});

describe("normalizePlaybackQualityPreferences 存档规范化", () => {
  it("保留合法条目，仅记录通用档位的条目原样保留", () => {
    expect(
      normalizePlaybackQualityPreferences({
        netease: { level: "hi-res", selection: "netease:hires" },
        kuwo: { level: "lossless" },
      }),
    ).toEqual({
      netease: { level: "hi-res", selection: "netease:hires" },
      kuwo: { level: "lossless" },
    });
  });

  it("清除垃圾数据：非对象条目、非法档位、未知平台键", () => {
    expect(
      normalizePlaybackQualityPreferences({
        netease: "lossless",
        kuwo: { level: "nope" },
        migu: null,
        unknown: { level: "hq" },
      }),
    ).toEqual({});
  });

  it("空字符串选择视为无选择，合法档位按通用档位保留", () => {
    expect(
      normalizePlaybackQualityPreferences({ qqmusic: { level: "hq", selection: "" } }),
    ).toEqual({ qqmusic: { level: "hq" } });
  });

  it("旧别名升级为规范档，档位按目录重算", () => {
    expect(
      normalizePlaybackQualityPreferences({
        qqmusic: { level: "hi-res", selection: "qqmusic:jymaster" },
      }),
    ).toEqual({ qqmusic: { level: "jymaster", selection: "qqmusic:master" } });
  });

  it("退休的同平台选择原样保留，档位回落 HQ；跨平台选择整条清除", () => {
    expect(
      normalizePlaybackQualityPreferences({
        migu: { level: "hi-res", selection: "migu:migu-master" },
        kuwo: { level: "sky", selection: "netease:sky" },
      }),
    ).toEqual({ migu: { level: "hq", selection: "migu:migu-master" } });
  });

  it("目录未知的未知选择整条清除", () => {
    expect(
      normalizePlaybackQualityPreferences({ netease: { level: "hq", selection: "netease:ghost" } }),
    ).toEqual({});
  });
});

describe("normalizePlaybackQualityPreferences 旧全局迁移", () => {
  it("旧全局具体选择只迁入其归属平台", () => {
    expect(normalizePlaybackQualityPreferences({}, "netease:jymaster")).toEqual({
      netease: { level: "jymaster", selection: "netease:jymaster" },
    });
    expect(normalizePlaybackQualityPreferences(undefined, "qqmusic:jymaster")).toEqual({
      qqmusic: { level: "jymaster", selection: "qqmusic:master" },
    });
  });

  it("已存条目优先，旧全局不覆盖该平台已保存配置，也不迁其他平台", () => {
    const stored: PlaybackQualityPreferences = {
      netease: { level: "lossless", selection: "netease:lossless" },
    };
    expect(normalizePlaybackQualityPreferences(stored, "netease:jymaster")).toEqual(stored);
    expect(Object.hasOwn(normalizePlaybackQualityPreferences({}, "netease:jymaster"), "kuwo")).toBe(
      false,
    );
  });

  it("未知标识或不带选择的旧全局档位不迁移，五平台保持缺省", () => {
    expect(normalizePlaybackQualityPreferences({}, "netease:ghost")).toEqual({});
    expect(normalizePlaybackQualityPreferences({}, undefined)).toEqual({});
    expect(normalizePlaybackQualityPreferences({}, "hq")).toEqual({});
    expect(normalizePlaybackQualityPreferences({}, 42)).toEqual({});
  });

  it("旧全局退休选择迁入原平台并保留原标识供显式失败", () => {
    expect(normalizePlaybackQualityPreferences(undefined, "kuwo:hires")).toEqual({
      kuwo: { level: "hq", selection: "kuwo:hires" },
    });
  });
});
