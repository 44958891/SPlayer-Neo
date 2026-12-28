// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  AVATAR_MAX_PIXELS,
  AVATAR_MAX_TOTAL_PIXELS,
  avatarUrlForFileName,
  buildAvatarFileName,
  buildLocalAvatarFileName,
  isAllowedAvatarSource,
  isAvatarDimensionsSafe,
  isSafeAvatarFileName,
  readAvatarDimensions,
  sanitizePlatformId,
  sniffAvatarFormat,
} from "./imageMeta";

/** 构造最小 PNG 头（签名 + IHDR 长度 13 + "IHDR" + 宽高） */
const pngHeader = (width: number, height: number): Buffer => {
  const buffer = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write("IHDR", 12, "ascii");
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
};

/** 构造含 SOF0 段的最小 JPEG 头 */
const jpegHeader = (width: number, height: number): Buffer => {
  const segments: number[] = [0xff, 0xd8];
  // APP0 段跳过用
  segments.push(0xff, 0xe0, 0x00, 0x04, 0x00, 0x00);
  // SOF0：长度 11（含精度/宽高/通道数）
  segments.push(
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    height >> 8,
    height & 0xff,
    width >> 8,
    width & 0xff,
    0x03,
  );
  return Buffer.from(segments);
};

describe("头像图片安全", () => {
  it("魔数嗅探：仅 JPEG/PNG 通过，其他格式拒绝", () => {
    expect(sniffAvatarFormat(jpegHeader(10, 10))).toBe("jpg");
    expect(sniffAvatarFormat(pngHeader(10, 10))).toBe("png");
    expect(sniffAvatarFormat(Buffer.from("<html><body>SSRF</body></html>"))).toBeNull();
    expect(sniffAvatarFormat(Buffer.from([0x89, 0x50]))).toBeNull();
  });

  it("PNG IHDR 尺寸解析正确（length 在 8，IHDR 魔数在 12）", () => {
    expect(readAvatarDimensions(pngHeader(500, 500), "png")).toEqual({ width: 500, height: 500 });
    // IHDR 魔数被篡改时拒绝
    const tampered = pngHeader(500, 500);
    tampered.write("XXXX", 12, "ascii");
    expect(readAvatarDimensions(tampered, "png")).toBeNull();
  });

  it("JPEG SOF 尺寸解析正确且跳过变长段", () => {
    expect(readAvatarDimensions(jpegHeader(300, 400), "jpg")).toEqual({ width: 300, height: 400 });
  });

  it("解压炸弹拦截：宽高 ≤8192 且总面积 ≤16MP", () => {
    expect(isAvatarDimensionsSafe({ width: 8192, height: 8192 })).toBe(false);
    expect(isAvatarDimensionsSafe({ width: 4000, height: 4000 })).toBe(true);
    expect(isAvatarDimensionsSafe({ width: 10000, height: 100 })).toBe(false);
    expect(isAvatarDimensionsSafe({ width: 512, height: 512 })).toBe(true);
    expect(AVATAR_MAX_PIXELS * AVATAR_MAX_PIXELS).toBeGreaterThan(AVATAR_MAX_TOTAL_PIXELS);
  });

  it("下载源白名单：仅 https 官方 CDN，http 与第三方拒绝", () => {
    expect(isAllowedAvatarSource("https://p1.music.126.net/abc.jpg")).toBe(true);
    expect(isAllowedAvatarSource("https://y.gtimg.cn/music/photo_new/a.jpg")).toBe(true);
    expect(isAllowedAvatarSource("https://singerimg.kugou.com/uploadpic/softhead/480/a.jpg")).toBe(
      true,
    );
    expect(isAllowedAvatarSource("https://img3.kuwo.cn/star/starheads/500/a.jpg")).toBe(true);
    expect(isAllowedAvatarSource("http://p1.music.126.net/abc.jpg")).toBe(false);
    expect(isAllowedAvatarSource("http://img3.kuwo.cn/star/starheads/500/a.jpg")).toBe(false);
    expect(isAllowedAvatarSource("https://evil.example.com/abc.jpg")).toBe(false);
    expect(isAllowedAvatarSource("https://music.126.net.evil.com/abc.jpg")).toBe(false);
    expect(isAllowedAvatarSource("https://evil.com/kugou.com/a.jpg")).toBe(false);
    expect(isAllowedAvatarSource("not a url")).toBe(false);
  });

  it("平台 ID 消毒：QQ mid 大小写保留，路径注入被剔除", () => {
    expect(sanitizePlatformId("2inAi7a6RdWU3z9")).toBe("2inAi7a6RdWU3z9");
    expect(sanitizePlatformId("../../etc/passwd")).toBe("etcpasswd");
    expect(sanitizePlatformId("a.b/c")).toBe("abc");
    expect(sanitizePlatformId("***")).toBe("");
  });

  it("文件名内容寻址 + 严格白名单往返，路径穿越文件名被拒", () => {
    const filename = buildAvatarFileName("qqmusic", "2inAi7a6RdWU3z9", Buffer.from("img"));
    expect(filename).toMatch(/^qqmusic-2inAi7a6RdWU3z9-[0-9a-f]{16}\.jpg$/);
    expect(isSafeAvatarFileName(filename)).toBe(true);
    expect(isSafeAvatarFileName("../evil.jpg")).toBe(false);
    expect(isSafeAvatarFileName("local-abc.jpg")).toBe(false);
    expect(isSafeAvatarFileName("netease-1-abc.jpg")).toBe(false);

    const local = buildLocalAvatarFileName(Buffer.from("manual"));
    expect(local).toMatch(/^local-[0-9a-f]{16}\.jpg$/);
    expect(isSafeAvatarFileName(local)).toBe(true);
  });

  it("酷狗/酷我平台文件名往返合法，未知平台被拒", () => {
    const kg = buildAvatarFileName("kugou", "83926", Buffer.from("kg"));
    expect(kg).toMatch(/^kugou-83926-[0-9a-f]{16}\.jpg$/);
    expect(isSafeAvatarFileName(kg)).toBe(true);
    const kw = buildAvatarFileName("kuwo", "1715", Buffer.from("kw"));
    expect(kw).toMatch(/^kuwo-1715-[0-9a-f]{16}\.jpg$/);
    expect(isSafeAvatarFileName(kw)).toBe(true);
    expect(isSafeAvatarFileName("migu-1-0123456789abcdef.jpg")).toBe(false);
    expect(isSafeAvatarFileName("kugou-83926-abc.jpg")).toBe(false);
  });

  it("同身份同内容产出同一文件名（复用共享），内容变化即换名", () => {
    const bytes = Buffer.from("same-content");
    expect(buildAvatarFileName("netease", "111", bytes)).toBe(
      buildAvatarFileName("netease", "111", bytes),
    );
    expect(buildAvatarFileName("netease", "111", bytes)).not.toBe(
      buildAvatarFileName("netease", "222", bytes),
    );
    expect(buildAvatarFileName("netease", "111", bytes)).not.toBe(
      buildAvatarFileName("netease", "111", Buffer.from("changed")),
    );
  });

  it("协议 URL 走 image/ 路径段，hostname 不承载大小写敏感 ID", () => {
    const url = avatarUrlForFileName("qqmusic-2inAi7a6RdWU3z9-abc.jpg");
    expect(url.startsWith("artist-avatar://image/")).toBe(true);
    const parsed = new URL(url);
    expect(parsed.hostname).toBe("image");
    // pathname 保留大小写
    expect(parsed.pathname).toBe("/qqmusic-2inAi7a6RdWU3z9-abc.jpg");
  });
});
