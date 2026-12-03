import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("@main/utils/proxy", () => ({ fetchWithProxy: mocks.fetch }));
vi.mock("node:zlib", () => ({ zstdCompressSync: (input: Buffer) => input }));
import { doUpload, extractContext } from "./ncbl";
const ctx = extractContext({ MUSIC_U: "mock-token" });

/**
 * 从模拟上传包读取文件名并构造服务器回执
 * @param options - 模拟请求参数
 * @param status - HTTP状态码
 * @param kind - 响应类型
 */
const response = (options: { body: Uint8Array }, status = 200, kind = "ok"): Response => {
  const file = Buffer.from(options.body)
    .toString()
    .match(/filename="([^"]+)"/)![1]!;
  const body =
    kind === "html"
      ? "<html>OK</html>"
      : JSON.stringify({ code: 200, data: { successfiles: kind === "string" ? file : [file] } });
  return new Response(body, { status });
};
describe("NCBL阶段传输", () => {
  beforeEach(() => vi.clearAllMocks());
  it.each([
    [200, "ok", true],
    [500, "ok", false],
    [200, "html", false],
    [200, "string", false],
  ] as const)("HTTP %s %s 严格校验回执", async (status, kind, success) => {
    mocks.fetch.mockImplementation(async (_url, options) => response(options, status, kind));
    expect((await doUpload(ctx, "{}", "records", "mock-cookie")).success).toBe(success);
    expect(mocks.fetch).toHaveBeenCalledOnce();
  });
  it("仅传输异常有限重试并保持同一上传体", async () => {
    mocks.fetch
      .mockRejectedValueOnce(new Error("temporary"))
      .mockImplementation(async (_url, options) => response(options));
    expect((await doUpload(ctx, "{}", "records", "mock-cookie")).success).toBe(true);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(mocks.fetch.mock.calls[0]![1].body).toEqual(mocks.fetch.mock.calls[1]![1].body);
  });
  it("传输重试最多三次即耗尽", async () => {
    vi.useFakeTimers();
    mocks.fetch.mockRejectedValue(new Error("offline"));
    const pending = doUpload(ctx, "{}", "records", "mock-cookie");
    const assertion = expect(pending).rejects.toThrow("offline");
    await vi.runAllTimersAsync();
    await assertion;
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });
  it("首请求异常后轮次失效，不在退避结束后继续发送", async () => {
    vi.useFakeTimers();
    let active = true;
    mocks.fetch.mockImplementation(async () => {
      active = false;
      throw new Error("offline");
    });
    const pending = doUpload(ctx, "{}", "records", "mock-cookie", () => active);
    const assertion = expect(pending).rejects.toThrow("打卡轮次已失效");
    await vi.runAllTimersAsync();
    await assertion;
    expect(mocks.fetch).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });
});
