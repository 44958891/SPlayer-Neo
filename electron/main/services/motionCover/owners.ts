/**
 * 动态封面请求的共享所有权登记
 *
 * 同一曲目键的任务可被多个使用方共享；全部使用方退出后才真正中止，
 * 单个使用方切歌 cancel 不会取消其他使用者仍在等待的共享请求
 */

interface OwnerEntry {
  /** 当前等待该任务的使用方键集合 */
  owners: Set<string>;
  /** 所有者清空时触发的中止回调 */
  abort: () => void;
}

/** 排队等待凭证 */
export interface QueueWaiter {
  /** 排队被取消时 reject 的信号 */
  done: Promise<never>;
  /** 手动释放排队（获得槽位后调用） */
  release: () => void;
}

/** 所有权登记表接口 */
export interface OwnerRegistry {
  /**
   * 注册任务的中止回调
   * @param key - 任务键
   * @param abort - 中止回调
   */
  register: (key: string, abort: () => void) => void;
  /**
   * 注销任务（任务自然结束时调用，不再触发中止）
   * @param key - 任务键
   */
  unregister: (key: string) => void;
  /**
   * 增加使用方
   * @param key - 任务键
   * @param owner - 使用方键
   */
  addOwner: (key: string, owner: string) => void;
  /**
   * 移除使用方，清空后触发中止
   * @param key - 任务键
   * @param owner - 使用方键
   */
  removeOwner: (key: string, owner: string) => void;
  /**
   * 登记一个排队等待，取消该使用方时排队被中止
   * @param owner - 使用方键
   * @returns 排队凭证
   */
  acquireWait: (owner: string) => QueueWaiter;
  /**
   * 释放排队凭证（正常获得槽位后调用）
   * @param waiter - 排队凭证
   */
  releaseWait: (waiter: QueueWaiter) => void;
  /**
   * 取消一个使用方参与的全部任务
   * @param owner - 使用方键
   * @returns 被中止的任务数
   */
  cancelOwner: (owner: string) => number;
  /**
   * 取消使用方键以指定前缀开头的全部任务（渲染窗口销毁时调用）
   * @param prefix - 使用方键前缀
   * @returns 被中止的任务数
   */
  cancelPrefix: (prefix: string) => number;
}

/**
 * 创建所有权登记表
 * @returns 登记表实例
 */
export const createOwnerRegistry = (): OwnerRegistry => {
  const entries = new Map<string, OwnerEntry>();
  const waiters = new Map<number, { owner: string; cancel: () => void }>();
  let waiterSeq = 0;

  /** 任务结束时清理条目，不触发中止 */
  const drop = (key: string, entry: OwnerEntry): void => {
    if (entries.get(key) === entry) entries.delete(key);
  };

  /** 移除单个使用方，清空则中止 */
  const removeOne = (key: string, entry: OwnerEntry, owner: string): boolean => {
    entry.owners.delete(owner);
    if (entry.owners.size > 0) return false;
    drop(key, entry);
    entry.abort();
    return true;
  };

  /** 中止指定使用方的全部排队等待 */
  const cancelWaiters = (predicate: (owner: string) => boolean): void => {
    for (const [token, waiter] of waiters) {
      if (predicate(waiter.owner)) {
        waiters.delete(token);
        waiter.cancel();
      }
    }
  };

  return {
    register(key, abort) {
      entries.set(key, { owners: new Set(), abort });
    },
    unregister(key) {
      entries.delete(key);
    },
    addOwner(key, owner) {
      entries.get(key)?.owners.add(owner);
    },
    removeOwner(key, owner) {
      const entry = entries.get(key);
      if (entry && entry.owners.has(owner)) removeOne(key, entry, owner);
    },
    acquireWait(owner) {
      const token = ++waiterSeq;
      let cancel!: () => void;
      // done 仅在排队被取消时 reject；正常放行走 release，不 settle done
      const done = new Promise<never>((_, reject) => {
        cancel = () => {
          waiters.delete(token);
          reject(new Error("queued-cancelled"));
        };
      });
      done.catch(() => {});
      const waiter: QueueWaiter = {
        done,
        release: () => {
          waiters.delete(token);
        },
      };
      waiters.set(token, { owner, cancel });
      return waiter;
    },
    releaseWait(waiter) {
      waiter.release();
    },
    cancelOwner(owner) {
      cancelWaiters((candidate) => candidate === owner);
      let aborted = 0;
      for (const [key, entry] of entries) {
        if (entry.owners.has(owner) && removeOne(key, entry, owner)) aborted++;
      }
      return aborted;
    },
    cancelPrefix(prefix) {
      cancelWaiters((candidate) => candidate.startsWith(prefix));
      let aborted = 0;
      for (const [key, entry] of entries) {
        // 移除该任务上全部前缀匹配的使用方后，仅当清空才中止
        const matched = [...entry.owners].filter((candidate) => candidate.startsWith(prefix));
        if (matched.length === 0) continue;
        for (const owner of matched) entry.owners.delete(owner);
        if (entry.owners.size === 0) {
          entries.delete(key);
          entry.abort();
          aborted++;
        }
      }
      return aborted;
    },
  };
};
