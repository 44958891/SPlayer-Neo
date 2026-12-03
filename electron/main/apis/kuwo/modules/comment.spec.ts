import { describe, expect, it, vi } from "vitest";
import {
  normalizeKwComment,
  normalizeKwCommentPage,
  normalizeKwReply,
} from "@shared/utils/kuwo/comment";
import { comment, buildKwCommentUrl } from "./comment";
import { kwRequest } from "../core/request";

/** 请求层（经 sessions 依赖 electron）打桩，模块逻辑与归一化单测离线跑 */
vi.mock("../core/request", () => ({ kwRequest: vi.fn() }));

const kwRequestMock = vi.mocked(kwRequest);

/** 按 2026-11 ncomment.kuwo.cn 真实响应结构构造（昵称/头像中性化，结构字段保真） */
const rawComment = (overrides: Record<string, unknown> = {}) => ({
  be_replied_commentId: "",
  bpic: "",
  broadcaster: "",
  color: "color_0",
  child_comment_count: 2,
  child_comments: [
    {
      id: "3001",
      msg: "回复内容一",
      time: "1609459200",
      u_id: "2001",
      u_name: "回复用户一",
      u_pic: "https://img4.kuwo.cn/star/starheads/2001.jpg",
      like_num: "3",
      mpic: "",
    },
    {
      id: "3002",
      msg: "回复内容二",
      time: 1609459260,
      u_id: "2002",
      u_name: "回复用户二",
      u_pic: "https://img4.kuwo.cn/star/starheads/2002.jpg",
      like_num: "1",
      mpic: "",
    },
  ],
  id: "210661281",
  is_like: "false",
  like_num: "2050",
  mpic: "https%3A%2F%2Fimg1.kuwo.cn%2Fstar%2Falbumcover%2Fpic.jpg",
  msg: "评论内容",
  parent_comment_id: "210661281",
  time: 1501019722,
  u_id: "114532499",
  u_name: "评论用户",
  u_pic: "https://img4.kuwo.cn/star/starheads/114532499.jpg",
  vip: "0",
  ...overrides,
});

describe("buildKwCommentUrl", () => {
  it("hot 走 get_rec_comment，new 走 get_comment，start/count 按参数拼", () => {
    expect(buildKwCommentUrl("228908", "hot", 20, 30)).toContain("type=get_rec_comment");
    expect(buildKwCommentUrl("228908", "hot", 20, 30)).toContain("sid=228908");
    expect(buildKwCommentUrl("228908", "hot", 20, 30)).toContain("start=20");
    expect(buildKwCommentUrl("228908", "hot", 20, 30)).toContain("count=30");
    expect(buildKwCommentUrl("228908", "new", 0, 20)).toContain("type=get_comment");
  });
});

describe("normalizeKwReply", () => {
  it("字符串数值字段统一强转，time 秒转毫秒，配图解码", () => {
    const item = normalizeKwReply(rawComment());
    expect(item).not.toBeNull();
    expect(item?.id).toBe("210661281");
    expect(item?.userId).toBe("114532499");
    expect(item?.likedCount).toBe(2050);
    expect(item?.time).toBe(1501019722000);
    expect(item?.images?.[0]).toBe("https://img1.kuwo.cn/star/albumcover/pic.jpg");
  });

  it("缺 id 或 msg 返回 null", () => {
    expect(normalizeKwReply({ id: "1" })).toBeNull();
    expect(normalizeKwReply({ msg: "只有内容" })).toBeNull();
  });

  it("畸形编码配图回退原文不抛错", () => {
    const item = normalizeKwReply(rawComment({ mpic: "%ZZbroken" }));
    expect(item?.images?.[0]).toBe("%ZZbroken");
  });

  it("头像 http 归一为 https，已为 https 原样保留", () => {
    const upgraded = normalizeKwReply(
      rawComment({ u_pic: "http://img1.kuwo.cn/star/userhead/84/90/1795922139679_441906984s.jpg" }),
    );
    expect(upgraded?.avatar).toBe(
      "https://img1.kuwo.cn/star/userhead/84/90/1795922139679_441906984s.jpg",
    );
    const kept = normalizeKwReply(
      rawComment({ u_pic: "https://thirdwx.qlogo.cn/mmopen/vi_32/sample/132" }),
    );
    expect(kept?.avatar).toBe("https://thirdwx.qlogo.cn/mmopen/vi_32/sample/132");
  });
});

describe("normalizeKwComment", () => {
  it("映射 child_comments 与回复总数，条数齐时不标 hasMoreReply", () => {
    const item = normalizeKwComment(rawComment());
    expect(item?.reply?.length).toBe(2);
    expect(item?.replyTotal).toBe(2);
    expect(item?.hasMoreReply).toBeUndefined();
  });

  it("楼中楼回复头像同样 http 归一 https", () => {
    const raw = rawComment();
    ((raw.child_comments as Array<{ u_pic: string }>)[0] as { u_pic: string }).u_pic =
      "http://q.qlogo.cn/qqapp/100243533/09E0C6FE9CAD86F4EA7624DF678EB693/100";
    const item = normalizeKwComment(raw);
    expect(item?.reply?.[0]?.avatar).toBe(
      "https://q.qlogo.cn/qqapp/100243533/09E0C6FE9CAD86F4EA7624DF678EB693/100",
    );
  });

  it("回复数大于返回条数时标记 hasMoreReply", () => {
    const item = normalizeKwComment(rawComment({ child_comment_count: 1318 }));
    expect(item?.replyTotal).toBe(1318);
    expect(item?.hasMoreReply).toBe(true);
  });

  it("child_comment_count 缺失时不应产出 replyTotal", () => {
    const raw = rawComment();
    delete (raw as { child_comment_count?: number }).child_comment_count;
    const item = normalizeKwComment(raw);
    expect(item?.replyTotal).toBeUndefined();
    expect(item?.hasMoreReply).toBeUndefined();
  });
});

describe("normalizeKwCommentPage", () => {
  it("hot 取 hot_comments 与 hot_comments_counts", () => {
    const page = normalizeKwCommentPage(
      { code: "200", hot_comments: [rawComment()], hot_comments_counts: "940" },
      "hot",
      1,
      20,
    );
    expect(page.list.length).toBe(1);
    expect(page.total).toBe(940);
    expect(page.page).toBe(1);
    expect(page.limit).toBe(20);
    expect(page.nextCursor).toBeUndefined();
  });

  it("new 取 comments 与 comments_counts，nextCursor 透传", () => {
    const page = normalizeKwCommentPage(
      { code: "200", comments: [rawComment()], comments_counts: 17750 },
      "new",
      2,
      20,
      "40",
    );
    expect(page.list.length).toBe(1);
    expect(page.total).toBe(17750);
    expect(page.nextCursor).toBe("40");
  });

  it("计数缺失时按已有条数兜底，脏数据条目被过滤", () => {
    const page = normalizeKwCommentPage(
      { code: "200", comments: [rawComment(), { id: "9", msg: "" }] },
      "new",
      1,
      20,
    );
    expect(page.list.length).toBe(1);
    expect(page.total).toBe(1);
  });
});

describe("comment 模块", () => {
  it("hot 按页码推导 start，回传 hasMore 与下一页游标", async () => {
    kwRequestMock.mockResolvedValueOnce({
      code: "200",
      hot_comments: Array.from({ length: 20 }, (_, i) => rawComment({ id: String(i) })),
      hot_comments_counts: 940,
    });
    const result = (await comment({ id: "228908", type: "hot", page: 1, limit: 20 })) as {
      total: number;
      hasMore: boolean;
      nextCursor?: string;
    };
    expect(kwRequestMock.mock.calls[0]?.[0]).toContain("type=get_rec_comment");
    expect(kwRequestMock.mock.calls[0]?.[0]).toContain("start=0");
    expect(result.total).toBe(940);
    expect(result.hasMore).toBe(true);
    expect(result.nextCursor).toBe("20");
  });

  it("cursor 优先于页码推导 start 偏移", async () => {
    kwRequestMock.mockResolvedValueOnce({
      code: "200",
      hot_comments: Array.from({ length: 5 }, (_, i) => rawComment({ id: String(i) })),
      hot_comments_counts: 9,
    });
    const result = (await comment({
      id: "228908",
      type: "hot",
      page: 2,
      limit: 5,
      cursor: "5",
    })) as { hasMore: boolean; nextCursor?: string };
    expect(kwRequestMock.mock.calls[0]?.[0]).toContain("start=5");
    expect(result.hasMore).toBe(false);
    expect(result.nextCursor).toBeUndefined();
  });

  it("code 非 200 抛真实错误，不回空数组假成功", async () => {
    kwRequestMock.mockResolvedValueOnce({ code: "405", result: "error" });
    await expect(comment({ id: "228908" })).rejects.toThrow("KW comment code 405");
  });

  it("kwRequest 抛错（HTTP 非 200）原样透传", async () => {
    kwRequestMock.mockRejectedValueOnce(new Error("KW HTTP 403"));
    await expect(comment({ id: "228908" })).rejects.toThrow("KW HTTP 403");
  });

  it("缺 id 直接抛错不发请求", async () => {
    await expect(comment({})).rejects.toThrow("comment requires song id");
    expect(kwRequestMock).not.toHaveBeenCalled();
  });

  it("无评论歌曲与越过末页均为正常空结果，不带 reason", async () => {
    // 有歌无评论：comments_counts=0
    kwRequestMock.mockResolvedValueOnce({ code: "200", comments: [], comments_counts: 0 });
    const empty = (await comment({ id: "1", type: "new" })) as {
      list: unknown[];
      total: number;
      hasMore: boolean;
      nextCursor?: string;
      reason?: string;
    };
    expect(empty.list).toHaveLength(0);
    expect(empty.total).toBe(0);
    expect(empty.hasMore).toBe(false);
    expect(empty.nextCursor).toBeUndefined();
    expect(empty.reason).toBeUndefined();

    // 越过末页：偏移超出总数，上游回空列表
    kwRequestMock.mockResolvedValueOnce({ code: "200", comments: [], comments_counts: 17750 });
    const pastEnd = (await comment({ id: "228908", type: "new", page: 900, limit: 20 })) as {
      list: unknown[];
      total: number;
      hasMore: boolean;
      reason?: string;
    };
    expect(kwRequestMock.mock.calls[1]?.[0]).toContain("start=17980");
    expect(pastEnd.list).toHaveLength(0);
    expect(pastEnd.total).toBe(17750);
    expect(pastEnd.hasMore).toBe(false);
    expect(pastEnd.reason).toBeUndefined();
  });
});
