import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import type { NeteaseScrobbleStatus as Status } from "@shared/types/neteaseScrobble";
import zh from "@/i18n/locales/zh-CN.json";
import NeteaseScrobbleStatus from "./NeteaseScrobbleStatus.vue";
const initial: Status = {
  state: "waiting",
  mode: "ncbl",
  at: 100000,
  reason: "listening",
  elapsedMs: 0,
  thresholdMs: 10000,
};
const getStatus = vi.fn();
const unsubscribe = vi.fn();
let push: (status: Status) => void;

/** 挂载带真实双语键的状态组件 */
const render = () =>
  mount(NeteaseScrobbleStatus, {
    global: {
      plugins: [createI18n({ legacy: false, locale: "zh-CN", messages: { "zh-CN": zh } })],
      stubs: {
        SButton: {
          emits: ["click"],
          template: `<button @click="$emit('click')"><slot /></button>`,
        },
      },
    },
  });

describe("打卡设置状态组件", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getStatus.mockResolvedValue(initial);
    Object.defineProperty(window, "api", {
      configurable: true,
      value: {
        neteaseScrobble: {
          getStatus,
          onStatus: (cb: typeof push) => {
            push = cb;
            return unsubscribe;
          },
        },
      },
    });
  });
  it("读取快照、手动刷新且卸载取消订阅", async () => {
    const wrapper = render();
    await flushPromises();
    expect(wrapper.text()).toContain("0s");
    expect(wrapper.text()).toContain("10s");
    getStatus.mockResolvedValueOnce({ ...initial, elapsedMs: 5000 });
    await wrapper.get("button").trigger("click");
    await flushPromises();
    expect(wrapper.text()).toContain("5s");
    expect(getStatus).toHaveBeenCalledTimes(2);
    wrapper.unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
  it("旧查询不覆盖推送，成功只显示接口接受", async () => {
    let resolve!: (value: Status) => void;
    getStatus.mockReturnValueOnce(
      new Promise<Status>((done) => {
        resolve = done;
      }),
    );
    const wrapper = render();
    push({ ...initial, state: "accepted", reason: "accepted" });
    resolve(initial);
    await flushPromises();
    expect(wrapper.text()).toContain("接口已接受");
    expect(wrapper.text()).not.toContain("官方已计入");
    wrapper.unmount();
  });
  it("状态读取异常显示失败提示", async () => {
    getStatus.mockRejectedValueOnce(new Error("offline"));
    const wrapper = render();
    await flushPromises();
    expect(wrapper.text()).toContain("状态读取失败");
    wrapper.unmount();
  });
});
