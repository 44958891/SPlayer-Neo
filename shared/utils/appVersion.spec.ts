import { describe, expect, it } from "vitest";
import { internalAppVersion, publicAppVersion } from "./appVersion";

describe("公开两段版本与内部 SemVer", () => {
  it("Beta 与正式版本双向转换", () => {
    expect(publicAppVersion("1.4.0-beta.2")).toBe("1.4-beta.2");
    expect(internalAppVersion("1.4-beta.2")).toBe("1.4.0-beta.2");
    expect(publicAppVersion("1.4.0")).toBe("1.4");
    expect(internalAppVersion("1.4")).toBe("1.4.0");
  });
  it("保留历史非零修订号与已归一版本", () => {
    expect(publicAppVersion("1.3.1-beta.2")).toBe("1.3.1-beta.2");
    expect(internalAppVersion("1.4.0-beta.2")).toBe("1.4.0-beta.2");
    expect(publicAppVersion("1.4-beta.2")).toBe("1.4-beta.2");
  });
});
