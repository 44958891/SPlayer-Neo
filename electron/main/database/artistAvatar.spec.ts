// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ db: null as DatabaseSync | null }));
vi.mock("./index", () => ({ getDb: () => state.db }));
import {
  artistAvatarRowToRecord,
  beginArtistAvatarRevision,
  commitArtistAvatarIfRevision,
  countArtistAvatarFileNameRefs,
  ensureArtistAvatarRow,
  getArtistAvatarRow,
  normalizeArtistKey,
  setArtistAvatarLocked,
} from "./artistAvatar";
import { STALE_AFTER_MS } from "./artistAvatar";

/** v13 形态：artist_avatars 表 */
const ARTIST_AVATARS_TABLE = `
  CREATE TABLE artist_avatars (
    key TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    platform TEXT,
    platform_id TEXT,
    filename TEXT,
    source TEXT NOT NULL DEFAULT 'auto',
    manual_lock INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1,
    fetched_at INTEGER,
    attempted_at INTEGER,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    miss_reason TEXT
  );
`;

describe("artist_avatar 数据模块", () => {
  beforeEach(() => {
    const d = new DatabaseSync(":memory:");
    // DatabaseSync 无 better-sqlite3 的 transaction API，测试桩补等价实现
    const wrapped = d as unknown as {
      transaction: (callback: () => void) => () => void;
    };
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
    state.db.exec(ARTIST_AVATARS_TABLE);
  });
  afterEach(() => state.db?.close());

  it("规范化 key 为 trim + lower", () => {
    expect(normalizeArtistKey("  BY2 ")).toBe("by2");
    expect(normalizeArtistKey("周 杰 伦")).toBe("周 杰 伦");
  });

  it("ensure 幂等建行，展示名只记首次，revision 从 1 起", () => {
    const first = ensureArtistAvatarRow("by2", "BY2");
    expect(first).toMatchObject({ key: "by2", name: "BY2", revision: 1, manual_lock: 0 });
    const again = ensureArtistAvatarRow("by2", "改名的歌手");
    expect(again.name).toBe("BY2");
    expect(again.revision).toBe(1);
  });

  it("revision 预占递增，凭据匹配才提交，竞态旧凭据被拒", () => {
    ensureArtistAvatarRow("by2", "BY2");
    const expected = beginArtistAvatarRevision("by2");
    expect(expected).toBe(2);
    const committed = commitArtistAvatarIfRevision("by2", expected!, {
      filename: "netease-111-abc.jpg",
      platform: "netease",
      platformId: "111",
      fetchedAt: 1234,
    });
    expect(committed).toMatchObject({
      filename: "netease-111-abc.jpg",
      platform: "netease",
      revision: 3,
    });
    // 用旧凭据提交应被拒绝
    const stale = commitArtistAvatarIfRevision("by2", 2, { filename: "evil.jpg" });
    expect(stale).toBeNull();
    expect(getArtistAvatarRow("by2")?.filename).toBe("netease-111-abc.jpg");
  });

  it("commit 仅写提供的字段，miss 不清空 filename", () => {
    ensureArtistAvatarRow("a", "A");
    const expected = beginArtistAvatarRevision("a")!;
    commitArtistAvatarIfRevision("a", expected, {
      filename: "x.jpg",
      fetchedAt: 100,
    });
    const r1 = beginArtistAvatarRevision("a")!;
    const miss = commitArtistAvatarIfRevision("a", r1, {
      missReason: "network",
      nextAttemptAt: 999,
    });
    expect(miss).toMatchObject({ filename: "x.jpg", miss_reason: "network", next_attempt_at: 999 });
    expect(miss?.fetched_at).toBe(100);
  });

  it("锁定仅置 manual_lock，解锁回自动但保留已核验平台身份", () => {
    ensureArtistAvatarRow("fir", "FIR");
    const expected = beginArtistAvatarRevision("fir")!;
    commitArtistAvatarIfRevision("fir", expected, {
      platform: "netease",
      platformId: "42",
      filename: "netease-42-abc.jpg",
      source: "auto",
    });
    const locked = setArtistAvatarLocked("fir", true);
    expect(locked).toMatchObject({ manual_lock: 1, platform: "netease" });
    const unlocked = setArtistAvatarLocked("fir", false);
    expect(unlocked).toMatchObject({
      manual_lock: 0,
      source: "auto",
      platform: "netease",
      platform_id: "42",
      miss_reason: null,
    });
  });

  it("引用计数：同文件多行共享计数 >1，无引用为 0", () => {
    ensureArtistAvatarRow("by2", "BY2");
    ensureArtistAvatarRow("other", "Other");
    const expected = beginArtistAvatarRevision("by2")!;
    commitArtistAvatarIfRevision("by2", expected, { filename: "shared.jpg" });
    const e2 = beginArtistAvatarRevision("other")!;
    commitArtistAvatarIfRevision("other", e2, { filename: "shared.jpg" });
    expect(countArtistAvatarFileNameRefs("shared.jpg")).toBe(2);
    expect(countArtistAvatarFileNameRefs("nobody.jpg")).toBe(0);
  });

  it("行转记录：无图 pending/missing，有图 ready/stale 按阈值，锁定与来源正确", () => {
    const now = 1_000_000_000;
    ensureArtistAvatarRow("pending", "P");
    const pendingRow = getArtistAvatarRow("pending")!;
    expect(artistAvatarRowToRecord(pendingRow, now, true).status).toBe("pending");
    expect(artistAvatarRowToRecord(pendingRow, now, false).status).toBe("missing");

    const expected = beginArtistAvatarRevision("pending")!;
    commitArtistAvatarIfRevision("pending", expected, { fetchedAt: now - 1000, filename: "a.jpg" });
    expect(artistAvatarRowToRecord(getArtistAvatarRow("pending")!, now, false).status).toBe(
      "ready",
    );

    const row = getArtistAvatarRow("pending")!;
    const staleAt = row.fetched_at! + STALE_AFTER_MS + 1;
    expect(artistAvatarRowToRecord(row, staleAt, false).status).toBe("stale");

    setArtistAvatarLocked("pending", true);
    const lockedRecord = artistAvatarRowToRecord(getArtistAvatarRow("pending")!, staleAt, false);
    expect(lockedRecord.status).toBe("ready");
    expect(lockedRecord.locked).toBe(true);
  });
});
