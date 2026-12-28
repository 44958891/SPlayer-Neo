import type { Ref } from "vue";
import type { LibraryQuickSearchResult } from "@shared/types/library";

const EMPTY_LOCAL: LibraryQuickSearchResult = { tracks: [], albums: [], artists: [] };

/** 本地分组搜索防抖间隔（毫秒），明显低于在线建议，保证输入手感即时 */
const LOCAL_DEBOUNCE_MS = 150;

/**
 * 顶栏搜索窗的本地曲库分组搜索：防抖 + 代次保护，结果条数由主进程限制
 * @param keyword - 去除首尾空白后的输入
 * @param enabled - 搜索窗是否打开，关闭时清空结果并丢弃在途请求
 * @returns 本地歌曲 / 专辑 / 歌手结果
 */
export const useLocalQuickSearch = (keyword: Ref<string>, enabled: Ref<boolean>) => {
  const localResult = shallowRef<LibraryQuickSearchResult>(EMPTY_LOCAL);
  /** 请求代次，关键词 / 开关 / 卸载变化时递增，响应须与当前代次一致才落地 */
  let epoch = 0;

  const loadLocal = useDebounceFn(async (word: string, requestEpoch: number) => {
    // 防抖等待期间已关闭或已过期则不再发请求
    if (!enabled.value || requestEpoch !== epoch) return;
    try {
      const res = await window.api.library.quickSearch(word);
      // A→B→A 的旧 A 响应不得覆盖新 A
      if (requestEpoch !== epoch || !enabled.value) return;
      localResult.value = res.success && res.data ? res.data : EMPTY_LOCAL;
    } catch (err) {
      console.warn("[NavSearch] local search failed:", err);
    }
  }, LOCAL_DEBOUNCE_MS);

  watch([keyword, enabled], ([word, on]) => {
    epoch++;
    // 输入变化即清空旧结果，避免展示与当前关键词无关的内容
    localResult.value = EMPTY_LOCAL;
    if (!word || !on) return;
    loadLocal(word, epoch);
  });

  // 卸载后推进代次，在途响应一律丢弃
  if (getCurrentScope()) onScopeDispose(() => epoch++);

  return { localResult };
};
