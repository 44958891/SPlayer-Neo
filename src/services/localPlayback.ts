import type { Track } from "@shared/types/player";
import { useLibraryStore } from "@/stores/library";
import { buildLocalMatchIndex, findLocalMatches, type LocalMatchIndex } from "@/utils/localMatch";

/**
 * 本地直播匹配服务（renderer 侧）：播放在线曲目时找同曲本地文件，命中直接播本地。
 *
 * 库未加载时单飞触发 useLibraryStore.load（initialized 后不重复，吞错可重试）；
 * 索引按 tracks 数组引用缓存（WeakMap，一库一份）。仅回传 source=local 且
 * path/cueAudioPath 非空的候选，返回库内已存在对象（不克隆，cue* 字段原样保留），
 * 不读文件 bytes，在线 identity 由下游主线程保留。加载失败返回 null 继续在线；
 * 不做全局取消（迟到结果由调用方 guard），skipLocalMatching 由 audioSource 负责。
 */

/** tracks 数组引用 → 匹配索引缓存 */
const indexCache = new WeakMap<Track[], LocalMatchIndex>();

/** 进行中的库加载 Promise：并发调用共用，finally 置空以便失败后可重试 */
let pendingLoad: Promise<boolean> | null = null;

/** 取 tracks 数组对应的匹配索引，缺失时构建并按数组引用缓存 */
const indexFor = (tracks: Track[]): LocalMatchIndex => {
  const cached = indexCache.get(tracks);
  if (cached) return cached;
  const index = buildLocalMatchIndex(tracks);
  indexCache.set(tracks, index);
  return index;
};

/**
 * 确保音乐库已加载：已 initialized 直接放行；未加载时并发共用同一次 load
 * @returns 加载是否成功（load 返回但 initialized 仍为 false 时视为失败）；失败时调用方降级在线
 */
const ensureLibraryLoaded = async (): Promise<boolean> => {
  const library = useLibraryStore();
  if (library.initialized) return true;
  if (!pendingLoad) {
    pendingLoad = Promise.resolve(library.load())
      .then(
        () => library.initialized,
        () => false,
      )
      .finally(() => {
        pendingLoad = null;
      });
  }
  return pendingLoad;
};

/**
 * 为在线曲目查找可直接播放的本地曲目
 * @param online - 在线曲目
 * @returns 库中已存在的本地曲目对象（source=local，cue* 字段原样保留）；未命中或库不可用时返回 null
 */
export const findLocalPlaybackTrack = async (online: Track): Promise<Track | null> => {
  if (!online?.title) return null;
  if (!(await ensureLibraryLoaded())) return null;
  const library = useLibraryStore();
  const tracks = library.tracks;
  if (!tracks?.length) return null;
  const index = indexFor(tracks);
  for (const candidate of findLocalMatches(index, online)) {
    if (candidate.source !== "local") continue;
    // 无实际文件路径（含 CUE 音频路径）的候选不可播，跳过看下一个
    const playable = candidate.path?.trim() || candidate.cueAudioPath?.trim();
    if (!playable) continue;
    return candidate;
  }
  return null;
};
