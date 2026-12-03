import { shallowRef } from "vue";
import i18n from "@/i18n";
import { toast } from "@/composables/useToast";
import { searchMvs } from "@/apis/mv";
import { normalize, pickBestCandidate, type LyricCandidate } from "@shared/utils/candidateMatch";
import { isPlatform, type Platform } from "@shared/types/platform";
import { isMvPlaybackPlatform, mvKey, type MvInfo, type MvReference } from "@shared/types/mv";
import type { Track } from "@shared/types/player";

/** 弹窗内的跨平台 MV 候选 */
export interface MvCandidateOption extends MvReference {
  title: string;
  artist: string;
  duration?: number;
  cover?: string;
}

type MvResolution =
  | { kind: "reference"; reference: MvReference }
  | { kind: "miss" }
  | { kind: "ambiguous"; candidates: MvCandidateOption[] };

const resolutionCache = new Map<string, MvResolution>();
const inFlight = new Map<string, Promise<MvResolution>>();
const RESOLUTION_CACHE_LIMIT = 256;
let navigationEpoch = 0;
let cacheEpoch = 0;

/** 候选选择请求；被新请求取代时结算旧请求 */
export const mvMatchRequest = shallowRef<{
  track: Track;
  source: Platform;
  trackTitle: string;
  candidates: MvCandidateOption[];
  resolve: (reference: MvReference | null) => void;
} | null>(null);

/** 平台与曲目信息组成匹配缓存键
 * @param track - 当前曲目
 * @param source - 目标 MV 平台
 * @returns 缓存键
 */
const cacheKey = (track: Track, source: Platform): string =>
  JSON.stringify([
    source,
    track.source,
    track.id,
    track.title,
    track.artists.map((artist) => artist.name),
    track.duration,
  ]);

/** 保存有限数量的解析结论
 * @param key - 缓存键
 * @param value - 解析结论
 */
const cacheResolution = (key: string, value: MvResolution): void => {
  resolutionCache.delete(key);
  resolutionCache.set(key, value);
  if (resolutionCache.size > RESOLUTION_CACHE_LIMIT) {
    const oldest = resolutionCache.keys().next().value;
    if (oldest !== undefined) resolutionCache.delete(oldest);
  }
};

/** 生成同曲匹配使用的轻量曲目
 * @param info - MV 展示信息
 * @returns 不进入音乐队列的匹配对象
 */
export const mvInfoToTrack = (info: MvInfo): Track => ({
  id: info.vid,
  source: info.source,
  title: info.title,
  artists: info.artists,
  duration: info.durationMs ?? 0,
  cover: info.cover,
  mvRef: { source: info.source, vid: info.vid },
});

/** 判断候选是否严格同曲，保留已有的时长和歌手门槛
 * @param candidate - 搜索候选
 * @param track - 目标曲目
 * @returns 是否无需再次确认
 */
const isStrictSameSong = (candidate: LyricCandidate<MvInfo>, track: Track): boolean =>
  normalize(candidate.name) === normalize(track.title) &&
  candidate.duration != null &&
  track.duration > 0 &&
  Math.abs(candidate.duration - track.duration) <= 5000 &&
  track.artists.some((artist) => normalize(artist.name) === normalize(candidate.artist));

/** 在指定平台搜索并筛选可信的同曲候选
 * @param track - 目标曲目
 * @param source - MV 平台
 * @returns 可缓存的解析结论
 */
const resolveBySearch = async (track: Track, source: Platform): Promise<MvResolution> => {
  const keywords = [track.title, track.artists.map((artist) => artist.name).join(" ")]
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" ");
  const results = await searchMvs(source, keywords);
  // MV 可能包含片头片尾，时长仅用于免确认直开，不剔除同名同歌手版本
  const matchingTrack = { ...track, duration: 0 };
  const seen = new Set<string>();
  const candidates = results
    .filter((info) => {
      if (info.source !== source || !info.vid || seen.has(mvKey(info))) return false;
      seen.add(mvKey(info));
      return true;
    })
    .map((info): LyricCandidate<MvInfo> => ({
      name: info.title,
      artist: info.artists.map((artist) => artist.name).join(" / "),
      duration: info.durationMs,
      extra: info,
    }))
    .filter((candidate) => pickBestCandidate([candidate], matchingTrack) !== null);
  const best = pickBestCandidate(candidates, matchingTrack);
  if (!best) return { kind: "miss" };
  if (isStrictSameSong(best, track)) {
    const second = pickBestCandidate(
      candidates.filter((candidate) => mvKey(candidate.extra) !== mvKey(best.extra)),
      matchingTrack,
    );
    if (!second || !isStrictSameSong(second, track)) {
      return { kind: "reference", reference: { source, vid: best.extra.vid } };
    }
  }
  const sorted = [...candidates].sort((left, right) =>
    left === best ? -1 : right === best ? 1 : 0,
  );
  return {
    kind: "ambiguous",
    candidates: sorted.map((candidate) => ({
      source,
      vid: candidate.extra.vid,
      title: candidate.name,
      artist: candidate.artist,
      duration: candidate.duration,
      cover: candidate.extra.cover,
    })),
  };
};

/** 从缓存结论返回资源，歧义时创建候选弹窗
 * @param resolution - 已有解析结论
 * @param track - 目标曲目
 * @param source - 搜索平台
 * @returns 选择的资源或空值
 */
const resolveCached = (
  resolution: MvResolution,
  track: Track,
  source: Platform,
): Promise<MvReference | null> => {
  if (resolution.kind === "reference") return Promise.resolve(resolution.reference);
  if (resolution.kind === "miss") {
    toast.warning(i18n.global.t("mv.notFound"));
    return Promise.resolve(null);
  }
  const previous = mvMatchRequest.value;
  mvMatchRequest.value = null;
  previous?.resolve(null);
  return new Promise((resolve) => {
    mvMatchRequest.value = {
      track,
      source,
      trackTitle: track.title,
      candidates: resolution.candidates,
      resolve,
    };
  });
};

/** 解析歌曲的 MV，默认优先歌曲所属平台；本地歌曲使用 QQ
 * @param track - 目标曲目
 * @param preferredSource - 用户明确选中的平台
 * @param isCurrent - 请求是否仍属于当前页面
 * @returns 平台与视频 ID，无匹配或取消返回空值
 */
export const ensureMvForTrack = async (
  track: Track,
  preferredSource?: Platform,
  isCurrent: () => boolean = () => true,
): Promise<MvReference | null> => {
  if (!isCurrent()) return null;
  if (preferredSource && !isMvPlaybackPlatform(preferredSource)) {
    toast.warning(i18n.global.t("mv.platformUnavailable"));
    return null;
  }
  const source =
    preferredSource ??
    (isPlatform(track.source) && isMvPlaybackPlatform(track.source) ? track.source : "qqmusic");
  if (track.mvRef?.source === source && track.mvRef.vid) return track.mvRef;
  if (source === "qqmusic" && track.mvVid) return { source, vid: track.mvVid };
  const key = cacheKey(track, source);
  const epoch = cacheEpoch;
  const cached = resolutionCache.get(key);
  if (cached) return resolveCached(cached, track, source);
  const pending = inFlight.get(key);
  if (pending) {
    const resolution = await pending;
    return epoch === cacheEpoch && isCurrent() ? resolveCached(resolution, track, source) : null;
  }
  const task = resolveBySearch(track, source).finally(() => {
    if (inFlight.get(key) === task) inFlight.delete(key);
  });
  inFlight.set(key, task);
  const resolution = await task;
  if (epoch !== cacheEpoch || !isCurrent()) return null;
  cacheResolution(key, resolution);
  return resolveCached(resolution, track, source);
};

/** 结算候选选择，只接受当前列表中的完整平台身份
 * @param reference - 用户选择的资源，空值表示取消
 */
export const settleMvMatch = (reference: MvReference | null): void => {
  const request = mvMatchRequest.value;
  if (!request) return;
  mvMatchRequest.value = null;
  const selected =
    reference && request.candidates.some((candidate) => mvKey(candidate) === mvKey(reference))
      ? { source: reference.source, vid: reference.vid }
      : null;
  if (selected)
    cacheResolution(cacheKey(request.track, request.source), {
      kind: "reference",
      reference: selected,
    });
  request.resolve(selected);
};

/** 打开 MV 页面，迟到搜索不得拉回已离开的页面
 * @param track - 目标曲目
 * @param preferredSource - 用户选择的 MV 平台
 */
export const openMv = async (track: Track, preferredSource?: Platform): Promise<void> => {
  const epoch = ++navigationEpoch;
  const origin = window.location.hash;
  try {
    const reference = await ensureMvForTrack(
      track,
      preferredSource,
      () => epoch === navigationEpoch && origin === window.location.hash,
    );
    if (epoch !== navigationEpoch || origin !== window.location.hash) return;
    if (!reference) return;
    const { default: router } = await import("@/router");
    if (epoch === navigationEpoch && origin === window.location.hash) {
      await router.push({ name: "mv", params: { source: reference.source, vid: reference.vid } });
    }
  } catch {
    if (epoch === navigationEpoch && origin === window.location.hash) {
      toast.warning(i18n.global.t("mv.matchFailed"));
    }
  }
};

/** 清空匹配状态并取消未结算候选 */
export const clearMvResolutionCache = (): void => {
  navigationEpoch++;
  cacheEpoch++;
  resolutionCache.clear();
  inFlight.clear();
  const pending = mvMatchRequest.value;
  mvMatchRequest.value = null;
  pending?.resolve(null);
};
