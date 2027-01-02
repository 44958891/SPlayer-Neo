import localforage from "localforage";
import type { PlaybackQueueItem, Track } from "@shared/types/player";
import { commitQueueWrites, QUEUE_DB_NAME, QUEUE_STORE_NAME } from "./queueIdbCommit";

/** 队列持久化实例 */
const db = localforage.createInstance({ name: QUEUE_DB_NAME, storeName: QUEUE_STORE_NAME });

/** 顺序清单键，队列恢复的唯一提交点 */
const MANIFEST_KEY = "queue:manifest";
/** 旧版整段数组的迁移源键 */
const LEGACY_KEY = "playList";
/** 队列项 chunk 键前缀 */
const CHUNK_PREFIX = "queue:chunk:";
const MANIFEST_VERSION = 2;
/** 单次存储操作的最大尝试次数 */
const MAX_ATTEMPTS = 3;
/** 恢复时批量读取 chunk 的切片大小 */
const LOAD_BATCH = 256;
/** 回退逐键写入时的并发批量大小 */
const WRITE_BATCH = 64;

/** 顺序清单：order 为 chunk 序号数组，seq 为历史已分配的最大序号 */
interface QueueManifest {
  v: number;
  seq: number;
  order: number[];
}

/** 已提交镜像，与最近一次成功写入的清单保持一致 */
interface PersistMirror {
  order: number[];
  keys: Set<number>;
}

type PersistedQueueItem = Track | PlaybackQueueItem;

/** 兼容旧版本直接持久化的 Track 队列 */
const restoreQueueItem = (value: PersistedQueueItem): PlaybackQueueItem => {
  if (typeof value.track === "object" && value.track !== null) return value as PlaybackQueueItem;
  return { track: value as Track };
};

const chunkKey = (seq: number): string => `${CHUNK_PREFIX}${seq}`;

/** 清单结构校验，不识别的形状按损坏处理并回退旧版数据 */
const isManifest = (value: unknown): value is QueueManifest => {
  if (typeof value !== "object" || value === null) return false;
  const manifest = value as QueueManifest;
  return (
    manifest.v === MANIFEST_VERSION &&
    typeof manifest.seq === "number" &&
    Number.isSafeInteger(manifest.seq) &&
    Array.isArray(manifest.order) &&
    manifest.order.every((seq) => Number.isSafeInteger(seq) && seq > 0)
  );
};

/** 队列项结构校验 */
const isQueueItem = (value: unknown): value is PlaybackQueueItem => {
  if (typeof value !== "object" || value === null) return false;
  const item = value as PlaybackQueueItem;
  return typeof item.track === "object" && item.track !== null;
};

let mirror: PersistMirror | null = null;
/** chunk 序号分配器，首次写入前对齐到已提交清单，避免覆写被引用的 chunk */
let chunkSeq = 0;
let seqProbed = false;
/** 新格式已落盘但旧版键尚未删除时置位，由后续写入任务重试清理 */
let legacyPending = false;
/** 回退模式下回收失败待重试的 chunk 序号 */
const pendingGc = new Set<number>();
/** 写入器串行链，任务逐个执行且永不 reject */
let chain: Promise<void> = Promise.resolve();
/** 写入进行期间到达的最新状态引用，由当前任务收尾时合并落盘，始终以最新为准 */
let pendingEntries: readonly PlaybackQueueItem[] | null = null;
let taskQueued = false;
/** 最近一次持久化错误，成功提交后清除 */
let lastError: unknown = null;

/** 队列项身份索引：track 原始引用 → (context 原始引用 → chunk 序号)，内容不变则复用序号 */
let identityKeys = new WeakMap<object, Map<object | null, number>>();

/**
 * 登记队列项身份与 chunk 序号的绑定
 * track/context 在队列中按不可变约定使用，引用变更即内容变更（updateQueueTracks /
 * updateQueueItem 是显式失效入口）；恢复时用本函数把清单序号与克隆出的对象重新绑定，
 * 重载后的首次写入才能继续命中增量路径
 * @param item - 队列项
 * @param seq - 该内容对应的 chunk 序号
 */
const registerIdentity = (item: PlaybackQueueItem, seq: number): void => {
  const rawTrack = toRaw(item.track) as object;
  const rawContext = item.context ? (toRaw(item.context) as object) : null;
  let byContext = identityKeys.get(rawTrack);
  if (!byContext) {
    byContext = new Map();
    identityKeys.set(rawTrack, byContext);
  }
  byContext.set(rawContext, seq);
};

/**
 * 为队列项分配或复用 chunk 序号，内容变化产生新对象并自动分配新序号，绝不原地改写
 * @param item - 队列项
 * @returns 该队列项内容对应的 chunk 序号
 */
const entrySeq = (item: PlaybackQueueItem): number => {
  const rawTrack = toRaw(item.track) as object;
  const rawContext = item.context ? (toRaw(item.context) as object) : null;
  const existing = identityKeys.get(rawTrack)?.get(rawContext);
  if (existing !== undefined) return existing;
  const seq = ++chunkSeq;
  registerIdentity(item, seq);
  return seq;
};

/** 生成可结构化克隆的持久化视图，剥离 Vue 代理避免 IDB DataCloneError */
const persistView = (item: PlaybackQueueItem): PlaybackQueueItem => ({
  track: toRaw(item.track),
  ...(item.context ? { context: toRaw(item.context) } : {}),
});

/**
 * 带上限重试执行一次存储操作，超过上限抛出错误由调用方记录，不无限重试
 * @param what - 操作描述，用于错误定位
 * @param op - 存储操作
 * @returns 操作结果
 */
const withRetry = async <T>(what: string, op: () => Promise<T>): Promise<T> => {
  let error: unknown = null;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    try {
      return await op();
    } catch (e) {
      error = e;
    }
  }
  throw new Error(`[queue] ${what} 连续 ${MAX_ATTEMPTS} 次失败`, { cause: error });
};

/** 首次写入前探测已提交清单：对齐 chunk 序号并接入镜像，保证增量写入不破坏既有数据 */
const probeSeq = async (): Promise<boolean> => {
  if (seqProbed) return true;
  let raw: unknown;
  try {
    raw = await withRetry("读取清单", () => db.getItem<unknown>(MANIFEST_KEY));
  } catch (e) {
    lastError = e;
    console.error("[queue] 持久化前读取清单失败，本次跳过落盘:", e);
    return false;
  }
  seqProbed = true;
  if (isManifest(raw)) {
    chunkSeq = Math.max(chunkSeq, raw.seq);
    if (!mirror) mirror = { order: raw.order, keys: new Set(raw.order) };
  }
  return true;
};

/**
 * 批量并发写入 chunk，切片上限 64 控制单轮压力，任一片终失败即抛错终止任务（清单不提交）
 * @param toWrite - 待写入的 chunk 集合
 */
const writeChunks = async (toWrite: Map<number, PlaybackQueueItem>): Promise<void> => {
  const batch = [...toWrite.entries()];
  for (let start = 0; start < batch.length; start += WRITE_BATCH) {
    await Promise.all(
      batch
        .slice(start, start + WRITE_BATCH)
        .map(([seq, item]) =>
          withRetry(`写入队列项 ${seq}`, () => db.setItem(chunkKey(seq), persistView(item))),
        ),
    );
  }
};

/** 回退模式下回收不再被清单引用的 chunk；失败的序号保留到后续写入任务重试 */
const gcRemoved = async (): Promise<void> => {
  if (pendingGc.size === 0) return;
  const failed: number[] = [];
  for (const seq of pendingGc) {
    try {
      await db.removeItem(chunkKey(seq));
    } catch {
      failed.push(seq);
    }
  }
  pendingGc.clear();
  if (failed.length > 0) {
    failed.forEach((seq) => pendingGc.add(seq));
    console.warn(`[queue] ${failed.length} 个队列 chunk 回收失败，将在下次写入时重试`);
  }
};

/** 清理旧版队列键，失败时保留 legacyPending 由后续写入任务重试 */
const removeLegacy = async (): Promise<void> => {
  try {
    await withRetry("清理旧版队列键", () => db.removeItem(LEGACY_KEY));
    legacyPending = false;
  } catch (e) {
    console.error("[queue] 旧版队列键清理失败，将在下次写入时重试:", e);
    lastError = e;
  }
};

/** 单次落盘任务：首选单事务原子提交 chunk、清单、回收与旧键清理；不可用时回退逐键写入 */
const persistTask = async (entries: readonly PlaybackQueueItem[]): Promise<void> => {
  if (!(await probeSeq())) return;
  const order: number[] = [];
  const toWrite = new Map<number, PlaybackQueueItem>();
  for (const item of entries) {
    const seq = entrySeq(item);
    order.push(seq);
    if (!mirror?.keys.has(seq)) toWrite.set(seq, item);
  }
  const keys = new Set(order);
  const sameOrder =
    mirror !== null &&
    mirror.order.length === order.length &&
    mirror.order.every((seq, index) => seq === order[index]);
  const changed = !sameOrder || toWrite.size > 0;
  const staleSeqs: number[] = [];
  if (mirror) for (const seq of mirror.keys) if (!keys.has(seq)) staleSeqs.push(seq);
  // 内容与已提交清单一致且无待清理项时免写，避免无意义落盘
  if (!changed && staleSeqs.length === 0 && !legacyPending) return;
  const manifest: QueueManifest = { v: MANIFEST_VERSION, seq: chunkSeq, order };
  const puts = [
    ...[...toWrite.entries()].map(([seq, item]) => ({
      key: chunkKey(seq),
      value: persistView(item),
    })),
    ...(changed ? [{ key: MANIFEST_KEY, value: manifest }] : []),
  ];
  const deletes = [...staleSeqs.map(chunkKey), ...(legacyPending ? [LEGACY_KEY] : [])];
  if (await commitQueueWrites({ puts, deletes })) {
    if (changed) mirror = { order, keys };
    legacyPending = false;
    lastError = null;
    return;
  }
  // 回退逐键写入：先数据后清单，清单最后提交即提交点；中断残留的 chunk 由恢复时清扫
  await writeChunks(toWrite);
  if (changed) {
    await withRetry("写入清单", () => db.setItem(MANIFEST_KEY, manifest));
    mirror = { order, keys };
    staleSeqs.forEach((seq) => pendingGc.add(seq));
    lastError = null;
    await gcRemoved();
  }
  if (legacyPending) await removeLegacy();
};

/** 写入器主循环，合并进行期间到达的全部状态变更，错误记录后继续服务后续写入 */
const drain = async (): Promise<void> => {
  while (pendingEntries) {
    const snapshot = pendingEntries;
    pendingEntries = null;
    try {
      await persistTask(snapshot);
    } catch (e) {
      lastError = e;
      console.error("[queue] 队列持久化失败，将在下次修改时重试:", e);
    }
  }
};

const scheduleDrain = (): void => {
  if (taskQueued) return;
  taskQueued = true;
  chain = chain
    .then(drain)
    .catch((e) => {
      // drain 内部已逐任务捕获，此兜底仅保证串行链不被单次异常打断
      lastError = e;
      console.error("[queue] 队列持久化链路异常中断:", e);
    })
    .finally(() => {
      taskQueued = false;
      // drain 收尾与 finally 之间的空档可能有新写入到达，避免丢写
      if (pendingEntries) scheduleDrain();
    });
};

/**
 * 提交一次队列状态持久化，同步接口立即返回，写入按串行链后台落盘
 * 并发调用合并为最新状态一次写入；失败记录到 lastError 并输出日志，不静默丢弃
 * @param entries - 当前队列项列表
 */
export const saveQueueSnapshot = (entries: readonly PlaybackQueueItem[]): void => {
  pendingEntries = entries;
  scheduleDrain();
};

/**
 * 按清单批量加载 chunk 并重新绑定身份，任一缺失或损坏即抛错，交由上层回退旧版数据
 * @param manifest - 已校验的顺序清单
 * @returns 按清单顺序还原的队列项
 */
const loadByManifest = async (manifest: QueueManifest): Promise<PlaybackQueueItem[]> => {
  const unique = [...new Set(manifest.order)];
  const chunks = new Map<number, PlaybackQueueItem>();
  for (let start = 0; start < unique.length; start += LOAD_BATCH) {
    const batch = unique.slice(start, start + LOAD_BATCH);
    const loaded = await Promise.all(
      batch.map(async (seq) => {
        const value = await withRetry(`读取队列项 ${seq}`, () =>
          db.getItem<PlaybackQueueItem>(chunkKey(seq)),
        );
        if (!isQueueItem(value)) throw new Error(`[queue] 队列项 ${seq} 缺失或损坏`);
        return [seq, value] as const;
      }),
    );
    loaded.forEach(([seq, value]) => {
      chunks.set(seq, value);
      registerIdentity(value, seq);
    });
  }
  return manifest.order.map((seq) => chunks.get(seq) as PlaybackQueueItem);
};

/**
 * 恢复后清扫清单未引用且高于已提交序号的孤儿 chunk（写入中断残留），失败仅记录不阻塞
 * @param manifest - 已提交的顺序清单
 */
const sweepOrphans = async (manifest: QueueManifest): Promise<void> => {
  try {
    const allKeys = await withRetry("列举队列键", () => db.keys());
    const referenced = new Set(manifest.order.map(chunkKey));
    const orphans = allKeys.filter((key) => {
      if (!key.startsWith(CHUNK_PREFIX) || referenced.has(key)) return false;
      const seq = Number(key.slice(CHUNK_PREFIX.length));
      return Number.isSafeInteger(seq) && seq > manifest.seq;
    });
    for (const key of orphans) {
      try {
        await db.removeItem(key);
      } catch {
        console.warn(`[queue] 孤儿 chunk ${key} 清理失败，将在下次恢复时重试`);
      }
    }
  } catch (e) {
    console.warn("[queue] 孤儿 chunk 清扫失败，跳过:", e);
  }
};

/** 从旧版整段数组恢复并迁移；迁移失败时保留旧键，仍返回内存中的恢复结果 */
const restoreLegacy = async (): Promise<PlaybackQueueItem[] | null> => {
  let raw: PersistedQueueItem[] | null;
  try {
    raw = await withRetry("读取旧版队列", () => db.getItem<PersistedQueueItem[]>(LEGACY_KEY));
  } catch (e) {
    lastError = e;
    console.error("[queue] 恢复持久化数据失败:", e);
    return null;
  }
  if (!Array.isArray(raw)) return null;
  if (raw.length === 0) {
    try {
      await withRetry("清理空的旧版队列键", () => db.removeItem(LEGACY_KEY));
    } catch (e) {
      console.warn("[queue] 空旧版队列键清理失败，下次恢复时重试:", e);
    }
    return null;
  }
  const entries = raw.map(restoreQueueItem);
  // 迁移：置位后 persistTask 把旧键清理并入本次提交，事务模式下与新格式原子生效；
  // 回退模式下清单提交成功后才清理，清单写失败时旧键保留待重试
  legacyPending = true;
  try {
    await persistTask(entries);
  } catch (e) {
    lastError = e;
    console.error("[queue] 队列迁移落盘失败，保留旧版数据待下次重试:", e);
    return entries;
  }
  return entries;
};

/**
 * 从存储恢复队列：优先读清单与 chunk，缺失或损坏时回退旧版整段数组并迁移
 * @returns 恢复的队列项；无数据返回 null，失败记录到 lastError 并输出日志
 */
export const restoreQueueSnapshot = async (): Promise<PlaybackQueueItem[] | null> => {
  let raw: unknown;
  try {
    raw = await withRetry("读取清单", () => db.getItem<unknown>(MANIFEST_KEY));
  } catch (e) {
    lastError = e;
    console.error("[queue] 清单读取失败，回退旧版队列:", e);
    return restoreLegacy();
  }
  if (raw === null) return restoreLegacy();
  if (!isManifest(raw)) {
    lastError = new Error("[queue] 清单格式无法识别");
    console.error("[queue] 清单格式无法识别，回退旧版队列");
    return restoreLegacy();
  }
  try {
    const entries = await loadByManifest(raw);
    seqProbed = true;
    chunkSeq = Math.max(chunkSeq, raw.seq);
    mirror = { order: raw.order, keys: new Set(raw.order) };
    await sweepOrphans(raw);
    // 新格式已确认持久化，旧键若仍在仅为迁移残留，可安全清理
    const legacy = await withRetry("检查旧版队列键", () => db.getItem<unknown>(LEGACY_KEY));
    if (legacy !== null) {
      legacyPending = true;
      await removeLegacy();
    }
    return entries;
  } catch (e) {
    lastError = e;
    console.error("[queue] 新格式队列恢复失败，回退旧版队列:", e);
    return restoreLegacy();
  }
};

/**
 * 等待全部挂起的写入完成，供测试与关闭前刷盘使用
 * @returns 写入器空闲后 resolve 的 Promise
 */
export const flushQueuePersistence = (): Promise<void> => chain;

/** 最近一次持久化错误，成功提交后清除；测试与诊断用 */
export const getQueuePersistError = (): unknown => lastError;

/** 测试专用：重置写入器状态与身份索引，隔离用例间的模块级状态 */
export const resetQueuePersistenceForTests = (): void => {
  mirror = null;
  chunkSeq = 0;
  seqProbed = false;
  legacyPending = false;
  pendingGc.clear();
  pendingEntries = null;
  taskQueued = false;
  lastError = null;
  chain = Promise.resolve();
  identityKeys = new WeakMap();
};
