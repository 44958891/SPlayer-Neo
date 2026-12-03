import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestFn } from "../core/types";
import legacy from "./scrobble";
import ncbl from "./scrobble_v1";
const mocks = vi.hoisted(() => ({ upload: vi.fn() }));
vi.mock("../core/ncbl", () => ({
  buildCookieStr: () => "test-cookie",
  buildMetaJson: () => "{}",
  buildRecords: () => "records",
  extractContext: () => ({ auth: { token: "mock-token" }, app: {}, device: {} }),
  doUpload: mocks.upload,
}));
const query = { id: "123", time: 30, total: 60, cookie: { MUSIC_U: "mock-token" } };
const accepted = { status: 200, body: { code: 200 }, cookie: [] };

describe("两阶段日志接受校验", () => {
  beforeEach(() => vi.clearAllMocks());
  it.each([
    { status: 200, body: { code: 200, raw: "<html>OK</html>" }, cookie: [] },
    { status: 500, body: { code: 200 }, cookie: [] },
    { status: 200, body: { code: 500, data: "success" }, cookie: [] },
  ])("原版第一阶段无明确接受即停止", async (response) => {
    const request = vi.fn().mockResolvedValue(response);
    const result = await legacy({ ...query }, request as RequestFn);
    expect(result.status).toBe(502);
    expect(request).toHaveBeenCalledOnce();
  });
  it("原版第二阶段失败不重发已接受阶段", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(accepted)
      .mockResolvedValueOnce({ ...accepted, body: { code: 500 } });
    expect((await legacy({ ...query }, request as RequestFn)).status).toBe(502);
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("原版第一阶段后账号轮次过期，停止后续请求", async () => {
    let active = true;
    const request = vi.fn().mockImplementation(async () => {
      active = false;
      return accepted;
    });
    expect((await legacy({ ...query, isCurrent: () => active }, request as RequestFn)).status).toBe(
      502,
    );
    expect(request).toHaveBeenCalledOnce();
  });
  it("NCBL PLD失败不额外重发PLV", async () => {
    mocks.upload
      .mockResolvedValueOnce({ success: true })
      .mockResolvedValueOnce({ success: false, respBody: { code: 500 } });
    expect((await ncbl({ ...query }, vi.fn())).status).toBe(502);
    expect(mocks.upload).toHaveBeenCalledTimes(2);
  });
  it("NCBL PLV失败停止PLD", async () => {
    mocks.upload.mockResolvedValue({ success: false, respBody: { code: 500 } });
    expect((await ncbl({ ...query }, vi.fn())).status).toBe(502);
    expect(mocks.upload).toHaveBeenCalledOnce();
  });
  it("NCBL PLV后账号过期停止PLD", async () => {
    let active = true;
    mocks.upload.mockImplementation(async () => {
      active = false;
      return { success: true };
    });
    expect((await ncbl({ ...query, isCurrent: () => active }, vi.fn())).status).toBe(409);
    expect(mocks.upload).toHaveBeenCalledOnce();
  });
});
