import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";

const mocks = vi.hoisted(() => {
  const state = {
    tracks: [] as Track[],
    initialized: false,
    load: vi.fn<() => Promise<void>>(async () => {}),
  };
  return { state };
});

vi.mock("@/stores/library", () => ({ useLibraryStore: () => mocks.state }));

import { findLocalPlaybackTrack } from "./localPlayback";

/** 本地库曲目工厂 */
const local = (
  id: string,
  title: string,
  artists: string[],
  overrides: Partial<Track> = {},
): Track => ({
  id,
  source: "local",
  title,
  artists: artists.map((name) => ({ name })),
  duration: 240_000,
  ...overrides,
});

/** 在线曲目工厂 */
const netease = (
  id: string,
  title: string,
  artists: string[],
  overrides: Partial<Track> = {},
): Track => ({
  id,
  source: "netease",
  title,
  artists: artists.map((name) => ({ name })),
  duration: 240_000,
  ...overrides,
});

describe("findLocalPlaybackTrack", () => {
  beforeEach(() => {
    mocks.state.tracks = [];
    mocks.state.initialized = false;
    mocks.state.load = vi.fn(async () => {
      mocks.state.initialized = true;
    });
  });

  it("命中本地曲目：source=local、不读文件 bytes", async () => {
    mocks.state.tracks = [local("1", "晴天", ["周杰伦"], { path: "D:/music/晴天.flac" })];
    const result = await findLocalPlaybackTrack(netease("x", "晴天", ["周杰伦"]));
    expect(result?.id).toBe("1");
    expect(result?.source).toBe("local");
    expect(result?.path).toBe("D:/music/晴天.flac");
  });

  it("原版不选 Live/不同版；低码率 MP3 原版也命中（质量不是拒绝条件）", async () => {
    mocks.state.tracks = [
      local("live", "晴天 (Live)", ["周杰伦"], { path: "D:/music/live.flac" }),
      local("orig", "晴天", ["周杰伦"], {
        path: "D:/music/orig.mp3",
        quality: {
          codec: "mp3",
          sampleRate: 44_100,
          channels: 2,
          bitsPerSample: 16,
          bitRate: 128_000,
        },
      }),
    ];
    const result = await findLocalPlaybackTrack(netease("x", "晴天", ["周杰伦"]));
    expect(result?.id).toBe("orig");
  });

  it("多 local 优先全标题（含版本词）完全一致的候选", async () => {
    mocks.state.tracks = [
      local("approx", "晴天 (现场版)", ["周杰伦"], {
        path: "D:/music/approx.flac",
        duration: 242_000,
      }),
      local("exact", "晴天 (Live)", ["周杰伦"], { path: "D:/music/exact.flac" }),
    ];
    const result = await findLocalPlaybackTrack(netease("x", "晴天 (Live)", ["周杰伦"]));
    expect(result?.id).toBe("exact");
  });

  it("无 path/cueAudioPath 的候选跳过，继续找下一个", async () => {
    mocks.state.tracks = [
      local("nopath", "晴天 (Live)", ["周杰伦"]),
      local("blank", "晴天 (Live)", ["周杰伦"], { path: "   " }),
      local("cue", "晴天 (现场版)", ["周杰伦"], { path: "D:/music/cue.flac" }),
    ];
    const result = await findLocalPlaybackTrack(netease("x", "晴天 (Live)", ["周杰伦"]));
    expect(result?.id).toBe("cue");
  });

  it("CUE 分轨候选保留原 track.cue* 字段", async () => {
    mocks.state.tracks = [
      local("cue1", "晴天", ["周杰伦"], {
        cuePath: "D:/music/album.cue",
        cueAudioPath: "D:/music/album.flac",
        cueStartMs: 1_000,
        cueEndMs: 240_000,
      }),
    ];
    const result = await findLocalPlaybackTrack(netease("x", "晴天", ["周杰伦"]));
    expect(result).toMatchObject({
      id: "cue1",
      source: "local",
      cuePath: "D:/music/album.cue",
      cueAudioPath: "D:/music/album.flac",
      cueStartMs: 1_000,
      cueEndMs: 240_000,
    });
  });

  it("缺库时 load 单飞：并发播放只 load 一次，initialized 后不再 load", async () => {
    mocks.state.tracks = [local("1", "晴天", ["周杰伦"], { path: "D:/music/1.flac" })];
    const [first, second] = await Promise.all([
      findLocalPlaybackTrack(netease("x1", "晴天", ["周杰伦"])),
      findLocalPlaybackTrack(netease("x2", "晴天", ["周杰伦"])),
    ]);
    expect(mocks.state.load).toHaveBeenCalledTimes(1);
    expect(first?.id).toBe("1");
    expect(second?.id).toBe("1");
    await findLocalPlaybackTrack(netease("x3", "晴天", ["周杰伦"]));
    expect(mocks.state.load).toHaveBeenCalledTimes(1);
  });

  it("库加载失败返回 null 继续在线（不抛错），恢复后可重试命中", async () => {
    mocks.state.load = vi.fn(async () => {
      throw new Error("indexeddb unavailable");
    });
    await expect(findLocalPlaybackTrack(netease("x", "晴天", ["周杰伦"]))).resolves.toBeNull();

    mocks.state.load = vi.fn(async () => {
      mocks.state.initialized = true;
    });
    mocks.state.tracks = [local("1", "晴天", ["周杰伦"], { path: "D:/music/1.flac" })];
    await expect(findLocalPlaybackTrack(netease("x", "晴天", ["周杰伦"]))).resolves.toMatchObject({
      id: "1",
    });
  });

  it("load 返回但 initialized 仍为 false（吞错）按失败处理，不永久标完成且可重试", async () => {
    const swallowedLoad = vi.fn(async () => {
      // 模拟 load 内部吞错：正常返回但不置 initialized
    });
    mocks.state.load = swallowedLoad;
    await expect(findLocalPlaybackTrack(netease("x", "晴天", ["周杰伦"]))).resolves.toBeNull();
    expect(swallowedLoad).toHaveBeenCalledTimes(1);

    mocks.state.load = vi.fn(async () => {
      mocks.state.initialized = true;
    });
    mocks.state.tracks = [local("1", "晴天", ["周杰伦"], { path: "D:/music/1.flac" })];
    await expect(findLocalPlaybackTrack(netease("x", "晴天", ["周杰伦"]))).resolves.toMatchObject({
      id: "1",
    });
    expect(mocks.state.load).toHaveBeenCalledTimes(1);
  });

  it("索引随 tracks 数组引用更新，已 initialized 不重复 load", async () => {
    await expect(findLocalPlaybackTrack(netease("x", "晴天", ["周杰伦"]))).resolves.toBeNull();
    // 库刷新：tracks 换成新数组引用
    mocks.state.tracks = [local("1", "晴天", ["周杰伦"], { path: "D:/music/1.flac" })];
    const result = await findLocalPlaybackTrack(netease("x", "晴天", ["周杰伦"]));
    expect(result?.id).toBe("1");
    expect(mocks.state.load).toHaveBeenCalledTimes(1);
  });

  it("候选非 local source 时跳过", async () => {
    mocks.state.tracks = [netease("n1", "晴天", ["周杰伦"], { path: "D:/music/x.flac" })];
    await expect(findLocalPlaybackTrack(netease("x", "晴天", ["周杰伦"]))).resolves.toBeNull();
  });

  it("播放 strict 口径：纯同名（歌手与时长均缺失无从验证）不播本地", async () => {
    mocks.state.tracks = [local("1", "晴天", [], { duration: 0, path: "D:/music/1.flac" })];
    await expect(findLocalPlaybackTrack(netease("x", "晴天", ["周杰伦"]))).resolves.toBeNull();
  });

  it("返回库中已存在曲目对象（不克隆，保留引用）", async () => {
    const stored = local("1", "晴天", ["周杰伦"], { path: "D:/music/1.flac" });
    mocks.state.tracks = [stored];
    const result = await findLocalPlaybackTrack(netease("x", "晴天", ["周杰伦"]));
    expect(result).toBe(stored);
  });
});
