// @vitest-environment node
/**
 * 酷我头像 source 单测：收窄、头像升级、歌手名单全等归属、错误归属（source/operation）、known 回查
 * 全部注入桩，不触网
 */

import { describe, expect, it, vi } from "vitest";
import { ArtistAvatarNetworkError } from "./match";
import {
  kuwoAvatarFromCover,
  kuwoMapRow,
  kuwoSearchOnce,
  resolveKnownKuwo,
  verifyKuwo,
} from "./kuwoSource";

describe("酷我头像 source", () => {
  it("头像升级：starheads 尺寸段统一到 500，http 强转 https", () => {
    expect(kuwoAvatarFromCover("https://img3.kuwo.cn/star/starheads/240/s4s/1.jpg")).toBe(
      "https://img3.kuwo.cn/star/starheads/500/s4s/1.jpg",
    );
    expect(kuwoAvatarFromCover("http://img4.kuwo.cn/star/starheads/70/s4s/1.jpg")).toBe(
      "https://img4.kuwo.cn/star/starheads/500/s4s/1.jpg",
    );
    // 非 starheads 模板保持原样（仅 http 升级）
    expect(kuwoAvatarFromCover("http://img4.kuwo.cn/other/a.jpg")).toBe(
      "https://img4.kuwo.cn/other/a.jpg",
    );
    expect(kuwoAvatarFromCover("")).toBe("");
  });

  it("搜索收窄：无 id 行被剔除，业务码非 200 抛 kuwo/search 归属错误", async () => {
    const rows = await kuwoSearchOnce(async () => ({
      code: 200,
      artists: [{ id: "1715", name: "BY2", cover: "", albumCount: 69 }, { name: "无id行" }],
    }))("BY2");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe("1715");

    await expect(kuwoSearchOnce(async () => ({ code: 302 }))("BY2")).rejects.toMatchObject({
      source: "kuwo",
      operation: "search",
    });
    await expect(
      kuwoSearchOnce(async () => {
        throw new Error("boom");
      })("BY2"),
    ).rejects.toBeInstanceOf(ArtistAvatarNetworkError);
  });

  it("映射候选保留专辑规模与官方头像", () => {
    const mapped = kuwoMapRow({
      id: "1715",
      name: "BY2",
      cover: "https://img3.kuwo.cn/star/starheads/240/s.jpg",
      albumCount: 69,
    });
    expect(mapped.candidate.platform).toBe("kuwo");
    expect(mapped.albumCount).toBe(69);
    expect(mapped.candidate.avatar).toContain("/500/");
  });

  it("证据核对：仅歌手名单全等归属的曲目计入，业务码非 200 抛 kuwo/detail", async () => {
    const api = vi.fn(async () => ({
      code: 200,
      songs: [
        {
          id: "1",
          name: "我知道",
          artist: "BY2",
          artists: [{ id: "BY2", name: "BY2" }],
          album: "Twins",
          duration: 245952,
        },
        {
          id: "2",
          name: "别的歌",
          artist: "2by2",
          artists: [{ id: "2by2", name: "2by2" }],
          album: "Twins",
          duration: 245952,
        },
      ],
    }));
    const box = {
      candidate: { id: "1715", platform: "kuwo" as const, name: "BY2" },
      tier: 3 as const,
      albumCount: 69,
    };
    const verified = await verifyKuwo(api as never)(box, {
      tracks: [{ name: "我知道", album: "Twins", duration: 245952 }],
      albums: [],
      hasEvidence: true,
    });
    expect(verified.confirmed).toBe(true);
    expect(verified.hits).toBe(1);
    // 「2by2」的曲目不得归到「BY2」名下
    expect(verified.candidate.representativeTracks).toHaveLength(1);
    expect(verified.candidate.representativeTracks?.[0]?.name).toBe("我知道");

    await expect(
      verifyKuwo(async () => ({ code: 500 }))(box, { tracks: [], albums: [], hasEvidence: true }),
    ).rejects.toMatchObject({ source: "kuwo", operation: "detail" });
  });

  it("known 回查：按名字搜索匹配 id；无提示或查无此 id 返回 null", async () => {
    const api = vi.fn(async () => ({
      code: 200,
      artists: [
        {
          id: "1715",
          name: "BY2",
          cover: "https://img3.kuwo.cn/star/starheads/240/s.jpg",
          albumCount: 69,
        },
      ],
    }));
    const ok = await resolveKnownKuwo(
      api as never,
      { platform: "kuwo", id: "1715" },
      { name: "BY2" },
    );
    expect(ok?.id).toBe("1715");
    expect(ok?.avatar).toContain("/500/");
    expect(api).toHaveBeenCalledTimes(1);

    expect(
      await resolveKnownKuwo(api as never, { platform: "kuwo", id: "42" }, { name: "BY2" }),
    ).toBeNull();
    expect(await resolveKnownKuwo(api as never, { platform: "kuwo", id: "1715" })).toBeNull();
    // 两次带提示回查各触网一次；无提示回查不触网
    expect(api).toHaveBeenCalledTimes(2);

    await expect(
      resolveKnownKuwo(
        async () => {
          throw new Error("offline");
        },
        { platform: "kuwo", id: "1715" },
        { name: "BY2" },
      ),
    ).rejects.toMatchObject({ source: "kuwo", operation: "search" });
  });
});
