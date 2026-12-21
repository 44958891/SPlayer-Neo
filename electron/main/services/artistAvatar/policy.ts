/**
 * 头像解析决策纯函数：输入持久状态与当前时间，输出下一步动作
 * 无 IO，便于单测覆盖 30d/7d/退避窗口的组合
 */

import { STALE_AFTER_MS } from "@main/database/artistAvatar";

/** not-found miss 的重试间隔 */
export const AVATAR_MISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** 网络失败短退避 */
export const AVATAR_NETWORK_BACKOFF_MS = 10 * 60 * 1000;

/** 解析信号量并发上限 */
export const AVATAR_MAX_CONCURRENCY = 2;

/** IPC 队列等待容量（超出直接以缓存态终态回执，不挂起） */
export const AVATAR_QUEUE_CAPACITY = 64;

/** 信号量等待容量（超出视为繁忙，直接以缓存态返回） */
export const AVATAR_SEMAPHORE_WAIT_CAPACITY = 32;

/** 代表曲目提示上限 */
export const TRACK_HINT_LIMIT = 3;

/** 别名提示上限 */
export const ALIAS_HINT_LIMIT = 8;

/** 代表专辑提示上限 */
export const ALBUM_HINT_LIMIT = 5;

/** 决策结果 */
export type AvatarAction = "serve" | "revalidate" | "network" | "wait";

/** 决策输入（来自 sqlite 行的必要子集） */
export interface AvatarDecisionInput {
  filename: string | null;
  manualLock: boolean;
  fetchedAt: number | null;
  nextAttemptAt: number;
}

/**
 * 依据持久状态判定下一步
 *
 * - 有图未过期（或手动锁定）→ serve，手动锁定永不重校验
 * - 有图超 30d 且退避窗口已过 → revalidate（旧图先回，后台刷新）
 * - 无图且退避窗口未过 → wait
 * - 无图且窗口已过 → network
 *
 * @param input - 持久状态子集
 * @param now - 当前时间戳
 * @returns 下一步动作
 */
export const decideAvatarAction = (input: AvatarDecisionInput, now: number): AvatarAction => {
  if (input.filename) {
    if (input.manualLock) return "serve";
    const fresh = !!input.fetchedAt && now - input.fetchedAt < STALE_AFTER_MS;
    if (fresh) return "serve";
    return input.nextAttemptAt > now ? "serve" : "revalidate";
  }
  if (input.manualLock) return "serve";
  return input.nextAttemptAt > now ? "wait" : "network";
};

/**
 * 裁剪解析请求的可选提示字段，超限静默截断（合同约定不报错）
 * @param values - 原始字符串数组
 * @param limit - 上限
 * @returns 裁剪后的数组
 */
export const clampHintList = (values: string[] | undefined, limit: number): string[] =>
  (values ?? [])
    .map((value) => (typeof value === "string" ? value.trim() : ""))
    .filter(Boolean)
    .slice(0, limit);
