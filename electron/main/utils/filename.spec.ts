import { describe, expect, it } from "vitest";
import { extFromCodec, extensionFromDisposition, resolveExtension } from "./filename";

describe("extFromCodec", () => {
  it("无损编解码器映射到对应扩展名", () => {
    expect(extFromCodec("flac")).toBe(".flac");
    expect(extFromCodec("alac")).toBe(".m4a");
    expect(extFromCodec("ape")).toBe(".ape");
    expect(extFromCodec("wavpack")).toBe(".wv");
  });

  it("有损编解码器映射到对应扩展名", () => {
    expect(extFromCodec("mp3")).toBe(".mp3");
    expect(extFromCodec("aac")).toBe(".aac");
    expect(extFromCodec("vorbis")).toBe(".ogg");
    expect(extFromCodec("opus")).toBe(".opus");
  });

  it("PCM 家族统一落 wav", () => {
    expect(extFromCodec("pcm_s16le")).toBe(".wav");
    expect(extFromCodec("pcm_s24le")).toBe(".wav");
  });

  it("DSD 家族统一落 dsf", () => {
    expect(extFromCodec("dsd_lsbf")).toBe(".dsf");
    expect(extFromCodec("dsd_msbf_planar")).toBe(".dsf");
  });

  it("大小写与空白不敏感，无法识别时返回 null", () => {
    expect(extFromCodec("  FLAC ")).toBe(".flac");
    expect(extFromCodec("unknown")).toBeNull();
    expect(extFromCodec(undefined)).toBeNull();
    expect(extFromCodec("")).toBeNull();
  });
});

describe("resolveExtension", () => {
  it("声明格式优先于 Content-Type", () => {
    expect(resolveExtension("flac", "audio/mpeg", "https://x/a.mp3")).toBe(".flac");
  });

  it("无声明时退到 Content-Type，再退到 URL", () => {
    expect(resolveExtension(undefined, "audio/flac", "https://x/a.mp3")).toBe(".flac");
    expect(resolveExtension(undefined, null, "https://x/a.flac")).toBe(".flac");
    expect(resolveExtension(undefined, null, "https://x/a")).toBe(".mp3");
  });

  it("可信响应文件名扩展名优先，声明格式次之，缺失时回退 CDN Content-Type", () => {
    const cd = 'attachment; filename="song.flac"';
    expect(
      resolveExtension(undefined, "audio/mpeg", "https://x/a", extensionFromDisposition(cd)),
    ).toBe(".flac");
    expect(resolveExtension("mp3", "audio/mpeg", "https://x/a", extensionFromDisposition(cd))).toBe(
      ".flac",
    );
    expect(resolveExtension("flac", "audio/mpeg", "https://x/a")).toBe(".flac");
    expect(resolveExtension(undefined, "audio/mpeg", "https://x/a")).toBe(".mp3");
  });
});

describe("extensionFromDisposition", () => {
  it("普通 filename 与带引号形式", () => {
    expect(extensionFromDisposition("attachment; filename=Track01.mp3")).toBe(".mp3");
    expect(extensionFromDisposition('attachment; filename="song.flac"')).toBe(".flac");
    expect(extensionFromDisposition("attachment; filename=track.m4a; size=123")).toBe(".m4a");
  });

  it("filename* RFC 5987 百分号解码取扩展名", () => {
    expect(extensionFromDisposition("attachment; filename*=UTF-8''%E5%91%BD%E5%90%8D.flac")).toBe(
      ".flac",
    );
    expect(extensionFromDisposition("attachment; filename*=utf-8''a%20b.ogg")).toBe(".ogg");
  });

  it("filename* 优先于普通 filename", () => {
    expect(
      extensionFromDisposition("attachment; filename=\"x.mp3\"; filename*=UTF-8''real.flac"),
    ).toBe(".flac");
  });

  it("filename* 按前两个引号拆分，未编码撇号不截断文件名", () => {
    expect(extensionFromDisposition("attachment; filename*=UTF-8''it's.flac")).toBe(".flac");
    expect(extensionFromDisposition("attachment; filename*=UTF-8''a'b%20c.flac")).toBe(".flac");
  });

  it("仅支持 UTF-8 编码，其余字符集返回 undefined", () => {
    expect(extensionFromDisposition("attachment; filename*=GBK''song.flac")).toBeUndefined();
  });

  it("只取基名扩展名，路径分隔符不外泄", () => {
    expect(extensionFromDisposition('attachment; filename="..\\..\\evil.flac"')).toBe(".flac");
    expect(extensionFromDisposition("attachment; filename=/etc/passwd.ogg")).toBe(".ogg");
    expect(
      extensionFromDisposition("attachment; filename*=UTF-8''%2E%2E%2F%2E%2E%2Fsong.wav"),
    ).toBe(".wav");
  });

  it("白名单外扩展名返回 undefined", () => {
    expect(extensionFromDisposition('attachment; filename="evil.html"')).toBeUndefined();
    expect(extensionFromDisposition('attachment; filename="song.mp3.exe"')).toBeUndefined();
    expect(extensionFromDisposition('attachment; filename="noext"')).toBeUndefined();
    expect(extensionFromDisposition('attachment; filename=".flac"')).toBeUndefined();
    expect(extensionFromDisposition("attachment; filename*=UTF-8''noext")).toBeUndefined();
  });

  it("缺失、无 charset 段与空值不抛错并回退 undefined；普通 filename 保留字面值", () => {
    expect(extensionFromDisposition(null)).toBeUndefined();
    expect(extensionFromDisposition(undefined)).toBeUndefined();
    expect(extensionFromDisposition("inline")).toBeUndefined();
    expect(extensionFromDisposition("attachment; filename*=%E5%91%BD.mp3")).toBeUndefined();
    expect(extensionFromDisposition('attachment; filename="%E5%91%BD.flac"')).toBe(".flac");
  });
});
