/** 队列存储的 IndexedDB 名，与 localforage 实例保持一致 */
export const QUEUE_DB_NAME = "splayer";
/** 队列存储的对象仓库名，与 localforage 实例保持一致 */
export const QUEUE_STORE_NAME = "queue";

/** 单事务提交的写入集合：puts 与 deletes 原子生效 */
export interface QueueWriteOps {
  puts: { key: string; value: unknown }[];
  deletes: string[];
}

/**
 * 用一个 IndexedDB 事务原子提交全部写入，任一请求失败则整体回滚
 * localforage 不暴露事务接口，故直接操作同一数据库；仅在 IndexedDB 可用时有效
 * @param factory - IDBFactory，测试可注入
 * @param dbName - 数据库名
 * @param storeName - 对象仓库名
 * @param ops - 本次提交的 put 与 delete 集合
 * @returns 事务提交成功返回 true；不可用或失败返回 false，由调用方回退逐键写入
 */
export const commitAtomically = async (
  factory: IDBFactory,
  dbName: string,
  storeName: string,
  ops: QueueWriteOps,
): Promise<boolean> => {
  let db: IDBDatabase;
  try {
    db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open(dbName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("IndexedDB 打开失败"));
      // 新库首次创建时补建与 localforage 相同结构的仓库（无 keyPath 的行外键）
      // 否则本模块先建库时 localforage 以同版本打开将永远拿不到仓库
      request.onupgradeneeded = () => {
        const upgrading = request.result;
        if (!upgrading.objectStoreNames.contains(storeName)) {
          upgrading.createObjectStore(storeName);
        }
      };
    });
  } catch {
    return false;
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      try {
        const store = tx.objectStore(storeName);
        ops.puts.forEach(({ key, value }) => store.put(value, key));
        ops.deletes.forEach((key) => store.delete(key));
      } catch (e) {
        // 同步异常（如 DataCloneError）时显式中止，防止已排队的请求先行提交造成部分落盘
        try {
          tx.abort();
        } catch {
          // 事务已中止时再次中止会抛出，忽略
        }
        reject(e as Error);
        return;
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error("IndexedDB 事务失败"));
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB 事务中止"));
    });
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
};

/**
 * 以单事务提交一次队列增量写入
 * @param ops - 写入集合
 * @returns 提交成功返回 true；环境无 IndexedDB 或提交失败返回 false
 */
export const commitQueueWrites = async (ops: QueueWriteOps): Promise<boolean> => {
  const factory = globalThis.indexedDB;
  if (!factory) return false;
  return commitAtomically(factory, QUEUE_DB_NAME, QUEUE_STORE_NAME, ops);
};
