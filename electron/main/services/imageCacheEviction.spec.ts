// @vitest-environment node
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  initImageCacheEviction,
  maintainImageCaches,
  noteCacheAccess,
  pinCacheFile,
  purgeImageCacheRecency,
  resolveBackgroundPinPath,
  selectEvictionVictims,
  stopImageCacheEviction,
  type CacheFileEntry,
} from "./imageCacheEviction";

const state = vi.hoisted(() => ({
  root: "",
  enabled: true,
  dbFail: false,
  coverRows: [] as string[],
}));

// 服务本身不引 electron；保留 mock 防御传递性引入
vi.mock("electron", () => ({ app: { once: vi.fn(), on: vi.fn() } }));
vi.mock("@main/utils/logger", () => ({
  systemLog: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@main/store", () => ({
  store: {
    get: (key: string) => (key === "cache.imageEviction.enabled" ? state.enabled : undefined),
    set: vi.fn(),
  },
}));
vi.mock("@main/database", () => ({
  getDb: () => {
    if (state.dbFail) throw new Error("db unavailable");
    return {
      prepare: () => ({
        all: () => state.coverRows.map((cover) => ({ cover })),
      }),
    };
  },
}));
vi.mock("@main/utils/config", () => ({
  isWin: process.platform === "win32",
  getAppCacheDir: () => state.root,
  getCoverCacheDir: () => path.join(state.root, "covers"),
  getArtistCacheDir: () => path.join(state.root, "artists"),
  getBackgroundsDir: () => path.join(state.root, "backgrounds"),
}));

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;
/** 纯评估用合成时间基准（近似真实 epoch，避免负时间戳破坏 LRU 排序） */
const BASE = 1_700_000_000_000;

let root = "";
let coversDir = "";
let artistsDir = "";
let backgroundsDir = "";

/**
 * 写入指定大小的文件并把时间戳回拨
 * @param dir - 目标目录
 * @param name - 文件名
 * @param size - 字节数
 * @param ageMs - 距今年龄
 * @returns 文件绝对路径
 */
const mkFile = async (dir: string, name: string, size: number, ageMs = 0): Promise<string> => {
  const full = path.join(dir, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(full, Buffer.alloc(size));
  const t = new Date(Date.now() - ageMs);
  await fs.utimes(full, t, t);
  return full;
};

/**
 * 构造纯评估测试条目
 * @param name - 文件名
 * @param size - 字节数
 * @param ageMs - 年龄
 * @param accessedAgoMs - 距上次读取的时间，缺省未读
 * @returns 文件条目
 */
const entry = (
  name: string,
  size: number,
  ageMs: number,
  accessedAgoMs?: number,
): CacheFileEntry => ({
  name,
  path: path.join("\\root", name),
  size,
  mtimeMs: BASE - ageMs,
  lastActiveMs: BASE - ageMs,
  ...(accessedAgoMs !== undefined ? { accessedMs: BASE - accessedAgoMs } : {}),
});

beforeEach(async () => {
  state.enabled = true;
  state.dbFail = false;
  state.coverRows = [];
  state.root = "";
  root = await fs.mkdtemp(path.join(os.tmpdir(), "splayer-imgcache-"));
  state.root = root;
  coversDir = path.join(root, "covers");
  artistsDir = path.join(root, "artists");
  backgroundsDir = path.join(root, "backgrounds");
  await fs.mkdir(coversDir, { recursive: true });
  await fs.mkdir(artistsDir, { recursive: true });
  await fs.mkdir(backgroundsDir, { recursive: true });
  purgeImageCacheRecency();
});

afterEach(async () => {
  state.dbFail = false;
  await fs.rm(root, { recursive: true, force: true }).catch(() => {});
});

describe("selectEvictionVictims 纯评估", () => {
  const policy = {
    capacityBytes: 100,
    minAgeMs: DAY,
    hotWindowMs: 30 * MIN,
    maxDelete: 10,
    nowMs: BASE,
  };

  it("容量内不产生受害者", () => {
    const plan = selectEvictionVictims([entry("a", 40, 5 * DAY), entry("b", 40, 2 * DAY)], policy);
    expect(plan.victims).toHaveLength(0);
    expect(plan.totalBytes).toBe(80);
    expect(plan.remainingBytes).toBe(80);
  });

  it("超容时按最久未用优先淘汰，保护新文件并尊重删除上限", () => {
    const entries = [
      entry("oldest", 40, 30 * DAY),
      entry("old", 40, 10 * DAY),
      entry("new", 40, 1 * HOUR),
    ];
    const plan = selectEvictionVictims(entries, { ...policy, maxDelete: 1 });
    expect(plan.victims.map((item) => item.name)).toEqual(["oldest"]);
    expect(plan.protectedCount).toBe(1);
    expect(plan.remainingBytes).toBe(80);
  });

  it("钉住与热读文件不进入受害者", () => {
    const entries = [
      entry("pinned", 40, 30 * DAY),
      entry("hot", 40, 30 * DAY, 5 * MIN),
      entry("very-old", 40, 40 * DAY),
      entry("old", 40, 10 * DAY),
    ];
    const pinned = new Set([path.join("\\root", "pinned")]);
    const plan = selectEvictionVictims(entries, { ...policy, pinned });
    // total 160 超容：very-old、old 入选，最新候选 old 被自动钉住移出
    expect(plan.victims.map((item) => item.name)).toEqual(["very-old"]);
    expect(plan.protectedCount).toBe(3);
    expect(plan.remainingBytes).toBe(120);
  });

  it("最新候选文件自动钉住，唯一可淘汰文件时不删除", () => {
    const entries = [entry("youngest-evictable", 80, 2 * DAY), entry("new", 40, 1 * HOUR)];
    const plan = selectEvictionVictims(entries, policy);
    expect(plan.victims).toHaveLength(0);
    expect(plan.remainingBytes).toBe(120);
    expect(plan.protectedCount).toBe(2);
  });

  it("降到容量内即停，多余旧文件保留到下一轮", () => {
    const entries = [
      entry("a", 30, 30 * DAY),
      entry("b", 30, 20 * DAY),
      entry("c", 30, 10 * DAY),
      entry("d", 30, 5 * DAY),
    ];
    const plan = selectEvictionVictims(entries, { ...policy, capacityBytes: 60 });
    expect(plan.victims.map((item) => item.name)).toEqual(["a", "b"]);
    expect(plan.remainingBytes).toBe(60);
  });
});

describe("resolveBackgroundPinPath 活动背景上报校验", () => {
  it("接受 backgrounds 内的 cache:// URL、编码与查询串变体", () => {
    expect(resolveBackgroundPinPath(`cache://backgrounds/bg.jpg?v=2`)).toBe(
      path.join(backgroundsDir, "bg.jpg"),
    );
    expect(resolveBackgroundPinPath("cache://backgrounds%2Fenc.jpg")).toBe(
      path.join(backgroundsDir, "enc.jpg"),
    );
    expect(resolveBackgroundPinPath(path.join(backgroundsDir, "abs.jpg"))).toBe(
      path.join(backgroundsDir, "abs.jpg"),
    );
  });

  it("拒绝目录外路径、逃逸与远程 URL", () => {
    expect(resolveBackgroundPinPath("cache://covers/cover.jpg")).toBeNull();
    expect(resolveBackgroundPinPath("cache://backgrounds/../secrets/x.jpg")).toBeNull();
    expect(resolveBackgroundPinPath(path.join(coversDir, "cover.jpg"))).toBeNull();
    expect(resolveBackgroundPinPath("https://example.com/bg.jpg")).toBeNull();
    expect(resolveBackgroundPinPath("")).toBeNull();
  });
});

describe("maintainImageCaches 真实目录维护", () => {
  /** 注入参数：容量 100 字节、最小年龄 1 天、热窗 30 分钟、单轮删除上限 400；covers 按库引用保护 */
  const opts = () => ({
    dirs: [
      { dir: coversDir, capacityBytes: 100, protectRegistered: true },
      { dir: artistsDir, capacityBytes: 100 },
      { dir: backgroundsDir, capacityBytes: 100 },
    ],
    minAgeMs: DAY,
    hotWindowMs: 30 * MIN,
    maxDeletePerPass: 400,
    nowMs: Date.now(),
  });

  it("超容删除最旧文件，保留新文件", async () => {
    const oldest = await mkFile(coversDir, "cover_old.jpg", 60, 30 * DAY);
    const newer = await mkFile(coversDir, "cover_new.jpg", 60, 2 * DAY);
    const fresh = await mkFile(coversDir, "cover_fresh.jpg", 60, 1 * HOUR);

    const result = await maintainImageCaches({
      ...opts(),
      dirs: [{ dir: coversDir, capacityBytes: 120, protectRegistered: true }],
    });
    const covers = result.dirs[0];

    expect(covers.deleted).toBe(1);
    expect(covers.totalBytes).toBe(180);
    expect(covers.totalBytes - covers.deletedBytes).toBe(120);
    await expect(fs.access(oldest)).rejects.toThrow();
    await expect(fs.access(newer)).resolves.toBeUndefined();
    await expect(fs.access(fresh)).resolves.toBeUndefined();
  });

  it("不受管目录与子目录一律不动", async () => {
    await mkFile(coversDir, "a.jpg", 80, 30 * DAY);
    await mkFile(coversDir, "b.jpg", 80, 20 * DAY);
    await mkFile(path.join(coversDir, "nested"), "keep.jpg", 80, 30 * DAY);
    await mkFile(path.join(root, "songs"), "song.bin", 80, 30 * DAY);
    await mkFile(path.join(root, "motion-covers"), "mv.mp4", 80, 30 * DAY);
    const avatarRoot = path.join(path.dirname(root), path.basename(root) + "-avatars");
    await fs.mkdir(avatarRoot, { recursive: true });
    const avatar = await mkFile(avatarRoot, "avatar.jpg", 80, 30 * DAY);

    await maintainImageCaches(opts());

    await expect(fs.access(path.join(coversDir, "nested", "keep.jpg"))).resolves.toBeUndefined();
    await expect(fs.access(path.join(root, "songs", "song.bin"))).resolves.toBeUndefined();
    await expect(fs.access(path.join(root, "motion-covers", "mv.mp4"))).resolves.toBeUndefined();
    await expect(fs.access(avatar)).resolves.toBeUndefined();
    await fs.rm(avatarRoot, { recursive: true, force: true }).catch(() => {});
  });

  it("符号链接跳过：不跟随也不删除", async (ctx) => {
    const target = await mkFile(root, "target.jpg", 60, 30 * DAY);
    const old = await mkFile(coversDir, "old.jpg", 60, 20 * DAY);
    const newest = await mkFile(coversDir, "newest.jpg", 1, 2 * DAY);
    const link = path.join(coversDir, "link.jpg");
    try {
      await fs.symlink(target, link, "file");
    } catch {
      ctx.skip();
      return;
    }

    const result = await maintainImageCaches({
      ...opts(),
      dirs: [{ dir: coversDir, capacityBytes: 40, protectRegistered: true }],
    });

    await expect(fs.access(target)).resolves.toBeUndefined();
    await expect(fs.access(newest)).resolves.toBeUndefined();
    await expect(fs.access(link)).resolves.toBeUndefined();
    await expect(fs.access(old)).rejects.toThrow();
    expect(result.dirs[0].deleted).toBe(1);
  });

  it("删除不逃逸目录：目录外同名前缀文件不受影响", async () => {
    const inside = await mkFile(coversDir, "..escaped.jpg", 80, 40 * DAY);
    const decoy = await mkFile(coversDir, "decoy.jpg", 80, 2 * DAY);
    const sibling = await mkFile(path.join(root, "covers-evil"), "escaped.jpg", 80, 30 * DAY);

    await maintainImageCaches({
      dirs: [{ dir: coversDir, capacityBytes: 10 }],
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 400,
      nowMs: Date.now(),
    });

    await expect(fs.access(sibling)).resolves.toBeUndefined();
    await expect(fs.access(decoy)).resolves.toBeUndefined();
    await expect(fs.access(inside)).rejects.toThrow();
  });

  it("最小年龄保护：目录全是新写入文件时不删除，也不触发续轮", async () => {
    await mkFile(coversDir, "a.jpg", 80, 1 * HOUR);
    await mkFile(coversDir, "b.jpg", 80, 2 * HOUR);

    const result = await maintainImageCaches({
      ...opts(),
      dirs: [{ dir: coversDir, capacityBytes: 10, protectRegistered: true }],
    });

    expect(result.dirs[0].deleted).toBe(0);
    expect(result.dirs[0].deferred).toBe(false);
    await expect(fs.access(path.join(coversDir, "a.jpg"))).resolves.toBeUndefined();
    await expect(fs.access(path.join(coversDir, "b.jpg"))).resolves.toBeUndefined();
  });

  it("pinCacheFile 钉住活跃文件不被淘汰", async () => {
    const active = await mkFile(coversDir, "active.jpg", 60, 30 * DAY);
    const mid = await mkFile(coversDir, "mid.jpg", 60, 2 * DAY);
    const old = await mkFile(coversDir, "old.jpg", 60, 40 * DAY);
    pinCacheFile(active);

    const result = await maintainImageCaches({
      dirs: [{ dir: coversDir, capacityBytes: 10 }],
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 400,
      nowMs: Date.now(),
    });

    await expect(fs.access(active)).resolves.toBeUndefined();
    await expect(fs.access(mid)).resolves.toBeUndefined();
    await expect(fs.access(old)).rejects.toThrow();
    expect(result.dirs[0].deleted).toBe(1);
  });

  it("读取近因保护热文件，冷却后可淘汰", async () => {
    const hot = await mkFile(coversDir, "hot.jpg", 60, 30 * DAY);
    const old = await mkFile(coversDir, "old.jpg", 60, 25 * DAY);
    const veryOld = await mkFile(coversDir, "very-old.jpg", 60, 40 * DAY);
    noteCacheAccess(hot);

    const first = await maintainImageCaches({
      ...opts(),
      dirs: [{ dir: coversDir, capacityBytes: 10 }],
    });
    expect(first.dirs[0].deleted).toBe(1);
    await expect(fs.access(hot)).resolves.toBeUndefined();
    await expect(fs.access(old)).resolves.toBeUndefined();
    await expect(fs.access(veryOld)).rejects.toThrow();

    purgeImageCacheRecency(coversDir);
    const second = await maintainImageCaches({
      ...opts(),
      dirs: [{ dir: coversDir, capacityBytes: 10 }],
    });
    expect(second.dirs[0].deleted).toBe(1);
    await expect(fs.access(hot)).rejects.toThrow();
    await expect(fs.access(old)).resolves.toBeUndefined();
  });

  it("并发调用合并为一轮运行，只删除一次", async () => {
    await mkFile(coversDir, "a.jpg", 80, 40 * DAY);
    await mkFile(coversDir, "b.jpg", 80, 30 * DAY);

    const options = {
      dirs: [{ dir: coversDir, capacityBytes: 10, protectRegistered: true }],
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 1,
      nowMs: Date.now(),
    };
    const [r1, r2] = await Promise.all([
      maintainImageCaches(options),
      maintainImageCaches(options),
    ]);

    // 若第二轮独立执行会再删一个：目录只剩一个文件即证明合并生效
    const remaining = await fs.readdir(coversDir);
    expect(remaining).toHaveLength(1);
    expect(r1.dirs[0].deleted).toBe(1);
    expect(r2.dirs[0].deleted).toBe(1);
  });

  it("删除前复核：计划后被读触碰的文件跳过删除", async () => {
    const a = await mkFile(coversDir, "a.jpg", 80, 40 * DAY);
    const b = await mkFile(coversDir, "b.jpg", 80, 30 * DAY);
    const c = await mkFile(coversDir, "c.jpg", 80, 20 * DAY);

    const result = await maintainImageCaches({
      dirs: [{ dir: coversDir, capacityBytes: 10, protectRegistered: true }],
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 400,
      nowMs: Date.now(),
      onPlanned: (victims) => {
        // 模拟计划与删除之间协议层读了一次 a
        const victim = victims.find((item) => item.name === "a.jpg");
        if (victim) noteCacheAccess(victim.path);
      },
    });

    // 计划 victims=[a,b]（c 为最新候选自动钉住）：a 读触碰跳过，b 正常删除
    await expect(fs.access(a)).resolves.toBeUndefined();
    await expect(fs.access(b)).rejects.toThrow();
    await expect(fs.access(c)).resolves.toBeUndefined();
    expect(result.dirs[0].deleted).toBe(1);
  });

  it("删除前复核：计划后被重写（mtime 变化）的文件跳过删除", async () => {
    const a = await mkFile(coversDir, "a.jpg", 80, 40 * DAY);
    const b = await mkFile(coversDir, "b.jpg", 80, 30 * DAY);
    const c = await mkFile(coversDir, "c.jpg", 80, 20 * DAY);

    const result = await maintainImageCaches({
      dirs: [{ dir: coversDir, capacityBytes: 10, protectRegistered: true }],
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 400,
      nowMs: Date.now(),
      onPlanned: async (victims) => {
        const victim = victims.find((item) => item.name === "a.jpg");
        if (victim) {
          // 模拟计划与删除之间生产端重写同名文件
          await fs.writeFile(victim.path, Buffer.alloc(80));
          const t = new Date();
          await fs.utimes(victim.path, t, t);
        }
      },
    });

    await expect(fs.access(a)).resolves.toBeUndefined();
    await expect(fs.access(b)).rejects.toThrow();
    await expect(fs.access(c)).resolves.toBeUndefined();
    expect(result.dirs[0].deleted).toBe(1);
  });

  it("删除提交前刷新库注册引用：计划期间被注册的孤儿不再删除", async () => {
    const a = await mkFile(coversDir, "a.jpg", 80, 40 * DAY);
    const b = await mkFile(coversDir, "b.jpg", 80, 30 * DAY);
    const c = await mkFile(coversDir, "c.jpg", 80, 20 * DAY);

    const result = await maintainImageCaches({
      dirs: [{ dir: coversDir, capacityBytes: 10, protectRegistered: true }],
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 400,
      nowMs: Date.now(),
      onPlanned: () => {
        // 计划期间扫描/探测把 a 重新注册进库
        state.coverRows = [a];
      },
    });

    await expect(fs.access(a)).resolves.toBeUndefined();
    await expect(fs.access(b)).rejects.toThrow();
    await expect(fs.access(c)).resolves.toBeUndefined();
    expect(result.dirs[0].deleted).toBe(1);
  });

  it("删除提交前库失效时按全保护处理", async () => {
    const a = await mkFile(coversDir, "a.jpg", 80, 40 * DAY);
    const b = await mkFile(coversDir, "b.jpg", 80, 30 * DAY);

    const result = await maintainImageCaches({
      dirs: [{ dir: coversDir, capacityBytes: 10, protectRegistered: true }],
      registeredPins: new Set<string>(),
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 400,
      nowMs: Date.now(),
      onPlanned: () => {
        state.dbFail = true;
      },
    });

    expect(result.dirs[0].deleted).toBe(0);
    await expect(fs.access(a)).resolves.toBeUndefined();
    await expect(fs.access(b)).resolves.toBeUndefined();
  });

  it("backgrounds 用更长最小保护年龄：新近写入即使超容也不删", async () => {
    const bg = await mkFile(backgroundsDir, "bg.jpg", 80, 2 * DAY);
    const artistLegacyOld = await mkFile(artistsDir, "legacy_old.jpg", 80, 40 * DAY);
    const artistLegacyNew = await mkFile(artistsDir, "legacy_new.jpg", 80, 2 * DAY);

    const result = await maintainImageCaches({
      dirs: [
        { dir: backgroundsDir, capacityBytes: 10, minAgeMs: 7 * DAY },
        { dir: artistsDir, capacityBytes: 10 },
      ],
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 400,
      nowMs: Date.now(),
    });

    await expect(fs.access(bg)).resolves.toBeUndefined();
    expect(result.dirs[0].deleted).toBe(0);
    await expect(fs.access(artistLegacyOld)).rejects.toThrow();
    await expect(fs.access(artistLegacyNew)).resolves.toBeUndefined();
    expect(result.dirs[1].deleted).toBe(1);
  });

  it("单轮删除上限生效，deferred 后下一轮继续淘汰", async () => {
    for (let i = 0; i < 6; i++) {
      await mkFile(coversDir, `f${i}.jpg`, 40, (40 - i * 5) * DAY);
    }

    const first = await maintainImageCaches({
      dirs: [{ dir: coversDir, capacityBytes: 40 }],
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 2,
      nowMs: Date.now(),
    });
    expect(first.dirs[0].deleted).toBe(2);
    expect(first.dirs[0].deferred).toBe(true);

    const second = await maintainImageCaches({
      dirs: [{ dir: coversDir, capacityBytes: 40 }],
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 2,
      nowMs: Date.now(),
    });
    expect(second.dirs[0].deleted).toBe(2);
  });

  it("cleanup 关停：enabled=false 不删除任何文件", async () => {
    const file = await mkFile(coversDir, "keep.jpg", 80, 30 * DAY);
    state.enabled = false;

    const result = await maintainImageCaches(opts());

    expect(result.enabled).toBe(false);
    expect(result.dirs).toHaveLength(0);
    await expect(fs.access(file)).resolves.toBeUndefined();
    state.enabled = true;
  });

  it("空目录与不存在目录不报错", async () => {
    const missing = path.join(root, "missing");
    const result = await maintainImageCaches({
      dirs: [
        { dir: coversDir, capacityBytes: 100 },
        { dir: missing, capacityBytes: 100 },
      ],
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 400,
      nowMs: Date.now(),
    });
    expect(result.dirs).toHaveLength(2);
    expect(result.dirs[1].totalBytes).toBe(0);
    expect(result.dirs[1].deleted).toBe(0);
  });

  it("库注册封面（真实落库 cache:// URL 形态）永不删除，仅淘汰孤儿", async () => {
    const referenced = await mkFile(coversDir, "cover_ad69d07f38a6c5a5_thumb.jpg", 60, 30 * DAY);
    const orphanOld = await mkFile(coversDir, "cover_orphan_old.jpg", 60, 40 * DAY);
    const orphanNew = await mkFile(coversDir, "cover_orphan_new.jpg", 60, 30 * DAY);
    state.coverRows = [`cache://covers/${path.basename(referenced)}`];

    const result = await maintainImageCaches({
      dirs: [{ dir: coversDir, capacityBytes: 10, protectRegistered: true }],
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 400,
      nowMs: Date.now(),
    });

    await expect(fs.access(referenced)).resolves.toBeUndefined();
    await expect(fs.access(orphanNew)).resolves.toBeUndefined();
    await expect(fs.access(orphanOld)).rejects.toThrow();
    expect(result.dirs[0].deleted).toBe(1);
    expect(result.dirs[0].deferred).toBe(false);
  });

  it("cache:// 查询串与 %2F 编码变体、旧版绝对路径都能钉住", async () => {
    const encoded = await mkFile(coversDir, "cover_enc_thumb.jpg", 60, 30 * DAY);
    const queried = await mkFile(coversDir, "cover_q_thumb.jpg", 60, 30 * DAY);
    const absolute = await mkFile(coversDir, "cover_abs_thumb.jpg", 60, 30 * DAY);
    const orphanOld = await mkFile(coversDir, "cover_orphan_old.jpg", 60, 40 * DAY);
    const orphanNew = await mkFile(coversDir, "cover_orphan_new.jpg", 60, 30 * DAY);
    state.coverRows = [
      `cache://covers%2F${path.basename(encoded)}?v=3`,
      `cache://covers/${path.basename(queried)}?v=2`,
      absolute,
    ];

    const result = await maintainImageCaches({
      dirs: [{ dir: coversDir, capacityBytes: 10, protectRegistered: true }],
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 400,
      nowMs: Date.now(),
    });

    await expect(fs.access(encoded)).resolves.toBeUndefined();
    await expect(fs.access(queried)).resolves.toBeUndefined();
    await expect(fs.access(absolute)).resolves.toBeUndefined();
    await expect(fs.access(orphanOld)).rejects.toThrow();
    await expect(fs.access(orphanNew)).resolves.toBeUndefined();
    expect(result.dirs[0].deleted).toBe(1);
  });

  it("远程封面引用被忽略，不阻断孤儿清理", async () => {
    const orphanOld = await mkFile(coversDir, "cover_orphan_old.jpg", 60, 40 * DAY);
    const orphanNew = await mkFile(coversDir, "cover_orphan_new.jpg", 60, 30 * DAY);
    state.coverRows = ["https://example.com/cover.jpg", "streaming-cover://image?a=1"];

    const result = await maintainImageCaches({
      dirs: [{ dir: coversDir, capacityBytes: 10, protectRegistered: true }],
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 400,
      nowMs: Date.now(),
    });

    await expect(fs.access(orphanOld)).rejects.toThrow();
    await expect(fs.access(orphanNew)).resolves.toBeUndefined();
    expect(result.dirs[0].deleted).toBe(1);
  });

  it("异常逃逸形态的引用按全保护处理（fail-closed）", async () => {
    const a = await mkFile(coversDir, "a.jpg", 60, 40 * DAY);
    const b = await mkFile(coversDir, "b.jpg", 60, 30 * DAY);
    state.coverRows = ["cache://../secrets/x.jpg"];

    const result = await maintainImageCaches({
      dirs: [{ dir: coversDir, capacityBytes: 10, protectRegistered: true }],
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 400,
      nowMs: Date.now(),
    });

    expect(result.dirs[0].deleted).toBe(0);
    await expect(fs.access(a)).resolves.toBeUndefined();
    await expect(fs.access(b)).resolves.toBeUndefined();
  });

  it("库不可用时 covers 全保护不删除，其余目录照常维护", async () => {
    const cover = await mkFile(coversDir, "cover.jpg", 80, 30 * DAY);
    const artistLegacyOld = await mkFile(artistsDir, "legacy_old.jpg", 80, 40 * DAY);
    const artistLegacyNew = await mkFile(artistsDir, "legacy_new.jpg", 80, 2 * DAY);
    state.dbFail = true;

    const result = await maintainImageCaches(opts());

    expect(result.dirs[0].deleted).toBe(0);
    await expect(fs.access(cover)).resolves.toBeUndefined();
    expect(result.dirs[1].deleted).toBe(1);
    await expect(fs.access(artistLegacyOld)).rejects.toThrow();
    await expect(fs.access(artistLegacyNew)).resolves.toBeUndefined();
  });

  it("再生成契约：注册封面跨轮保留，重新落盘同名文件后依旧被保护", async () => {
    const referenced = await mkFile(coversDir, "cover_ref.jpg", 60, 30 * DAY);
    state.coverRows = [referenced];
    const cap = { dirs: [{ dir: coversDir, capacityBytes: 10, protectRegistered: true }] };

    await maintainImageCaches({
      ...cap,
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 400,
      nowMs: Date.now(),
    });
    await expect(fs.access(referenced)).resolves.toBeUndefined();

    // 模拟生产端再生成：文件丢失后由探测/扫描以同名（内容寻址）重写
    await fs.unlink(referenced);
    await fs.writeFile(referenced, Buffer.alloc(60));
    const t = new Date(Date.now() - 30 * DAY);
    await fs.utimes(referenced, t, t);

    const second = await maintainImageCaches({
      ...cap,
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 400,
      nowMs: Date.now(),
    });
    await expect(fs.access(referenced)).resolves.toBeUndefined();
    expect(second.dirs[0].deleted).toBe(0);
    expect(state.coverRows).toEqual([referenced]);
  });

  it("注册引用占满容量时标记为不可续轮，避免空转重试", async () => {
    const a = await mkFile(coversDir, "a.jpg", 60, 30 * DAY);
    const b = await mkFile(coversDir, "b.jpg", 60, 20 * DAY);
    state.coverRows = [a, b];

    const result = await maintainImageCaches({
      dirs: [{ dir: coversDir, capacityBytes: 10, protectRegistered: true }],
      minAgeMs: DAY,
      hotWindowMs: 30 * MIN,
      maxDeletePerPass: 400,
      nowMs: Date.now(),
    });

    expect(result.dirs[0].deleted).toBe(0);
    expect(result.dirs[0].deferred).toBe(false);
  });
});

describe("initImageCacheEviction 调度", () => {
  it("延迟首轮 + 周期调度，stop 清理定时器，重复初始化幂等", async () => {
    vi.useFakeTimers();
    try {
      initImageCacheEviction({ firstDelayMs: 1000, intervalMs: 60_000 });
      initImageCacheEviction({ firstDelayMs: 1000, intervalMs: 60_000 });
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(1000);
      expect(vi.getTimerCount()).toBe(1);

      stopImageCacheEviction();
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(120_000);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      stopImageCacheEviction();
    }
  });
});
