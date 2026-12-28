import { describe, expect, it } from "vitest";
import type { NeteaseSong } from "@/types/netease";
import { songToTrack } from "./netease";

describe("网易云歌曲歌手格式化", () => {
  it.each(["ar", "artists"])("过滤 %s 中的空名称，保留有效歌手", (field) => {
    const song = {
      id: 325,
      name: "云盘歌曲",
      [field]: [{ id: 0, name: null }, { id: 1 }, { id: 2, name: " " }, { id: 3, name: " 歌手 " }],
    } as unknown as NeteaseSong;

    expect(songToTrack(song).artists).toEqual([{ id: "3", name: "歌手" }]);
  });

  it("歌手名称为空的云盘歌曲仍可生成播放信息", () => {
    const song = {
      id: 325,
      name: "云盘歌曲",
      ar: [{ id: 0, name: null }],
      pc: {},
    } as unknown as NeteaseSong;

    expect(songToTrack(song)).toMatchObject({
      id: "325",
      title: "云盘歌曲",
      artists: [],
      cloud: true,
    });
  });
});

describe("NCM歌曲脏标解析", () => {
  it("根据 mark 的脏标位识别 Explicit 版本", () => {
    const track = songToTrack({ id: 1, name: "Lose Yourself", mark: 1 << 20 } as NeteaseSong);

    expect(track).toMatchObject({ title: "Lose Yourself", explicit: true });
  });

  it("不通过歌名后缀猜测脏标", () => {
    const track = songToTrack({ id: 1, name: "Lose Yourself (Explicit)" } as NeteaseSong);

    expect(track.title).toBe("Lose Yourself (Explicit)");
    expect(track.explicit).toBeUndefined();
  });

  it("普通歌曲名中的字母 E 不误判为脏标", () => {
    const track = songToTrack({ id: 1, name: "Echo (Live)", mark: 5 } as NeteaseSong);

    expect(track.explicit).toBeUndefined();
  });
});

describe("网易云碟号/音轨号/年份解析", () => {
  it.each([
    ["1", 1],
    ["01", 1],
    ["CD2", 2],
    ["disc 3", 3],
    ["1 碟片名称", 1],
  ])("cd=%s 解析碟号为 %i", (cd, disc) => {
    const song = { id: 1, name: "歌", cd } as unknown as NeteaseSong;
    expect(songToTrack(song).disc).toBe(disc);
  });

  it.each([
    ["碟2", undefined],
    ["", undefined],
    [undefined, undefined],
  ])("cd=%s 无可识别碟号时返回 undefined", (cd, disc) => {
    const song = { id: 1, name: "歌", cd } as unknown as NeteaseSong;
    expect(songToTrack(song).disc).toBe(disc);
  });

  it("碟内序号与发行年份随 Track 透传，专辑同步年份", () => {
    const song = {
      id: 1,
      name: "歌",
      cd: "2",
      no: 7,
      publishTime: 750708000000,
      al: { id: 9, name: "专辑", picUrl: "p", publishTime: 750708000000 },
    } as unknown as NeteaseSong;
    const track = songToTrack(song);
    expect(track.track).toBe(7);
    expect(track.year).toBe(1993);
    expect(track.album?.year).toBe(1993);
    expect(track.disc).toBe(2);
  });

  it("无碟号/序号/发行时间的歌曲不编造字段", () => {
    const track = songToTrack({ id: 1, name: "歌" } as unknown as NeteaseSong);
    expect(track.disc).toBeUndefined();
    expect(track.track).toBeUndefined();
    expect(track.year).toBeUndefined();
  });
});
