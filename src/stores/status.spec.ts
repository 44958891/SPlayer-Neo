import { createPinia, setActivePinia } from "pinia";
import piniaPersistedstate from "pinia-plugin-persistedstate";
import { createApp, nextTick } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { disposePositionPersistence, flushPersistedPosition, useStatusStore } from "./status";

vi.mock("localforage", () => ({
  default: {
    createInstance: () => ({
      getItem: vi.fn(),
      setItem: vi.fn(() => Promise.resolve()),
    }),
  },
}));

/** 可计数 setItem 的内存 storage，替代 happy-dom 中不可拦截的 localStorage 代理 */
class MemStorage {
  private map = new Map<string, string>();
  /** 置为 true 时下一次 setItem 抛配额错误，模拟写盘失败 */
  public failNextWrite = false;
  public readonly setItemCalls: Array<[string, string]> = [];

  /** @param key - 键 */
  public getItem(key: string): string | null {
    return this.map.has(key) ? (this.map.get(key) as string) : null;
  }
  /**
   * @param key - 键
   * @param value - 值
   */
  public setItem(key: string, value: string): void {
    if (this.failNextWrite) {
      this.failNextWrite = false;
      throw new Error("QuotaExceededError");
    }
    this.setItemCalls.push([key, value]);
    this.map.set(key, String(value));
  }
  /** @param key - 键 */
  public removeItem(key: string): void {
    this.map.delete(key);
  }
  public clear(): void {
    this.map.clear();
    this.setItemCalls.length = 0;
  }
}

/** 读取当前 status 持久化快照，损坏数据返回 null */
const stored = (): Record<string, unknown> | null => {
  try {
    return JSON.parse(mem.getItem("status") ?? "null") as Record<string, unknown>;
  } catch {
    return null;
  }
};

/** 非空断言读取，供字段级断言使用 */
const snapshot = (): Record<string, unknown> => {
  const parsed = stored();
  expect(parsed).not.toBeNull();
  return parsed as Record<string, unknown>;
};

let mem = new MemStorage();

/** 对 status 键的真实写入计数 */
const writes = (): Array<[string, string]> => mem.setItemCalls.filter(([key]) => key === "status");

/** 预置既有持久化数据，模拟旧版本 localStorage */
const seedStatus = (data: Record<string, unknown>): void => {
  mem.setItem("status", JSON.stringify(data));
  mem.setItemCalls.length = 0;
};

describe("status 位置持久化", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    disposePositionPersistence();
    mem = new MemStorage();
    vi.stubGlobal("localStorage", mem as unknown as Storage);
    // pinia v4 的 use() 需要 app.use(pinia) 才会真正安装插件
    const pinia = createPinia().use(piniaPersistedstate);
    const app = createApp({ render: () => null });
    app.use(pinia);
    setActivePinia(pinia);
  });

  afterEach(() => {
    disposePositionPersistence();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("高频位置推送按 5 秒节流合并，不再逐次写盘", async () => {
    const status = useStatusStore();
    await nextTick();

    // 模拟主进程约 5Hz 的位置推送共 12 秒
    for (let i = 1; i <= 60; i++) {
      status.position = i * 200;
      await nextTick();
      vi.advanceTimersByTime(200);
    }

    expect(writes()).toHaveLength(2);
    expect(snapshot().position).toBe(10000);
    // 至多一个待写定时器，释放后无隐藏泄漏
    expect(vi.getTimerCount()).toBe(1);
    disposePositionPersistence();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("恢复既有 localStorage 中的播放位置与曲目索引", async () => {
    seedStatus({ playIndex: 3, repeatMode: "one", volume: 0.5, position: 42000 });
    const status = useStatusStore();
    await nextTick();

    expect(status.position).toBe(42000);
    expect(status.playIndex).toBe(3);
    expect(status.volume).toBe(0.5);
    // 水合触发的整包写不丢失位置字段，快照保持成对
    expect(snapshot()).toMatchObject({ playIndex: 3, position: 42000 });
  });

  it("损坏的持久化数据不抛错且位置归零", () => {
    mem.setItem("status", "not-json{");
    mem.setItemCalls.length = 0;
    const status = useStatusStore();
    expect(status.position).toBe(0);
    expect(stored()).toBeNull();
  });

  it("暂停时立即落盘并清除待写定时器", async () => {
    seedStatus({ playIndex: 2 });
    const status = useStatusStore();
    await nextTick();
    mem.setItemCalls.length = 0;

    status.state = "playing";
    status.position = 8000;
    await nextTick();
    vi.advanceTimersByTime(1000);
    expect(writes()).toHaveLength(0);

    status.state = "paused";
    await nextTick();
    expect(writes()).toHaveLength(1);
    expect(snapshot()).toMatchObject({ playIndex: 2, position: 8000 });
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(6000);
    expect(writes()).toHaveLength(1);
  });

  it("seek 通过 flush 立即落盘", async () => {
    seedStatus({ playIndex: 2 });
    const status = useStatusStore();
    await nextTick();

    status.position = 12345;
    await nextTick();
    expect(writes()).toHaveLength(0);

    expect(flushPersistedPosition()).toBe(true);
    expect(writes()).toHaveLength(1);
    expect(snapshot()).toMatchObject({ playIndex: 2, position: 12345 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("切歌时快照与新 playIndex 配对，不把旧位置写给新曲", async () => {
    seedStatus({ playIndex: 2 });
    const status = useStatusStore();
    await nextTick();
    status.position = 5000;
    await nextTick();
    flushPersistedPosition();
    expect(snapshot()).toMatchObject({ playIndex: 2, position: 5000 });
    mem.setItemCalls.length = 0;

    status.playIndex = 5;
    await nextTick();

    expect(snapshot().playIndex).toBe(5);
    expect(snapshot().position).toBe(0);
    expect(writes()).toHaveLength(2);

    // 模拟载入新曲后的位置归零推送，节流不得再写回旧位置
    status.position = 0;
    await nextTick();
    vi.advanceTimersByTime(6000);
    expect(writes()).toHaveLength(2);
    expect(snapshot()).toMatchObject({ playIndex: 5, position: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("切歌与位置更新的交错窗口内 flush 拒绝写入，避免旧位置配新索引", async () => {
    seedStatus({ playIndex: 2 });
    const status = useStatusStore();
    await nextTick();
    status.position = 3000;
    await nextTick();
    flushPersistedPosition();
    expect(snapshot()).toMatchObject({ playIndex: 2, position: 3000 });
    mem.setItemCalls.length = 0;

    // 位置先变、索引后变，同一同步块内直接 flush 必须拒绝
    status.position = 2500;
    status.playIndex = 6;
    expect(flushPersistedPosition()).toBe(false);
    expect(writes()).toHaveLength(0);

    // 切歌订阅回调写入新曲起点，快照保持成对
    await nextTick();
    expect(snapshot()).toMatchObject({ playIndex: 6, position: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("写盘失败不更新去重记忆，恢复后重试成功", async () => {
    seedStatus({ playIndex: 2 });
    const status = useStatusStore();
    await nextTick();
    mem.setItemCalls.length = 0;

    status.position = 8000;
    await nextTick();
    mem.failNextWrite = true;
    expect(flushPersistedPosition()).toBe(false);
    expect(mem.getItem("status")).toBe(JSON.stringify({ playIndex: 2 }));

    // 失败后记忆未更新，重试立即成功
    expect(flushPersistedPosition()).toBe(true);
    expect(writes()).toHaveLength(1);
    expect(snapshot()).toMatchObject({ playIndex: 2, position: 8000 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("其他 picked 字段变更照常整包持久化且不丢位置", async () => {
    const status = useStatusStore();
    await nextTick();
    status.position = 7000;
    await nextTick();
    flushPersistedPosition();
    expect(writes()).toHaveLength(1);

    status.volume = 0.5;
    await nextTick();
    expect(writes()).toHaveLength(2);
    expect(snapshot().volume).toBe(0.5);
    expect(snapshot().position).toBe(7000);
    mem.setItemCalls.length = 0;

    for (let i = 1; i <= 60; i++) {
      status.position = 7000 + i * 200;
      await nextTick();
      vi.advanceTimersByTime(200);
    }
    // 12 秒内仅 2 次节流写，音量字段保持不变
    expect(writes()).toHaveLength(2);
    expect(snapshot().volume).toBe(0.5);
    // 节流窗口到期时以最新位置（同曲索引配对）落盘
    expect(snapshot().position).toBe(17000);
  });

  it("页面卸载时 flush 落盘", async () => {
    seedStatus({ playIndex: 1 });
    const status = useStatusStore();
    await nextTick();

    status.position = 9999;
    await nextTick();
    window.dispatchEvent(new Event("pagehide"));

    expect(writes()).toHaveLength(1);
    expect(snapshot().position).toBe(9999);
    expect(vi.getTimerCount()).toBe(0);
  });
});
