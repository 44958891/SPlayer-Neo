// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const { recordMap, callNeteaseMock, cookiesMock, storeGetMock, dirHolder } = vi.hoisted(() => ({
  recordMap: new Map<string, string | null>(),
  callNeteaseMock: vi.fn(),
  cookiesMock: vi.fn(),
  storeGetMock: vi.fn(),
  dirHolder: { dir: "" },
}));

vi.mock("@main/apis/netease", () => ({
  callNetease: callNeteaseMock,
  getNeteaseCookies: cookiesMock,
}));

vi.mock("@main/database/motionCoverCache", () => ({
  getMotionCoverRecord: vi.fn((key: string) =>
    recordMap.has(key) ? (recordMap.get(key) as string | null) : undefined,
  ),
  setMotionCoverRecord: vi.fn((key: string, value: string | null) => {
    recordMap.set(key, value);
  }),
  clearMotionCoverCache: vi.fn(() => recordMap.clear()),
}));

vi.mock("@main/store", () => ({
  store: { get: storeGetMock },
}));

vi.mock("@main/utils/config", () => ({
  getMotionCoverCacheDir: () => dirHolder.dir,
}));

vi.mock("@main/utils/logger", () => ({
  motionCoverLog: { info: vi.fn(), warn: vi.fn() },
}));

vi.mock("@main/utils/protocol", () => ({
  toCacheUrl: (filePath: string) => `cache://motion-covers/${path.basename(filePath)}`,
}));

import { resolveMotionCover, cancelMotionCover, clearMotionCover, motionCoverStats } from "./index";
import { clipFileName } from "./cacheStore";
import { isVerifiedMotionCoverFile } from "./verified";
import type { Track } from "@shared/types/player";

const box = (type: string, body: Uint8Array): Uint8Array => {
  const buf = new Uint8Array(8 + body.length);
  new DataView(buf.buffer).setUint32(0, buf.length);
  for (let i = 0; i < 4; i++) buf[4 + i] = type.charCodeAt(i);
  buf.set(body, 8);
  return buf;
};
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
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
const hdlrBox = (handler: string): Uint8Array =>
  box("hdlr", concat(u32(0), u32(0), ascii(handler)));
const silentVideo = (): Uint8Array =>
  concat(
    box("ftyp", concat(ascii("isom"), u32(0))),
    box("moov", box("trak", box("mdia", hdlrBox("vide")))),
    box("mdat", new Uint8Array(64)),
  );
const audioVideo = (): Uint8Array =>
  concat(
    box("ftyp", concat(ascii("isom"), u32(0))),
    box("moov", box("trak", box("mdia", hdlrBox("soun")))),
    box("mdat", new Uint8Array(64)),
  );

const track: Track = {
  id: "123",
  source: "netease",
  title: "测试曲目",
  artists: [{ id: "1", name: "歌手" }],
} as Track;

const remoteUrl = "https://cdn.music.126.net/cover/x.mp4";

const responseOf = (data: Uint8Array): Response =>
  new Response(data as unknown as BodyInit, {
    status: 200,
    headers: { "content-length": String(data.length) },
  });

const enableConfig = () => {
  storeGetMock.mockImplementation((key: string) =>
    key === "motionCover"
      ? { enabled: true, sourcePriority: ["netease"], cacheLimitMb: 512 }
      : undefined,
  );
  cookiesMock.mockReturnValue({ MUSIC_U: "token" });
};

describe("动态封面服务", () => {
  beforeEach(async () => {
    recordMap.clear();
    callNeteaseMock.mockReset();
    vi.unstubAllGlobals();
    dirHolder.dir = await fs.mkdtemp(path.join(os.tmpdir(), "motion-cover-test-"));
  });

  it("元数据命中且无声时落盘并返回 cache 地址", async () => {
    enableConfig();
    callNeteaseMock.mockResolvedValue({ status: 200, body: { data: { videoPlayUrl: remoteUrl } } });
    const fetchMock = vi.fn().mockResolvedValue(responseOf(silentVideo()));
    vi.stubGlobal("fetch", fetchMock);

    const result = await resolveMotionCover(track, "w1|req1");
    expect(result).not.toBeNull();
    expect(result?.url).toBe(`cache://motion-covers/${clipFileName(remoteUrl)}`);
    expect(result?.source).toBe("netease");
    const file = path.join(dirHolder.dir, clipFileName(remoteUrl));
    await expect(fs.stat(file)).resolves.toBeTruthy();
    expect(recordMap.get("netease|123")).toBe(remoteUrl);
    expect(isVerifiedMotionCoverFile(file)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("含音轨内容拒绝并写入负记录", async () => {
    enableConfig();
    callNeteaseMock.mockResolvedValue({ status: 200, body: { data: { videoPlayUrl: remoteUrl } } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseOf(audioVideo())));

    const result = await resolveMotionCover(track, "w1|req1");
    expect(result).toBeNull();
    expect(recordMap.get("netease|123")).toBeNull();
    const files = await fs.readdir(dirHolder.dir);
    expect(files).toHaveLength(0);
  });

  it("正面记录但缓存文件缺失时按记录地址重新下载", async () => {
    enableConfig();
    recordMap.set("netease|123", remoteUrl);
    const fetchMock = vi.fn().mockResolvedValue(responseOf(silentVideo()));
    vi.stubGlobal("fetch", fetchMock);

    const result = await resolveMotionCover(track, "w1|req1");
    expect(result).not.toBeNull();
    expect(callNeteaseMock).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("下载失败不写数据库记录", async () => {
    enableConfig();
    callNeteaseMock.mockResolvedValue({ status: 200, body: { data: { videoPlayUrl: remoteUrl } } });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));

    const result = await resolveMotionCover(track, "w1|req1");
    expect(result).toBeNull();
    expect(recordMap.has("netease|123")).toBe(false);
  });

  it("清空缓存后晚到的下载不会复活缓存", async () => {
    enableConfig();
    callNeteaseMock.mockResolvedValue({ status: 200, body: { data: { videoPlayUrl: remoteUrl } } });
    // fetch 不响应中止，晚到返回合法无声内容
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseOf(silentVideo())));

    const pending = resolveMotionCover(track, "w1|req1");
    const removedCount = await clearMotionCover();
    const result = await pending;
    expect(result).toBeNull();
    const files = await fs.readdir(dirHolder.dir).catch(() => []);
    expect(files.filter((name) => name.endsWith(".mp4"))).toHaveLength(0);
    expect(removedCount).toBe(0);
    // 晚到的下载不得复活数据库匹配记录
    expect(recordMap.has("netease|123")).toBe(false);
  });

  it("缓存清空后统计归零", async () => {
    enableConfig();
    callNeteaseMock.mockResolvedValue({ status: 200, body: { data: { videoPlayUrl: remoteUrl } } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(responseOf(silentVideo())));
    await resolveMotionCover(track, "w1|req1");
    const before = await motionCoverStats();
    expect(before.count).toBe(1);
    expect(before.totalBytes).toBeGreaterThan(0);
    await clearMotionCover();
    const after = await motionCoverStats();
    expect(after).toEqual({ count: 0, totalBytes: 0 });
  });

  it("双使用方共享单飞下载，取消其一不影响另一", async () => {
    enableConfig();
    callNeteaseMock.mockResolvedValue({ status: 200, body: { data: { videoPlayUrl: remoteUrl } } });
    const fetchMock = vi.fn().mockResolvedValue(responseOf(silentVideo()));
    vi.stubGlobal("fetch", fetchMock);

    const first = resolveMotionCover(track, "w1|a");
    const second = resolveMotionCover(track, "w2|b");
    await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(callNeteaseMock).toHaveBeenCalledTimes(1);
  });

  it("排队中被取消的任务不执行", async () => {
    enableConfig();
    const metaResolvers: Record<
      string,
      (value: { status: number; body: { data: { videoPlayUrl: string } } }) => void
    > = {};
    callNeteaseMock.mockImplementation(
      (_name: string, { id }: { id: string }) =>
        new Promise((resolve) => {
          metaResolvers[id] = resolve;
        }),
    );
    const heldResolvers: ((value: Response) => void)[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation(
        () =>
          new Promise<Response>((resolve) => {
            heldResolvers.push(resolve);
          }),
      ),
    );

    const first = resolveMotionCover({ ...track, id: "1" }, "w1|a");
    const second = resolveMotionCover({ ...track, id: "2" }, "w2|b");
    await new Promise((resolve) => setTimeout(resolve, 0));
    const queued = resolveMotionCover({ ...track, id: "3" }, "w3|c");
    await new Promise((resolve) => setTimeout(resolve, 0));
    cancelMotionCover("w3|c");

    // 放行占位任务，确认被取消的排队任务从未发起元数据与下载
    metaResolvers["1"]?.({ status: 200, body: { data: { videoPlayUrl: remoteUrl } } });
    metaResolvers["2"]?.({ status: 200, body: { data: { videoPlayUrl: remoteUrl } } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const resolve of heldResolvers.splice(0)) resolve(responseOf(silentVideo()));
    await Promise.all([first, second]);
    await expect(queued).resolves.toBeNull();
    expect(metaResolvers["3"]).toBeUndefined();
    expect(recordMap.has("netease|3")).toBe(false);
  });
});
