import localforage from "localforage";
import type { Track, Artist } from "@shared/types/player";
import type { AlbumSummary, ArtistSummary, ScanProgress } from "@shared/types/library";
import type { ArtistAvatarRecord } from "@shared/types/artistAvatar";
import type { Collection } from "@/types/collection";
import type { ArtistProfile, CoverItem } from "@/types/artist";
import { buildFolderTree, countFolders } from "@/utils/folderTree";

const trackDb = localforage.createInstance({ name: "splayer", storeName: "library" });

/** 本地喜欢 id 在 trackDb 内的持久化 key */
const LIKED_IDS_KEY = "liked-ids";

export const useLibraryStore = defineStore("library", () => {
  /** 曲目列表 */
  const tracks = shallowRef<Track[]>([]);
  /** 扫描目录列表 */
  const scanDirs = ref<string[]>([]);
  /** 是否正在扫描 */
  const scanning = ref(false);
  /** 扫描进度 */
  const scanProgress = ref<ScanProgress | null>(null);
  /** 是否已初始化 */
  const initialized = ref(false);
  /** 歌手头像持久记录（key 为规范化歌手名） */
  const artistAvatarRecords = shallowRef<Record<string, ArtistAvatarRecord>>({});
  /** 本地红心 id */
  const likedOrderedIds = shallowRef<string[]>([]);
  /** 本地红心 id 集合 */
  const likedIdSet = shallowRef<Set<string>>(new Set());

  /** 持久化喜欢列表 */
  const persistLiked = (): void => {
    trackDb.setItem(LIKED_IDS_KEY, [...likedOrderedIds.value]).catch(() => {});
  };

  /** 是否已收藏 */
  const isLiked = (trackId: string): boolean => likedIdSet.value.has(trackId);

  /**
   * 切换收藏
   * @param trackId 歌曲 id
   */
  const toggleLike = (trackId: string): boolean => {
    if (!trackId) return false;
    const next = new Set(likedIdSet.value);
    if (next.has(trackId)) {
      next.delete(trackId);
      likedOrderedIds.value = likedOrderedIds.value.filter((id) => id !== trackId);
    } else {
      next.add(trackId);
      likedOrderedIds.value = [trackId, ...likedOrderedIds.value];
    }
    likedIdSet.value = next;
    persistLiked();
    return next.has(trackId);
  };

  /** 标准化歌手名 */
  const normalizeArtistName = (name: string): string => name.trim().toLowerCase();

  /** 展示用头像映射：由持久记录派生，key 为规范化歌手名 */
  const artistAvatars = computed<Record<string, string>>(() => {
    const out: Record<string, string> = {};
    for (const [key, record] of Object.entries(artistAvatarRecords.value)) {
      if (record.avatar) out[key] = record.avatar;
    }
    return out;
  });

  /**
   * 获取歌手头像
   * @param artistName 歌手名
   */
  const getArtistAvatar = (artistName: string): string | undefined => {
    const key = normalizeArtistName(artistName);
    if (!key) return;
    return artistAvatars.value[key];
  };

  /**
   * 获取歌手头像持久记录
   * @param artistName 歌手名
   */
  const getArtistAvatarRecord = (artistName: string): ArtistAvatarRecord | undefined => {
    const key = normalizeArtistName(artistName);
    if (!key) return;
    return artistAvatarRecords.value[key];
  };

  /**
   * 单条头像记录裁决：只拒绝更旧代次与同代次 ready→pending 回退；
   * manual 竞态由 backend revision 权威裁决，锁定语义不在此重复判断
   * @param existing - store 内现记录（可能为空）
   * @param incoming - 待写入记录（key 已校验非空）
   * @returns 是否接受写入
   */
  const acceptAvatarRecord = (
    existing: ArtistAvatarRecord | undefined,
    incoming: ArtistAvatarRecord,
  ): boolean => {
    if (existing && incoming.revision < existing.revision) return false;
    // 同代次不允许 pending 状态回退已就绪记录，终态事件优先
    return !(
      existing &&
      incoming.revision === existing.revision &&
      existing.status === "ready" &&
      incoming.status === "pending"
    );
  };

  /**
   * 批量写入头像记录：对调用时快照逐 key 裁决后一次替换 shallowRef，
   * 消除逐条展开的平方复制成本；全部被拒时不动引用，避免无效触发派生计算
   * @param records 记录映射（lookup 返回）或记录数组
   */
  const applyArtistAvatarRecords = (
    records: Record<string, ArtistAvatarRecord> | ArtistAvatarRecord[],
  ): void => {
    const list = Array.isArray(records) ? records : Object.values(records ?? {});
    if (list.length === 0) return;
    const current = artistAvatarRecords.value;
    let next: Record<string, ArtistAvatarRecord> | null = null;
    for (const record of list) {
      if (!record?.key) continue;
      // 同批内重复 key 按顺序逐条裁决，与逐条写入等价
      const existing = (next ?? current)[record.key];
      if (!acceptAvatarRecord(existing, record)) continue;
      if (!next) next = { ...current };
      next[record.key] = record;
    }
    if (next) artistAvatarRecords.value = next;
  };

  /**
   * 写入头像记录：单条终态事件沿用逐条路径
   * @param record 主进程推送的头像记录
   */
  const applyArtistAvatarRecord = (record: ArtistAvatarRecord): void => {
    applyArtistAvatarRecords([record]);
  };

  /** 只读快路径：批量查持久头像记录并一次性写入 store（不发网络，不排队解析） */
  const lookupArtistAvatars = async (): Promise<void> => {
    const list = await getArtistList();
    if (!list.length) return;
    const res = await window.api.library.artistAvatarLookup(list.map((item) => item.name));
    if (!res.success || !res.data) return;
    applyArtistAvatarRecords(res.data);
  };

  /** 将曲目写入 IndexedDB 缓存 */
  const cacheTracks = (items: Track[]): void => {
    trackDb.setItem("tracks", toRaw(items)).catch(() => {});
  };

  /** 加载曲目和目录列表 */
  const load = async (): Promise<void> => {
    // 先从 IndexedDB 读缓存，立即渲染
    const [cached, likedCached] = await Promise.all([
      trackDb.getItem<Track[]>("tracks").catch(() => null),
      trackDb.getItem<string[]>(LIKED_IDS_KEY).catch(() => null),
    ]);
    if (cached?.length) tracks.value = cached;
    if (Array.isArray(likedCached)) {
      likedOrderedIds.value = likedCached;
      likedIdSet.value = new Set(likedCached);
    }
    // 拿最新数据并回写缓存
    const [tracksRes, dirsRes] = await Promise.all([
      window.api.library.getTracks(),
      window.api.library.getScanDirs(),
    ]);
    if (tracksRes.success && tracksRes.data) {
      tracks.value = tracksRes.data;
      cacheTracks(tracksRes.data);
    }
    if (dirsRes.success && dirsRes.data) scanDirs.value = dirsRes.data;
    initialized.value = true;
    // 头像只做持久记录快路径，网络解析交给页面可见调度
    lookupArtistAvatars();
  };

  /** 开始扫描 */
  const startScan = async (incremental = true): Promise<void> => {
    if (scanning.value) return;
    scanning.value = true;
    scanProgress.value = { phase: "scanning", total: 0, scanned: 0 };
    try {
      const res = await window.api.library.scan(incremental);
      if (!res.success) {
        scanning.value = false;
        scanProgress.value = null;
      }
    } catch {
      scanning.value = false;
      scanProgress.value = null;
    }
  };

  /** 取消扫描 */
  const cancelScan = async (): Promise<void> => {
    await window.api.library.cancelScan();
    scanning.value = false;
    scanProgress.value = null;
  };

  /** 添加扫描目录 */
  const addScanDir = async (): Promise<{ success: boolean; error?: string }> => {
    const res = await window.api.library.addScanDir();
    // 嵌套目录由主进程在写入前拒绝，成功才同步到本地列表
    if (res.success) {
      scanDirs.value = [...scanDirs.value, res.data as string];
    }
    return res;
  };

  /** 移除扫描目录 */
  const removeScanDir = async (dir: string): Promise<void> => {
    await window.api.library.removeScanDir(dir);
    scanDirs.value = scanDirs.value.filter((d) => d !== dir);
    // 移除目录取消正在进行的扫描
    if (scanning.value) {
      scanning.value = false;
      scanProgress.value = null;
    }
    const res = await window.api.library.getTracks();
    if (res.success && res.data) {
      tracks.value = res.data;
      cacheTracks(res.data);
      lookupArtistAvatars();
    }
  };

  let unsubscribe: (() => void) | null = null;

  /** 监听扫描进度 */
  const subscribeScanProgress = (): void => {
    unsubscribe?.();
    unsubscribe = window.api.library.onScanProgress((data) => {
      scanProgress.value = data;
      if (data.phase === "done") {
        scanning.value = false;
        window.api.library.getTracks().then((res) => {
          if (res.success && res.data) {
            tracks.value = res.data;
            cacheTracks(res.data);
            lookupArtistAvatars();
          }
        });
      } else if (data.phase === "error") {
        scanning.value = false;
      }
    });
  };

  const unsubscribeScanProgress = (): void => {
    unsubscribe?.();
    unsubscribe = null;
  };

  /** 删除曲目文件并刷新列表 */
  const deleteTracks = async (paths: string[]): Promise<{ deleted: number; failed: number }> => {
    const res = await window.api.library.deleteTracks(paths);
    if (res.success) {
      // 只移除主进程确认删除成功的路径，失败项保留列表与喜欢状态
      const pathSet = new Set(res.data?.deletedPaths ?? []);
      const deletedIds = new Set(
        tracks.value.filter((t) => t.path && pathSet.has(t.path)).map((t) => t.id),
      );
      // 从本地列表中移除已删除的曲目
      const remaining = tracks.value.filter((t) => !t.path || !pathSet.has(t.path));
      tracks.value = remaining;
      cacheTracks(remaining);
      // 同步剪掉失效的喜欢 id
      if (deletedIds.size > 0 && likedOrderedIds.value.some((id) => deletedIds.has(id))) {
        const filtered = likedOrderedIds.value.filter((id) => !deletedIds.has(id));
        likedOrderedIds.value = filtered;
        likedIdSet.value = new Set(filtered);
        persistLiked();
      }
      return res.data ?? { deleted: 0, failed: paths.length };
    }
    return { deleted: 0, failed: paths.length };
  };

  /**
   * 按 id 替换曲目数据并回写缓存（标签编辑后调用）
   * @param updates 更新后的 Track 列表
   */
  const applyTrackUpdates = (updates: Track[]): void => {
    if (updates.length === 0) return;
    const byId = new Map(updates.map((item) => [item.id, item]));
    if (!tracks.value.some((item) => byId.has(item.id))) return;
    tracks.value = tracks.value.map((item) => byId.get(item.id) ?? item);
    cacheTracks(tracks.value);
  };

  /** 文件夹树：按磁盘路径聚合，详见 utils/folderTree */
  const folderTree = computed(() => buildFolderTree(tracks.value, scanDirs.value));

  /** 文件夹总数（递归） */
  const folderCount = computed(() => countFolders(folderTree.value));

  /** 专辑聚合列表 */
  const getAlbumList = async (): Promise<AlbumSummary[]> => {
    const res = await window.api.library.getAlbums();
    return res.success && res.data ? res.data : [];
  };

  /** 歌手聚合列表 */
  const getArtistList = async (): Promise<ArtistSummary[]> => {
    const res = await window.api.library.getArtists();
    return res.success && res.data ? res.data : [];
  };

  /** 专辑详情 */
  const getAlbumCollection = async (albumName: string): Promise<Collection | null> => {
    const res = await window.api.library.getAlbumTracks(albumName);
    if (!res.success || !res.data?.length) return null;
    const albumTracks = res.data;
    const artistMap = new Map<string, Artist>();
    for (const t of albumTracks) {
      for (const a of t.artists) {
        const key = a.name.toLowerCase();
        if (!artistMap.has(key)) artistMap.set(key, a);
      }
    }
    return {
      id: encodeURIComponent(albumName),
      type: "album",
      source: "local",
      title: albumName,
      cover: albumTracks.find((t) => t.cover)?.cover,
      artists: [...artistMap.values()],
      tracks: albumTracks,
      trackCount: albumTracks.length,
    };
  };

  /** 歌手详情 */
  const getArtistProfile = async (artistName: string): Promise<ArtistProfile | null> => {
    const name = artistName.trim();
    if (!name) return null;
    const res = await window.api.library.getArtistTracks(name);
    if (!res.success || !res.data?.length) return null;
    const artistTracks = res.data;
    const albumMap = new Map<string, { cover?: string; count: number }>();
    for (const t of artistTracks) {
      if (!t.album?.name) continue;
      const key = t.album.name;
      const existing = albumMap.get(key);
      if (existing) {
        existing.count++;
        if (!existing.cover && t.cover) existing.cover = t.cover;
      } else {
        albumMap.set(key, { cover: t.cover, count: 1 });
      }
    }
    const albums: CoverItem[] = [...albumMap.entries()].map(([albumName, info]) => ({
      id: encodeURIComponent(albumName),
      title: albumName,
      cover: info.cover,
      trackCount: info.count,
    }));
    return {
      id: encodeURIComponent(name),
      name,
      avatar: getArtistAvatar(name),
      source: "local",
      tracks: artistTracks,
      albums,
      trackCount: artistTracks.length,
      albumCount: albums.length,
    };
  };

  return {
    tracks,
    scanDirs,
    scanning,
    scanProgress,
    initialized,
    artistAvatars,
    artistAvatarRecords,
    likedOrderedIds,
    likedIdSet,
    isLiked,
    toggleLike,
    load,
    startScan,
    cancelScan,
    addScanDir,
    removeScanDir,
    subscribeScanProgress,
    unsubscribeScanProgress,
    deleteTracks,
    applyTrackUpdates,
    getArtistAvatar,
    getArtistAvatarRecord,
    applyArtistAvatarRecord,
    applyArtistAvatarRecords,
    lookupArtistAvatars,
    getArtistList,
    getAlbumList,
    getAlbumCollection,
    getArtistProfile,
    folderTree,
    folderCount,
  };
});
