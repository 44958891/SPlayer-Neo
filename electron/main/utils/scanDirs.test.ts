import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { comparableDir, isNestedDir } from "./scanDirs";

const win32 = process.platform === "win32";
const base = path.resolve("base");
const dir = (...parts: string[]): string => path.join(base, ...parts);

describe("isNestedDir 扫描目录嵌套判定", () => {
  it("祖先与后代互判为嵌套", () => {
    assert.equal(isNestedDir(dir("music"), dir("music", "pop")), true);
    assert.equal(isNestedDir(dir("music", "pop"), dir("music")), true);
  });

  it("同前缀兄弟目录不算嵌套", () => {
    assert.equal(isNestedDir(dir("music"), dir("music2")), false);
    assert.equal(isNestedDir(dir("music2"), dir("music")), false);
  });

  it("归一化后相同不算嵌套", () => {
    assert.equal(isNestedDir(dir("music"), dir("music")), false);
  });

  it("末尾多余分隔符不影响判定", () => {
    assert.equal(isNestedDir(dir("music") + path.sep, dir("music", "pop")), true);
    if (win32) {
      assert.equal(comparableDir("D:\\Music\\") === comparableDir("D:\\Music"), true);
    }
  });

  it("分隔符混用与大小写差异在 Windows 下归一", { skip: !win32 }, () => {
    assert.equal(isNestedDir("D:/Music", "D:\\Music\\Pop"), true);
    assert.equal(isNestedDir("d:\\music", "D:\\Music"), false);
    assert.equal(comparableDir("d:/music/") === comparableDir("D:\\Music"), true);
  });

  it("盘符根识别为所有同级目录的祖先", { skip: !win32 }, () => {
    assert.equal(isNestedDir("D:\\", "D:\\Music"), true);
    assert.equal(isNestedDir("C:\\", "D:\\Music"), false);
  });

  it("UNC 根与其共享内子目录判为嵌套", { skip: !win32 }, () => {
    assert.equal(isNestedDir("\\\\server\\share", "\\\\server\\share\\music"), true);
    assert.equal(isNestedDir("\\\\server\\share", "\\\\server\\share2"), false);
  });

  it("posix 根目录识别为祖先且大小写敏感", { skip: win32 }, () => {
    assert.equal(isNestedDir("/srv/music", "/srv/music/pop"), true);
    assert.equal(isNestedDir("/srv", "/srv/music"), true);
    assert.equal(comparableDir("/srv/music") === comparableDir("/SRV/MUSIC"), false);
  });
});
