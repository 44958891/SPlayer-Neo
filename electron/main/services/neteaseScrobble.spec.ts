import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";

const mocks = vi.hoisted(() => ({
  enabled: true,
  mode: "ncbl",
  token: "test-A",
  call: vi.fn(),
  broadcast: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
}));
vi.mock("@main/store", () => ({
  store: { get: (key: string) => (key.endsWith("Enabled") ? mocks.enabled : mocks.mode) },
}));
vi.mock("@main/apis/netease", () => ({
  getNeteaseCookies: () => ({ MUSIC_U: mocks.token }),
  callNetease: mocks.call,
}));
vi.mock("@main/utils/logger", () => ({ neteaseLog: { info: mocks.info, warn: mocks.warn } }));
vi.mock("@main/utils/broadcast", () => ({ broadcast: mocks.broadcast }));
const track: Track = {
  id: "123",
  source: "netease",
  title: "Private title",
  artists: [{ name: "Private artist" }],
  duration: 20000,
};

/** 等待模拟请求完成 */
const settle = async (): Promise<void> => {
  await Promise.resolve();
  await Promise.resolve();
};

describe("网易打卡轮次与隔离", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(100000);
    mocks.enabled = true;
    mocks.mode = "ncbl";
    mocks.token = "test-A";
    mocks.call.mockResolvedValue({ status: 200, body: { code: 200 } });
  });
  afterEach(() => vi.useRealTimers());

  it("自然结束后 seek/play 同曲再次达标，每轮只提交一次", async () => {
    const service = await import("./neteaseScrobble");
    service.onTrackLoaded(track, undefined, 20000, true);
    vi.advanceTimersByTime(10000);
    service.onPosition(10000);
    await settle();
    expect(service.getStatus().state).toBe("accepted");
    service.onEnded();
    service.onPosition(0);
    service.onState(true);
    vi.advanceTimersByTime(9999);
    service.onPosition(9999);
    expect(mocks.call).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    service.onPosition(10000);
    await settle();
    service.onPosition(11000);
    expect(mocks.call).toHaveBeenCalledTimes(2);
  });

  it("暂停、seek 与倍速源位置不冒充累计时间，逐tick不推IPC", async () => {
    const service = await import("./neteaseScrobble");
    service.onTrackLoaded(track, undefined, 20000, true);
    const pushes = mocks.broadcast.mock.calls.length;
    vi.advanceTimersByTime(3000);
    service.onPosition(19000);
    service.onState(false);
    vi.advanceTimersByTime(30000);
    service.onPosition(0);
    expect(service.getStatus().elapsedMs).toBe(3000);
    service.onState(true);
    vi.advanceTimersByTime(6000);
    service.onPosition(19000);
    expect(mocks.call).not.toHaveBeenCalled();
    expect(mocks.broadcast).toHaveBeenCalledTimes(pushes);
    vi.advanceTimersByTime(1000);
    service.onPosition(19999);
    await settle();
    expect(mocks.call).toHaveBeenCalledOnce();
  });

  it("未登录或关闭期间不累计，启用后保留提交机会", async () => {
    const service = await import("./neteaseScrobble");
    mocks.token = "";
    service.onTrackLoaded(track, undefined, 20000, true);
    vi.advanceTimersByTime(15000);
    service.onPosition(15000);
    expect(service.getStatus().state).toBe("notLoggedIn");
    expect(mocks.call).not.toHaveBeenCalled();
    mocks.token = "test-B";
    service.onPosition(15000);
    expect(service.getStatus().elapsedMs).toBe(0);
    mocks.enabled = false;
    service.onPosition(15000);
    vi.advanceTimersByTime(10000);
    service.onPosition(19000);
    expect(service.getStatus().state).toBe("notEnabled");
    mocks.enabled = true;
    service.onPosition(0);
    expect(mocks.call).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10000);
    service.onPosition(10000);
    await settle();
    expect(mocks.call).toHaveBeenCalledOnce();
  });

  it("最后position后短音频结束仍结算阈值", async () => {
    const service = await import("./neteaseScrobble");
    service.onTrackLoaded(track, undefined, 2000, true);
    vi.advanceTimersByTime(900);
    service.onPosition(900);
    vi.advanceTimersByTime(1100);
    service.onEnded();
    await settle();
    expect(mocks.call).toHaveBeenCalledOnce();
    expect(service.getStatus().state).toBe("accepted");
  });

  it("旧账号回包不污染新账号，下一阶段校验失效", async () => {
    let resolve!: (value: unknown) => void;
    mocks.call.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const service = await import("./neteaseScrobble");
    service.onTrackLoaded(track, undefined, 20000, true);
    vi.advanceTimersByTime(10000);
    service.onPosition(10000);
    const params = mocks.call.mock.calls[0]![1];
    expect(params.cookie.MUSIC_U).toBe("test-A");
    mocks.token = "test-B";
    expect(params.isCurrent()).toBe(false);
    service.onPosition(11000);
    resolve({ status: 200, body: { code: 200 } });
    await settle();
    expect(service.getStatus().state).toBe("waiting");
    expect(service.getStatus().elapsedMs).toBe(0);
    expect(mocks.info).not.toHaveBeenCalled();
  });
});

describe("网易打卡只读状态", () => {
  afterEach(() => vi.useRealTimers());
  it("查询达标快照不触发提交，模式切换使旧请求失效并重新累计", async () => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(300000);
    mocks.enabled = true;
    mocks.mode = "ncbl";
    mocks.token = "test-A";
    mocks.call.mockReturnValue(new Promise(() => {}));
    const service = await import("./neteaseScrobble");
    service.onTrackLoaded(track, undefined, 20000, true);
    vi.advanceTimersByTime(10000);
    expect(service.getStatus().elapsedMs).toBe(10000);
    expect(mocks.call).not.toHaveBeenCalled();
    service.onPosition(10000);
    const valid = mocks.call.mock.calls[0]![1].isCurrent;
    mocks.mode = "legacy";
    expect(valid()).toBe(false);
    expect(service.getStatus()).toMatchObject({ state: "waiting", mode: "legacy", elapsedMs: 0 });
    expect(mocks.call).toHaveBeenCalledOnce();
  });
});

describe("网易打卡失败预算", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(200000);
    mocks.enabled = true;
    mocks.mode = "legacy";
    mocks.token = "test-A";
  });
  afterEach(() => vi.useRealTimers());
  it.each([
    { status: 200, body: { code: 200, raw: "cookie=secret" } },
    { status: 200, body: { code: 500, data: "success" } },
  ])("业务失败或HTML200不重发本轮，脱敏状态保留", async (response) => {
    mocks.call.mockResolvedValue(response);
    const service = await import("./neteaseScrobble");
    service.onTrackLoaded(track, undefined, 20000, true);
    vi.advanceTimersByTime(10000);
    service.onPosition(10000);
    await settle();
    for (let i = 0; i < 30; i++) {
      vi.advanceTimersByTime(200);
      service.onPosition(11000 + i * 200);
    }
    expect(service.getStatus().state).toBe("failed");
    expect(mocks.call).toHaveBeenCalledOnce();
    expect(JSON.stringify(mocks.broadcast.mock.calls)).not.toMatch(/secret|test-A|Private/);
  });
  it("传输耗尽不重发，下一自然轮次恢复", async () => {
    mocks.call
      .mockRejectedValueOnce(new Error("MUSIC_U=secret"))
      .mockResolvedValue({ status: 200, body: { code: 200 } });
    const service = await import("./neteaseScrobble");
    service.onTrackLoaded(track, undefined, 20000, true);
    vi.advanceTimersByTime(10000);
    service.onPosition(10000);
    await settle();
    expect(service.getStatus()).toMatchObject({ state: "failed", reason: "transport" });
    service.onPosition(15000);
    expect(mocks.call).toHaveBeenCalledOnce();
    service.onEnded();
    service.onState(true);
    vi.advanceTimersByTime(10000);
    service.onPosition(10000);
    await settle();
    expect(service.getStatus().state).toBe("accepted");
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain("secret");
  });
  it.each([
    { ...track, source: "local" },
    { ...track, id: "abc" },
    { ...track, id: "0" },
  ])("无效来源资源不提交", async (value) => {
    const service = await import("./neteaseScrobble");
    service.onTrackLoaded(value as Track, undefined, 20000, true);
    vi.advanceTimersByTime(20000);
    service.onPosition(20000);
    expect(service.getStatus().state).toBe("ineligible");
    expect(mocks.call).not.toHaveBeenCalled();
  });
});
