import type { MgCommentStackResponse } from "@shared/utils/migu/comment";
import { describe, expect, it } from "vitest";
import { buildMgCommentUrl } from "./comment";
import {
  normalizeMgComment,
  normalizeMgCommentPage,
  normalizeMgReply,
  parseMgCommentTime,
} from "@shared/utils/migu/comment";

/** 按 2026-11 真实响应结构构造（昵称/头像做中性化替换，结构字段保真） */
const user = (id: string, name: string) => ({
  userType: "00",
  userId: id,
  nickName: name,
  bigIcon: `https://pl.nf.migu.cn/group2/avatar-${id}.jpeg`,
  middleIcon: `https://pl.nf.migu.cn/group2/avatar-${id}.jpeg`,
  auditingIcon: false,
  smallIcon: `https://pl.nf.migu.cn/group2/avatar-${id}.jpeg`,
  userIdentityInfoItems: [],
  userTagInfos: [],
  cancelled: "0",
  userCommentIcons: [],
});

const opNum = (thumbNum: number, commentNum = 0) => ({
  playNum: 0,
  playNumDesc: "0",
  keepNum: 0,
  keepNumDesc: "0",
  commentNum,
  commentNumDesc: String(commentNum),
  shareNum: 0,
  shareNumDesc: "0",
  thumbNum,
  thumbNumDesc: String(thumbNum),
});

const replyItem = (id: string, overrides: Record<string, unknown> = {}) => ({
  approveStatus: "0",
  commentType: "common",
  haveThumb: "0",
  replyId: id,
  replyInfo: `回复内容${id}`,
  replyTime: "2026-11-30 09:30",
  resourceType: "3002",
  targetUser: user("2001", "楼主昵称"),
  targetComment: "楼主内容",
  user: user(id, `回复用户${id}`),
  ...overrides,
});

const hotItem = {
  approveStatus: "0",
  authorTopComment: false,
  commentId: "118753015",
  commentInfo: "前奏一响就回到夏天",
  commentTime: "2021-06-15 15:50",
  commentType: "common",
  haveThumb: "1",
  opNumItem: opNum(7105, 101),
  recommended: false,
  replyComments: [replyItem("3001"), replyItem("3002")],
  replyTotalCount: 101,
  resourceType: "3002",
  targetResourceId: "3790007",
  targetResourceType: "2",
  user: user("15683740604810443302128", "有才华的风笛"),
};

const newItem = {
  ...hotItem,
  commentId: "142899309",
  commentInfo: "😊 今天又来听",
  commentTime: "2026-11-30 07:44",
  opNumItem: opNum(0),
  replyComments: [],
  replyTotalCount: 0,
  user: user("91251310065", "纯洁的电钢琴"),
};

const stackResponse = (
  overrides: Partial<MgCommentStackResponse["data"]> = {},
): MgCommentStackResponse => ({
  code: "000000",
  info: "操作成功",
  data: {
    commentNums: 56420,
    comments: [newItem],
    hotComments: [hotItem],
    cfgHotCount: 1694,
    hotCommentNextIndex: "137669574_137780862",
    targetInfo: {
      resourceId: "600902000006889366",
      resourceType: "2",
      title: "晴天",
      subTitle: "周杰伦",
    },
    ...overrides,
  },
});

describe("咪咕评论时间解析", () => {
  it("yyyy-MM-dd HH:mm 按中国时区(+08:00)转毫秒", () => {
    expect(parseMgCommentTime("2026-11-30 07:44")).toBe(Date.UTC(2026, 10, 29, 23, 44, 0));
    expect(parseMgCommentTime("2021-06-15 15:50")).toBe(Date.UTC(2021, 5, 15, 7, 50, 0));
  });

  it("非法/缺省时间返回 undefined", () => {
    expect(parseMgCommentTime(undefined)).toBeUndefined();
    expect(parseMgCommentTime("")).toBeUndefined();
    expect(parseMgCommentTime("刚刚")).toBeUndefined();
    expect(parseMgCommentTime("2026/11/30")).toBeUndefined();
  });
});

describe("咪咕评论归一化", () => {
  it("一级评论完整映射（text/time/avatar/点赞/回复数）", () => {
    const item = normalizeMgComment(hotItem);
    expect(item).toMatchObject({
      id: "118753015",
      userName: "有才华的风笛",
      userId: "15683740604810443302128",
      text: "前奏一响就回到夏天",
      time: Date.UTC(2021, 5, 15, 7, 50, 0),
      avatar: "https://pl.nf.migu.cn/group2/avatar-15683740604810443302128.jpeg",
      likedCount: 7105,
      replyTotal: 101,
    } satisfies Partial<NonNullable<ReturnType<typeof normalizeMgComment>>>);
    expect(item?.reply).toHaveLength(2);
    // 楼中楼仅内嵌 2/101 条 → 有更多回复
    expect(item?.hasMoreReply).toBe(true);
  });

  it("无回复评论不产生 reply/hasMoreReply 字段", () => {
    const item = normalizeMgComment(newItem);
    expect(item?.reply).toBeUndefined();
    expect(item?.hasMoreReply).toBeUndefined();
    expect(item?.likedCount).toBe(0);
  });

  it("缺 id 或正文跳过该条", () => {
    expect(normalizeMgComment({ commentId: "", commentInfo: "x" })).toBeNull();
    expect(normalizeMgComment({ commentId: "1", commentInfo: "  " })).toBeNull();
    expect(normalizeMgComment({ commentId: "1", commentInfo: "ok" })).not.toBeNull();
  });

  it("回复项映射 replyId/replyInfo，无效项跳过", () => {
    const ok = normalizeMgReply(replyItem("3001"));
    expect(ok).toMatchObject({
      id: "3001",
      userName: "回复用户3001",
      text: "回复内容3001",
      time: Date.UTC(2026, 10, 30, 1, 30, 0),
    } satisfies Partial<NonNullable<ReturnType<typeof normalizeMgReply>>>);
    expect(normalizeMgReply(replyItem("", { replyId: "" }))).toBeNull();
    expect(normalizeMgReply(replyItem("x", { replyInfo: undefined }))).toBeNull();
  });
});

describe("咪咕评论分页归一化", () => {
  it("hot 取 hotComments，total 用热评池 cfgHotCount 而非歌曲全量", () => {
    const page = normalizeMgCommentPage(stackResponse(), "hot", 1, 20);
    expect(page.list).toHaveLength(1);
    expect(page.total).toBe(1694);
    expect(page.page).toBe(1);
    expect(page.limit).toBe(20);
    expect(page.nextCursor).toBeUndefined();
  });

  it("new 取 comments，total 用恒定的 commentNums，带 nextCursor 时透传", () => {
    const page = normalizeMgCommentPage(
      stackResponse({ hotComments: [] }),
      "new",
      2,
      20,
      "142899309",
    );
    expect(page.list[0]?.id).toBe("142899309");
    expect(page.total).toBe(56420);
    expect(page.nextCursor).toBe("142899309");
  });

  it("hot 缺 cfgHotCount 时回退 commentNums", () => {
    const page = normalizeMgCommentPage(stackResponse({ cfgHotCount: 0 }), "hot", 1, 20);
    expect(page.total).toBe(56420);
  });

  it("上游 code 非 000000 的响应不在这里静默成功（data 缺失回空页，错误由请求层抛出）", () => {
    const page = normalizeMgCommentPage(
      stackResponse({ comments: [], hotComments: [] }),
      "new",
      1,
      20,
    );
    expect(page.list).toEqual([]);
    expect(page.total).toBe(56420);
  });
});

describe("咪咕评论请求地址", () => {
  it("hot 首页参数", () => {
    expect(buildMgCommentUrl("3790007", 20, 0, "0")).toBe(
      "https://u.musicapp.migu.cn/MIGUM3.0/user/comment/stack/v1.0" +
        "?resourceId=3790007&resourceType=2&pageSize=20&hotCommentStart=0" +
        "&platformType=1&commentId=0&queryType=1",
    );
  });

  it("new 翻页带 commentId 游标", () => {
    expect(buildMgCommentUrl("3790007", 20, 0, "142887956")).toContain("commentId=142887956");
    expect(buildMgCommentUrl("600902000006889366", 5, 15, "0")).toContain("hotCommentStart=15");
  });
});
