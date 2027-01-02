#!/usr/bin/env tsx

/**
 * SPlayer Neo 双轨版本号推进
 *
 * 版本采用「内部 SemVer + 公开两段号」双轨：
 * - `version`        工具链 SemVer（electron-updater / 清单 / 构建元数据），如 1.4.0-beta.2
 * - `displayVersion` 公开显示号（界面 / 发布标签 / 安装包名），如 1.4-beta.2
 *
 * 公开号规则：内部 x.y.0 折叠为 x.y；非零修订号保留三段（历史补丁线，如 1.2.1-beta.1）
 * 发布标签固定为 `v` + displayVersion，如 v1.4-beta.2
 *
 * 版本策略：正式版之间用 beta 累积，累积够了再提升为正式版。
 * - `beta`    1.4.0 → 1.5.0-beta.1，1.4.0-beta.1 → 1.4.0-beta.2
 * - `promote` 1.4.0-beta.2 → 1.4.0（发布正式版，去掉 beta 后缀）
 * - `--patch` 旧补丁线别名，已移除：按下一 minor 处理，不再产生隐藏补丁版本
 *
 * 一次写回同时更新 version 与 displayVersion（临时文件 + rename 原子落盘），
 * 不动 CHANGELOG；改完请手动补一条更新记录。
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { publicAppVersion } from "../shared/utils/appVersion";

/** 包描述文件绝对路径 */
const pkgPath = path.join(process.cwd(), "package.json");

/** 匹配 主.次.修订 或 主.次.修订-beta.N */
const VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-beta\.(\d+))?$/;

interface ParsedVersion {
  raw: string;
  major: number;
  minor: number;
  patch: number;
  beta: number | null;
}

/**
 * 解析内部 SemVer，格式不符返回 null
 * @param raw - 版本字符串
 * @returns 解析结果或 null
 */
export const parseVersion = (raw: string): ParsedVersion | null => {
  const match = VERSION_RE.exec(raw);
  if (!match) return null;
  return {
    raw,
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    beta: match[4] === undefined ? null : Number(match[4]),
  };
};

/**
 * 内部 SemVer 转公开两段号：复用 shared 单一实现，避免与构建器/界面推导规则漂移
 * @param internal - 内部版本，如 1.4.0-beta.2 / 1.2.1-beta.1
 * @returns 公开版本，如 1.4-beta.2 / 1.2.1-beta.1
 */
export const toPublicVersion = publicAppVersion;

/**
 * 由内部版本生成双轨字段值
 * @param version - 内部 SemVer
 * @returns version 与 displayVersion 字段
 */
export const formatVersions = (version: string): { version: string; displayVersion: string } => ({
  version,
  displayVersion: toPublicVersion(version),
});

/**
 * 推进到下一 beta：beta 线内递增序号；正式版进入下一 minor 的 beta.1（不产生隐藏补丁线）
 * @param current - 当前解析后的版本
 * @returns 下一 beta 版本
 */
export const nextBeta = (current: ParsedVersion): ParsedVersion => {
  if (current.beta !== null) {
    return {
      ...current,
      beta: current.beta + 1,
      raw: `${current.major}.${current.minor}.${current.patch}-beta.${current.beta + 1}`,
    };
  }
  return {
    ...current,
    minor: current.minor + 1,
    patch: 0,
    beta: 1,
    raw: `${current.major}.${current.minor + 1}.0-beta.1`,
  };
};

/**
 * 提升 beta 为正式版，去掉 beta 后缀；已是正式版返回 null
 * @param current - 当前解析后的版本
 * @returns 正式版或 null
 */
export const promote = (current: ParsedVersion): ParsedVersion | null => {
  if (current.beta === null) return null;
  return {
    ...current,
    beta: null,
    raw: `${current.major}.${current.minor}.${current.patch}`,
  };
};

/**
 * 在 package.json 原文中同时替换 version 与 displayVersion 两个字段；
 * displayVersion 键缺失时紧跟 version 字段插入
 * @param raw - package.json 原文
 * @param versions - 双轨字段值
 * @returns 替换后的新原文
 */
export const applyVersions = (
  raw: string,
  versions: { version: string; displayVersion: string },
): string => {
  const versionPattern = /("version"\s*:\s*")[^"]*(")/;
  if (!versionPattern.test(raw)) throw new Error("package.json 中未找到 version 字段");
  let next = raw.replace(versionPattern, `$1${versions.version}$2`);
  const displayPattern = /("displayVersion"\s*:\s*")[^"]*(")/;
  if (displayPattern.test(next)) {
    next = next.replace(displayPattern, `$1${versions.displayVersion}$2`);
  } else {
    next = next.replace(versionPattern, `$&,\n  "displayVersion": "${versions.displayVersion}"`);
  }
  return next;
};

/**
 * 原子写回 package.json：先写临时文件再 rename，避免半写状态
 * @param versions - 双轨字段值
 */
const writeVersions = (versions: { version: string; displayVersion: string }): void => {
  const raw = fs.readFileSync(pkgPath, "utf8");
  const next = applyVersions(raw, versions);
  if (next === raw) throw new Error("package.json 未发生任何变更");
  const tmpPath = `${pkgPath}.tmp`;
  fs.writeFileSync(tmpPath, next);
  fs.renameSync(tmpPath, pkgPath);
};

/** 命令行入口：解析命令、计算并原子写回双轨版本 */
const main = (): void => {
  const args = process.argv.slice(2);
  const command = args[0];
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { version: string };
  const current = parseVersion(pkg.version);
  if (!current) {
    console.error(`无法识别的版本号: ${pkg.version}（只支持 x.y.z 或 x.y.z-beta.N）`);
    process.exit(1);
  }

  let next: ParsedVersion;
  if (command === "beta") {
    if (args.includes("--patch")) {
      console.error("提示: 补丁线已移除，--patch 按下一 minor 处理（不产生隐藏补丁版本）");
    }
    next = nextBeta(current);
  } else if (command === "promote") {
    const promoted = promote(current);
    if (!promoted) {
      console.error(`当前已是正式版 ${current.raw}，无需提升`);
      process.exit(1);
    }
    next = promoted;
  } else {
    console.error("用法: pnpm version:beta | pnpm version:beta:patch | pnpm version:promote");
    process.exit(1);
  }

  const versions = formatVersions(next.raw);
  writeVersions(versions);
  console.log(`${current.raw} → ${versions.version}（displayVersion: ${versions.displayVersion}）`);
};

const isDirectRun = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) main();
