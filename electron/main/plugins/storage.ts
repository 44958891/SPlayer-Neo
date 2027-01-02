/**
 * 每插件隔离的 KV 存储
 *
 * 落盘：`{userData}/app-data/plugins/data/{pluginId}.json`
 * 读取直读内存缓存即时生效；写入按插件去抖合并（150ms）后串行原子写，防撕裂。
 * set/remove 返回的 Promise 在对应数据真正落盘（或失败）后 settle，失败原样向上
 * 传播（host 调用回传插件），不做即发即忘。插件被 drop 时取消待写并等在途写结束
 * 再删文件，旧写入不会复活已删除的数据。
 */

import fs from "node:fs";
import path from "node:path";
import { writeFile as atomicWrite } from "atomically";
import { pluginsDir } from "@main/utils/paths";
import { coreLog } from "@main/utils/logger";

/** 所有插件数据的根目录 */
export const getPluginsDataDir = (): string => path.join(pluginsDir, "data");

/** 同一插件相邻变更的合并窗口：窗口内多次 set/remove 只产生一次落盘 */
const FLUSH_DEBOUNCE_MS = 150;

/** 单插件序列化后的大小上限：超限拒绝落盘并报错，不静默截断 */
const MAX_PLUGIN_DATA_BYTES = 8 * 1024 * 1024;

interface FlushBatch {
  promise: Promise<void>;
  resolve: () => void;
  reject: (err: Error) => void;
}

interface PluginStorageState {
  /** 内存缓存：读取即时生效，set/remove 以不可变替换更新 */
  cache: Record<string, unknown>;
  /** 防抖定时器；null 表示没有待触发的合并落盘 */
  timer: NodeJS.Timeout | null;
  /** 本插件的串行写链：保证同一文件的写顺序，drop/退出排水等它即可等待在途写 */
  chain: Promise<void>;
  /** 当前合并窗口的共享落盘结果：窗口内所有变更复用同一 Promise，突发写入内存有界 */
  batch: FlushBatch | null;
  /** 最近一次落盘的结果：成功清空，失败保留，供退出排水如实上报 */
  lastFlushError: Error | null;
  /** 已彻底删除；置位后拒绝新的落盘，防止旧写入复活已删文件 */
  dropped: boolean;
}

const states = new Map<string, PluginStorageState>();

const fileOf = (pluginId: string): string => path.join(getPluginsDataDir(), `${pluginId}.json`);

const ensureDir = (): void => {
  const dir = getPluginsDataDir();
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
};

/**
 * 从磁盘读入某插件的缓存；文件缺失或损坏时以空对象起步
 * @param pluginId - 插件 ID
 * @returns 解析出的 KV 数据
 */
const loadFromDisk = (pluginId: string): Record<string, unknown> => {
  try {
    const raw = fs.readFileSync(fileOf(pluginId), "utf-8");
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
};

/**
 * 取某插件的状态，不存在则从磁盘初始化
 * @param pluginId - 插件 ID
 * @returns 插件存储状态
 */
const stateOf = (pluginId: string): PluginStorageState => {
  const existing = states.get(pluginId);
  if (existing) return existing;
  const fresh: PluginStorageState = {
    cache: loadFromDisk(pluginId),
    timer: null,
    chain: Promise.resolve(),
    batch: null,
    lastFlushError: null,
    dropped: false,
  };
  states.set(pluginId, fresh);
  return fresh;
};

/**
 * 立即把当前缓存合并落盘一次（结束当前合并窗口）。
 * 消费共享结果到写入入队是同步段，drop/退出排水不会插入其中。
 * @param st - 插件存储状态
 * @param pluginId - 插件 ID
 */
const flushNow = (st: PluginStorageState, pluginId: string): void => {
  const batch = st.batch;
  st.batch = null;
  if (!batch) return;
  let payload: string;
  try {
    payload = JSON.stringify(st.cache, null, 2);
  } catch (err) {
    // 循环引用 / BigInt 等不可序列化值：拒绝本批等待者，不产生写入也不破坏写链
    coreLog.warn(`[plugin:${pluginId}] 存储序列化失败`, err);
    batch.reject(err instanceof Error ? err : new Error(String(err)));
    return;
  }
  const write = st.chain.then(async () => {
    if (Buffer.byteLength(payload) > MAX_PLUGIN_DATA_BYTES) {
      throw new Error(
        `plugin "${pluginId}" storage size ${Buffer.byteLength(payload)} exceeds limit ${MAX_PLUGIN_DATA_BYTES}`,
      );
    }
    ensureDir();
    await atomicWrite(fileOf(pluginId), payload);
  });
  // 链只表达顺序：吞掉失败让后续写入继续，真实结果通过共享 Promise 回传；
  // 结果同时记入 lastFlushError 供退出排水如实上报，不伪装成功
  st.chain = write.then(
    () => {
      st.lastFlushError = null;
    },
    (err: Error) => {
      coreLog.warn(`[plugin:${pluginId}] 存储落盘失败`, err);
      st.lastFlushError = err;
      return undefined;
    },
  );
  void write.then(batch.resolve, batch.reject);
};

/**
 * 为一次变更安排合并落盘
 * @param st - 插件存储状态
 * @param pluginId - 插件 ID
 * @returns 数据落盘后 resolve；写失败、超限或插件已删除时 reject
 */
const scheduleFlush = (st: PluginStorageState, pluginId: string): Promise<void> => {
  if (st.dropped) {
    return Promise.reject(new Error(`plugin "${pluginId}" storage has been dropped`));
  }
  if (!st.batch) {
    let resolve: () => void = () => {};
    let reject: (err: Error) => void = () => {};
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // 标记已处理防进程级告警；真实调用方仍会原样收到 rejection，不算静默吞错
    void promise.catch(() => {});
    st.batch = { promise, resolve, reject };
  }
  if (!st.timer) {
    st.timer = setTimeout(() => {
      st.timer = null;
      flushNow(st, pluginId);
    }, FLUSH_DEBOUNCE_MS);
  }
  return st.batch.promise;
};

/**
 * 读取一个键，直读内存缓存即时返回最新值
 * @param pluginId - 插件 ID
 * @param key - 键名
 * @returns 键值，不存在时为 null
 */
export const pluginStorageGet = (pluginId: string, key: string): unknown => {
  return stateOf(pluginId).cache[key] ?? null;
};

/**
 * 写入一个键：缓存即时生效，数据在合并窗口后异步落盘
 * @param pluginId - 插件 ID
 * @param key - 键名
 * @param value - 可 JSON 序列化的值
 * @returns 数据落盘后 resolve；写失败或超限 reject
 */
export const pluginStorageSet = (pluginId: string, key: string, value: unknown): Promise<void> => {
  const st = stateOf(pluginId);
  st.cache = { ...st.cache, [key]: value };
  return scheduleFlush(st, pluginId);
};

/**
 * 删除一个键：缓存即时生效，数据在合并窗口后异步落盘
 * @param pluginId - 插件 ID
 * @param key - 键名
 * @returns 数据落盘后 resolve；键不存在时立即 resolve
 */
export const pluginStorageRemove = (pluginId: string, key: string): Promise<void> => {
  const st = stateOf(pluginId);
  if (!(key in st.cache)) return Promise.resolve();
  const next = { ...st.cache };
  delete next[key];
  st.cache = next;
  return scheduleFlush(st, pluginId);
};

/**
 * 列出某插件的全部键名
 * @param pluginId - 插件 ID
 * @returns 键名数组
 */
export const pluginStorageKeys = (pluginId: string): string[] => {
  return Object.keys(stateOf(pluginId).cache);
};

/**
 * 彻底删除某插件的数据文件与缓存：取消尚未触发的待写并拒绝其共享结果，
 * 等在途写结束后再删文件，保证旧写入不会复活已删除的数据
 * @param pluginId - 插件 ID
 */
export const pluginStorageDrop = async (pluginId: string): Promise<void> => {
  const st = states.get(pluginId);
  if (st) {
    st.dropped = true;
    st.cache = {};
    if (st.timer) {
      clearTimeout(st.timer);
      st.timer = null;
    }
    st.batch?.reject(new Error(`plugin "${pluginId}" storage dropped before flush`));
    st.batch = null;
    // 等在途写结束再删文件，避免写晚于 unlink 造成数据复活
    await st.chain;
  }
  try {
    fs.unlinkSync(fileOf(pluginId));
  } catch {
    /* ignore */
  }
  states.delete(pluginId);
};

/**
 * 等待单插件全部在途与待触发的写入结束（不改动 dropped 状态）
 * @param pluginId - 插件 ID
 * @param st - 插件存储状态
 * @returns 写链完成后 resolve；最近一次落盘失败时如实 reject
 */
const drainState = async (pluginId: string, st: PluginStorageState): Promise<void> => {
  if (st.timer) {
    clearTimeout(st.timer);
    st.timer = null;
  }
  flushNow(st, pluginId);
  await st.chain;
  if (st.lastFlushError) throw st.lastFlushError;
};

/**
 * 立即落盘所有插件的待写数据（应用退出时调用），全部写链结束后返回；
 * 有插件落盘失败时在全部插件处理完后如实抛错（等 待 者已各自收到 rejection）
 */
export const flushAllPluginStorage = async (): Promise<void> => {
  const all = [...states.entries()];
  const results = await Promise.allSettled(all.map(([pluginId, st]) => drainState(pluginId, st)));
  const failures = results.filter((r) => r.status === "rejected");
  if (failures.length) {
    const first = (failures[0] as PromiseRejectedResult).reason as Error;
    throw new Error(`插件存储退出落盘失败（${failures.length} 个插件）：${first.message}`);
  }
};
