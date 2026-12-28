/**
 * 头像图片纯函数：魔数嗅探、像素尺寸解析、下载源白名单、内容寻址文件名
 * 不依赖 electron，便于单测；解码/下载/落盘在 image.ts
 */

import crypto from "node:crypto";

/** 允许下载头像的 CDN 域后缀（网易 / QQ / 酷狗 / 酷我 官方图床） */
const ALLOWED_HOST_SUFFIXES = [".126.net", ".gtimg.cn", ".kugou.com", ".kuwo.cn"];

/** 解压炸弹像素上限（宽高各自不超过该值） */
export const AVATAR_MAX_PIXELS = 8192;

/** 解压炸弹总面积上限（约 16MP，512 头像源无需更大） */
export const AVATAR_MAX_TOTAL_PIXELS = 16_000_000;

/** 持久化目标边长 */
export const AVATAR_TARGET_SIZE = 512;

/** 文件名内容 hash 段长度 */
const CONTENT_HASH_CHARS = 16;

export type AvatarImageFormat = "jpg" | "png";

/**
 * 判断下载源是否为白名单 CDN（http 一律先强转 https 再校验）
 * @param url - 候选头像 URL
 * @returns 是否允许下载
 */
export const isAllowedAvatarSource = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_HOST_SUFFIXES.some(
      (suffix) => host === suffix.slice(1) || host.endsWith(suffix),
    );
  } catch {
    return false;
  }
};

/**
 * 魔数嗅探图片格式：仅接受 JPEG / PNG（nativeImage 可解码且平台头像均为此类）
 * @param bytes - 原始字节
 * @returns 格式，未知返回 null
 */
export const sniffAvatarFormat = (bytes: Buffer): AvatarImageFormat | null => {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "jpg";
  const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (pngSignature.every((byte, index) => bytes[index] === byte)) return "png";
  return null;
};

/**
 * 解析 JPEG SOF 段像素尺寸（跳过变长段，读首个 SOFn）
 * @param bytes - JPEG 字节
 * @returns 尺寸，解析失败返回 null
 */
const jpegDimensions = (bytes: Buffer): { width: number; height: number } | null => {
  let offset = 2;
  while (offset + 9 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1];
    // 填充字节连续 0xff 跳过
    if (marker === 0xff) {
      offset += 1;
      continue;
    }
    if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = bytes.readUInt16BE(offset + 2);
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (offset + 9 > bytes.length) return null;
      const height = bytes.readUInt16BE(offset + 5);
      const width = bytes.readUInt16BE(offset + 7);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += 2 + length;
  }
  return null;
};

/**
 * 解析图片像素尺寸（PNG IHDR / JPEG SOF），供解码前拦解压炸弹
 * @param bytes - 原始字节
 * @param format - 嗅探结果
 * @returns 尺寸，解析失败返回 null
 */
export const readAvatarDimensions = (
  bytes: Buffer,
  format: AvatarImageFormat,
): { width: number; height: number } | null => {
  if (format === "png") {
    // PNG 签名 8 字节 + IHDR 长度(13) 4 字节 + "IHDR" 4 字节 + 宽高各 4 字节
    if (bytes.length < 24) return null;
    const ihdrMagic = [0x49, 0x48, 0x44, 0x52];
    if (!ihdrMagic.every((byte, index) => bytes[12 + index] === byte)) return null;
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return jpegDimensions(bytes);
};

/**
 * 尺寸是否在解压炸弹限制内：宽高 ≤8192 且总面积 ≤16MP
 * @param dimensions - 解析出的尺寸
 * @returns 是否放行
 */
export const isAvatarDimensionsSafe = (dimensions: { width: number; height: number }): boolean =>
  dimensions.width <= AVATAR_MAX_PIXELS &&
  dimensions.height <= AVATAR_MAX_PIXELS &&
  dimensions.width * dimensions.height <= AVATAR_MAX_TOTAL_PIXELS;

/**
 * 内容寻址文件名：platform + 平台 id + 内容 hash，同一平台身份（不同本地名可映射到同一身份）
 * 复用同一份图片文件，换图即换 URL
 * @param platform - 平台标识
 * @param platformId - 平台歌手 ID
 * @param bytes - 最终落盘字节
 * @returns 文件名
 */
export const buildAvatarFileName = (
  platform: string,
  platformId: string,
  bytes: Buffer,
): string => {
  const id = sanitizePlatformId(platformId);
  const contentHash = crypto.createHash("sha1").update(bytes).digest("hex");
  return `${platform}-${id}-${contentHash.slice(0, CONTENT_HASH_CHARS)}.jpg`;
};

/**
 * 手动本地图片文件名：无平台身份，纯内容寻址
 * @param bytes - 最终落盘字节
 * @returns 文件名
 */
export const buildLocalAvatarFileName = (bytes: Buffer): string => {
  const contentHash = crypto.createHash("sha1").update(bytes).digest("hex");
  return `local-${contentHash.slice(0, CONTENT_HASH_CHARS)}.jpg`;
};

/**
 * 平台 ID 只允许字母数字（网易数字 id / QQ singerMID / 酷狗 AuthorId / 酷我 ARTISTID），杜绝文件名注入
 * @param platformId - 原始 ID
 * @returns 消毒后的 ID，空串表示无效
 */
export const sanitizePlatformId = (platformId: string): string =>
  platformId.replace(/[^0-9a-zA-Z]/g, "").slice(0, 64);

/**
 * 协议 URL
 *
 * filename 放在 image/ 路径段而非 hostname——WHATWG/Chromium 会把 hostname
 * 小写化，QQ singerMID 大小写敏感，放 hostname 会导致文件找不到
 *
 * @param filename - 落盘文件名
 * @returns artist-avatar://image/{filename}
 */
export const avatarUrlForFileName = (filename: string): string =>
  `artist-avatar://image/${filename}`;

/** 文件名严格白名单：官方平台（平台名+字母数字 id+16 位 hex 内容 hash）或手动本地（纯内容 hash） */
const FILENAME_PATTERN =
  /^(?:(?:netease|qqmusic|kugou|kuwo)-[0-9a-zA-Z]{1,64}|local)-[0-9a-f]{16}\.jpg$/;

/**
 * 校验协议请求中的文件名是否为合法落盘产物，杜绝任意本地文件读取
 * @param filename - 协议 URL 中的文件名
 * @returns 是否合法
 */
export const isSafeAvatarFileName = (filename: string): boolean => FILENAME_PATTERN.test(filename);
