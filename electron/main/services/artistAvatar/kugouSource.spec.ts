// @vitest-environment node
/**
 * 酷狗头像 source 单测：收窄、头像升级、错误归属（source/operation）、known 直取
 * 全部注入桩，不触网
 */

import { describe, expect, it, vi } from "vitest";
import { ArtistAvatarNetworkError } from "./match";
import {
  kugouAvatarFromCover,
  kugouMapRow,
  kugouSearchOnce,
  resolveKnownKugou,
  verifyKugou,
} from "./kugouSource";

describe("酷狗头像 source", () => {
  it("头像升级：300/240/{size} 模板统一到 480，http 强转 https", () => {
    expect(kugouAvatarFromCover("https://singerimg.kugou.com/uploadpic/softhead/300/a.jpg")).toBe(
      "https://singerimg.kugou.com/uploadpic/softhead/480/a.jpg",
    );
    expect(kugouAvatarFromCover("http://singerimg.kugou.com/uploadpic/softhead/240/a.jpg")).toBe(
      "https://singerimg.kugou.com/uploadpic/softhead/480/a.jpg",
    );
    expect(kugouAvatarFromCover("http://singerimg.kugou.com/uploadpic/softhead/{size}/a.jpg")).toBe(
      "https://singerimg.kugou.com/uploadpic/softhead/480/a.jpg",
    );
    // 非 singerimg 模板保持原样（仅 http 升级）
    expect(kugouAvatarFromCover("http://imge.kugou.com/plain/a.jpg")).toBe(
      "https://imge.kugou.com/plain/a.jpg",
    );
    expect(kugouAvatarFromCover("")).toBe("");
  });

  it("搜索收窄：无 id 行被剔除，业务码非 200 抛 kugou/search 归属错误", async () => {
    const rows = await kugouSearchOnce(async () => ({
      code: 200,
      artists: [{ id: "83926", name: "BY2", cover: "", albumCount: 71 }, { name: "无id行" }, null],
    }))("BY2");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe("83926");

    await expect(kugouSearchOnce(async () => ({ code: 302 }))("BY2")).rejects.toMatchObject({
      source: "kugou",
      operation: "search",
    });
    await expect(
      kugouSearchOnce(async () => {
        throw new Error("boom");
      })("BY2"),
    ).rejects.toBeInstanceOf(ArtistAvatarNetworkError);
  });

  it("映射候选保留专辑规模与官方头像", () => {
    const mapped = kugouMapRow({
      id: "83926",
      name: "BY2",
      cover: "https://singerimg.kugou.com/uploadpic/softhead/240/a.jpg",
      albumCount: 71,
    });
    expect(mapped.candidate.platform).toBe("kugou");
    expect(mapped.albumCount).toBe(71);
    expect(mapped.candidate.avatar).toContain("/480/");
  });

  it("详情核对：曲目/专辑证据确认歌手，空详情按未核对处理", async () => {
    const api = vi.fn(async () => ({
      code: 200,
      artist: {
        id: "83926",
        name: "BY2",
        avatar: "https://singerimg.kugou.com/uploadpic/softhead/300/a.jpg",
      },
      songs: [
        { name: "我知道", album: "Twins", duration: 250070 },
        { name: "爱丫爱丫", album: "16未成年", duration: 234024 },
      ],
      albums: [{ id: "1", name: "Twins" }],
    }));
    const box = {
      candidate: { id: "83926", platform: "kugou" as const, name: "BY2" },
      tier: 3 as const,
      albumCount: 71,
    };
    const verified = await verifyKugou(api as never)(box, {
      tracks: [{ name: "我知道", album: "Twins", duration: 245952 }],
      albums: [],
      hasEvidence: true,
    });
    expect(verified.confirmed).toBe(true);
    expect(verified.hits).toBe(1);
    expect(verified.candidate.representativeTracks?.[0]?.name).toBe("我知道");
    expect(verified.candidate.avatar).toContain("/480/");

    // 业务码非 200：kugou/detail 归属
    await expect(
      verifyKugou(async () => ({ code: 500 }))(box, {
        tracks: [],
        albums: [],
        hasEvidence: true,
      }),
    ).rejects.toMatchObject({ source: "kugou", operation: "detail" });
  });

  it("known 直取：详情无名返回 null，业务失败抛 kugou/resolve 归属错误", async () => {
    const missing = await resolveKnownKugou(
      async () => ({ code: 200, artist: { id: "1", name: "" }, songs: [], albums: [] }),
      { platform: "kugou", id: "1" },
    );
    expect(missing).toBeNull();

    const ok = await resolveKnownKugou(
      async () => ({
        code: 200,
        artist: {
          id: "83926",
          name: "BY2",
          avatar: "http://singerimg.kugou.com/uploadpic/softhead/{size}/a.jpg",
        },
        songs: [],
        albums: [],
      }),
      { platform: "kugou", id: "83926" },
    );
    expect(ok?.avatar).toContain("/480/");

    await expect(
      resolveKnownKugou(async () => ({ code: 403 }), { platform: "kugou", id: "83926" }),
    ).rejects.toMatchObject({ source: "kugou", operation: "resolve" });
  });
});
