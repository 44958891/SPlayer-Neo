import { describe, expect, it } from "vitest";
import { commitAtomically } from "./queueIdbCommit";

/** 最小 IndexedDB 假实现：微任务时序提交事务，支持注入打开失败与事务中止以验证原子性 */
const createFakeIdb = () => {
  const databases = new Map<string, { stores: Map<string, Map<string, unknown>> }>();
  let openFailures = 0;
  let abortNext = false;

  const makeHandle = (db: { stores: Map<string, Map<string, unknown>> }) =>
    ({
      name: "fake",
      objectStoreNames: { contains: (name: string) => db.stores.has(name) },
      createObjectStore: (name: string) => {
        db.stores.set(name, new Map());
      },
      close: () => {},
      transaction: (storeName: string) => {
        if (!db.stores.has(storeName)) throw new Error("NotFoundError: store missing");
        const staged = new Map<string, unknown>();
        const deletions = new Set<string>();
        let aborted = false;
        const tx = {
          error: null as unknown,
          abort: () => {
            aborted = true;
            queueMicrotask(() => {
              tx.error = new Error("aborted by request");
              tx.onabort?.();
              tx.onerror?.();
            });
          },
          objectStore: () => ({
            put: (value: unknown, key: string) => {
              if (
                value &&
                typeof value === "object" &&
                (value as { poison?: boolean }).poison === true
              ) {
                throw new Error("DataCloneError");
              }
              staged.set(key, structuredClone(value));
            },
            delete: (key: string) => {
              deletions.add(key);
            },
          }),
          oncomplete: null as (() => void) | null,
          onerror: null as (() => void) | null,
          onabort: null as (() => void) | null,
        };
        queueMicrotask(() => {
          if (aborted) return;
          const store = db.stores.get(storeName) as Map<string, unknown>;
          if (abortNext) {
            abortNext = false;
            tx.error = new Error("aborted");
            tx.onabort?.();
            tx.onerror?.();
            return;
          }
          staged.forEach((value, key) => store.set(key, value));
          deletions.forEach((key) => store.delete(key));
          tx.oncomplete?.();
        });
        return tx;
      },
    }) as unknown as IDBDatabase;

  const factory = {
    open: (name: string) => {
      const request = {
        result: null as unknown,
        error: null as unknown,
        onsuccess: null as (() => void) | null,
        onerror: null as (() => void) | null,
        onupgradeneeded: null as (() => void) | null,
      };
      queueMicrotask(() => {
        if (openFailures > 0) {
          openFailures -= 1;
          request.error = new Error("open failed");
          request.onerror?.();
          return;
        }
        let db = databases.get(name);
        const fresh = !db;
        if (fresh) {
          db = { stores: new Map() };
          databases.set(name, db);
        }
        request.result = makeHandle(db as { stores: Map<string, Map<string, unknown>> });
        if (fresh) request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request as unknown as IDBOpenDBRequest;
    },
  };

  return {
    factory: factory as unknown as IDBFactory,
    databases,
    failOpen: (times: number) => {
      openFailures = times;
    },
    abortNextTransaction: () => {
      abortNext = true;
    },
    storeOf: (name: string, store: string) => databases.get(name)?.stores.get(store),
  };
};

describe("queueIdbCommit", () => {
  it("单事务提交全部 put 与 delete", async () => {
    const fake = createFakeIdb();
    fake.databases.set("db", { stores: new Map([["queue", new Map([["old", 1]])]]) });

    const ok = await commitAtomically(fake.factory, "db", "queue", {
      puts: [
        { key: "queue:chunk:1", value: { track: { id: "a" } } },
        { key: "queue:manifest", value: { v: 2, seq: 1, order: [1] } },
      ],
      deletes: ["old"],
    });

    expect(ok).toBe(true);
    const store = fake.storeOf("db", "queue");
    expect(store?.get("queue:chunk:1")).toEqual({ track: { id: "a" } });
    expect(store?.get("queue:manifest")).toEqual({ v: 2, seq: 1, order: [1] });
    expect(store?.has("old")).toBe(false);
  });

  it("事务中止时全部写入不生效", async () => {
    const fake = createFakeIdb();
    fake.databases.set("db", { stores: new Map([["queue", new Map([["old", 1]])]]) });
    fake.abortNextTransaction();

    const ok = await commitAtomically(fake.factory, "db", "queue", {
      puts: [{ key: "queue:chunk:1", value: { track: { id: "a" } } }],
      deletes: ["old"],
    });

    expect(ok).toBe(false);
    const store = fake.storeOf("db", "queue");
    expect(store?.get("old")).toBe(1);
    expect(store?.has("queue:chunk:1")).toBe(false);
  });

  it("同步 put 异常显式中止事务并整体回滚", async () => {
    const fake = createFakeIdb();
    fake.databases.set("db", { stores: new Map([["queue", new Map()]]) });

    const ok = await commitAtomically(fake.factory, "db", "queue", {
      puts: [
        { key: "good", value: { track: { id: "a" } } },
        { key: "poison", value: { poison: true } },
      ],
      deletes: [],
    });

    expect(ok).toBe(false);
    const store = fake.storeOf("db", "queue");
    expect(store?.has("good")).toBe(false);
    expect(store?.has("poison")).toBe(false);
  });

  it("数据库打开失败返回 false", async () => {
    const fake = createFakeIdb();
    fake.failOpen(1);

    const ok = await commitAtomically(fake.factory, "db", "queue", {
      puts: [{ key: "a", value: 1 }],
      deletes: [],
    });

    expect(ok).toBe(false);
    expect(fake.databases.has("db")).toBe(false);
  });

  it("仓库缺失返回 false", async () => {
    const fake = createFakeIdb();
    fake.databases.set("db", { stores: new Map([["other", new Map()]]) });

    const ok = await commitAtomically(fake.factory, "db", "queue", {
      puts: [{ key: "a", value: 1 }],
      deletes: [],
    });

    expect(ok).toBe(false);
    expect(fake.storeOf("db", "other")?.has("a")).toBe(false);
  });

  it("新库首次打开补建与 localforage 兼容的空仓库", async () => {
    const fake = createFakeIdb();

    const ok = await commitAtomically(fake.factory, "db", "queue", {
      puts: [{ key: "a", value: 1 }],
      deletes: [],
    });

    expect(ok).toBe(true);
    expect(fake.storeOf("db", "queue")?.get("a")).toBe(1);
  });
});
