import { afterEach, describe, expect, it, vi } from "vitest";
import { createOption } from "./option";
const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@main/utils/proxy", () => ({ fetchWithProxy: mocks.fetch }));
vi.mock("./device", () => ({ getAnonymousToken: () => "", getDeviceId: () => "mock-device" }));
vi.mock("./xeapi", () => ({
  ensureXeapiKey: vi.fn(),
  getXeapiSession: () => null,
  updateXeapiSession: vi.fn(),
}));
vi.mock("./checktoken", () => ({ getAntiCheatTokenV3: () => "" }));
import { createRequest } from "./request";

describe("日志请求重试轮次守卫", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });
  it("首次网络失败后账号轮次失效，阻止内部剩余重试", async () => {
    vi.useFakeTimers();
    let active = true;
    mocks.fetch.mockImplementation(async () => {
      active = false;
      throw new Error("offline");
    });
    const pending = createRequest(
      "/api/feedback/weblog",
      {},
      createOption({ cookie: { MUSIC_U: "mock-token" }, isCurrent: () => active }, "api"),
    );
    const assertion = expect(pending).rejects.toMatchObject({ response: { status: 409 } });
    await vi.runAllTimersAsync();
    await assertion;
    expect(mocks.fetch).toHaveBeenCalledOnce();
  });
});
