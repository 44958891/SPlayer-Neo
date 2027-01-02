/**
 * 本地歌手官方头像解析编排
 *
 * 与主进程 artistAvatar* 通道交互的唯一 renderer 入口：
 * - lookup 快路径：持久记录立即上屏，不发网络
 * - 可见优先队列：默认只入队可见项，outstanding 保持小批量让后到的可见项能插前；
 *   全量补齐仅在用户手动触发时重建队列
 * - 事件驱动：每个终态事件立即写入 library store 并 fan-out 给订阅者
 * - 取消安全：outstanding 按 key 记账（非计数器），取消后旧事件不扣减新队列
 */

import type { Track } from "@shared/types/player";
import type {
  ArtistAvatarCandidate,
  ArtistAvatarQueueRequest,
  ArtistAvatarRecord,
  ArtistAvatarSearchRequest,
  ArtistAvatarTrackRef,
  KnownArtistIdentity,
} from "@shared/types/artistAvatar";
import { useLibraryStore } from "@/stores/library";
import { useUserStore } from "@/stores/user";

/** 前端 outstanding 上限：backend 全局并发 2，少量余量喂管道同时保留可见插队能力 */
const OUTSTANDING_CAP = 4;

type ResolveListener = (record: ArtistAvatarRecord) => void;
type QueueErrorListener = (key: string) => void;

/** 未入队请求，数组顺序即优先级（可见优先） */
let pendingQueue: ArtistAvatarQueueRequest[] = [];
/** 已发主进程未收到终态的 key 集合（同名单飞） */
const outstanding = new Set<string>();
/** 可见调度收到无图终态后短暂冷却，避免记录更新触发列表重算并循环入队 */
const visibleRetryAt = new Map<string, number>();
/** 会话级事件订阅只装一次，deactivate 不解除 */
let subscribed = false;
const listeners = new Set<ResolveListener>();
const errorListeners = new Set<QueueErrorListener>();

/** 规范化歌手名（与主进程 key 规则一致：trim + lower） */
const normalizeName = (name: string): string => name.trim().toLowerCase();

/** 订阅主进程终态事件：入库、按 key 出账、补位泵入、fan-out */
const ensureSubscription = (): void => {
  if (subscribed) return;
  subscribed = true;
  window.api.library.onArtistAvatarResolved((record) => {
    if (!record.avatar) {
      visibleRetryAt.delete(record.key);
      visibleRetryAt.set(record.key, Date.now() + 10 * 60 * 1000);
      if (visibleRetryAt.size > 2048) visibleRetryAt.delete(visibleRetryAt.keys().next().value!);
    } else {
      visibleRetryAt.delete(record.key);
    }
    useLibraryStore().applyArtistAvatarRecord(record);
    outstanding.delete(record.key);
    pump();
    for (const listener of listeners) listener(record);
  });
};

/**
 * 把 pending 请求按 outstanding 余量泵入主进程队列
 *
 * 入队失败的 key 明确出账并广播错误，防止等待不会到来的终态事件
 */
const pump = (): void => {
  const store = useLibraryStore();
  while (outstanding.size < OUTSTANDING_CAP && pendingQueue.length > 0) {
    const request = pendingQueue.shift()!;
    const key = normalizeName(request.name);
    if (!key) continue;
    // 事件可能已先行写入记录：已满足的项不再排队等待（stale 保持排队走 revalidate）
    if (!needsVisibleRefresh(store, key)) {
      const record = store.getArtistAvatarRecord(key);
      if (record && record.status !== "pending") {
        for (const listener of listeners) listener(record);
        continue;
      }
      // lookup 读到的 pending 仍需向主进程登记，合并在途任务的终态
    }
    // 同名单飞：在途请求的终态事件同时覆盖新请求
    if (outstanding.has(key)) continue;
    outstanding.add(key);
    window.api.library
      .artistAvatarQueue([request])
      .then((res) => {
        if (!res.success) failOutstanding(key);
      })
      .catch(() => failOutstanding(key));
  }
};

/** 入队失败处理：key 出账并通知订阅者，管道继续前进 */
const failOutstanding = (key: string): void => {
  outstanding.delete(key);
  pump();
  for (const listener of errorListeners) listener(key);
};

/** 网易收藏歌手严格同名时提供已知身份；来源为网易订阅列表，不整包下发 */
const findPreferredIdentity = (name: string): KnownArtistIdentity | undefined => {
  const { artists } = useUserStore();
  if (artists.length === 0) return undefined;
  const key = normalizeName(name);
  const hit = artists.find((artist) => artist.id && normalizeName(artist.name) === key);
  return hit?.id ? { platform: "netease", id: hit.id } : undefined;
};

/** 代表曲/专辑索引项 */
interface RepresentativeMeta {
  representativeTracks: ArtistAvatarTrackRef[];
  representativeAlbums: string[];
}

/** 代表曲索引按 tracks 数组引用缓存：批量 643 名只做一次全库扫描，不保留 TrackDetail */
const repIndexCache = new WeakMap<Track[], Map<string, RepresentativeMeta>>();

/** 单次扫描曲库，构建 name key → 代表曲（时长最长 3 首）与代表专辑（≤5）索引 */
const getRepresentativeIndex = (): Map<string, RepresentativeMeta> => {
  const tracks = useLibraryStore().tracks;
  const cached = repIndexCache.get(tracks);
  if (cached) return cached;
  const byArtist = new Map<string, Track[]>();
  for (const track of tracks) {
    const seenArtists = new Set<string>();
    for (const artist of track.artists) {
      const key = normalizeName(artist.name);
      if (!key || seenArtists.has(key)) continue;
      seenArtists.add(key);
      const list = byArtist.get(key);
      if (list) list.push(track);
      else byArtist.set(key, [track]);
    }
  }
  const index = new Map<string, RepresentativeMeta>();
  for (const [key, list] of byArtist) {
    const top = [...list].sort((a, b) => (b.duration ?? 0) - (a.duration ?? 0)).slice(0, 3);
    const albums = [
      ...new Set(list.map((track) => track.album?.name).filter((n): n is string => !!n)),
    ].slice(0, 5);
    index.set(key, {
      representativeTracks: top.map((track) => ({
        name: track.title,
        album: track.album?.name,
        duration: track.duration,
      })),
      representativeAlbums: albums,
    });
  }
  repIndexCache.set(tracks, index);
  return index;
};

/** 取该歌手的代表曲/专辑；曲库无此名时回空 */
const collectRepresentative = (name: string): RepresentativeMeta =>
  getRepresentativeIndex().get(normalizeName(name)) ?? {
    representativeTracks: [],
    representativeAlbums: [],
  };

/** 组装解析请求：代表曲/专辑 + 收藏网易身份 */
const buildRequest = (name: string): ArtistAvatarQueueRequest => {
  const request: ArtistAvatarQueueRequest = { name };
  const preferred = findPreferredIdentity(name);
  if (preferred) request.preferred = preferred;
  const representative = collectRepresentative(name);
  if (representative.representativeTracks.length > 0) {
    request.representativeTracks = representative.representativeTracks;
  }
  if (representative.representativeAlbums.length > 0) {
    request.representativeAlbums = representative.representativeAlbums;
  }
  return request;
};

/** 批量补齐判定：无记录，或未锁定且终态无图（stale 有图不算缺失，缺失计数同口径） */
const needsResolve = (store: ReturnType<typeof useLibraryStore>, name: string): boolean => {
  const record = store.getArtistAvatarRecord(name);
  return !record || (!record.locked && record.status === "missing");
};

/**
 * 可见调度判定：缺失待补之外，stale 未锁定也要入队——
 * backend 对 stale 旧图立即 serve 并发 revalidate 事件，30d 过期因此能被刷新
 */
const needsVisibleRefresh = (store: ReturnType<typeof useLibraryStore>, name: string): boolean => {
  const record = store.getArtistAvatarRecord(name);
  return !record || (!record.locked && (record.status === "missing" || record.status === "stale"));
};

/**
 * 快路径：批量查持久记录并立即写入 store（不发网络，不排队）
 * @param names - 歌手名列表
 * @returns key → 记录映射；IPC 失败时抛错
 */
export const lookupRecords = async (
  names: string[],
): Promise<Record<string, ArtistAvatarRecord>> => {
  if (names.length === 0) return {};
  ensureSubscription();
  const res = await window.api.library.artistAvatarLookup(names);
  if (!res.success || !res.data) throw new Error(res.error ?? "artistAvatarLookup failed");
  const store = useLibraryStore();
  store.applyArtistAvatarRecords(res.data);
  return res.data;
};

/**
 * 把可见调度项追加进 pending 队列（缺失待补 + stale 未锁定的 revalidate）
 * @param names - 待解析歌手名（展示顺序），重复与在途项自动跳过
 */
export const enqueueMissing = (names: string[]): void => {
  ensureSubscription();
  const store = useLibraryStore();
  const known = new Set(pendingQueue.map((request) => normalizeName(request.name)));
  const additions: ArtistAvatarQueueRequest[] = [];
  for (const name of names) {
    const key = normalizeName(name);
    if (!key || known.has(key) || outstanding.has(key)) continue;
    if ((visibleRetryAt.get(key) ?? 0) > Date.now()) continue;
    if (!needsVisibleRefresh(store, name)) continue;
    known.add(key);
    additions.push(buildRequest(name));
  }
  if (additions.length === 0) return;
  pendingQueue.push(...additions);
  pump();
};

/**
 * 可见优先：把可见项提到 pending 队首，其余保持原相对顺序
 * @param names - 当前可见的歌手名（展示顺序）
 */
export const prioritizeVisible = (names: string[]): void => {
  if (pendingQueue.length === 0 || names.length === 0) return;
  const visible = new Set(names.map(normalizeName));
  const head = pendingQueue.filter((request) => visible.has(normalizeName(request.name)));
  if (head.length === 0) return;
  pendingQueue = [
    ...head,
    ...pendingQueue.filter((request) => !visible.has(normalizeName(request.name))),
  ];
};

/**
 * 用户手动批量补齐：pending 队列重建为全部缺失项（展示顺序），逐一泵入
 * @param names - 全量歌手名（展示顺序）
 */
export const startBatch = (names: string[]): void => {
  ensureSubscription();
  const store = useLibraryStore();
  pendingQueue = dedupeQueue(
    names.filter((name) => needsResolve(store, name)).map((name) => buildRequest(name)),
  );
  pump();
};

/** 按 key 去重，保留首次出现位置 */
const dedupeQueue = (requests: ArtistAvatarQueueRequest[]): ArtistAvatarQueueRequest[] => {
  const seen = new Set<string>();
  return requests.filter((request) => {
    const key = normalizeName(request.name);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * 取消继续排队：丢弃未入队项并通知主进程停队
 *
 * outstanding 记账清空，在途项的迟到事件只入库、不影响后续代次的记账
 */
export const cancelQueue = async (): Promise<void> => {
  pendingQueue = [];
  outstanding.clear();
  await window.api.library.artistAvatarCancelQueue();
};

/**
 * 单个歌手解析（歌手页用）：先查持久记录，缺图或 stale 未锁定再走主进程单条解析
 * （stale 由 backend 旧图立即 serve 并发 revalidate 事件，不阻塞页面）
 * @param name - 歌手显示名
 * @returns 最新记录；无图时 status 为 missing
 */
export const resolveSingle = async (name: string): Promise<ArtistAvatarRecord | null> => {
  const store = useLibraryStore();
  const existing = store.getArtistAvatarRecord(name);
  // 手动锁定或 ready 有图不再触发；stale 无锁定继续走解析触发 revalidate
  if (existing && (existing.locked || (existing.avatar && existing.status === "ready"))) {
    return existing;
  }
  ensureSubscription();
  const res = await window.api.library.artistAvatarResolve(buildRequest(name));
  const record = res.success && res.data ? res.data : null;
  if (record) store.applyArtistAvatarRecord(record);
  return record ?? existing ?? null;
};

/**
 * 强制刷新单个歌手头像（右键刷新）：覆盖裁决由 backend 按 revision 权威处理
 * @param name - 歌手显示名
 * @returns 刷新后的记录；IPC 失败时抛错
 */
export const refreshRecord = async (name: string): Promise<ArtistAvatarRecord | null> => {
  ensureSubscription();
  const res = await window.api.library.artistAvatarRefresh(name, buildRequest(name));
  if (!res.success) throw new Error(res.error ?? "artistAvatarRefresh failed");
  const record = res.data ?? null;
  if (record) useLibraryStore().applyArtistAvatarRecord(record);
  return record;
};

/**
 * 获取官方候选（右键"更换头像"用），renderer 只见身份与平台侧展示信息
 * @param name - 歌手显示名
 * @param excludeIds - 排除的平台歌手 ID（如当前已用来源）
 * @returns 候选列表；IPC 失败时抛错供 UI 重试
 */
export const getCandidates = async (
  name: string,
  excludeIds: string[] = [],
): Promise<ArtistAvatarCandidate[]> => {
  ensureSubscription();
  const base = buildRequest(name);
  const request: ArtistAvatarSearchRequest = {
    name: base.name,
    aliases: base.aliases,
    representativeTracks: base.representativeTracks,
    representativeAlbums: base.representativeAlbums,
    excludeIds,
    limit: 24,
  };
  const res = await window.api.library.artistAvatarGetCandidates(request);
  if (!res.success) throw new Error(res.error ?? "artistAvatarGetCandidates failed");
  return res.data ?? [];
};

/**
 * 应用候选：主进程按身份重取详情并落盘，置为手动锁定
 * @param name - 歌手显示名
 * @param candidate - 平台候选身份
 * @returns 应用后的记录；IPC 失败时抛错
 */
export const applyCandidate = async (
  name: string,
  candidate: ArtistAvatarCandidate,
): Promise<ArtistAvatarRecord> => {
  ensureSubscription();
  // 只传可序列化身份字段，避免 Vue 响应式候选代理在 IPC 克隆阶段失败
  const identity = { platform: candidate.platform, id: candidate.id, name: candidate.name };
  const res = await window.api.library.artistAvatarApplyCandidate(name, identity);
  if (!res.success || !res.data) throw new Error(res.error ?? "artistAvatarApplyCandidate failed");
  useLibraryStore().applyArtistAvatarRecord(res.data);
  return res.data;
};

/**
 * 弹主进程文件选择器挑本地图片作为头像（复制进持久目录，手动锁定）
 * @param name - 歌手显示名
 * @returns 应用后的记录；用户取消为 null；IPC 失败时抛错
 */
export const pickLocalImage = async (name: string): Promise<ArtistAvatarRecord | null> => {
  ensureSubscription();
  const res = await window.api.library.artistAvatarPickLocal(name);
  if (!res.success) throw new Error(res.error ?? "artistAvatarPickLocal failed");
  const record = res.data ?? null;
  if (record) useLibraryStore().applyArtistAvatarRecord(record);
  return record;
};

/**
 * 设置手动锁定：锁定后自动结果不覆盖，手动替换仍可明确覆盖
 * @param name - 歌手显示名
 * @param locked - 是否锁定
 * @returns 更新后的记录；IPC 失败时抛错
 */
export const setLocked = async (
  name: string,
  locked: boolean,
): Promise<ArtistAvatarRecord | null> => {
  ensureSubscription();
  const res = await window.api.library.artistAvatarSetLocked(name, locked);
  if (!res.success) throw new Error(res.error ?? "artistAvatarSetLocked failed");
  const record = res.data ?? null;
  if (record) useLibraryStore().applyArtistAvatarRecord(record);
  return record;
};

/**
 * 订阅解析终态事件（页面进度/弹窗结算用）
 * @param listener - 每条终态记录回调
 * @returns 取消订阅函数
 */
export const onResolved = (listener: ResolveListener): (() => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/**
 * 订阅入队失败事件（进度结算兜底用）
 * @param listener - 失败的歌手 key 回调
 * @returns 取消订阅函数
 */
export const onQueueError = (listener: QueueErrorListener): (() => void) => {
  errorListeners.add(listener);
  return () => errorListeners.delete(listener);
};

/** 测试钩子：读取当前泵状态 */
export const getQueueState = (): { pending: number; outstanding: number } => ({
  pending: pendingQueue.length,
  outstanding: outstanding.size,
});

/** 测试钩子：重置模块状态 */
export const resetForTest = (): void => {
  pendingQueue = [];
  outstanding.clear();
  subscribed = false;
  visibleRetryAt.clear();
  listeners.clear();
  errorListeners.clear();
};
