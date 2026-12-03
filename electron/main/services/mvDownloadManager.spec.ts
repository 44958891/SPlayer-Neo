// @vitest-environment node
import fsp from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MvDownloadRequest, MvInfo, MvPlayback, MvReference } from "@shared/types/mv";

/** 测试共享的 mock 与目录状态（hoisted 供 vi.mock 工厂引用） */
const mocks = vi.hoisted(() => ({
  getMvInfo: vi.fn(),
  getMvPlayback: vi.fn(),
  broadcast: vi.fn(),
  showItemInFolder: vi.fn(),
  appOn: vi.fn(),
  cacheDir: "",
  downloadDir: "",
}));

// 中央 MV providers mock：下载管理器只经此取链，测试在此替换各平台响应
vi.mock("@main/services/mvProviders", () => ({
  getMvInfo: mocks.getMvInfo,
  getMvPlayback: mocks.getMvPlayback,
}));
vi.mock("@main/utils/broadcast", () => ({ broadcast: mocks.broadcast }));
vi.mock("electron", () => ({
  app: { on: mocks.appOn },
  shell: { showItemInFolder: mocks.showItemInFolder },
}));
vi.mock("@main/utils/logger", () => ({ mvLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@main/utils/config", () => ({
  getAppCacheDir: () => mocks.cacheDir,
  getDownloadDir: () => mocks.downloadDir,
}));

/** 本地 mock 服务器的响应定义 */
interface MockResponse {
  contentType: string;
  body: Buffer<ArrayBufferLike>;
  delayMs: number;
  /** 不回 content-length（close-delimited） */
  omitContentLength?: boolean;
}

/** 未命中路径表时的默认响应，多数用例直接改它 */
const behavior: MockResponse = { contentType: "video/mp4", body: Buffer.alloc(0), delayMs: 0 };

/** 按路径覆写响应，供并发同名与截断用例区分流量 */
const responses = new Map<string, MockResponse>();

const server = http.createServer((req, res) => {
  const mock = responses.get(req.url ?? "") ?? behavior;
  setTimeout(() => {
    const headers: Record<string, string> = { "content-type": mock.contentType };
    if (!mock.omitContentLength) headers["content-length"] = String(mock.body.length);
    res.writeHead(200, headers);
    res.end(mock.body);
  }, mock.delayMs);
});

/** 构造单个 box（32 位长度头 + 类型 + 体） */
const boxOf = (type: string, payload: Buffer): Buffer => {
  const buf = Buffer.alloc(8 + payload.length);
  buf.writeUInt32BE(8 + payload.length, 0);
  buf.write(type, 4, "latin1");
  payload.copy(buf, 8);
  return buf;
};

/** hdlr 体：version/flags(4) + pre_defined(4) + handler_type(4) + reserved(12) + name */
const hdlrBody = (handler: string): Buffer =>
  Buffer.concat([
    Buffer.alloc(8),
    Buffer.from(handler, "latin1"),
    Buffer.alloc(12),
    Buffer.from([0]),
  ]);

/**
 * 结构完整的最小 MP4：ftyp + mdat(填充) + moov(trak(mdia(hdlr)))
 * mdat 填充区从偏移 32 开始，占 2048 字节
 * @param handler - hdlr handler_type，vide=视频轨 soun=音频轨
 * @param fill - mdat 填充字节，并发同名用例靠它区分两个文件
 */
const mp4Body = (handler = "vide", fill = 7): Buffer =>
  Buffer.concat([
    boxOf(
      "ftyp",
      Buffer.concat([
        Buffer.from("isom", "latin1"),
        Buffer.alloc(4),
        Buffer.from("isomiso2", "latin1"),
      ]),
    ),
    boxOf("mdat", Buffer.alloc(2048, fill)),
    boxOf("moov", boxOf("trak", boxOf("mdia", boxOf("hdlr", hdlrBody(handler))))),
  ]);

/** 只有 ftyp 头的截断件：无 moov 无 mdat */
const ftypOnlyBody = (): Buffer => boxOf("ftyp", Buffer.from("isom", "latin1"));

/** mdat 声明长度远超实际字节的损坏件 */
const brokenBoxBody = (): Buffer => {
  const mdat = Buffer.alloc(8 + 100);
  mdat.writeUInt32BE(8 + 4096, 0);
  mdat.write("mdat", 4, "latin1");
  return Buffer.concat([boxOf("ftyp", Buffer.from("isom", "latin1")), mdat]);
};

/** 带 ID3v2 标签的音频内容（应被容器检查拒绝） */
const id3AudioBody = (): Buffer =>
  Buffer.concat([Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x0a"), Buffer.alloc(4096, 1)]);

const MV_INFO: MvInfo = {
  source: "qqmusic",
  vid: "v100",
  title: "测试 MV",
  artists: [{ id: "a1", name: "歌手A" }],
};

/** mv_url 返回，指向本地 mock 服务器 */
const makePlayback = (overrides?: Partial<MvPlayback>): MvPlayback => ({
  source: "qqmusic",
  vid: "v100",
  streams: [
    {
      id: "1080p",
      label: "1080P",
      url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/video`,
      format: "mp4",
      sizeBytes: behavior.body.length,
    },
  ],
  ...overrides,
});

/** 等待任务进入目标状态 */
const waitForState = async (
  manager: typeof import("./mvDownloadManager"),
  id: string,
  states: string[],
  timeoutMs = 5000,
): Promise<any> => {
  const start = Date.now();
  for (;;) {
    const task = manager.list().find((item) => item.id === id);
    if (task && states.includes(task.state)) return task;
    if (Date.now() - start > timeoutMs) throw new Error(`等待任务状态超时: ${id}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/** 等待全部任务进入终态且队列排空 */
const waitForSettle = async (
  manager: typeof import("./mvDownloadManager"),
  timeoutMs = 8000,
): Promise<void> => {
  const start = Date.now();
  for (;;) {
    const list = manager.list();
    const settled = list.every((task) => task.state !== "queued" && task.state !== "downloading");
    if (settled && list.length > 0) return;
    if (Date.now() - start > timeoutMs) throw new Error("等待任务全部结束超时");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/** 让 getMvInfo/getMvPlayback 指向固定快照 */
const stubApi = (info: unknown, playback: unknown): void => {
  mocks.getMvInfo.mockResolvedValue(info);
  mocks.getMvPlayback.mockResolvedValue(playback);
};

/** 等待指定毫秒（撑开在途窗口用） */
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("MV 独立下载服务", () => {
  let manager: typeof import("./mvDownloadManager");
  let tmpRoot: string;

  beforeAll(() => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve())));

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  beforeEach(async () => {
    tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "splayer-mv-"));
    mocks.cacheDir = path.join(tmpRoot, "cache");
    mocks.downloadDir = path.join(tmpRoot, "downloads");
    await fsp.mkdir(mocks.downloadDir, { recursive: true });
    mocks.getMvInfo.mockReset();
    mocks.getMvPlayback.mockReset();
    mocks.broadcast.mockClear();
    mocks.showItemInFolder.mockClear();
    mocks.appOn.mockClear();
    behavior.contentType = "video/mp4";
    behavior.body = mp4Body();
    behavior.delayMs = 0;
    behavior.omitContentLength = false;
    responses.clear();
    vi.resetModules();
    manager = await import("./mvDownloadManager");
  });

  afterEach(async () => {
    await fsp.rm(tmpRoot, { recursive: true, force: true });
  });

  it("完成下载：文件落盘、快照完整、任务可达 done", async () => {
    stubApi(MV_INFO, makePlayback());
    const task = await manager.startDownload({
      source: "qqmusic",
      vid: "v100",
      qualityId: "1080p",
    });
    expect(task).toMatchObject({ vid: "v100", title: "测试 MV", state: "queued" });

    const done = await waitForState(manager, task.id, ["done"]);
    expect(done.qualityLabel).toBe("1080P");
    expect(done.fileName).toBe("歌手A - 测试 MV [1080P].mp4");
    expect(done.receivedBytes).toBe(behavior.body.length);
    expect(done.totalBytes).toBe(behavior.body.length);
    expect(done.error).toBeUndefined();

    const filePath = path.join(mocks.downloadDir, done.fileName!);
    const stat = await fsp.stat(filePath);
    expect(stat.size).toBe(behavior.body.length);
    const written = await fsp.readFile(filePath);
    expect(written.subarray(4, 8).toString("latin1")).toBe("ftyp");

    // 临时目录不留残片
    const parts = await fsp.readdir(path.join(mocks.cacheDir, "mv-downloads-tmp"));
    expect(parts).toHaveLength(0);
  });

  it("迟到取消不改写已完成任务，文件仍可打开", async () => {
    stubApi(MV_INFO, makePlayback());
    const task = await manager.startDownload({
      source: "qqmusic",
      vid: "v100",
      qualityId: "1080p",
    });
    const done = await waitForState(manager, task.id, ["done"]);
    mocks.broadcast.mockClear();
    manager.cancel(task.id);
    manager.cancel(task.id);
    expect(manager.list().find((item) => item.id === task.id)).toEqual(done);
    expect(mocks.broadcast).not.toHaveBeenCalled();
    await manager.openFolder(task.id);
    expect(mocks.showItemInFolder).toHaveBeenCalledWith(
      path.join(mocks.downloadDir, done.fileName!),
    );
  });

  it("迟到取消不改写失败任务", async () => {
    behavior.body = ftypOnlyBody();
    stubApi(MV_INFO, makePlayback());
    const task = await manager.startDownload({
      source: "qqmusic",
      vid: "v100",
      qualityId: "1080p",
    });
    const failed = await waitForState(manager, task.id, ["failed"]);
    mocks.broadcast.mockClear();
    manager.cancel(task.id);
    expect(manager.list().find((item) => item.id === task.id)).toEqual(failed);
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it("ftyp-only 截断件拒绝：无 moov/mdat 不算完成", async () => {
    behavior.body = ftypOnlyBody();
    stubApi(MV_INFO, makePlayback());
    const task = await manager.startDownload({
      source: "qqmusic",
      vid: "v100",
      qualityId: "1080p",
    });
    const failed = await waitForState(manager, task.id, ["failed"]);
    expect(failed.error).toBe("notMp4");
    await expect(fsp.readdir(mocks.downloadDir)).resolves.toHaveLength(0);
  });

  it("纯音频轨道 mp4 拒绝：hdlr 为 soun 无视频轨", async () => {
    behavior.body = mp4Body("soun");
    stubApi(MV_INFO, makePlayback());
    const task = await manager.startDownload({
      source: "qqmusic",
      vid: "v100",
      qualityId: "1080p",
    });
    const failed = await waitForState(manager, task.id, ["failed"]);
    expect(failed.error).toBe("notMp4");
    await expect(fsp.readdir(mocks.downloadDir)).resolves.toHaveLength(0);
  });

  it("close-delimited 截断：已知总长与实收不符拒绝", async () => {
    const body = mp4Body();
    responses.set("/trunc", {
      contentType: "video/mp4",
      body,
      delayMs: 0,
      omitContentLength: true,
    });
    stubApi(
      MV_INFO,
      makePlayback({
        streams: [
          {
            id: "1080p",
            label: "1080P",
            url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/trunc`,
            format: "mp4",
            sizeBytes: body.length + 500,
          },
        ],
      }),
    );
    const task = await manager.startDownload({
      source: "qqmusic",
      vid: "v100",
      qualityId: "1080p",
    });
    const failed = await waitForState(manager, task.id, ["failed"]);
    expect(failed.error).toBe("truncatedResponse");
    await expect(fsp.readdir(mocks.downloadDir)).resolves.toHaveLength(0);
  });

  it("无 length 且 box 长度越界的损坏件拒绝", async () => {
    responses.set("/broken", {
      contentType: "video/mp4",
      body: brokenBoxBody(),
      delayMs: 0,
      omitContentLength: true,
    });
    stubApi(
      MV_INFO,
      makePlayback({
        streams: [
          {
            id: "1080p",
            label: "1080P",
            url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/broken`,
            format: "mp4",
          },
        ],
      }),
    );
    const task = await manager.startDownload({
      source: "qqmusic",
      vid: "v100",
      qualityId: "1080p",
    });
    const failed = await waitForState(manager, task.id, ["failed"]);
    expect(failed.error).toBe("notMp4");
    await expect(fsp.readdir(mocks.downloadDir)).resolves.toHaveLength(0);
  });

  it("2 并发同名基名：独占落位互不覆盖", async () => {
    const bodyA = mp4Body("vide", 0xaa);
    const bodyB = mp4Body("vide", 0xbb);
    responses.set("/v100", { contentType: "video/mp4", body: bodyA, delayMs: 150 });
    responses.set("/v200", { contentType: "video/mp4", body: bodyB, delayMs: 150 });
    // 两个 vid 的标题/歌手/画质相同 → 渲染出完全相同的基名，落盘瞬时有竞争
    mocks.getMvInfo.mockImplementation(async (reference: MvReference) => ({
      ...MV_INFO,
      vid: reference.vid,
    }));
    mocks.getMvPlayback.mockImplementation(async (reference: MvReference) => ({
      source: reference.source,
      vid: reference.vid,
      streams: [
        {
          id: "1080p",
          label: "1080P",
          url: `http://127.0.0.1:${(server.address() as net.AddressInfo).port}/${reference.vid}`,
          format: "mp4",
        },
      ],
    }));
    const first = await manager.startDownload({
      source: "qqmusic",
      vid: "v100",
      qualityId: "1080p",
    });
    const second = await manager.startDownload({
      source: "qqmusic",
      vid: "v200",
      qualityId: "1080p",
    });
    const doneA = await waitForState(manager, first.id, ["done"]);
    const doneB = await waitForState(manager, second.id, ["done"]);

    const names = [doneA.fileName, doneB.fileName].sort();
    expect(names).toEqual(["歌手A - 测试 MV [1080P] (2).mp4", "歌手A - 测试 MV [1080P].mp4"]);
    // 每个文件仍是各自 vid 的内容，谁也没覆盖谁
    const dataA = await fsp.readFile(path.join(mocks.downloadDir, doneA.fileName!));
    const dataB = await fsp.readFile(path.join(mocks.downloadDir, doneB.fileName!));
    expect(dataA.length).toBe(bodyA.length);
    expect(dataB.length).toBe(bodyB.length);
    expect(dataA[100]).toBe(doneA.vid === "v100" ? 0xaa : 0xbb);
    expect(dataB[100]).toBe(doneB.vid === "v100" ? 0xaa : 0xbb);
  });

  it("拒绝 html/json 等页面响应", async () => {
    behavior.contentType = "text/html";
    behavior.body = Buffer.from("<html><body>error</body></html>");
    stubApi(MV_INFO, makePlayback());
    const task = await manager.startDownload({
      source: "qqmusic",
      vid: "v100",
      qualityId: "1080p",
    });
    const failed = await waitForState(manager, task.id, ["failed"]);
    expect(failed.error).toBe("notMp4");
    await expect(fsp.readdir(mocks.downloadDir)).resolves.toHaveLength(0);
  });

  it("容器检查拒绝 mp3 ID3 音频标签（伪造成 video/mp4）", async () => {
    behavior.contentType = "video/mp4";
    behavior.body = id3AudioBody();
    stubApi(MV_INFO, makePlayback());
    const task = await manager.startDownload({
      source: "qqmusic",
      vid: "v100",
      qualityId: "1080p",
    });
    const failed = await waitForState(manager, task.id, ["failed"]);
    expect(failed.error).toBe("notMp4");
    await expect(fsp.readdir(mocks.downloadDir)).resolves.toHaveLength(0);
  });

  it("指定画质不存在则任务失败", async () => {
    stubApi(MV_INFO, makePlayback());
    const task = await manager.startDownload({ source: "qqmusic", vid: "v100", qualityId: "4k" });
    const failed = await waitForState(manager, task.id, ["failed"]);
    expect(failed.error).toBe("qualityUnavailable");
  });

  it("hls 流拒绝下载", async () => {
    stubApi(
      MV_INFO,
      makePlayback({
        streams: [{ id: "1080p", label: "1080P", url: "http://a.com/x.m3u8", format: "hls" }],
      }),
    );
    const task = await manager.startDownload({
      source: "qqmusic",
      vid: "v100",
      qualityId: "1080p",
    });
    const failed = await waitForState(manager, task.id, ["failed"]);
    expect(failed.error).toBe("noMp4Stream");
  });

  it("排队中/下载中同 vid 同画质去重，失败后允许重新开新任务", async () => {
    behavior.delayMs = 400;
    stubApi(MV_INFO, makePlayback());
    const first = await manager.startDownload({
      source: "qqmusic",
      vid: "v100",
      qualityId: "1080p",
    });
    await expect(
      manager.startDownload({ source: "qqmusic", vid: "v100", qualityId: "1080p" }),
    ).rejects.toThrow("下载队列");

    manager.cancel(first.id);
    await waitForState(manager, first.id, ["cancelled"]);
    const second = await manager.startDownload({
      source: "qqmusic",
      vid: "v100",
      qualityId: "1080p",
    });
    expect(second.id).not.toBe(first.id);
    await waitForState(manager, second.id, ["done"]);
  });

  it("并发上限 2：第三个任务排队，取消排队任务立即生效", async () => {
    behavior.delayMs = 300;
    mocks.getMvInfo.mockImplementation(async (reference: MvReference) => ({
      ...MV_INFO,
      vid: reference.vid,
    }));
    mocks.getMvPlayback.mockImplementation(async (reference: MvReference) => ({
      ...makePlayback(),
      source: reference.source,
      vid: reference.vid,
    }));
    const tasks: Awaited<ReturnType<typeof manager.startDownload>>[] = [];
    for (let i = 0; i < 3; i++) {
      tasks.push(
        await manager.startDownload({ source: "qqmusic", vid: `v${i}`, qualityId: "1080p" }),
      );
    }
    const list = manager.list();
    expect(list.filter((task) => task.state === "downloading")).toHaveLength(2);
    expect(list.filter((task) => task.state === "queued")).toHaveLength(1);

    const queued = list.find((task) => task.state === "queued")!;
    manager.cancel(queued.id);
    expect(manager.list().find((item) => item.id === queued.id)?.state).toBe("cancelled");
    for (const task of tasks.filter((item) => item.id !== queued.id)) {
      await waitForState(manager, task.id, ["done"]);
    }
  });

  it("进行中取消：状态转 cancelled 且不留残片", async () => {
    behavior.delayMs = 400;
    stubApi(MV_INFO, makePlayback());
    const task = await manager.startDownload({
      source: "qqmusic",
      vid: "v100",
      qualityId: "1080p",
    });
    manager.cancel(task.id);
    const cancelled = await waitForState(manager, task.id, ["cancelled"]);
    expect(cancelled.fileName).toBeUndefined();
    const parts = await fsp.readdir(path.join(mocks.cacheDir, "mv-downloads-tmp"));
    expect(parts).toHaveLength(0);
    await expect(fsp.readdir(mocks.downloadDir)).resolves.toHaveLength(0);
  });

  it("防覆盖：同名成品已存在时新文件追加序号，原文件不动", async () => {
    stubApi(MV_INFO, makePlayback());
    const original = path.join(mocks.downloadDir, "歌手A - 测试 MV [1080P].mp4");
    await fsp.writeFile(original, Buffer.from("original"));

    const first = await manager.startDownload({
      source: "qqmusic",
      vid: "v100",
      qualityId: "1080p",
    });
    const firstDone = await waitForState(manager, first.id, ["done"]);
    const second = await manager.startDownload({
      source: "qqmusic",
      vid: "v100",
      qualityId: "1080p",
    });
    const done = await waitForState(manager, second.id, ["done"]);

    expect(firstDone.fileName).toBe("歌手A - 测试 MV [1080P] (2).mp4");
    expect(done.fileName).toBe("歌手A - 测试 MV [1080P] (3).mp4");
    await expect(fsp.readFile(original)).resolves.toEqual(Buffer.from("original"));
    await expect(fsp.readFile(path.join(mocks.downloadDir, done.fileName!))).resolves.toHaveLength(
      behavior.body.length,
    );
  });

  it("已完成任务内存有界：超出上限淘汰最旧记录", async () => {
    mocks.getMvInfo.mockImplementation(async (reference: MvReference) => ({
      ...MV_INFO,
      vid: reference.vid,
    }));
    mocks.getMvPlayback.mockImplementation(async (reference: MvReference) => ({
      source: reference.source,
      vid: reference.vid,
      streams: [],
    }));
    for (let i = 0; i < 105; i++) {
      await manager.startDownload({ source: "qqmusic", vid: `v${i}`, qualityId: "1080p" });
    }
    await waitForSettle(manager);
    expect(manager.list()).toHaveLength(100);
    // 最新的任务保留，最旧的 5 条被淘汰
    const vids = manager.list().map((task) => task.vid);
    expect(vids).not.toContain("v0");
    expect(vids).toContain("v104");
  });

  it("非法入参拒绝：空 vid、相对路径目录", async () => {
    stubApi(MV_INFO, makePlayback());
    await expect(
      manager.startDownload({ source: "qqmusic", vid: "", qualityId: "1080p" }),
    ).rejects.toThrow();
    await expect(
      manager.startDownload({
        source: "qqmusic",
        vid: "v100",
        qualityId: "1080p",
        dir: "relative/dir",
      }),
    ).rejects.toThrow("下载目录无效");
    expect(mocks.getMvInfo).not.toHaveBeenCalled();
    expect(mocks.getMvPlayback).not.toHaveBeenCalled();
  });

  it("openDownloadFolder 只放行已完成任务", async () => {
    stubApi(MV_INFO, makePlayback());
    await expect(manager.openFolder("missing")).rejects.toThrow();

    const task = await manager.startDownload({
      source: "qqmusic",
      vid: "v100",
      qualityId: "1080p",
    });
    await expect(manager.openFolder(task.id)).rejects.toThrow();

    const done = await waitForState(manager, task.id, ["done"]);
    await manager.openFolder(task.id);
    expect(mocks.showItemInFolder).toHaveBeenCalledWith(
      path.join(mocks.downloadDir, done.fileName!),
    );
  });

  it("init 清理临时残片并注册退出中止", async () => {
    const tmpDir = path.join(mocks.cacheDir, "mv-downloads-tmp");
    await fsp.mkdir(tmpDir, { recursive: true });
    await fsp.writeFile(path.join(tmpDir, "leftover.part"), Buffer.from("debris"));
    await manager.init();
    await expect(fsp.readdir(tmpDir)).resolves.toHaveLength(0);
    expect(mocks.appOn).toHaveBeenCalledWith("before-quit", expect.any(Function));
  });

  it("非法 source 拒绝：非平台字符串与缺省都不入队", async () => {
    stubApi(MV_INFO, makePlayback());
    const bad = { source: "spotify", vid: "v100", qualityId: "1080p" } as unknown;
    await expect(manager.startDownload(bad as MvDownloadRequest)).rejects.toThrow("下载平台无效");
    const missing = { vid: "v100", qualityId: "1080p" } as unknown as MvDownloadRequest;
    await expect(manager.startDownload(missing)).rejects.toThrow("下载平台无效");
    expect(mocks.getMvInfo).not.toHaveBeenCalled();
    expect(manager.list()).toHaveLength(0);
  });

  it("并发同 key 创建去重：await info 在途窗口只建一个任务", async () => {
    behavior.delayMs = 200;
    stubApi(MV_INFO, makePlayback());
    // getMvInfo 延迟返回，真实撑开原实现会漏判的 check-then-act 窗口
    mocks.getMvInfo.mockImplementation(async () => {
      await delay(50);
      return MV_INFO;
    });
    const request: MvDownloadRequest = { source: "qqmusic", vid: "v100", qualityId: "1080p" };
    const [first, second] = await Promise.allSettled([
      manager.startDownload(request),
      manager.startDownload(request),
    ]);

    // 一个成功入队，另一个按队列重复拒绝，info 只拉取一次
    expect(first.status).toBe("fulfilled");
    expect(second.status).toBe("rejected");
    expect((second as PromiseRejectedResult).reason).toBeInstanceOf(Error);
    expect((second as PromiseRejectedResult).reason.message).toContain("下载队列");
    expect(mocks.getMvInfo).toHaveBeenCalledTimes(1);
    expect(manager.list()).toHaveLength(1);

    const done = await waitForState(manager, (first as PromiseFulfilledResult<any>).value.id, [
      "done",
    ]);
    expect(done.state).toBe("done");
  });

  it("不同平台同 vid 并发下载互不影响：独立任务、各自文件", async () => {
    behavior.delayMs = 300;
    const port = (server.address() as net.AddressInfo).port;
    mocks.getMvInfo.mockImplementation(async (reference: MvReference) => ({
      ...MV_INFO,
      source: reference.source,
      vid: reference.vid,
      title: reference.source === "netease" ? "网易版 MV" : "QQ音乐版 MV",
    }));
    mocks.getMvPlayback.mockImplementation(async (reference: MvReference) => ({
      source: reference.source,
      vid: reference.vid,
      streams: [
        {
          id: "1080p",
          label: "1080P",
          url: `http://127.0.0.1:${port}/${reference.source}`,
          format: "mp4",
        },
      ],
    }));
    responses.set("/netease", {
      contentType: "video/mp4",
      body: mp4Body("vide", 0x11),
      delayMs: 0,
    });
    responses.set("/qqmusic", {
      contentType: "video/mp4",
      body: mp4Body("vide", 0x22),
      delayMs: 0,
    });

    // 同 vid 同画质，仅 source 不同：在途 key 不冲突，两任务同时在场
    const [netease, qq] = await Promise.all([
      manager.startDownload({ source: "netease", vid: "v100", qualityId: "1080p" }),
      manager.startDownload({ source: "qqmusic", vid: "v100", qualityId: "1080p" }),
    ]);
    expect(netease.id).not.toBe(qq.id);
    expect(netease.source).toBe("netease");
    expect(qq.source).toBe("qqmusic");
    expect(manager.list()).toHaveLength(2);

    const doneN = await waitForState(manager, netease.id, ["done"]);
    const doneQ = await waitForState(manager, qq.id, ["done"]);
    expect(doneN.title).toBe("网易版 MV");
    expect(doneQ.title).toBe("QQ音乐版 MV");
    const dataN = await fsp.readFile(path.join(mocks.downloadDir, doneN.fileName!));
    const dataQ = await fsp.readFile(path.join(mocks.downloadDir, doneQ.fileName!));
    expect(dataN[100]).toBe(0x11);
    expect(dataQ[100]).toBe(0x22);
    expect(mocks.getMvInfo).toHaveBeenCalledTimes(2);
  });

  it("跨源响应错配拒绝：info 或 playback 的 source 与请求不符都不落盘", async () => {
    // info 错配：请求 netease，getMvInfo 却返回 qqmusic 快照 → 创建阶段直接失败
    stubApi(MV_INFO, makePlayback({ source: "netease" }));
    await expect(
      manager.startDownload({ source: "netease", vid: "v100", qualityId: "1080p" }),
    ).rejects.toThrow("MV 信息获取失败");
    expect(mocks.getMvPlayback).not.toHaveBeenCalled();

    // playback 错配：info 匹配 netease，但取流返回 qqmusic 快照 → 任务转 failed
    const neteaseInfo = { ...MV_INFO, source: "netease" as const };
    stubApi(neteaseInfo, makePlayback({ source: "qqmusic", vid: "v100" }));
    const task = await manager.startDownload({
      source: "netease",
      vid: "v100",
      qualityId: "1080p",
    });
    const failed = await waitForState(manager, task.id, ["failed"]);
    expect(failed.error).toBe("resolveFailed");
    await expect(fsp.readdir(mocks.downloadDir)).resolves.toHaveLength(0);
    expect(mocks.showItemInFolder).not.toHaveBeenCalled();
  });
});
