// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RequestResponse } from "../core/request";
import cloudMatch from "./cloud_match";

/** 注入的伪请求层：按 URL 回包并记录全部调用 */
const request = vi.fn<(url: string, data?: unknown) => Promise<RequestResponse>>(
  async (_url: string) => ({ status: 200, body: {}, cookie: [] }),
);

const ok = (body: Record<string, unknown>): RequestResponse => ({
  status: 200,
  body,
  cookie: [],
});

/** 账号接口回包：当前登录用户 uid 42 */
const accountOf = (userId: unknown): RequestResponse =>
  ok({ code: 200, profile: userId === null ? undefined : { userId } });

beforeEach(() => {
  request.mockReset();
  request.mockImplementation(async (url) => {
    if (url === "/api/w/nuser/account/get") return accountOf(42);
    throw new Error(`unexpected request: ${url}`);
  });
});

describe("cloud_match 云盘歌曲信息纠错", () => {
  it("uid 与当前登录一致时按 weapi 提交 /api/cloud/user/song/match，参数转数字", async () => {
    request.mockImplementation(async (url) =>
      url === "/api/w/nuser/account/get" ? accountOf(42) : ok({ code: 200 }),
    );
    const res = await cloudMatch({ uid: "42", sid: "123", asid: "456" }, request);
    expect(request).toHaveBeenNthCalledWith(
      1,
      "/api/w/nuser/account/get",
      {},
      expect.objectContaining({ crypto: "weapi" }),
    );
    expect(request).toHaveBeenNthCalledWith(
      2,
      "/api/cloud/user/song/match",
      { uid: 42, sid: 123, asid: 456 },
      expect.objectContaining({ crypto: "weapi" }),
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ code: 200 });
  });

  it("asid 为 0 表示取消匹配，允许提交", async () => {
    request.mockImplementation(async (url) =>
      url === "/api/w/nuser/account/get" ? accountOf(42) : ok({ code: 200 }),
    );
    const res = await cloudMatch({ uid: 42, sid: 123, asid: 0 }, request);
    expect(request).toHaveBeenNthCalledWith(
      2,
      "/api/cloud/user/song/match",
      { uid: 42, sid: 123, asid: 0 },
      expect.anything(),
    );
    expect(res.status).toBe(200);
  });

  it.each([
    ["缺 asid", { uid: 42, sid: 123 }],
    ["sid 非数字", { uid: 42, sid: "abc", asid: 1 }],
    ["uid 非正数", { uid: 0, sid: 123, asid: 1 }],
    ["sid 非正数", { uid: 42, sid: -1, asid: 1 }],
  ])("参数不合法（%s）返回 400 且不发任何请求", async (_name, params) => {
    const res = await cloudMatch(params, request);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ code: 400, message: "无效的云盘纠错参数" });
    expect(request).not.toHaveBeenCalled();
  });

  it("uid 与当前登录用户不一致返回 403，不触达纠错端点", async () => {
    const res = await cloudMatch({ uid: 999, sid: 123, asid: 456 }, request);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ code: 403, message: "uid 与当前登录用户不一致" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith("/api/w/nuser/account/get", {}, expect.anything());
  });

  it("未登录（账号接口无 profile.userId）拒绝提交", async () => {
    request.mockImplementation(async (url) =>
      url === "/api/w/nuser/account/get" ? accountOf(undefined) : ok({ code: 200 }),
    );
    const res = await cloudMatch({ uid: 42, sid: 123, asid: 456 }, request);
    expect(res.status).toBe(403);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("官方回包 code 非 200 时原样透传，不伪造成成功", async () => {
    request.mockImplementation(async (url) =>
      url === "/api/w/nuser/account/get" ? accountOf(42) : ok({ code: 301, message: "无权限" }),
    );
    const res = await cloudMatch({ uid: 42, sid: 123, asid: 456 }, request);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ code: 301, message: "无权限" });
  });
});
