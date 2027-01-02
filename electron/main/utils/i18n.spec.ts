// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@main/utils/logger", () => ({
  systemLog: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { getLocale, isSupportedLocale, setLocale, t } from "./i18n";

describe("主进程语言白名单", () => {
  beforeEach(() => {
    setLocale("zh-CN");
  });

  it("isSupportedLocale 只放行 zh-CN 与 en-US", () => {
    for (const value of ["zh-CN", "en-US"]) expect(isSupportedLocale(value)).toBe(true);
    for (const value of ["fr-FR", "en-us", "", null, undefined, 42, {}, ["en-US"]])
      expect(isSupportedLocale(value)).toBe(false);
  });

  it("默认 zh-CN 文案可用，切换 en-US 后随语言变化", () => {
    expect(t("play")).toBe("播放");
    expect(setLocale("en-US")).toBe(true);
    expect(getLocale()).toBe("en-US");
    expect(t("play")).toBe("Play");
  });

  it("非法语言值不生效，状态与文案保持不变", () => {
    const invalidValues: unknown[] = ["fr-FR", "", null, 42, { locale: "en-US" }];
    for (const value of invalidValues) {
      expect(setLocale(value as never)).toBe(false);
    }
    expect(getLocale()).toBe("zh-CN");
    expect(t("play")).toBe("播放");
  });

  it("重复切换同一语言返回 false", () => {
    expect(setLocale("en-US")).toBe(true);
    expect(setLocale("en-US")).toBe(false);
    expect(setLocale("zh-CN")).toBe(true);
    expect(setLocale("zh-CN")).toBe(false);
  });
});
