/**
 * 头像图片管线：白名单下载 → 魔数/像素校验 → nativeImage 解码缩放 512 → 原子落盘
 *
 * 错误分型：网络故障抛 AvatarNetworkError（引擎按短退避重试），内容无效返回 null
 * 落盘返回租约（release），DB 提交完成后才释放 active 保护并按引用计数回收旧图
 */

import { nativeImage, net } from "electron";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getArtistAvatarDir } from "@main/utils/config";
import { libraryLog } from "@main/utils/logger";
import {
  countArtistAvatarFileNameRefs,
  listArtistAvatarFileNames,
} from "@main/database/artistAvatar";
import {
  buildAvatarFileName,
  buildLocalAvatarFileName,
  isAvatarDimensionsSafe,
  isAllowedAvatarSource,
  readAvatarDimensions,
  sniffAvatarFormat,
} from "./imageMeta";

/** 下载字节上限 */
const MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024;

/** 下载总超时 */
const DOWNLOAD_TIMEOUT_MS = 15_000;

/** 重定向逐跳上限 */
const MAX_REDIRECTS = 3;

/** 网络类故障：连接失败 / 超时 / 非 2xx / 重定向耗尽，引擎按 network 退避处理 */
export class AvatarNetworkError extends Error {}

/** 在途落盘文件保护集合：含最终名与 staging 名，落盘到 DB 提交期间由租约持有 */
const leasedPaths = new Set<string>();

/** staging 临时名：随机后缀避免同身份并发覆盖 */
const stagingPathFor = (target: string): string =>
  `${target}.${crypto.randomBytes(6).toString("hex")}.tmp`;

/** 由 staging 名还原最终名 */
const finalNameOfStaging = (stagingName: string): string =>
  stagingName.slice(0, -".tmp".length).replace(/\.[0-9a-f]{12}$/, "");

/**
 * 校验字节是否为可解码的安全图片：魔数白名单 + 尺寸限制
 * 下载与本地选择两条入口共用，防解压炸弹与非图伪装
 * @param bytes - 原始字节
 * @returns 是否通过
 */
export const isAvatarBytesSafe = (bytes: Buffer): boolean => {
  const format = sniffAvatarFormat(bytes);
  if (!format) return false;
  const dimensions = readAvatarDimensions(bytes, format);
  return !!dimensions && isAvatarDimensionsSafe(dimensions);
};

/**
 * 逐跳下载头像字节
 *
 * 重定向手动跟跳且每一跳都过白名单；拒绝路径（状态码/类型/超限）cancel body
 * 释放底层连接；网络类故障抛 AvatarNetworkError
 *
 * @param url - 候选头像 URL（provider 结果）
 * @returns 校验通过的字节，内容无效返回 null
 */
export const downloadAvatarImage = async (url: string): Promise<Buffer | null> => {
  let current = url.startsWith("http://") ? `https://${url.slice(7)}` : url;
  for (let hops = 0; hops <= MAX_REDIRECTS; hops += 1) {
    if (!isAllowedAvatarSource(current)) {
      libraryLog.warn("[artist-avatar] 非白名单下载源已拒绝");
      return null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    try {
      const response = await net.fetch(current, {
        signal: controller.signal,
        redirect: "manual",
      });
      // manual 重定向在不透明化实现下读不到 location，直接按网络故障拒绝
      if (response.status === 0 || response.type === "opaqueredirect") {
        throw new AvatarNetworkError("opaque redirect");
      }
      // 重定向：换目标继续逐跳白名单校验
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        void response.body?.cancel().catch(() => {});
        if (!location) throw new AvatarNetworkError("redirect without location");
        current = new URL(location, current).toString();
        continue;
      }
      if (!response.ok || !response.body) {
        void response.body?.cancel().catch(() => {});
        throw new AvatarNetworkError(`HTTP ${response.status}`);
      }
      const type = (response.headers.get("content-type") ?? "").toLowerCase();
      if (type && !type.startsWith("image/") && !type.startsWith("application/octet-stream")) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      const contentLength = Number(response.headers.get("content-length") ?? "");
      if (Number.isFinite(contentLength) && contentLength > MAX_DOWNLOAD_BYTES) {
        void response.body?.cancel().catch(() => {});
        return null;
      }
      const bytes = await readBoundedBody(response.body, controller);
      if (!bytes) return null;
      if (!isAvatarBytesSafe(bytes)) return null;
      return bytes;
    } catch (error) {
      if (error instanceof AvatarNetworkError) throw error;
      throw new AvatarNetworkError(error instanceof Error ? error.message : String(error));
    } finally {
      clearTimeout(timer);
    }
  }
  throw new AvatarNetworkError("too many redirects");
};

/**
 * 流式读取响应体，累计超限 abort 并判无效
 * @param body - 响应流
 * @param controller - 下载控制器
 * @returns 字节，超限返回 null
 */
const readBoundedBody = async (
  body: ReadableStream<Uint8Array>,
  controller: AbortController,
): Promise<Buffer | null> => {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_DOWNLOAD_BYTES) {
      controller.abort();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
};

/**
 * 解码并缩放头像：方图统一 512x512（含小图上采样，保证持久规格一致）；
 * 非方图最长边 512 等比缩放
 * @param bytes - 校验通过的字节
 * @returns JPEG 字节，解码失败返回 null
 */
export const decodeAndResizeAvatar = (bytes: Buffer): Buffer | null => {
  const image = nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) return null;
  const { width, height } = image.getSize();
  let resized = image;
  if (width === height && width !== 512) {
    resized = image.resize({ width: 512, height: 512 });
  } else if (width !== height) {
    const longest = Math.max(width, height);
    if (longest > 512) {
      resized = width > height ? image.resize({ width: 512 }) : image.resize({ height: 512 });
    }
  }
  const jpeg = resized.toJPEG(90);
  return jpeg.length ? jpeg : null;
};

/**
 * 原子写盘：随机 tmp + rename（覆盖语义），失败清理 staging
 * @param filename - 目标文件名
 * @param jpeg - 最终 JPEG 字节
 * @returns staging 清理回调（失败时已自行清理）
 */
const writeAvatarAtomically = async (
  filename: string,
  jpeg: Buffer,
): Promise<{ ok: boolean; release: () => void }> => {
  const dir = getArtistAvatarDir();
  const target = path.join(dir, filename);
  const staging = stagingPathFor(target);
  // 最终名与 staging 名同时入保护集，租约释放前清扫不会触碰
  leasedPaths.add(target);
  leasedPaths.add(staging);
  const release = (): void => {
    leasedPaths.delete(target);
    leasedPaths.delete(staging);
  };
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(staging, jpeg);
    await fs.rename(staging, target);
    leasedPaths.delete(staging);
    return { ok: true, release };
  } catch (error) {
    libraryLog.warn("[artist-avatar] 头像落盘失败:", error);
    await fs.rm(staging, { force: true }).catch(() => {});
    leasedPaths.delete(staging);
    release();
    return { ok: false, release };
  }
};

/** 落盘租约：release 必须在 DB 提交完成后调用，释放 active 保护 */
export interface AvatarStoreLease {
  filename: string;
  release: () => void;
}

/**
 * 处理并原子落盘官方头像（内容寻址：platform + id + 内容 hash）
 * @param platform - 平台标识
 * @param platformId - 平台歌手 ID
 * @param bytes - 下载字节
 * @returns 落盘租约，失败返回 null
 */
export const storeAvatarImage = async (
  platform: string,
  platformId: string,
  bytes: Buffer,
): Promise<AvatarStoreLease | null> => {
  const jpeg = decodeAndResizeAvatar(bytes);
  if (!jpeg) return null;
  const filename = buildAvatarFileName(platform, platformId, jpeg);
  const written = await writeAvatarAtomically(filename, jpeg);
  if (!written.ok) return null;
  return { filename, release: written.release };
};

/**
 * 处理并原子落盘手动本地头像：本地字节同样走魔数/像素前置校验（不只是下载路径）
 * @param bytes - 用户选择的图片字节
 * @returns 落盘租约，失败返回 null
 */
export const storeLocalAvatarImage = async (bytes: Buffer): Promise<AvatarStoreLease | null> => {
  if (!isAvatarBytesSafe(bytes)) return null;
  const jpeg = decodeAndResizeAvatar(bytes);
  if (!jpeg) return null;
  const filename = buildLocalAvatarFileName(jpeg);
  const written = await writeAvatarAtomically(filename, jpeg);
  if (!written.ok) return null;
  return { filename, release: written.release };
};

/**
 * 释放落盘租约并按引用计数回收旧文件
 * 共享身份图（多个本地名引用同一文件）不会被误删
 * @param lease - 本次落盘租约
 * @param previousFilename - 被替换的旧文件名（可空）
 */
export const commitAvatarLease = async (
  lease: AvatarStoreLease,
  previousFilename?: string | null,
): Promise<void> => {
  lease.release();
  if (previousFilename && previousFilename !== lease.filename) {
    await releaseAvatarFile(previousFilename);
  }
};

/** 弃用落盘结果：仅释放租约，不回收旧图（DB 提交失败时调用） */
export const abandonAvatarLease = (lease: AvatarStoreLease): void => {
  lease.release();
};

/**
 * 替换落图后清理旧文件：仅当旧文件名已无任何记录引用且不在途时删除
 * @param filename - 旧文件名
 */
export const releaseAvatarFile = async (filename: string): Promise<void> => {
  const full = path.join(getArtistAvatarDir(), filename);
  if (leasedPaths.has(full)) return;
  if (countArtistAvatarFileNameRefs(filename) > 0) return;
  await fs.rm(full, { force: true }).catch(() => {});
};

/**
 * 启动期一次性清扫：删除既无记录引用也不在途的孤儿文件（含 tmp 残留）
 * DB 不可用直接放弃（宁留孤儿不误删持久图）；日常替换走 commitAvatarLease 精确回收
 * @returns 清扫数量
 */
export const sweepAvatarOrphans = async (): Promise<number> => {
  const dir = getArtistAvatarDir();
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch {
    return 0;
  }
  let referenced: Set<string>;
  try {
    referenced = listArtistAvatarFileNames();
  } catch {
    // 数据库不可用时放弃清扫，绝不把有引用图当孤儿删
    return 0;
  }
  let removed = 0;
  for (const name of entries) {
    const full = path.join(dir, name);
    const finalName = name.endsWith(".tmp") ? finalNameOfStaging(name) : name;
    if (referenced.has(finalName)) continue;
    if (leasedPaths.has(full) || leasedPaths.has(path.join(dir, finalName))) continue;
    await fs.rm(full, { force: true }).catch(() => {});
    removed += 1;
  }
  if (removed > 0) libraryLog.info(`[artist-avatar] 清扫孤儿头像 ${removed} 个`);
  return removed;
};
