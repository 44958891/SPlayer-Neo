import type { MvFavorite, MvInfo, MvReference } from "@shared/types/mv";
import { mvKey } from "@shared/types/mv";

/**
 * MV 收藏 store
 *
 * 收藏持久在主进程（window.api.mv），renderer 持有唯一列表快照：
 * load 单飞复用在途请求；增删只在写成功后更新列表并递增 generation，
 * 保证在途 load 的过期快照不会回滚用户刚完成的变更。
 * 收藏身份为 (source, vid) 复合键，去重与在途标记都按 mvKey 组合键进行，
 * 同 vid 的不同平台收藏互不冲突；列表保持浅引用，增删整体替换数组
 */
export const useMvFavoritesStore = defineStore("mvFavorites", () => {
  /** 收藏列表 */
  const favorites = shallowRef<MvFavorite[]>([]);
  /** 首次加载成功完成 */
  const initialized = ref(false);
  /** load 进行中 */
  const loading = ref(false);

  /** 在途 load 的共享 Promise，并发调用复用同一请求 */
  let loadPromise: Promise<void> | null = null;
  /** 本地变更代数：写成功递增，使在途 load 的结果过期作废 */
  let generation = 0;
  /** 在途写操作键（mvKey 组合键），并发重复请求去重 */
  const pendingOps = new Set<string>();

  /**
   * 加载收藏列表
   * @returns 单飞的加载 Promise；失败时抛出且不置 initialized，可重试
   */
  const load = (): Promise<void> => {
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      const gen = generation;
      loading.value = true;
      try {
        const list = await window.api.mv.listFavorites();
        if (gen === generation) favorites.value = list;
        initialized.value = true;
      } finally {
        loading.value = false;
        loadPromise = null;
      }
    })();
    return loadPromise;
  };

  /**
   * 收藏 MV；未初始化时先等待单飞 load，
   * 避免在途快照里的磁盘已有项被本次写入后的过期结果丢弃
   * @param info - MV 展示信息（含来源平台，不含短期播放地址）
   * @returns 写成功返回新记录；同平台已收藏或在途重复时不发请求，返回 null
   */
  const add = async (info: MvInfo): Promise<MvFavorite | null> => {
    if (!initialized.value) await load();
    const key = mvKey(info);
    if (isFavorite(info) || pendingOps.has(key)) return null;
    pendingOps.add(key);
    try {
      const created = await window.api.mv.addFavorite(info);
      favorites.value = [created, ...favorites.value.filter((item) => mvKey(item) !== key)];
      generation++;
      return created;
    } finally {
      pendingOps.delete(key);
    }
  };

  /**
   * 取消收藏；未初始化时先等待单飞 load，确保按完整列表判断存在性
   * @param reference - MV 身份（来源平台 + vid）
   * @returns 未收藏或在途重复时不发请求；写失败抛出并保持原列表
   */
  const remove = async (reference: MvReference): Promise<void> => {
    if (!initialized.value) await load();
    const key = mvKey(reference);
    if (!isFavorite(reference) || pendingOps.has(key)) return;
    pendingOps.add(key);
    try {
      await window.api.mv.removeFavorite(reference);
      favorites.value = favorites.value.filter((item) => mvKey(item) !== key);
      generation++;
    } finally {
      pendingOps.delete(key);
    }
  };

  /**
   * 判断 MV 是否已收藏，仅按 (source, vid) 组合键精确匹配，不做跨源 vid 兜底
   * @param reference - MV 身份（来源平台 + vid）
   * @returns 是否已收藏
   */
  const isFavorite = (reference: MvReference): boolean => {
    const key = mvKey(reference);
    return favorites.value.some((item) => mvKey(item) === key);
  };

  return { favorites, initialized, loading, load, add, remove, isFavorite };
});
