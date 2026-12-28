import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "@shared/types/player";

const state = vi.hoisted(() => ({
  dirs: [] as string[],
  enabled: true,
  getMatchedId: vi.fn(),
}));
vi.mock("@main/store", () => ({
  store: {
    get: (key: string) => (key === "localLyric.repoDirs" ? state.dirs : state.enabled),
  },
}));
vi.mock("@main/utils/logger", () => ({
  coreLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@main/database/lyricMatchCache", () => ({
  buildFingerprint: () => "track",
  getMatchedId: state.getMatchedId,
}));

import { extractMeta, matchLocalLyric, pruneLocalLyricRepos } from "./localLyricRepo";

const song: Track = {
  id: "123",
  source: "netease",
  title: "夜曲",
  artists: [{ name: "周杰伦" }],
  duration: 0,
};

/** 取命中内容便于断言 */
const readContent = async (promise: Promise<Awaited<ReturnType<typeof matchLocalLyric>>>) =>
  (await promise)?.content ?? null;

/** 构造本地 Track 匹配入参 */
const localTrack = (title: string, artist: string): Track => ({
  id: "local:1",
  source: "local",
  title,
  artists: [{ name: artist }],
  duration: 0,
});

let root: string;

beforeEach(async () => {
  vi.clearAllMocks();
  root = await mkdtemp(join(tmpdir(), "splayer-lyrics-"));
  state.dirs = [root];
  state.enabled = true;
});
afterEach(async () => {
  state.dirs = [];
  pruneLocalLyricRepos();
  await rm(root, { recursive: true, force: true });
});

describe("extractMeta 实体与引号解析", () => {
  it("解析双引号属性的基础元信息", () => {
    const ttml = [
      '<amll:meta key="musicName" value="蜥蜴" />',
      '<amll:meta key="artists" value="王力宏" />',
      '<amll:meta key="ncmMusicId" value="105781" />',
      '<amll:meta key="qqMusicId" value="002bDmdh1yABc0" />',
    ].join("\n");
    expect(extractMeta(ttml)).toEqual({
      name: "蜥蜴",
      artist: "王力宏",
      ncmIds: ["105781"],
      qqIds: ["002bDmdh1yABc0"],
    });
  });

  it("解析单引号包裹的属性", () => {
    const ttml = "<amll:meta key='musicName' value='蜥蜴' />";
    expect(extractMeta(ttml).name).toBe("蜥蜴");
  });

  it("解码命名实体 apos amp quot", () => {
    const ttml =
      '<amll:meta key="musicName" value="Don&apos;t &amp; Roll" /><amll:meta key="artists" value="AI&quot;X" />';
    expect(extractMeta(ttml)).toEqual({
      name: "Don't & Roll",
      artist: 'AI"X',
      ncmIds: [],
      qqIds: [],
    });
  });

  it("解码十进制与十六进制数字实体", () => {
    const ttml = [
      "<amll:meta key='musicName' value='Don&#39;t &#x27;T&#x27;' />",
      "<amll:meta key='artists' value='&#x1F600;ABC' />",
    ].join("\n");
    expect(extractMeta(ttml)).toEqual({
      name: "Don't 'T'",
      artist: "😀ABC",
      ncmIds: [],
      qqIds: [],
    });
  });

  it("越界数字实体保持原文", () => {
    const ttml = "<amll:meta key='musicName' value='A&#x110000;B' />";
    expect(extractMeta(ttml).name).toBe("A&#x110000;B");
  });

  it("只做单次解码，&amp;apos; 不变成撇号", () => {
    const ttml = '<amll:meta key="musicName" value="&amp;apos;" />';
    expect(extractMeta(ttml).name).toBe("&apos;");
  });

  it("body 之后不参与提取，同名 key 首个生效", () => {
    const ttml = [
      '<amll:meta key="musicName" value="第一首" />',
      "<body>",
      '  <amll:meta key="musicName" value="正文伪标签" />',
    ].join("\n");
    expect(extractMeta(ttml).name).toBe("第一首");
  });

  it("缺失 value 的标签被跳过", () => {
    const ttml = "<amll:meta key='musicName' />";
    expect(extractMeta(ttml)).toEqual({ ncmIds: [], qqIds: [] });
  });
});

describe("matchLocalLyric 多目录多格式匹配", () => {
  it("平台 ID 命中按目录顺序优先于格式，空文件继续回退", async () => {
    const first = join(root, "A");
    const second = join(root, "B");
    for (const dir of [first, second]) await mkdir(dir);
    await writeFile(join(first, "123.lrc"), "[00:01.00]第一目录");
    await writeFile(join(second, "收藏.123.lrc"), "[00:01.00]第二目录");
    await writeFile(join(second, "123.ttml"), '<tt><amll:meta key="ncmMusicId" value="123"/></tt>');
    await writeFile(join(first, "123.ass"), " ");
    state.dirs = [first, second];
    expect(await readContent(matchLocalLyric(song))).toBe("[00:01.00]第一目录");
    expect(await readContent(matchLocalLyric(song, ["ass", "lrc", "ttml"]))).toBe(
      "[00:01.00]第一目录",
    );
    // 相同配置重复匹配复用索引
    expect(await readContent(matchLocalLyric(song, ["lrc"]))).toBe("[00:01.00]第一目录");
    // 重排目录后顺序随之变化，需经 config 变更触发的 prune 失效旧索引
    state.dirs.reverse();
    pruneLocalLyricRepos();
    expect(await readContent(matchLocalLyric(song, ["lrc"]))).toBe("[00:01.00]第二目录");
  });

  it("TTML 解码标题并保留多个平台 ID，文件名不能把它分配给其他平台", async () => {
    const text =
      "<tt><head><amll:meta key='musicName' value='A &amp; B&#x21;'/>" +
      "<amll:meta key='ncmMusicId' value='77'/><amll:meta key='ncmMusicId' value='78'/></head></tt>";
    await writeFile(join(root, "77.ttml"), text);
    expect(await readContent(matchLocalLyric({ ...song, title: "A & B!" }))).toBe(text);
    for (const id of ["77", "78"])
      expect(await readContent(matchLocalLyric({ ...song, id }))).toBe(text);
    expect(
      await readContent(matchLocalLyric({ ...song, source: "qqmusic", extId: "77" } as Track)),
    ).toBeNull();
    expect(await readContent(matchLocalLyric({ ...song, source: "kugou" } as Track))).toBeNull();
  });

  it("QQ 的数字 songId 可匹配文件名，songmid 可匹配 TTML 或缓存记录", async () => {
    const qq = { ...song, source: "qqmusic", id: "abcMID" } as Track;
    await writeFile(join(root, "abcMID.lys"), "仅文件名");
    const srtLyric = "1\n00:00:01,000 --> 00:00:02,000\n数字 ID\n";
    await writeFile(join(root, "收藏.987.srt"), srtLyric);
    expect(await readContent(matchLocalLyric(qq))).toBeNull();
    expect(await readContent(matchLocalLyric({ ...qq, extId: "987" } as Track))).toBe(srtLyric);
    state.getMatchedId.mockImplementation((_key: string, platform: string) =>
      platform === "qqmusic" ? { platformId: "987", extra: { mid: "abcMID" } } : null,
    );
    expect(await readContent(matchLocalLyric({ ...song, source: "local" }))).toBe(srtLyric);
    const meta = '<tt><amll:meta key="qqMusicId" value="abcMID"/></tt>';
    await writeFile(join(root, "收藏.ttml"), meta);
    await vi.waitFor(async () => expect(await readContent(matchLocalLyric(qq))).toBe(meta));
  });

  it("同名歌词按歌手过滤：精确命中、明确不同歌手不误配、无目标歌手时不同歌手歧义", async () => {
    await writeFile(join(root, "a.lrc"), "[ti:夜曲]\n[ar:周杰伦]\n[00:01.00]词");
    await writeFile(join(root, "b.lrc"), "[ti:夜曲]\n[ar:其他歌手]\n[00:01.00]别的歌");
    expect(await readContent(matchLocalLyric(song))).toContain("周杰伦");
    // 同名但明确不同歌手的候选不误配
    expect(
      await readContent(matchLocalLyric({ ...song, artists: [{ name: "林俊杰" }] })),
    ).toBeNull();
    // 目标歌手未知且候选来自不同歌手：歧义返回 null
    const unnamed = localTrack("夜曲", "");
    expect(await readContent(matchLocalLyric(unnamed))).toBeNull();
    // 只剩单一候选时可按目录与格式取
    await rm(join(root, "b.lrc"));
    await vi.waitFor(async () =>
      expect(await readContent(matchLocalLyric(unnamed))).toContain("周杰伦"),
    );
  });

  it("未知歌手的同名多格式副本按目录与格式选择，不视为歧义", async () => {
    const first = join(root, "A");
    const second = join(root, "B");
    for (const dir of [first, second]) await mkdir(dir);
    await writeFile(join(first, "x.lrc"), "[ti:夜曲]\n[00:01.00]第一份");
    await writeFile(join(second, "x.ttml"), "<tt><amll:meta key='musicName' value='夜曲'/></tt>");
    state.dirs = [first, second];
    expect(await readContent(matchLocalLyric(localTrack("夜曲", "")))).toContain("第一份");
    state.dirs = [second, first];
    pruneLocalLyricRepos();
    expect(await readContent(matchLocalLyric(localTrack("夜曲", "")))).toContain("<tt>");
  });

  it("子目录中的新增、原地修改与删除会更新索引", async () => {
    const sub = join(root, "收藏");
    await mkdir(sub);
    expect(await readContent(matchLocalLyric(song))).toBeNull();
    const file = join(sub, "自校.lrc");
    await writeFile(file, "[ti:夜曲]\n[ar:周杰伦]\n[00:01.00]词");
    await vi.waitFor(async () =>
      expect(await readContent(matchLocalLyric(song))).toContain("周杰伦"),
    );
    await writeFile(file, "[ti:新歌]\n[ar:周杰伦]\n[00:01.00]词");
    await vi.waitFor(async () => {
      expect(await readContent(matchLocalLyric({ ...song, title: "新歌" }))).toContain("新歌");
      expect(await readContent(matchLocalLyric(song))).toBeNull();
    });
    await rm(file);
    await vi.waitFor(async () =>
      expect(await readContent(matchLocalLyric({ ...song, title: "新歌" }))).toBeNull(),
    );
  });

  it("仅元数据、解析不出行的文件不阻塞后续候选", async () => {
    await writeFile(join(root, "meta.lrc"), "[ti:夜曲]\n[ar:周杰伦]");
    await writeFile(join(root, "real.lrc"), "[ti:夜曲]\n[ar:周杰伦]\n[00:01.00]词");
    expect(await readContent(matchLocalLyric(song))).toContain("词");
  });

  it("超过单文件体积上限的歌词被跳过", async () => {
    await writeFile(join(root, "big.lrc"), "[ti:夜曲]\n" + "x".repeat(8 * 1024 * 1024));
    expect(await readContent(matchLocalLyric(song))).toBeNull();
  });

  it("关闭时跳过扫描，进行中的扫描不残留，切换目录后旧请求不覆盖新结果", async () => {
    state.enabled = false;
    expect(await readContent(matchLocalLyric(song))).toBeNull();
    state.enabled = true;
    await writeFile(join(root, "123.lrc"), "[00:01.00]旧目录");
    const other = join(root, "新目录");
    await mkdir(other);
    const pending = [matchLocalLyric(song), matchLocalLyric(song)];
    state.dirs = [other];
    pruneLocalLyricRepos();
    expect(await readContent(matchLocalLyric(song))).toBeNull();
    const settled = await Promise.all(pending);
    expect(settled.map((hit) => hit?.content)).toEqual(["[00:01.00]旧目录", "[00:01.00]旧目录"]);
    expect(await readContent(matchLocalLyric(song))).toBeNull();
  });
});
