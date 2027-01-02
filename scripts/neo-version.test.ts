import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  applyVersions,
  formatVersions,
  nextBeta,
  parseVersion,
  promote,
  toPublicVersion,
} from "./neo-version";

describe("parseVersion", () => {
  it("解析正式版与 beta 版", () => {
    assert.deepEqual(parseVersion("1.4.0"), {
      raw: "1.4.0",
      major: 1,
      minor: 4,
      patch: 0,
      beta: null,
    });
    assert.deepEqual(parseVersion("1.4.0-beta.2"), {
      raw: "1.4.0-beta.2",
      major: 1,
      minor: 4,
      patch: 0,
      beta: 2,
    });
  });

  it("拒绝非 SemVer 与非 beta 预发布", () => {
    assert.equal(parseVersion("1.4"), null);
    assert.equal(parseVersion("v1.4.0"), null);
    assert.equal(parseVersion("1.4.0-rc.1"), null);
    assert.equal(parseVersion("1.4-beta.2"), null);
  });
});

describe("toPublicVersion", () => {
  it("零修订号折叠为两段", () => {
    assert.equal(toPublicVersion("1.4.0-beta.2"), "1.4-beta.2");
    assert.equal(toPublicVersion("1.4.0"), "1.4");
  });

  it("非零修订号保留三段（历史补丁线语义）", () => {
    assert.equal(toPublicVersion("1.2.1-beta.1"), "1.2.1-beta.1");
    assert.equal(toPublicVersion("1.2.1"), "1.2.1");
  });
});

describe("formatVersions", () => {
  it("生成双轨字段", () => {
    assert.deepEqual(formatVersions("1.4.0-beta.2"), {
      version: "1.4.0-beta.2",
      displayVersion: "1.4-beta.2",
    });
    assert.deepEqual(formatVersions("1.4.0"), { version: "1.4.0", displayVersion: "1.4" });
    assert.deepEqual(formatVersions("1.2.1"), { version: "1.2.1", displayVersion: "1.2.1" });
  });
});

describe("nextBeta", () => {
  it("beta 线内只递增序号", () => {
    const current = parseVersion("1.4.0-beta.2");
    assert.ok(current);
    assert.equal(nextBeta(current).raw, "1.4.0-beta.3");
    assert.deepEqual(formatVersions(nextBeta(current).raw), {
      version: "1.4.0-beta.3",
      displayVersion: "1.4-beta.3",
    });
  });

  it("正式版进入下一 minor 的 beta.1", () => {
    const current = parseVersion("1.4.0");
    assert.ok(current);
    assert.equal(nextBeta(current).raw, "1.5.0-beta.1");
  });

  it("历史非零修订正式版进入下一 minor，不产生隐藏补丁版本", () => {
    const current = parseVersion("1.2.1");
    assert.ok(current);
    assert.equal(nextBeta(current).raw, "1.3.0-beta.1");
  });
});

describe("promote", () => {
  it("beta 去掉后缀成为正式版", () => {
    const current = parseVersion("1.4.0-beta.2");
    assert.ok(current);
    assert.deepEqual(formatVersions(promote(current)!.raw), {
      version: "1.4.0",
      displayVersion: "1.4",
    });
  });

  it("正式版无法再提升", () => {
    const current = parseVersion("1.4.0");
    assert.ok(current);
    assert.equal(promote(current), null);
  });
});

describe("applyVersions", () => {
  it("一次替换两个字段并保留其余内容", () => {
    const raw =
      '{\n  "name": "splayer-next",\n  "version": "1.4.0-beta.2",\n  "displayVersion": "1.4-beta.2",\n  "main": "./out/main/index.js"\n}\n';
    const next = applyVersions(raw, { version: "1.4.0-beta.3", displayVersion: "1.4-beta.3" });
    const parsed = JSON.parse(next) as Record<string, string>;
    assert.equal(parsed.version, "1.4.0-beta.3");
    assert.equal(parsed.displayVersion, "1.4-beta.3");
    assert.equal(parsed.main, "./out/main/index.js");
    assert.ok(next.endsWith("\n"));
  });

  it("displayVersion 键缺失且 version 为末项时插入结果可解析", () => {
    const raw = '{\n  "name": "splayer-next",\n  "version": "1.4.0"\n}\n';
    const next = applyVersions(raw, { version: "1.5.0-beta.1", displayVersion: "1.5-beta.1" });
    const parsed = JSON.parse(next) as Record<string, string>;
    assert.equal(parsed.version, "1.5.0-beta.1");
    assert.equal(parsed.displayVersion, "1.5-beta.1");
    assert.equal(parsed.name, "splayer-next");
  });

  it("displayVersion 键缺失且 version 后有逗号时不产生双逗号", () => {
    const raw =
      '{\n  "name": "splayer-next",\n  "version": "1.4.0",\n  "main": "./out/main/index.js"\n}\n';
    const next = applyVersions(raw, { version: "1.5.0-beta.1", displayVersion: "1.5-beta.1" });
    assert.ok(!next.includes(",,"), "不得出现连续逗号");
    const parsed = JSON.parse(next) as Record<string, string>;
    assert.equal(parsed.version, "1.5.0-beta.1");
    assert.equal(parsed.displayVersion, "1.5-beta.1");
    assert.equal(parsed.main, "./out/main/index.js");
  });

  it("缺少 version 字段时抛错", () => {
    assert.throws(
      () => applyVersions("{}", { version: "1.4.0", displayVersion: "1.4" }),
      /未找到 version/,
    );
  });
});
