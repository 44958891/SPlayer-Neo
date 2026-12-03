import { config, mount } from "@vue/test-utils";
import { createI18n } from "vue-i18n";
import { describe, expect, it, vi } from "vitest";
import { vTooltip } from "@/directives/tooltip";
import type { PluginInfo } from "@shared/types/plugin";
import PluginCard from "./PluginCard.vue";
import PluginCardBase from "./PluginCardBase.vue";
vi.mock("@/utils/url", () => ({ isExternalUrl: () => false, openExternal: vi.fn() }));

// 隔离测试环境无全局指令注册，本地注册避免 unresolved 告警
config.global.directives = { tooltip: vTooltip };

const i18n = createI18n({
  legacy: false,
  locale: "en",
  messages: {
    en: {
      common: { enable: "Enable", enabled: "Enabled", more: "More" },
      settings: {
        plugins: {
          uninstall: "Uninstall",
          checkUpdate: "Check",
          status: { error: "Error", disabled: "Disabled" },
          usage: {
            today: "Today {count}",
            total: "Total {count}",
            outcomes:
              "Today success {todaySuccess} failure {todayFailure}; total success {totalSuccess} failure {totalFailure}",
            hint: "Dispatched URL requests; not final playback selection",
            unsettled: "Unsettled/unknown: today {today}; total {total}; not a live pending count",
          },
        },
      },
    },
  },
});

/** 挂载卡片并保留真实 extra 插槽
 * @param type - 插件种类
 * @returns 卡片实例
 */
const card = (type?: "control") =>
  mount(PluginCard, {
    props: {
      info: {
        manifest: { id: "p", name: "Plugin", version: "1", type },
        enabled: false,
        status: { state: "error", error: { message: "host lost" } },
      } as PluginInfo,
      usage: {
        today: { calls: 4, success: 2, failure: 1 },
        total: { calls: 10, success: 7, failure: 2 },
      },
    },
    global: {
      plugins: [i18n],
      components: { PluginCardBase },
      stubs: {
        SButton: { template: "<button><slot /></button>" },
        STag: { template: "<span><slot /></span>" },
        SDropdownMenu: { template: "<div><slot name='trigger' /></div>" },
      },
    },
  });

describe("音源卡片聚合统计", () => {
  it("同一extra插槽同时显示统计与错误", () => {
    const wrapper = card();
    expect(wrapper.text()).toContain("Today 4");
    expect(wrapper.text()).toContain("Total 10");
    expect(wrapper.text()).toContain("Today success 2 failure 1; total success 7 failure 2");
    expect(wrapper.text()).toContain("host lost");
    expect(wrapper.text()).toContain("not final playback selection");
    expect(wrapper.text()).toContain(
      "Unsettled/unknown: today 1; total 1; not a live pending count",
    );
  });
  it("统计尚未读取或失败时显示未知而非零", async () => {
    const wrapper = card();
    await wrapper.setProps({ usage: undefined });
    expect(wrapper.text()).toContain("Today —");
    expect(wrapper.text()).toContain("Total —");
    expect(wrapper.text()).not.toContain("Today 0");
    expect(wrapper.text()).toContain("Unsettled/unknown: today —; total —");
  });
  it("没有差值显示零，异常负差值不展示负计数", async () => {
    const wrapper = card();
    await wrapper.setProps({
      usage: {
        today: { calls: 3, success: 2, failure: 1 },
        total: { calls: 2, success: 2, failure: 1 },
      },
    });
    expect(wrapper.text()).toContain("Unsettled/unknown: today 0; total 0");
  });
  it("控制插件仅显示错误不显示取链统计", () => {
    const wrapper = card("control");
    expect(wrapper.text()).toContain("host lost");
    expect(wrapper.text()).not.toContain("Today 4");
    expect(wrapper.text()).not.toContain("Dispatched URL");
  });
});
