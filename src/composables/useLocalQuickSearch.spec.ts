import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { ref, nextTick } from "vue";
import type { IpcResponse } from "@shared/types/player";
import type { LibraryQuickSearchResult } from "@shared/types/library";
import { useLocalQuickSearch } from "./useLocalQuickSearch";

const quickSearch = vi.fn();

/** 手工控制解析时机的 IpcResponse 延迟对象 */
const deferred = () => {
  let resolve!: (v: IpcResponse<LibraryQuickSearchResult>) => void;
  const promise = new Promise<IpcResponse<LibraryQuickSearchResult>>((r) => (resolve = r));
  return { promise, resolve };
};

/** 刷新微任务队列，让已 resolve 的 promise 落到组件状态 */
const flush = async (): Promise<void> => {
  await nextTick();
  await nextTick();
};

const resultOf = (id: string): IpcResponse<LibraryQuickSearchResult> => ({
  success: true,
  data: { tracks: [{ id } as any], albums: [], artists: [] },
});

beforeEach(() => {
  Object.assign(window, { api: { library: { quickSearch } } });
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("本地分组搜索 composable", () => {
  it("输入关键词后防抖查询并写入结果", async () => {
    quickSearch.mockResolvedValue(resultOf("t1"));
    const keyword = ref("");
    const enabled = ref(true);
    const { localResult } = useLocalQuickSearch(keyword, enabled);

    keyword.value = "周";
    await nextTick();
    vi.advanceTimersByTime(150);
    await flush();

    expect(quickSearch).toHaveBeenCalledTimes(1);
    expect(quickSearch).toHaveBeenCalledWith("周");
    expect(localResult.value.tracks[0]?.id).toBe("t1");
  });

  it("A→B→A 时代次推进，旧 A 响应不得覆盖新 A", async () => {
    const first = deferred();
    const second = deferred();
    const third = deferred();
    quickSearch
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise)
      .mockImplementationOnce(() => third.promise);
    const keyword = ref("");
    const enabled = ref(true);
    const { localResult } = useLocalQuickSearch(keyword, enabled);

    keyword.value = "a";
    await nextTick();
    vi.advanceTimersByTime(150);
    await flush();
    keyword.value = "b";
    await nextTick();
    vi.advanceTimersByTime(150);
    await flush();
    keyword.value = "a";
    await nextTick();
    vi.advanceTimersByTime(150);
    await flush();
    expect(quickSearch).toHaveBeenCalledTimes(3);

    // 后到的第三代次先落地，再回来的第一代次（旧 A）不得覆盖
    third.resolve(resultOf("new-a"));
    first.resolve(resultOf("old-a"));
    await flush();

    expect(localResult.value.tracks).toHaveLength(1);
    expect(localResult.value.tracks[0]?.id).toBe("new-a");
  });

  it("弹窗关闭清空结果并丢弃在途响应", async () => {
    const pending = deferred();
    quickSearch.mockImplementation(() => pending.promise);
    const keyword = ref("");
    const enabled = ref(true);
    const { localResult } = useLocalQuickSearch(keyword, enabled);

    keyword.value = "a";
    await nextTick();
    vi.advanceTimersByTime(150);
    await flush();
    expect(quickSearch).toHaveBeenCalledTimes(1);

    enabled.value = false;
    await nextTick();
    expect(localResult.value.tracks).toHaveLength(0);

    pending.resolve(resultOf("late"));
    await flush();
    expect(localResult.value.tracks).toHaveLength(0);
  });

  it("失败与空关键词不写入结果", async () => {
    quickSearch.mockResolvedValue({ success: false, error: "UNKNOWN" });
    const keyword = ref("");
    const enabled = ref(true);
    const { localResult } = useLocalQuickSearch(keyword, enabled);

    keyword.value = "a";
    await nextTick();
    vi.advanceTimersByTime(150);
    await flush();
    expect(localResult.value.tracks).toHaveLength(0);

    keyword.value = "";
    await nextTick();
    vi.advanceTimersByTime(150);
    await flush();
    expect(quickSearch).toHaveBeenCalledTimes(1);
  });

  it("IPC 抛错时不崩溃且保持空结果", async () => {
    quickSearch.mockRejectedValue(new Error("boom"));
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const keyword = ref("");
    const enabled = ref(true);
    const { localResult } = useLocalQuickSearch(keyword, enabled);

    keyword.value = "a";
    await nextTick();
    vi.advanceTimersByTime(150);
    await flush();

    expect(localResult.value.tracks).toHaveLength(0);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
