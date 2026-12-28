/**
 * 已校验动态封面文件白名单
 *
 * cache:// 协议对 motion-covers 子目录只放行本清单内的文件，
 * 确保任何对外返回的地址都指向经过无声校验的缓存文件
 */

import path from "node:path";

/** 已通过无声校验的文件绝对路径集合，容量随磁盘缓存上限自然受限 */
const verified = new Set<string>();

/**
 * 归一化路径作为清单键；Windows 路径大小写不敏感，统一小写防绕过
 * @param filePath - 文件绝对路径
 * @returns 归一化路径
 */
const norm = (filePath: string): string => path.normalize(filePath).toLowerCase();

/**
 * 标记文件已通过无声校验
 * @param filePath - 文件绝对路径
 */
export const markVerified = (filePath: string): void => {
  verified.add(norm(filePath));
};

/**
 * 取消文件的已校验标记（删除或淘汰时调用）
 * @param filePath - 文件绝对路径
 */
export const unmarkVerified = (filePath: string): void => {
  verified.delete(norm(filePath));
};

/**
 * 判断文件是否在白名单内
 * @param filePath - 文件绝对路径
 * @returns 是否已校验
 */
export const isVerifiedMotionCoverFile = (filePath: string): boolean =>
  verified.has(norm(filePath));

/** 清空白名单 */
export const clearVerified = (): void => {
  verified.clear();
};
