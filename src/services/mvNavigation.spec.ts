import { beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import type { MvInfo, MvReference } from "@shared/types/mv";
import type { Track } from "@shared/types/player";

const routerPush = vi.fn();
vi.mock("@/router", () => ({
  default: {
    push: (...args: unknown[]) => routerPush(...args),
    options: { history: { state: { back: "/" } } },
  },
}));

const mocks = vi.hoisted(() => ({
  /** 平台 MV 搜索桩：searchMvs(source, keywords) → MvInfo[] */
  searchMvs: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/apis/mv", () => ({
  searchMvs: mocks.searchMvs,
  fetchMvInfo: vi.fn(),
  fetchMvUrl: vi.fn(),
  fetchMvComments: vi.fn(),
}));

vi.mock("@/composables/useToast", () => ({
  toast: {
    warning: (...args: unknown[]) => mocks.toastWarning(...args),
    error: (...args: unknown[]) => mocks.toastError(...args),
    success: vi.fn(),
    info: vi.fn(),
  },
}));

vi.mock("@/i18n", () => ({
  default: { global: { t: (key: string) => key } },
}));

import {
  clearMvResolutionCache,
  ensureMvForTrack,
  mvMatchRequest,
  openMv,
  settleMvMatch,
} from "./mvNavigation";

/** 构造测试曲目 */
const makeTrack = (overrides: Partial<Track> = {}): Track => ({
  id: "qm-1",
  source: "qqmusic",
  title: "晴天",
  artists: [{ name: "周杰伦" }],
  duration: 240_000,
  ...overrides,
});

/** 构造搜索返回的 MV 展示信息（默认与本曲严格同曲） */
const mv = (overrides: Partial<MvInfo> = {}): MvInfo => ({
  source: "qqmusic",
  vid: "vid-1",
  title: "晴天",
  artists: [{ name: "周杰伦" }],
  durationMs: 240_000,
  ...overrides,
});

/** 快捷断言：完整平台引用 */
const refOf = (source: string, vid: string): MvReference => ({
  source: source as MvReference["source"],
  vid,
});

beforeEach(() => {
  vi.clearAllMocks();
  // 模块级解析缓存/在途/候选请求跨用例隔离
  clearMvResolutionCache();
  mocks.searchMvs.mockReset().mockResolvedValue([]);
});

describe("mvNavigation", () => {
  it("track.mvVid 旧引用直接返回 QQ 引用且不联网", async () => {
    const reference = await ensureMvForTrack(makeTrack({ mvVid: "vid-direct" }));
    expect(reference).toEqual({ source: "qqmusic", vid: "vid-direct" });
    expect(mocks.searchMvs).not.toHaveBeenCalled();
  });

  it("track.mvRef 与目标平台一致时直接返回完整引用且不联网", async () => {
    const reference = await ensureMvForTrack(
      makeTrack({ mvRef: { source: "qqmusic", vid: "ref-vid" } }),
    );
    expect(reference).toEqual({ source: "qqmusic", vid: "ref-vid" });
    expect(mocks.searchMvs).not.toHaveBeenCalled();
  });

  it("mvRef 属其他平台时不直接采用，改为搜索目标平台", async () => {
    const reference = await ensureMvForTrack(
      makeTrack({ mvRef: { source: "qqmusic", vid: "qm-vid" } }),
      "netease",
    );
    expect(reference).toBeNull();
    expect(mocks.searchMvs).toHaveBeenCalledWith("netease", expect.stringContaining("晴天"));
  });

  it("openMv 用已有 vid 直接路由跳转，携带完整平台身份", async () => {
    await openMv(makeTrack({ mvVid: "vid-open" }));
    expect(routerPush).toHaveBeenCalledWith({
      name: "mv",
      params: { source: "qqmusic", vid: "vid-open" },
    });
    expect(mocks.searchMvs).not.toHaveBeenCalled();
  });

  it("严格同曲且唯一时免询问直开并写入缓存", async () => {
    mocks.searchMvs.mockResolvedValue([mv({ vid: "vid-strict" })]);
    const track = makeTrack();
    const reference = await ensureMvForTrack(track);
    expect(reference).toEqual({ source: "qqmusic", vid: "vid-strict" });
    expect(mocks.searchMvs).toHaveBeenCalledTimes(1);
    // 缓存命中：二次解析不再联网
    const again = await ensureMvForTrack(makeTrack());
    expect(again).toEqual({ source: "qqmusic", vid: "vid-strict" });
    expect(mocks.searchMvs).toHaveBeenCalledTimes(1);
  });

  it("本地歌曲默认落 QQ 平台（本地 QQ 兜底）", async () => {
    mocks.searchMvs.mockResolvedValue([mv({ vid: "local-vid" })]);
    const reference = await ensureMvForTrack(makeTrack({ source: "local", id: "file-1" }));
    expect(reference).toEqual({ source: "qqmusic", vid: "local-vid" });
    expect(mocks.searchMvs).toHaveBeenCalledWith("qqmusic", expect.stringContaining("晴天"));
  });

  it("平台偏好优先：按用户指定平台搜索并返回该平台引用", async () => {
    // 酷我无可播链路，偏好用例改用可播的咪咕平台
    mocks.searchMvs.mockResolvedValue([mv({ source: "migu", vid: "mg-vid" })]);
    const reference = await ensureMvForTrack(makeTrack(), "migu");
    expect(reference).toEqual({ source: "migu", vid: "mg-vid" });
    expect(mocks.searchMvs).toHaveBeenCalledWith("migu", expect.stringContaining("晴天"));
    expect(mocks.searchMvs).toHaveBeenCalledTimes(1);
  });

  it("酷我歌曲默认解析走 QQ 兜底：已知 kuwo mvRef 不直接采用", async () => {
    // 酷我仅搜索无可播链路：默认解析不得把 kuwo 引用带回报错页
    mocks.searchMvs.mockResolvedValue([mv({ vid: "qq-for-kw" })]);
    const reference = await ensureMvForTrack(
      makeTrack({ source: "kuwo", id: "kw-1", mvRef: { source: "kuwo", vid: "kw-vid" } }),
    );
    expect(reference).toEqual({ source: "qqmusic", vid: "qq-for-kw" });
    expect(mocks.searchMvs).toHaveBeenCalledWith("qqmusic", expect.stringContaining("晴天"));
    expect(mocks.searchMvs).not.toHaveBeenCalledWith("kuwo", expect.anything());
  });

  it("显式指定酷我不触发搜索并提示暂不可用", async () => {
    // 即使携带 kuwo mvRef，显式酷我也在能力检查处直接终止
    const reference = await ensureMvForTrack(
      makeTrack({ mvRef: { source: "kuwo", vid: "kw-vid" } }),
      "kuwo",
    );
    expect(reference).toBeNull();
    expect(mocks.searchMvs).not.toHaveBeenCalled();
    expect(mocks.toastWarning).toHaveBeenCalledWith("mv.platformUnavailable");
    expect(mvMatchRequest.value).toBeNull();
  });

  it("多个严格同曲候选弹窗让用户选择，settle 接收完整引用并回写缓存", async () => {
    mocks.searchMvs.mockResolvedValue([mv({ vid: "vid-live" }), mv({ vid: "vid-studio" })]);
    const pending = ensureMvForTrack(makeTrack());
    await flushPromises();
    const request = mvMatchRequest.value;
    expect(request).not.toBeNull();
    expect(request?.candidates).toHaveLength(2);
    // 候选不能冒源：全部携带所请求平台
    expect(request?.candidates.every((candidate) => candidate.source === "qqmusic")).toBe(true);

    settleMvMatch(refOf("qqmusic", "vid-studio"));
    await expect(pending).resolves.toEqual({ source: "qqmusic", vid: "vid-studio" });
    expect(mvMatchRequest.value).toBeNull();
    // 选择结果入缓存：二次解析不联网
    const again = await ensureMvForTrack(makeTrack());
    expect(again).toEqual({ source: "qqmusic", vid: "vid-studio" });
    expect(mocks.searchMvs).toHaveBeenCalledTimes(1);
  });

  it("单个非严格候选同样弹窗确认", async () => {
    // 时长缺失 → 不满足严格同曲，需用户确认
    mocks.searchMvs.mockResolvedValue([mv({ durationMs: undefined })]);
    const pending = ensureMvForTrack(makeTrack());
    await flushPromises();
    expect(mvMatchRequest.value?.candidates).toHaveLength(1);

    settleMvMatch(null);
    await expect(pending).resolves.toBeNull();
    expect(mocks.searchMvs).toHaveBeenCalledTimes(1);
    // 歧义结论已入缓存：下次点击不再联网，但仍弹窗确认
    void ensureMvForTrack(makeTrack());
    await flushPromises();
    expect(mocks.searchMvs).toHaveBeenCalledTimes(1);
    expect(mvMatchRequest.value?.candidates).toHaveLength(1);
    settleMvMatch(null);
    // 用户取消不算未命中：不得误弹 notFound
    expect(mocks.toastWarning).not.toHaveBeenCalled();
  });

  it("同名同歌手 MV 时长差 30 秒（片头）不被丢弃，仍弹候选确认", async () => {
    // 多平台 MV 常见片头导致时长偏长：候选匹配不得因 >20s 差直接丢弃
    mocks.searchMvs.mockResolvedValue([mv({ vid: "vid-intro", durationMs: 240_000 + 30_000 })]);
    const pending = ensureMvForTrack(makeTrack());
    await flushPromises();
    const request = mvMatchRequest.value;
    expect(request?.candidates).toHaveLength(1);
    expect(request?.candidates[0]).toEqual(
      expect.objectContaining({ source: "qqmusic", vid: "vid-intro" }),
    );
    settleMvMatch(refOf("qqmusic", "vid-intro"));
    await expect(pending).resolves.toEqual({ source: "qqmusic", vid: "vid-intro" });
  });

  it("无候选返回 null 并提示", async () => {
    mocks.searchMvs.mockResolvedValue([mv({ vid: "" })]);
    const reference = await ensureMvForTrack(makeTrack());
    expect(reference).toBeNull();
    await openMv(makeTrack());
    expect(mocks.toastWarning).toHaveBeenCalledWith("mv.notFound");
    expect(routerPush).not.toHaveBeenCalled();
  });

  it("解析缓存有界：FIFO 淘汰最旧条目", async () => {
    const total = 270;
    for (let i = 0; i < total; i++) {
      await ensureMvForTrack(makeTrack({ id: `qm-${i}` }));
    }
    expect(mocks.searchMvs).toHaveBeenCalledTimes(total);
    // 最旧条目已被淘汰：重新解析会再联网
    await ensureMvForTrack(makeTrack({ id: "qm-0" }));
    expect(mocks.searchMvs).toHaveBeenCalledTimes(total + 1);
    // 最新条目仍在缓存：不联网
    await ensureMvForTrack(makeTrack({ id: `qm-${total - 1}` }));
    expect(mocks.searchMvs).toHaveBeenCalledTimes(total + 1);
  });

  it("跨平台同 ID 缓存互不串扰：换平台重新搜索且引用携带各自平台", async () => {
    mocks.searchMvs.mockImplementation(async (source: string) =>
      source === "netease"
        ? [mv({ source: "netease", vid: "shared-vid" })]
        : [mv({ source: "qqmusic", vid: "shared-vid" })],
    );
    const neteaseRef = await ensureMvForTrack(makeTrack(), "netease");
    expect(neteaseRef).toEqual({ source: "netease", vid: "shared-vid" });
    // 同 vid 换平台：缓存键含目标平台，必须重新搜索
    const qqRef = await ensureMvForTrack(makeTrack(), "qqmusic");
    expect(qqRef).toEqual({ source: "qqmusic", vid: "shared-vid" });
    expect(mocks.searchMvs).toHaveBeenCalledTimes(2);
    // 原平台再次解析仍命中自己的缓存
    const again = await ensureMvForTrack(makeTrack(), "netease");
    expect(again).toEqual({ source: "netease", vid: "shared-vid" });
    expect(mocks.searchMvs).toHaveBeenCalledTimes(2);
  });

  it("候选不能冒源：他平台资源被过滤，仅剩冒源候选时不误开且按未命中提示", async () => {
    mocks.searchMvs.mockResolvedValue([mv({ source: "qqmusic", vid: "impostor", title: "晴天" })]);
    const reference = await ensureMvForTrack(makeTrack(), "netease");
    expect(reference).toBeNull();
    expect(mvMatchRequest.value).toBeNull();
    // 真实未命中：notFound 提示来自服务内部
    expect(mocks.toastWarning).toHaveBeenCalledWith("mv.notFound");
  });

  it("候选不能冒源：混合结果只保留所请求平台的资源", async () => {
    mocks.searchMvs.mockResolvedValue([
      mv({ source: "qqmusic", vid: "fake", title: "晴天" }),
      mv({ source: "netease", vid: "real", title: "晴天" }),
    ]);
    const reference = await ensureMvForTrack(makeTrack(), "netease");
    expect(reference).toEqual({ source: "netease", vid: "real" });
  });

  it("openMv 未匹配时不跳转并给出提示", async () => {
    await openMv(makeTrack({ id: "no-match" }));
    expect(routerPush).not.toHaveBeenCalled();
    expect(mocks.toastWarning).toHaveBeenCalledWith("mv.notFound");
  });

  it("临时搜索失败不缓存成无MV，下一次可以重试", async () => {
    mocks.searchMvs.mockRejectedValueOnce(new Error("network failed"));
    mocks.searchMvs.mockResolvedValueOnce([mv({ vid: "retry-vid" })]);
    await expect(ensureMvForTrack(makeTrack())).rejects.toThrow("network failed");
    await expect(ensureMvForTrack(makeTrack())).resolves.toEqual({
      source: "qqmusic",
      vid: "retry-vid",
    });
    expect(mocks.searchMvs).toHaveBeenCalledTimes(2);
  });

  it("新候选请求会结算旧弹窗，不遗留等待中的Promise", async () => {
    mocks.searchMvs.mockResolvedValue([mv({ durationMs: undefined })]);
    const first = ensureMvForTrack(makeTrack({ id: "old" }));
    await flushPromises();
    const second = ensureMvForTrack(makeTrack({ id: "new" }));
    await flushPromises();
    await expect(first).resolves.toBeNull();
    expect(mvMatchRequest.value?.track.id).toBe("new");
    settleMvMatch(null);
    await expect(second).resolves.toBeNull();
  });

  it("重复打开时旧搜索迟到不能覆盖最新MV导航", async () => {
    let finish!: (value: MvInfo[]) => void;
    mocks.searchMvs.mockImplementationOnce(
      () =>
        new Promise<MvInfo[]>((resolve) => {
          finish = resolve;
        }),
    );
    const first = openMv(makeTrack({ id: "old" }));
    await openMv(makeTrack({ id: "new", mvVid: "new-vid" }));
    finish([mv({ vid: "old-vid" })]);
    await first;
    expect(routerPush).toHaveBeenCalledTimes(1);
    expect(routerPush).toHaveBeenCalledWith({
      name: "mv",
      params: { source: "qqmusic", vid: "new-vid" },
    });
  });

  it("openMv 旧模糊搜索晚于新直接导航时，不弹候选框", async () => {
    let finish!: (value: MvInfo[]) => void;
    mocks.searchMvs.mockImplementationOnce(
      () =>
        new Promise<MvInfo[]>((resolve) => {
          finish = resolve;
        }),
    );
    const stale = openMv(makeTrack({ id: "stale" }));
    // 新打开携带已知 vid，直接路由完成
    await openMv(makeTrack({ id: "fresh", mvVid: "fresh-vid" }));
    // 旧搜索迟到且为模糊候选（时长缺失走弹窗路径）
    finish([mv({ vid: "stale-vid", durationMs: undefined })]);
    await stale;
    expect(routerPush).toHaveBeenCalledTimes(1);
    expect(mvMatchRequest.value).toBeNull();
    // 迟到请求被守卫丢弃：不弹候选也不误报未命中
    expect(mocks.toastWarning).not.toHaveBeenCalled();
  });

  it("候选确认不接受列表外引用", async () => {
    mocks.searchMvs.mockResolvedValue([mv({ durationMs: undefined })]);
    const pending = ensureMvForTrack(makeTrack());
    await flushPromises();
    settleMvMatch(refOf("qqmusic", "not-offered"));
    await expect(pending).resolves.toBeNull();
  });

  it("候选确认不接受跨平台冒用（列表内 vid 但平台不符）", async () => {
    mocks.searchMvs.mockResolvedValue([mv({ durationMs: undefined })]);
    const pending = ensureMvForTrack(makeTrack());
    await flushPromises();
    expect(mvMatchRequest.value?.candidates).toHaveLength(1);
    // 同 vid 但声明为其他平台：身份不符，按取消处理
    settleMvMatch(refOf("netease", "vid-1"));
    await expect(pending).resolves.toBeNull();
    expect(mvMatchRequest.value).toBeNull();
    expect(mocks.toastWarning).not.toHaveBeenCalled();
  });
});
