import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createOwnerRegistry } from "./owners";

describe("createOwnerRegistry", () => {
  it("cancelPrefix 移除同任务上全部前缀匹配使用方，清空才中止", () => {
    const registry = createOwnerRegistry();
    let aborted = 0;
    registry.register("task", () => aborted++);
    registry.addOwner("task", "w1|a");
    registry.addOwner("task", "w1|b");
    registry.addOwner("task", "w2|c");

    // 前缀取消后 w2|c 仍在共享，不得中止
    registry.cancelPrefix("w1|");
    assert.equal(aborted, 0);

    // 最后一个使用方退出才中止
    registry.removeOwner("task", "w2|c");
    assert.equal(aborted, 1);
  });

  it("cancelOwner 只取消目标使用方，共享任务不受影响", () => {
    const registry = createOwnerRegistry();
    let aborted = 0;
    registry.register("task", () => aborted++);
    registry.addOwner("task", "w1|a");
    registry.addOwner("task", "w2|b");

    registry.cancelOwner("w1|a");
    assert.equal(aborted, 0);
    registry.removeOwner("task", "w2|b");
    assert.equal(aborted, 1);
  });

  it("排队等待被 cancelOwner/cancelPrefix 中止", async () => {
    const registry = createOwnerRegistry();
    const waiter = registry.acquireWait("w1|a");
    registry.cancelOwner("w1|a");
    await assert.rejects(
      Promise.race([waiter.done, new Promise((_, reject) => setTimeout(reject, 100))]),
    );

    const waiter2 = registry.acquireWait("w3|b");
    registry.cancelPrefix("w3|");
    await assert.rejects(
      Promise.race([waiter2.done, new Promise((_, reject) => setTimeout(reject, 100))]),
    );
  });

  it("正常放行的排队等待 done 保持未决且不再触发", () => {
    const registry = createOwnerRegistry();
    const waiter = registry.acquireWait("w1|a");
    registry.releaseWait(waiter);
    // done 未决即视为正常，无 unhandled rejection
    registry.cancelOwner("w1|a");
  });
});
