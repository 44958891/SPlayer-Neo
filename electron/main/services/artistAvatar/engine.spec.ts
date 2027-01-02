// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArtistAvatarQueueRequest, ArtistAvatarRecord } from "@shared/types/artistAvatar";

/** getDb 桩：指向内存库，阻断 better-sqlite3 原生加载 */
const state = vi.hoisted(() => ({ db: null as DatabaseSync | null }));
const evidence = vi.hoisted(() => ({ tracks: vi.fn(() => []) }));
vi.mock("@main/database/queries", () => ({ getArtistTracks: evidence.tracks }));
vi.mock("@main/database/index", () => ({ getDb: () => state.db }));

/** 事件桩：sendToMain 仅主窗口 */
const emitted = vi.hoisted(() => [] as ArtistAvatarRecord[]);
vi.mock("@main/utils/broadcast", () => ({
  sendToMain: (_channel: string, data: unknown) => {
    emitted.push(data as ArtistAvatarRecord);
  },
}));
vi.mock("@main/utils/logger", () => ({
  libraryLog: { warn: () => {}, info: () => {}, error: () => {} },
}));

/** provider 桩：可编程延迟结果，并统计并发 */
const providerState = vi.hoisted(() => ({
  impls: new Map<string, Promise<unknown> | unknown>(),
  active: 0,
  maxActive: 0,
  calls: [] as string[],
  hints: [] as Array<{ name?: string; aliases?: string[] } | undefined>,
}));
vi.mock("./providers", () => {
  class ArtistAvatarNetworkError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "ArtistAvatarNetworkError";
    }
  }
  /** 计数并发：进入 +1，离开 -1；未编程项回退到 fallback */
  const track = async <T>(task: Promise<T> | unknown, fallback: T): Promise<T> => {
    providerState.active += 1;
    providerState.maxActive = Math.max(providerState.maxActive, providerState.active);
    try {
      if (task === undefined) return fallback;
      if (task instanceof Promise) return (await task) as T;
      return task as T;
    } finally {
      providerState.active -= 1;
    }
  };
  return {
    ArtistAvatarNetworkError,
    searchArtistAvatarCandidates: (request: { name: string }) => {
      providerState.calls.push(`search:${request.name}`);
      return track(providerState.impls.get(request.name), { candidates: [], ambiguous: true });
    },
    resolvePreferredAvatar: (
      known: { platform: string; id: string },
      hint?: { name?: string; aliases?: string[] },
    ) => {
      providerState.hints.push(hint);
      providerState.calls.push(`preferred:${known.platform}:${known.id}`);
      return track(providerState.impls.get(`preferred:${known.id}`), null);
    },
  };
});

/** image 管线桩：按编程结果返回 */
const imageState = vi.hoisted(() => ({
  downloads: new Map<string, Promise<Buffer | null> | Buffer | null | Error>(),
  stores: new Map<string, { filename: string } | null>(),
  committed: [] as Array<{ filename: string; previous: string | null }>,
}));
vi.mock("./image", () => {
  class AvatarNetworkError extends Error {}
  return {
    AvatarNetworkError,
    downloadAvatarImage: (url: string) => {
      const programmed = imageState.downloads.get(url);
      if (programmed instanceof Promise) return programmed;
      if (programmed instanceof Error) return Promise.reject(programmed);
      return Promise.resolve(programmed ?? null);
    },
    storeAvatarImage: (platform: string, id: string) => {
      const programmed = imageState.stores.get(`${platform}:${id}`);
      return Promise.resolve(programmed ?? null);
    },
    storeLocalAvatarImage: () => Promise.resolve(null),
    commitAvatarLease: async (lease: { filename: string }, previous: string | null) => {
      imageState.committed.push({ filename: lease.filename, previous });
    },
    abandonAvatarLease: () => {},
    releaseAvatarFile: async () => {},
    sweepAvatarOrphans: async () => 0,
  };
});

import {
  applyArtistAvatarCandidate,
  cancelArtistAvatarQueue,
  queueArtistAvatars,
  prefetchArtistAvatars,
  refreshArtistAvatar,
  resolveArtistAvatar,
  setArtistAvatarManualLock,
} from "./engine";
import { getArtistAvatarRow } from "@main/database/artistAvatar";
import { ArtistAvatarNetworkError } from "./providers";
import { AvatarNetworkError } from "./image";

/** 构造可编程延迟 */
const deferred = <T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
} => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/** 等待事件数达到目标 */
const waitForEvents = async (count: number): Promise<void> => {
  await vi.waitFor(() => {
    if (emitted.length < count) throw new Error(`等待事件 ${emitted.length}/${count}`);
  });
};

/** 等待无新增事件（确认未触发） */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
};

/** 官方候选构造 */
const candidate = (id: string) => ({
  platform: "netease" as const,
  id,
  name: "",
  avatar: `https://p1.music.126.net/${id}.jpg`,
});

describe("头像解析引擎行为", () => {
  beforeEach(() => {
    const d = new DatabaseSync(":memory:");
    const wrapped = d as unknown as { transaction: (cb: () => void) => () => void };
    wrapped.transaction = (callback) => () => {
      d.exec("BEGIN");
      try {
        const result = callback();
        d.exec("COMMIT");
        return result;
      } catch (error) {
        d.exec("ROLLBACK");
        throw error;
      }
    };
    state.db = d;
    d.exec(`
      CREATE TABLE artist_avatars (
        key TEXT PRIMARY KEY, name TEXT NOT NULL, platform TEXT, platform_id TEXT,
        filename TEXT, source TEXT NOT NULL DEFAULT 'auto', manual_lock INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 1, fetched_at INTEGER, attempted_at INTEGER,
        next_attempt_at INTEGER NOT NULL DEFAULT 0, miss_reason TEXT
      );
    `);
    providerState.impls.clear();
    providerState.active = 0;
    providerState.maxActive = 0;
    providerState.calls = [];
    providerState.hints = [];
    imageState.downloads.clear();
    imageState.stores.clear();
    imageState.committed = [];
    emitted.length = 0;
  });

  afterEach(() => {
    cancelArtistAvatarQueue();
    state.db?.close();
  });

  it("旧批量预取接口统一使用小写键，不创建显示名重复记录", async () => {
    await prefetchArtistAvatars(["Jay Chou", "jay chou"]);
    await settle();
    const rows = state.db!.prepare("SELECT key FROM artist_avatars").all();
    expect(rows).toEqual([{ key: "jay chou" }]);
    expect(getArtistAvatarRow("Jay Chou")).toBeNull();
  });

  it("解析完成发终态事件：ready 且非 pending，URL 指向落盘文件", async () => {
    const search = deferred<unknown>();
    providerState.impls.set("周杰伦", search.promise);
    imageState.downloads.set("https://p1.music.126.net/1.jpg", Buffer.from("img"));
    imageState.stores.set("netease:1", { filename: "netease-1-abc.jpg" });
    queueArtistAvatars([{ name: "周杰伦" }]);
    await settle();
    // 搜索未完成前不发出终态
    expect(emitted).toHaveLength(0);
    search.resolve({ candidates: [candidate("1")], resolved: candidate("1"), ambiguous: false });
    await waitForEvents(1);
    const record = emitted[0];
    expect(record).toMatchObject({
      key: "周杰伦",
      status: "ready",
      provider: "netease",
      providerId: "1",
      locked: false,
      avatar: "artist-avatar://image/netease-1-abc.jpg",
    });
    expect(record.status).not.toBe("pending");
    expect(imageState.committed).toEqual([{ filename: "netease-1-abc.jpg", previous: null }]);
  });

  it("批量合并单条在途解析仍广播终态，后续目标继续完成", async () => {
    const search = deferred<unknown>();
    providerState.impls.set("单条在途", search.promise);
    const direct = resolveArtistAvatar({ name: "单条在途" });
    await settle();
    queueArtistAvatars([{ name: "单条在途" }, { name: "后续" }]);
    search.resolve({ candidates: [], ambiguous: false });
    await direct;
    await waitForEvents(2);
    expect(emitted.map((item) => item.key).sort()).toEqual(["单条在途", "后续"].sort());
    expect(emitted.every((item) => item.status !== "pending")).toBe(true);
    expect(providerState.calls.filter((call) => call === "search:单条在途")).toHaveLength(1);
  });

  it("86 项含退避缓存的逐条提交不会阻塞后续网络解析", async () => {
    const insert = state.db!.prepare(
      "INSERT INTO artist_avatars (key,name,revision,next_attempt_at,miss_reason) VALUES (?,?,3,?,?)",
    );
    const names = Array.from({ length: 86 }, (_, index) => `mixed-${index}`);
    for (const [index, name] of names.entries()) {
      insert.run(name, name, index < 6 ? Date.now() + 60_000 : 0, "network");
    }
    for (const name of names) {
      queueArtistAvatars([{ name }]);
      for (let tick = 0; tick < 12; tick += 1) await Promise.resolve();
    }
    await waitForEvents(86);
    expect(new Set(emitted.map((item) => item.key)).size).toBe(86);
    expect(providerState.calls.length).toBe(80);
  });

  it("缓存命中入队立即发终态（不挂前端进度）", async () => {
    queueArtistAvatars([{ name: "已缓存" }]);
    // 无 provider 编程结果 → 走完管线 miss；此处验证队列路径最终必发事件
    await waitForEvents(1);
    expect(emitted[0]).toMatchObject({ key: "已缓存", status: "missing" });
  });

  it("not-found 记 7d miss，网络故障记 10min 退避", async () => {
    // 真实空结果
    providerState.impls.set("查无此人", { candidates: [], ambiguous: true });
    queueArtistAvatars([{ name: "查无此人" }]);
    await waitForEvents(1);
    expect(emitted[0]).toMatchObject({ key: "查无此人", missReason: "not-found" });
    const notFoundNext = getArtistAvatarRow("查无此人")?.next_attempt_at ?? 0;
    expect(notFoundNext).toBeGreaterThan(Date.now() + 6 * 24 * 60 * 60 * 1000);

    // provider 传输故障
    const fail = deferred<unknown>();
    providerState.impls.set("网络炸了", fail.promise);
    fail.reject(new ArtistAvatarNetworkError("boom"));
    queueArtistAvatars([{ name: "网络炸了" }]);
    await waitForEvents(2);
    const networkRecord = emitted[1];
    expect(networkRecord).toMatchObject({ key: "网络炸了", missReason: "network" });
    const networkNext = getArtistAvatarRow("网络炸了")?.next_attempt_at ?? 0;
    expect(networkNext).toBeLessThan(Date.now() + 15 * 60 * 1000);
  });

  it("取消队列：未开始项立即缓存态终态，在途项照常完成", async () => {
    const slow = deferred<unknown>();
    providerState.impls.set("在途", slow.promise);
    providerState.impls.set("也排队", slow.promise);
    queueArtistAvatars([{ name: "在途" }, { name: "也排队" }, { name: "被取消" }]);
    await settle();
    // 前 2 条占用并发，"被取消" 留在队列
    expect(providerState.calls.filter((c) => c.includes("被取消"))).toHaveLength(0);
    emitted.length = 0;
    cancelArtistAvatarQueue();
    await waitForEvents(1);
    expect(emitted[0]).toMatchObject({ key: "被取消", status: "missing" });
    // 在途项不受取消影响
    slow.resolve({ candidates: [], ambiguous: true });
    await waitForEvents(3);
    expect(emitted.map((r) => r.key)).toContain("在途");
    expect(providerState.calls.filter((c) => c.includes("被取消"))).toHaveLength(0);
  });

  it("全局并发 2：第三条必须等前一条释放才开始", async () => {
    const gates = [deferred<unknown>(), deferred<unknown>(), deferred<unknown>()];
    providerState.impls.set("并发1", gates[0].promise);
    providerState.impls.set("并发2", gates[1].promise);
    providerState.impls.set("并发3", gates[2].promise);
    queueArtistAvatars([{ name: "并发1" }, { name: "并发2" }, { name: "并发3" }]);
    await settle();
    expect(providerState.maxActive).toBeLessThanOrEqual(2);
    expect(providerState.active).toBe(2);
    expect(providerState.calls).toHaveLength(2);
    gates[0].resolve({ candidates: [], ambiguous: true });
    await settle();
    expect(providerState.calls).toHaveLength(3);
    gates[1].resolve({ candidates: [], ambiguous: true });
    gates[2].resolve({ candidates: [], ambiguous: true });
    await waitForEvents(3);
  });

  it("direct resolve 占满并发后队列仍会被唤醒执行", async () => {
    const gates = [deferred<unknown>(), deferred<unknown>(), deferred<unknown>()];
    providerState.impls.set("直连1", gates[0].promise);
    providerState.impls.set("直连2", gates[1].promise);
    providerState.impls.set("队列1", gates[2].promise);
    // 两条 direct 占满并发额度（不入队）
    const direct1 = resolveArtistAvatar({ name: "直连1" });
    const direct2 = resolveArtistAvatar({ name: "直连2" });
    await settle();
    // 队列第三条：并发满时暂存
    queueArtistAvatars([{ name: "队列1" }]);
    await settle();
    expect(providerState.calls.filter((c) => c.includes("队列1"))).toHaveLength(0);
    // direct 结束必须唤醒队列，不得永停
    gates[0].resolve({ candidates: [], ambiguous: true });
    await settle();
    expect(providerState.calls.filter((c) => c.includes("队列1"))).toHaveLength(1);
    gates[1].resolve({ candidates: [], ambiguous: true });
    gates[2].resolve({ candidates: [], ambiguous: true });
    const records = await Promise.all([direct1, direct2]);
    // direct 通道以 await 返回值为准（不发事件），队列项以终态事件为准
    expect(records.every((record) => record && record.status === "missing")).toBe(true);
    await waitForEvents(1);
    expect(emitted[0]).toMatchObject({ key: "队列1", status: "missing" });
  });

  it("队列溢出立即缓存态终态回执，不静默丢项", async () => {
    const slow = deferred<unknown>();
    providerState.impls.set("占位1", slow.promise);
    providerState.impls.set("占位2", slow.promise);
    // 2 条占并发 + 66 条排队（>64 容量）
    const requests: ArtistAvatarQueueRequest[] = [{ name: "占位1" }, { name: "占位2" }];
    for (let i = 0; i < 66; i += 1) requests.push({ name: `溢出${i}` });
    queueArtistAvatars(requests);
    await settle();
    // 溢出的 2 条立即收到终态
    const overflowEvents = emitted.filter((r) => r.key.startsWith("溢出"));
    expect(overflowEvents.length).toBeGreaterThanOrEqual(2);
    expect(overflowEvents.every((r) => r.status === "missing")).toBe(true);
    slow.resolve({ candidates: [], ambiguous: true });
    await settle();
  });

  it("手动选择 Tank吕建忠 保留候选姓名回查，不退回仅按 Tank 搜索", async () => {
    providerState.impls.set("preferred:119", {
      platform: "kuwo",
      id: "119",
      name: "Tank吕建忠",
      avatar: "https://img3.kuwo.cn/star/starheads/500/tank.jpg",
    });
    imageState.downloads.set(
      "https://img3.kuwo.cn/star/starheads/500/tank.jpg",
      Buffer.from("image"),
    );
    imageState.stores.set("kuwo:119", { filename: "kuwo-119-good.jpg" });
    const record = await applyArtistAvatarCandidate("Tank", {
      platform: "kuwo",
      id: "119",
      name: "Tank吕建忠",
    });
    expect(providerState.hints.at(-1)).toEqual({ name: "Tank吕建忠", aliases: ["Tank"] });
    expect(record).toMatchObject({
      provider: "kuwo",
      providerId: "119",
      status: "ready",
      locked: true,
    });
  });

  it("manual race：apply 抢占后，迟到的 auto 结果不得覆盖手动结果", async () => {
    const slowSearch = deferred<unknown>();
    providerState.impls.set("race", slowSearch.promise);
    imageState.downloads.set("https://p1.music.126.net/9.jpg", Buffer.from("manual"));
    imageState.stores.set("netease:9", { filename: "netease-9-manual.jpg" });
    // 启动 auto（revision 已被预占，卡在 provider）
    const autoPromise = resolveArtistAvatar({ name: "race" });
    await settle();
    // 手动应用候选：revision 再次预占，旧 auto 凭据作废
    providerState.impls.set("preferred:9", candidate("9"));
    const manual = await applyArtistAvatarCandidate("race", { platform: "netease", id: "9" });
    expect(manual).toMatchObject({ locked: true, provider: "netease", providerId: "9" });
    // 放行旧 auto：提交被 revision 守卫拒绝，manual 保持
    slowSearch.resolve({ candidates: [], ambiguous: true });
    const autoRecord = await autoPromise;
    expect(autoRecord).toMatchObject({ locked: true, provider: "netease", providerId: "9" });
    expect(getArtistAvatarRow("race")).toMatchObject({
      filename: "netease-9-manual.jpg",
      manual_lock: 1,
      source: "manual-candidate",
    });
    // 手动后 30d 内 auto 不再重校验（serve）
    expect(providerState.calls.filter((c) => c.startsWith("search:race"))).toHaveLength(1);
  });

  it("解锁只解除锁定不发起网络，强制刷新按已核验身份直取", async () => {
    imageState.downloads.set("https://p1.music.126.net/7.jpg", Buffer.from("auto"));
    imageState.stores.set("netease:7", { filename: "netease-7-auto.jpg" });
    providerState.impls.set("lockme", {
      candidates: [candidate("7")],
      resolved: candidate("7"),
      ambiguous: false,
    });
    const resolved = await resolveArtistAvatar({ name: "lockme" });
    expect(resolved).toMatchObject({ status: "ready", locked: false });
    const locked = await setArtistAvatarManualLock("lockme", true);
    expect(locked).toMatchObject({ locked: true });
    const searchesBefore = providerState.calls.filter((c) => c.includes("lockme")).length;
    // 锁定后 resolve 直接 serve，不再触碰 provider
    const again = await resolveArtistAvatar({ name: "lockme" });
    expect(again).toMatchObject({ locked: true, status: "ready" });
    expect(providerState.calls.filter((c) => c.includes("lockme")).length).toBe(searchesBefore);
    // 解锁：不发起网络，记录回 stale 语义，已核验身份保留
    const unlocked = await setArtistAvatarManualLock("lockme", false);
    expect(unlocked).toMatchObject({ locked: false, provider: "netease", providerId: "7" });
    expect(providerState.calls.filter((c) => c.includes("lockme")).length).toBe(searchesBefore);
    expect(getArtistAvatarRow("lockme")?.fetched_at).toBe(0);
    // 强制刷新重新核对作品，不再把旧自动身份当作可信来源
    imageState.downloads.set("https://p1.music.126.net/7.jpg", Buffer.from("auto2"));
    imageState.stores.set("netease:7", { filename: "netease-7-auto2.jpg" });
    providerState.impls.set("preferred:7", candidate("7"));
    const refreshed = await refreshArtistAvatar("lockme");
    expect(refreshed).toMatchObject({ status: "ready", locked: false });
    expect(getArtistAvatarRow("lockme")?.filename).toBe("netease-7-auto2.jpg");
    expect(providerState.calls.some((c) => c.startsWith("preferred:netease:7"))).toBe(false);
    expect(providerState.calls.filter((c) => c.startsWith("search:lockme")).length).toBe(
      searchesBefore + 1,
    );
  });

  it("Tank 刷新不复用旧错误 QQ 身份，并从数据库补齐作品证据", async () => {
    state
      .db!.prepare(
        "INSERT INTO artist_avatars (key,name,platform,platform_id,source,revision) VALUES (?,?,?,?,?,?)",
      )
      .run("tank", "Tank", "qqmusic", "000AHwhu0Vhow6", "auto", 5);
    const tracks = [{ title: "三国恋", album: { name: "Fighting！生存之道" }, duration: 246174 }];
    evidence.tracks.mockReturnValueOnce(tracks as never[]);
    providerState.impls.set("Tank", { candidates: [], ambiguous: true });
    await refreshArtistAvatar("Tank");
    expect(evidence.tracks).toHaveBeenCalledWith("Tank");
    expect(providerState.calls).toContain("search:Tank");
    expect(providerState.calls).not.toContain("preferred:qqmusic:000AHwhu0Vhow6");
  });

  it("known 身份直取失败回落按名搜索", async () => {
    const failedPreferred = deferred<unknown>();
    providerState.impls.set("preferred:42", failedPreferred.promise);
    failedPreferred.reject(new ArtistAvatarNetworkError("artist gone"));
    providerState.impls.set("fallback", { candidates: [], ambiguous: true });
    const record = await resolveArtistAvatar({
      name: "回退",
      preferred: { platform: "netease", id: "42" },
    });
    expect(record).toMatchObject({ key: "回退", missReason: "not-found" });
    expect(providerState.calls).toContain("preferred:netease:42");
    expect(providerState.calls).toContain("search:回退");
  });

  it("下载网络故障记 network 退避而非 7d 无图", async () => {
    providerState.impls.set("下载挂", {
      candidates: [candidate("3")],
      resolved: candidate("3"),
      ambiguous: false,
    });
    imageState.downloads.set("https://p1.music.126.net/3.jpg", new AvatarNetworkError("timeout"));
    const record = await resolveArtistAvatar({ name: "下载挂" });
    expect(record).toMatchObject({ missReason: "network" });
    expect(getArtistAvatarRow("下载挂")?.next_attempt_at).toBeLessThan(Date.now() + 15 * 60 * 1000);
  });
});
