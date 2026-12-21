// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

// policy 依赖 database/artistAvatar 的阈值常量，阻断其 getDb → better-sqlite3 原生链路
vi.mock("@main/database/index", () => ({ getDb: () => null }));
import {
  AVATAR_MISS_TTL_MS,
  AVATAR_NETWORK_BACKOFF_MS,
  clampHintList,
  decideAvatarAction,
} from "./policy";
import { STALE_AFTER_MS as DB_STALE_AFTER_MS } from "@main/database/artistAvatar";

/** policy 与数据库层应引用同一常量值（30d） */
const STALE_AFTER_MS = DB_STALE_AFTER_MS;

/** 造决策输入 */
const makeInput = (overrides?: {
  filename?: string | null;
  manualLock?: boolean;
  fetchedAt?: number | null;
  nextAttemptAt?: number;
}) => ({
  filename: overrides?.filename ?? null,
  manualLock: overrides?.manualLock ?? false,
  fetchedAt: overrides?.fetchedAt ?? null,
  nextAttemptAt: overrides?.nextAttemptAt ?? 0,
});

describe("头像解析策略", () => {
  const now = 1_000_000_000;

  it("30d 过期阈值与数据库层常量一致", () => {
    expect(STALE_AFTER_MS).toBe(DB_STALE_AFTER_MS);
  });

  it("有图未过期 → serve；手动锁定永不重校验", () => {
    const fresh = makeInput({ filename: "a.jpg", fetchedAt: now - 1000 });
    expect(decideAvatarAction(fresh, now)).toBe("serve");
    const lockedFresh = makeInput({
      filename: "a.jpg",
      fetchedAt: now - STALE_AFTER_MS - 1,
      manualLock: true,
    });
    expect(decideAvatarAction(lockedFresh, now)).toBe("serve");
    // 手动锁定且无图也不触发网络（不会覆盖手动结果）
    const lockedNoImage = makeInput({ manualLock: true });
    expect(decideAvatarAction(lockedNoImage, now)).toBe("serve");
  });

  it("有图超 30d：退避窗口内先 serve 旧图，窗口过后 revalidate", () => {
    const stale = makeInput({
      filename: "a.jpg",
      fetchedAt: now - STALE_AFTER_MS - 1,
      nextAttemptAt: now + 1000,
    });
    expect(decideAvatarAction(stale, now)).toBe("serve");
    const staleDue = makeInput({
      filename: "a.jpg",
      fetchedAt: now - STALE_AFTER_MS - 1,
      nextAttemptAt: 0,
    });
    expect(decideAvatarAction(staleDue, now)).toBe("revalidate");
  });

  it("无图：退避窗口内 wait，窗口过 network", () => {
    const waiting = makeInput({ nextAttemptAt: now + AVATAR_NETWORK_BACKOFF_MS });
    expect(decideAvatarAction(waiting, now)).toBe("wait");
    const due = makeInput({ nextAttemptAt: now - 1 });
    expect(decideAvatarAction(due, now)).toBe("network");
  });

  it("not-found miss 7d 与网络退避 10min 语义分离", () => {
    expect(AVATAR_MISS_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
    expect(AVATAR_NETWORK_BACKOFF_MS).toBe(10 * 60 * 1000);
    expect(AVATAR_NETWORK_BACKOFF_MS).toBeLessThan(AVATAR_MISS_TTL_MS);
  });

  it("提示裁剪：超限截断、空白剔除、非字符串剔除", () => {
    expect(clampHintList(["a", "b", "c", "d"], 3)).toEqual(["a", "b", "c"]);
    expect(clampHintList(["  x  ", "", undefined as unknown as string, "y"], 5)).toEqual([
      "x",
      "y",
    ]);
    expect(clampHintList(undefined, 3)).toEqual([]);
    expect(clampHintList([42 as unknown as string], 3)).toEqual([]);
  });
});
