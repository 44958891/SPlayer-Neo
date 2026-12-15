import type { Track } from "@shared/types/player";
import { describe, expect, it } from "vitest";
import { buildLocalMatchIndex, findLocalMatch, findLocalMatches } from "./localMatch";

const track = (
  id: string,
  title: string,
  artists: string[],
  duration = 240_000,
  overrides: Partial<Track> = {},
): Track => ({
  id,
  source: "local",
  title,
  artists: artists.map((name) => ({ name })),
  duration,
  ...overrides,
});

const online = (
  id: string,
  title: string,
  artists: string[],
  duration = 240_000,
  overrides: Partial<Track> = {},
): Track => ({
  id,
  source: "netease",
  title,
  artists: artists.map((name) => ({ name })),
  duration,
  ...overrides,
});

describe("localMatch", () => {
  it("标题忽略大小写/空白/括号后命中，耐歌手与时长差", () => {
    const index = buildLocalMatchIndex([track("1", "海屿你", ["马也_Crabbit"], 244_000)]);
    expect(findLocalMatch(index, online("x", " 海屿你 ", ["马也_Crabbit"], 241_000))?.id).toBe("1");
  });

  it("歌手无交集时不命中", () => {
    const index = buildLocalMatchIndex([track("1", "晴天", ["周杰伦"])]);
    expect(findLocalMatch(index, online("x", "晴天", ["孙燕姿"]))).toBeNull();
  });

  it("时长超过 5s 视作不同版本", () => {
    const index = buildLocalMatchIndex([track("1", "晴天", ["周杰伦"], 240_000)]);
    expect(findLocalMatch(index, online("x", "晴天", ["周杰伦"], 250_000))).toBeNull();
    expect(findLocalMatch(index, online("y", "晴天", ["周杰伦"], 244_000))?.id).toBe("1");
  });

  it("缺一侧但另一方可验证仍命中；纯同名（歌手时长均缺失）徽标与播放一致拒绝", () => {
    // 缺歌手但时长可验证
    const noArtist = buildLocalMatchIndex([track("1", "晴天", [], 240_000)]);
    expect(findLocalMatch(noArtist, online("x", "晴天", ["周杰伦"]))?.id).toBe("1");
    expect(findLocalMatches(noArtist, online("x", "晴天", ["周杰伦"])).map((t) => t.id)).toEqual([
      "1",
    ]);
    // 缺时长但歌手重合
    const noDuration = buildLocalMatchIndex([track("1", "晴天", ["周杰伦"], 0)]);
    expect(findLocalMatch(noDuration, online("x", "晴天", ["周杰伦"], 240_000))?.id).toBe("1");
    // 纯同名：歌手与时长均无从验证，不放行也不标已有
    const pureTitle = buildLocalMatchIndex([track("1", "海屿你", [], 0)]);
    expect(findLocalMatch(pureTitle, online("x", "海屿你", ["马也_Crabbit"], 240_000))).toBeNull();
    expect(findLocalMatches(pureTitle, online("x", "海屿你", ["马也_Crabbit"], 240_000))).toEqual(
      [],
    );
  });

  it("非版本词括号（年份等）不参与比较", () => {
    const index = buildLocalMatchIndex([track("1", "晴天 (2004)", ["周杰伦"])]);
    expect(findLocalMatch(index, online("x", "晴天", ["周杰伦"]))?.id).toBe("1");
  });

  it("原版与 Live 版互不命中（避免错播）", () => {
    const liveIndex = buildLocalMatchIndex([track("1", "晴天 (Live)", ["周杰伦"], 200_000)]);
    expect(findLocalMatch(liveIndex, online("x", "晴天", ["周杰伦"], 200_000))).toBeNull();

    const origIndex = buildLocalMatchIndex([track("1", "晴天", ["周杰伦"], 200_000)]);
    expect(findLocalMatch(origIndex, online("x", "晴天 (Live)", ["周杰伦"], 200_000))).toBeNull();
  });

  it("不同版本类型不命中（Live 与 Remix 是两首歌）", () => {
    const index = buildLocalMatchIndex([track("1", "晴天 (Live)", ["周杰伦"], 200_000)]);
    expect(findLocalMatch(index, online("x", "晴天 (Remix)", ["周杰伦"], 200_000))).toBeNull();
  });

  it("版本词集合须一致：Live 不命中 Live伴奏/LiveRemix", () => {
    const onlineTrack = online("x", "晴天 (Live)", ["周杰伦"], 200_000);
    const liveCover = buildLocalMatchIndex([track("1", "晴天 (Live伴奏)", ["周杰伦"], 200_000)]);
    const liveRemix = buildLocalMatchIndex([track("1", "晴天 (Live Remix)", ["周杰伦"], 200_000)]);
    expect(findLocalMatch(liveCover, onlineTrack)).toBeNull();
    expect(findLocalMatch(liveRemix, onlineTrack)).toBeNull();
  });

  it("同版本跨语言写法命中（现场版 = Live）", () => {
    const index = buildLocalMatchIndex([track("1", "晴天 (现场版)", ["周杰伦"], 200_000)]);
    expect(findLocalMatch(index, online("x", "晴天 (Live)", ["周杰伦"], 200_000))?.id).toBe("1");
  });

  it("多歌手任一同名即视为同曲", () => {
    const index = buildLocalMatchIndex([track("1", "Six Degrees", ["派伟俊", "周杰伦"])]);
    expect(findLocalMatch(index, online("x", "Six Degrees", ["周杰伦"]))?.id).toBe("1");
  });

  it("多候选按全标题一致 > 版本一致 > 时长接近排序", () => {
    const index = buildLocalMatchIndex([
      track("b", "晴天 (现场版)", ["周杰伦"], 202_000),
      track("a", "晴天 (Live)", ["周杰伦"], 200_000),
      track("c", "晴天 (现场版)", ["周杰伦"], 200_000),
    ]);
    const matches = findLocalMatches(index, online("x", "晴天 (Live)", ["周杰伦"], 200_000));
    expect(matches.map((item) => item.id)).toEqual(["a", "c", "b"]);
    expect(findLocalMatch(index, online("x", "晴天 (Live)", ["周杰伦"], 200_000))?.id).toBe("a");
  });

  it("歌手重合度高者优先，码率与格式不是排序或拒绝条件", () => {
    const flac = {
      codec: "flac",
      sampleRate: 44_100,
      channels: 2,
      bitsPerSample: 16,
      bitRate: 900_000,
    };
    const mp3 = {
      codec: "mp3",
      sampleRate: 44_100,
      channels: 2,
      bitsPerSample: 16,
      bitRate: 128_000,
    };
    const index = buildLocalMatchIndex([
      track("a", "晴天", ["周杰伦"], 240_000, { quality: flac }),
      track("b", "晴天", ["周杰伦", "蔡依林"], 241_000, { quality: mp3 }),
    ]);
    const matches = findLocalMatches(index, online("x", "晴天", ["周杰伦", "蔡依林"]));
    expect(matches.map((item) => item.id)).toEqual(["b", "a"]);
    // 128kbps MP3 也命中（质量不是阻止播放条件）
    const mp3Only = buildLocalMatchIndex([
      track("1", "晴天", ["周杰伦"], 240_000, { quality: mp3 }),
    ]);
    expect(findLocalMatch(mp3Only, online("x", "晴天", ["周杰伦"]))?.id).toBe("1");
  });

  it("缺时长的候选排最后但仍返回", () => {
    const index = buildLocalMatchIndex([
      track("a", "晴天", ["周杰伦"], 0),
      track("b", "晴天", ["周杰伦"], 240_000),
    ]);
    const matches = findLocalMatches(index, online("x", "晴天", ["周杰伦"]));
    expect(matches.map((item) => item.id)).toEqual(["b", "a"]);
    expect(findLocalMatch(index, online("x", "晴天", ["周杰伦"]))?.id).toBe("b");
  });
});
