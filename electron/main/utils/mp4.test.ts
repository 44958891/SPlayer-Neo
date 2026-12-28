import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { isSilentVideoProbe, probeMp4Tracks } from "./mp4";

const box = (type: string, body: Uint8Array): Uint8Array => {
  const buf = new Uint8Array(8 + body.length);
  const view = new DataView(buf.buffer);
  view.setUint32(0, buf.length);
  for (let i = 0; i < 4; i++) buf[4 + i] = type.charCodeAt(i);
  buf.set(body, 8);
  return buf;
};

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};

const ascii = (text: string): Uint8Array => Uint8Array.from(text, (ch) => ch.charCodeAt(0));
const u32 = (value: number): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
};

/** hdlr：version/flags + pre_defined + handler_type */
const hdlrBox = (handler: string, bodyBytes = 12): Uint8Array =>
  box("hdlr", concat(u32(0), u32(0), ascii(handler), new Uint8Array(Math.max(0, bodyBytes - 12))));

const mdiaBox = (hdlr: Uint8Array): Uint8Array => box("mdia", hdlr);
const trakBox = (mdia: Uint8Array): Uint8Array => box("trak", mdia);
const moovBox = (...traks: Uint8Array[]): Uint8Array => box("moov", concat(...traks));
const mdatBox = (size: number): Uint8Array => box("mdat", new Uint8Array(size));
const ftypBox = (): Uint8Array => box("ftyp", concat(ascii("isom"), u32(0)));

const silentVideo = (): Uint8Array =>
  concat(ftypBox(), moovBox(trakBox(mdiaBox(hdlrBox("vide")))), mdatBox(64));

/** 主线程生成的真实无声 H264 fixture */
const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
  "out/motion-cover-beta8/silent-visual-fixture.mp4",
);

describe("probeMp4Tracks", () => {
  it("真实无声 fixture 通过并判定为无声纯视频", () => {
    if (!existsSync(fixturePath)) {
      console.warn(`fixture 缺失，跳过：${fixturePath}`);
      return;
    }
    const probe = probeMp4Tracks(new Uint8Array(readFileSync(fixturePath)));
    assert.ok(probe);
    assert.ok(probe.handlers.length > 0);
    assert.ok(probe.handlers.every((h) => h === "vide"));
    assert.ok(probe.mediaBytes > 0);
    assert.ok(isSilentVideoProbe(probe));
  });

  it("合成静音结构通过", () => {
    const probe = probeMp4Tracks(silentVideo());
    assert.ok(probe);
    assert.deepEqual(probe.handlers, ["vide"]);
    assert.ok(isSilentVideoProbe(probe));
  });

  it("soun 音轨拒绝", () => {
    const probe = probeMp4Tracks(
      concat(ftypBox(), moovBox(trakBox(mdiaBox(hdlrBox("soun")))), mdatBox(64)),
    );
    assert.ok(probe);
    assert.ok(!isSilentVideoProbe(probe));
  });

  it("未知 handler 拒绝放行", () => {
    const probe = probeMp4Tracks(
      concat(ftypBox(), moovBox(trakBox(mdiaBox(hdlrBox("hinv")))), mdatBox(64)),
    );
    assert.ok(probe);
    assert.ok(!isSilentVideoProbe(probe));
  });

  it("第二轨缺 hdlr 的双轨结构拒绝", () => {
    const badSecondTrak = box("trak", box("mdia", box("free", new Uint8Array(8))));
    const probe = probeMp4Tracks(
      concat(ftypBox(), moovBox(trakBox(mdiaBox(hdlrBox("vide"))), badSecondTrak), mdatBox(64)),
    );
    assert.equal(probe, null);
  });

  it("短 hdlr 跨 box 读处理器的结构拒绝", () => {
    // hdlr body 只有 4 字节，handler 字段落在 box 边界之外
    const shortHdlr = box("hdlr", u32(0));
    const probe = probeMp4Tracks(
      concat(ftypBox(), moovBox(trakBox(mdiaBox(shortHdlr))), mdatBox(64)),
    );
    assert.equal(probe, null);
  });

  it("多 moov 拼接结构拒绝", () => {
    const single = concat(ftypBox(), moovBox(trakBox(mdiaBox(hdlrBox("vide")))), mdatBox(64));
    const probe = probeMp4Tracks(
      concat(single, ftypBox(), moovBox(trakBox(mdiaBox(hdlrBox("vide"))))),
    );
    assert.equal(probe, null);
  });

  it("截断结构拒绝", () => {
    const full = silentVideo();
    const probe = probeMp4Tracks(full.slice(0, full.length - 10));
    assert.equal(probe, null);
  });
});
