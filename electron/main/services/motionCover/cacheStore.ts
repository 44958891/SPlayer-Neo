/**
 * 动态封面文件缓存
 *
 * 成品文件名为 20 位十六进制哈希 + .mp4，提供原子写入、容量 LRU 淘汰、统计与清空
 */

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { MotionCoverStats } from "@shared/types/motionCover";

/** 成品缓存文件的合法文件名 */
const CLIP_NAME_PATTERN = /^[a-f0-9]{20}\.mp4$/;

/**
 * 来源地址对应的缓存文件名
 * @param videoUrl - 来源视频地址
 * @returns 文件名（sha1 前 20 位 + .mp4）
 */
export const clipFileName = (videoUrl: string): string =>
  `${crypto.createHash("sha1").update(videoUrl).digest("hex").slice(0, 20)}.mp4`;

/**
 * 确保缓存目录存在
 * @param dir - 缓存目录
 */
export const ensureCacheDir = async (dir: string): Promise<void> => {
  await fs.mkdir(dir, { recursive: true });
};

/**
 * 原子写入缓存文件：先写临时文件再改名，避免残缺文件被当作命中
 * @param dir - 缓存目录
 * @param name - 目标文件名
 * @param data - 文件字节
 * @returns 落盘后的绝对路径
 */
export const writeClipAtomic = async (
  dir: string,
  name: string,
  data: Uint8Array,
): Promise<string> => {
  // 并发写入同一目标时临时文件不能共用
  const temp = path.join(dir, `${name}.${crypto.randomUUID()}.part`);
  const dest = path.join(dir, name);
  try {
    await fs.writeFile(temp, data);
    await fs.rename(temp, dest);
  } catch (err) {
    await fs.rm(temp, { force: true });
    throw err;
  }
  return dest;
};

/**
 * 列出缓存目录中的成品文件：文件名白名单 + 普通文件（排除目录与符号链接）
 * @param dir - 缓存目录
 * @returns 文件路径、大小与修改时间列表
 */
const listClips = async (dir: string): Promise<{ full: string; size: number; mtime: number }[]> => {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const out: { full: string; size: number; mtime: number }[] = [];
  for (const name of names) {
    if (!CLIP_NAME_PATTERN.test(name)) continue;
    const full = path.join(dir, name);
    try {
      const stat = await fs.lstat(full);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      out.push({ full, size: stat.size, mtime: stat.mtimeMs });
    } catch {
      // 并发下文件可能已被删除，跳过
    }
  }
  return out;
};

/**
 * 统计缓存目录的真实文件数与总字节
 * @param dir - 缓存目录
 * @returns 统计结果
 */
export const statMotionCoverCache = async (dir: string): Promise<MotionCoverStats> => {
  const files = await listClips(dir);
  return { count: files.length, totalBytes: files.reduce((sum, file) => sum + file.size, 0) };
};

/**
 * 按修改时间 LRU 淘汰，保留预算只累计未删除项
 * @param dir - 缓存目录
 * @param limitBytes - 容量上限（字节）
 * @returns 被淘汰文件的绝对路径
 */
export const trimMotionCoverCache = async (dir: string, limitBytes: number): Promise<string[]> => {
  const files = await listClips(dir);
  files.sort((left, right) => right.mtime - left.mtime);
  const removed: string[] = [];
  let used = 0;
  for (const file of files) {
    if (used + file.size <= limitBytes) {
      used += file.size;
      continue;
    }
    await fs.rm(file.full, { force: true });
    removed.push(file.full);
  }
  return removed;
};

/**
 * 清空缓存目录中的全部文件（调用方须已中止在途任务）
 * @param dir - 缓存目录
 * @returns 被删除成品文件的绝对路径
 */
export const clearMotionCoverFiles = async (dir: string): Promise<string[]> => {
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    const full = path.join(dir, name);
    await fs.rm(full, { force: true });
    if (CLIP_NAME_PATTERN.test(name)) removed.push(full);
  }
  return removed;
};

/**
 * 刷新文件修改时间以保持 LRU 新鲜度
 * @param filePath - 文件绝对路径
 */
export const touchClip = async (filePath: string): Promise<void> => {
  const now = new Date();
  await fs.utimes(filePath, now, now);
};
