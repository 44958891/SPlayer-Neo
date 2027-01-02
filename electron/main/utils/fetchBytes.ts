/**
 * 把任意远端 URL 拉成字节，给 SMTC 高清封面用
 *
 * 主进程要拿封面字节是因为系统媒体集成 API 接受 Buffer，
 * 而渲染层的 Blob 跨进程传输不方便。
 */
import { net } from "electron";

/** 默认 15s 超时 */
const DEFAULT_TIMEOUT_MS = 15_000;
/** 最大允许 5MB */
const MAX_BYTES = 5 * 1024 * 1024;
/** 魔数 sniff 需要的字节窗口，覆盖 WEBP 标识的最远偏移 */
const IMAGE_SNIFF_BYTES = 12;

/** 常见图片格式的魔数前缀 */
const IMAGE_SIGNATURES: { offset: number; bytes: number[] }[] = [
  { offset: 0, bytes: [0xff, 0xd8, 0xff] }, // JPEG
  { offset: 0, bytes: [0x89, 0x50, 0x4e, 0x47] }, // PNG
  { offset: 0, bytes: [0x47, 0x49, 0x46, 0x38] }, // GIF87a / GIF89a
  { offset: 0, bytes: [0x42, 0x4d] }, // BMP
  { offset: 0, bytes: [0x00, 0x00, 0x01, 0x00] }, // ICO
  { offset: 4, bytes: [0x66, 0x74, 0x79, 0x70] }, // ISOBMFF ftyp：AVIF / HEIC 系列
];

/**
 * 按魔数判断字节开头是否为已知图片格式
 * @param head - 响应体开头字节
 * @returns 是否命中任一图片魔数
 */
const looksLikeImage = (head: Uint8Array): boolean => {
  const hasPrefix = (offset: number, bytes: number[]): boolean =>
    head.length >= offset + bytes.length && bytes.every((byte, i) => head[offset + i] === byte);
  // WEBP：RIFF 容器 + 偏移 8 的 WEBP 标识
  if (hasPrefix(0, [0x52, 0x49, 0x46, 0x46]) && hasPrefix(8, [0x57, 0x45, 0x42, 0x50])) return true;
  return IMAGE_SIGNATURES.some(({ offset, bytes }) => hasPrefix(offset, bytes));
};

/**
 * 获取远端 URL 的字节
 *
 * 流式累加并按 MAX_BYTES 提前 abort，避免恶意/异常服务器返回 GB 级 body 时
 * 把主进程内存吃光（res.arrayBuffer() 会无视 5MB 上限先全部缓冲）
 *
 * @param url 目标 URL
 * @param options.timeoutMs 总超时（包含读 body）
 * @param options.requireImage 要求响应为图片：声明 image/* 放行；octet-stream /
 * 缺失类型常见于未配 MIME 的反代与自建流媒体服务器，按魔数二次确认，
 * 内网服务的 HTML/JSON/纯文本响应不再被借道外带
 */
export const fetchBytes = async (
  url: string,
  options: { timeoutMs?: number; requireImage?: boolean } = {},
): Promise<Buffer | null> => {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, requireImage = false } = options;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await net.fetch(url, { signal: controller.signal });
    if (!res.ok || !res.body) return null;
    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    const declaredImage = type.startsWith("image/");
    if (
      requireImage &&
      !declaredImage &&
      !(type === "" || type.startsWith("application/octet-stream"))
    ) {
      return null;
    }

    // Content-Length 优先：超 MAX_BYTES 直接拒绝，不开始读
    const contentLength = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(contentLength) && contentLength > MAX_BYTES) return null;

    // 流式读取，累计超 MAX_BYTES 时 abort 释放底层 socket
    const chunks: Uint8Array[] = [];
    let total = 0;
    let sniffed = false;
    const reader = res.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_BYTES) {
        controller.abort();
        return null;
      }
      chunks.push(value);
      // 未声明图片类型时凑够 sniff 窗口即按魔数校验，命中失败立即断开
      if (requireImage && !declaredImage && !sniffed && total >= IMAGE_SNIFF_BYTES) {
        sniffed = true;
        if (!looksLikeImage(Buffer.concat(chunks, total).subarray(0, IMAGE_SNIFF_BYTES))) {
          controller.abort();
          return null;
        }
      }
    }
    if (total === 0) return null;
    // 不足 sniff 窗口的短响应在结束时校验
    if (
      requireImage &&
      !declaredImage &&
      !sniffed &&
      !looksLikeImage(Buffer.concat(chunks, total))
    ) {
      return null;
    }
    return Buffer.concat(chunks, total);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
};
