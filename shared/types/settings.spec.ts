import { describe, expect, it } from "vitest";
import { UPDATE_CHANNELS, normalizeUpdateChannel } from "./settings";

/**
 * 更新通道归一化纯函数测试
 * 针对正式版 1.2.0 发布：历史旧通道取值（alpha/nightly 及任意失效值）
 * 在正式版版本环境下必须回退 stable，显式 stable/beta 保留；
 * 历史预发布版本环境仍按版本正则回退 beta。
 */
describe("normalizeUpdateChannel", () => {
  describe("正式版 1.2.0", () => {
    it.each(["alpha", "nightly", "invalid", 123, null, undefined])(
      "失效通道 %s 在正式版 1.2.0 下回退 stable",
      (channel) => {
        expect(normalizeUpdateChannel(channel, "1.2.0")).toBe("stable");
      },
    );

    it.each(["stable", "beta"])("显式通道 %s 在正式版 1.2.0 下保留", (channel) => {
      expect(normalizeUpdateChannel(channel, "1.2.0")).toBe(channel);
    });

    it("通道候选名单仅包含 stable 与 beta", () => {
      expect(UPDATE_CHANNELS).toEqual(["stable", "beta"]);
    });
  });

  describe("历史预发布版本", () => {
    it.each(["alpha", "nightly", undefined])(
      "失效通道 %s 在预发布版本 1.2.0-beta.10 下回退 beta",
      (channel) => {
        expect(normalizeUpdateChannel(channel, "1.2.0-beta.10")).toBe("beta");
      },
    );

    it.each([
      ["1.4-beta.2", "beta"],
      ["1.4", "stable"],
      ["1.1.0-beta.9", "beta"],
      ["1.2.0-beta", "beta"],
      ["1.2.0-beta.10", "beta"],
      ["1.2.0-betafoo", "stable"],
      ["1.2.0-nightly.1", "stable"],
      ["v1.2.0-beta.1", "stable"],
      ["1.2.0", "stable"],
    ] as const)("版本 %s 的失效通道按预发布正则边界回退 %s", (version, expected) => {
      expect(normalizeUpdateChannel(undefined, version)).toBe(expected);
    });
  });
});
