// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";

const state = vi.hoisted(() => ({ db: null as DatabaseSync | null, fail: false }));
vi.mock("./index", () => ({
  getDb: () => {
    if (state.fail || !state.db) throw new Error("database unavailable");
    return {
      prepare: (sql: string) => state.db!.prepare(sql),
      transaction: (callback: () => void) => () => {
        state.db!.exec("BEGIN IMMEDIATE");
        try {
          callback();
          state.db!.exec("COMMIT");
        } catch (error) {
          state.db!.exec("ROLLBACK");
          throw error;
        }
      },
    };
  },
}));
vi.mock("@main/utils/logger", () => ({ pluginLog: { warn: vi.fn() } }));
import { migrate } from "./migration";
import {
  onPluginUsageChanged,
  pluginUsageDay,
  pluginUsageSnapshot,
  recordPluginUsage,
} from "./pluginUsage";

/** 迁移 v9 库，适配内置 SQLite 的 PRAGMA 与事务接口
 * @param db - 测试连接
 */
const migrateV9 = (db: DatabaseSync): void => {
  db.exec("CREATE TABLE IF NOT EXISTS lyric_match_cache (extra TEXT); PRAGMA user_version = 9");
  migrate({
    prepare: (sql: string) => db.prepare(sql),
    exec: (sql: string) => db.exec(sql),
    pragma: (sql: string) => {
      const row = db.prepare(`PRAGMA ${sql}`).get();
      return row ? Object.values(row)[0] : undefined;
    },
    transaction: (callback: () => void) => () => {
      db.exec("BEGIN");
      try {
        callback();
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as Database.Database);
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 0, 1, 23, 59, 59));
  state.fail = false;
  state.db = new DatabaseSync(":memory:");
  migrateV9(state.db);
});
afterEach(() => {
  state.db?.close();
  vi.useRealTimers();
});

describe("插件取链聚合统计", () => {
  it("v9→10保留旧数据且迁移幂等，不保存逐请求内容", () => {
    expect(state.db!.prepare("PRAGMA user_version").get()).toMatchObject({ user_version: 10 });
    state.db!.exec("INSERT INTO plugin_usage_total VALUES ('old', 5, 4, 1)");
    migrateV9(state.db!);
    expect(pluginUsageSnapshot(["old"])!.entries.old.total).toEqual({
      calls: 5,
      success: 4,
      failure: 1,
    });
    expect(
      state
        .db!.prepare("PRAGMA table_info(plugin_usage_daily)")
        .all()
        .map((row) => row.name),
    ).toEqual(["plugin_id", "day", "calls", "success", "failure"]);
  });

  it("并发完成按投递本地日归属，零值快照与跨日隔离", async () => {
    const day = pluginUsageDay();
    await Promise.all(
      Array.from({ length: 30 }, async () => {
        recordPluginUsage("p", day, "calls");
        await Promise.resolve();
        recordPluginUsage("p", day, "success");
      }),
    );
    vi.setSystemTime(new Date(2026, 0, 2, 0, 0, 1));
    recordPluginUsage("p", day, "calls");
    recordPluginUsage("p", day, "failure");
    const snapshot = pluginUsageSnapshot(["p", "new"])!;
    expect(snapshot.day).toBe("2026-01-02");
    expect(snapshot.entries.p).toEqual({
      today: { calls: 0, success: 0, failure: 0 },
      total: { calls: 31, success: 30, failure: 1 },
    });
    expect(snapshot.entries.new.total.calls).toBe(0);
  });

  it("90个自然日清理不清永久累计，迟到结算不重建过期明细", () => {
    recordPluginUsage("p", pluginUsageDay(), "calls");
    vi.setSystemTime(new Date(2026, 3, 1));
    recordPluginUsage("p", "2026-01-01", "failure");
    recordPluginUsage("p", "2026-01-02", "calls");
    const snapshot = pluginUsageSnapshot(["p"])!;
    expect(snapshot.entries.p.total).toEqual({ calls: 2, success: 0, failure: 1 });
    expect(state.db!.prepare("SELECT day FROM plugin_usage_daily").all()).toEqual([
      { day: "2026-01-02" },
    ]);
  });

  it("关闭重启连接保留统计且不依赖已安装插件记录", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "splayer-usage-"));
    try {
      state.db!.close();
      state.db = new DatabaseSync(path.join(dir, "test.db"));
      migrateV9(state.db);
      recordPluginUsage("uninstalled", pluginUsageDay(), "calls");
      recordPluginUsage("uninstalled", pluginUsageDay(), "success");
      state.db.close();
      state.db = new DatabaseSync(path.join(dir, "test.db"));
      expect(pluginUsageSnapshot(["uninstalled"])!.entries.uninstalled.total).toEqual({
        calls: 1,
        success: 1,
        failure: 0,
      });
    } finally {
      state.db?.close();
      state.db = null;
      fs.rmSync(dir, { recursive: true });
    }
  });

  it("事务中途失败回滚，读取写入错误不传播", () => {
    state.db!.exec(
      "CREATE TRIGGER fail_daily BEFORE INSERT ON plugin_usage_daily BEGIN SELECT RAISE(ABORT, 'write error'); END",
    );
    expect(recordPluginUsage("p", pluginUsageDay(), "calls")).toBe(false);
    expect(pluginUsageSnapshot(["p"])!.entries.p.total.calls).toBe(0);
    state.fail = true;
    expect(recordPluginUsage("p", pluginUsageDay(), "calls")).toBe(false);
    expect(pluginUsageSnapshot(["p"])).toBeNull();
  });

  it("多个写入只发一次合并通知，取消订阅后静默", () => {
    const callback = vi.fn();
    const off = onPluginUsageChanged(callback);
    recordPluginUsage("p", pluginUsageDay(), "calls");
    recordPluginUsage("p", pluginUsageDay(), "success");
    expect(callback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(callback).toHaveBeenCalledOnce();
    off();
    recordPluginUsage("p", pluginUsageDay(), "calls");
    vi.advanceTimersByTime(100);
    expect(callback).toHaveBeenCalledOnce();
  });
});
