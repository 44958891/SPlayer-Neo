import type {
  PlayerState,
  AudioDevice,
  RepeatMode,
  ShuffleMode,
  Track,
} from "@shared/types/player";
import type { Platform } from "@shared/types/platform";
import type { Ref } from "vue";
import type { ContentScope } from "@/types/collection";
import type { SortField, SortOrder } from "@/types/list";
import type { PersonalFmOptions } from "@/types/netease";
export type { RepeatMode, ShuffleMode } from "@shared/types/player";
export type { SortField, SortOrder } from "@/types/list";
import * as queue from "./queue";

/** status store 持久化键，沿用插件默认键以兼容既有 localStorage 数据 */
const STATUS_STORAGE_KEY = "status";
/** 播放位置节流持久化间隔（毫秒） */
const POSITION_SAVE_INTERVAL_MS = 5000;
/** 与持久化插件 pick 一致的字段清单 */
const PERSIST_PICK_PATHS = [
  "playIndex",
  "repeatMode",
  "shuffleMode",
  "heartMode",
  "fmOptions",
  "volume",
  "searchPlatform",
  "myPlaylistSource",
  "likedPageTab",
  "settingsCategory",
  "sortField",
  "sortOrder",
] as const;

/** 已持久化的播放位置，用于去重和插件写盘时的位置回填，仅在写盘成功后更新 */
let persistedPosition = 0;
/** 已持久化位置对应的 playIndex，保证快照中位置与曲目成对 */
let persistedPositionIndex = -1;
/** 实时 position 值所属的 playIndex，切歌后未重新赋值前视为失效 */
let positionOwnerIndex = -1;
/** 待执行的节流写入定时器，至多存在一个 */
let positionSaveTimer: ReturnType<typeof setTimeout> | null = null;
/** 插件上次写入的 pick 载荷，纯位置变更产生的相同载荷跳过真实写盘 */
let lastPickPayload: string | null = null;
/** store 初始化时注入的实时位置引用 */
let livePosition: Ref<number> | null = null;
/** store 初始化时注入的实时播放索引引用 */
let livePlayIndex: Ref<number> | null = null;
/** store 内部注册的订阅清理函数 */
let stopPositionWatch: (() => void) | null = null;
let stopStateWatch: (() => void) | null = null;
let stopPlayIndexWatch: (() => void) | null = null;
/** 页面卸载监听是否已注册 */
let pagehideHooked = false;
/** 持久化插件是否已完成水合，水合写入的 playIndex 不视为切歌 */
let positionHydrated = false;
/** 水合后记录的 playIndex，与当前值一致时视为水合回放而非切歌 */
let hydratedPlayIndex = Number.MAX_SAFE_INTEGER;

/**
 * 按插件 pick 规则序列化状态子集，用作整包写载荷的去重基线
 * @param source - 任意状态对象
 * @returns 与插件 serialize(deepPick(state)) 一致的 JSON 字符串
 */
const serializePickSnapshot = (source: Record<string, unknown>): string => {
  const picked: Record<string, unknown> = {};
  for (const path of PERSIST_PICK_PATHS) {
    const value = path
      .split(".")
      .reduce<unknown>(
        (acc, key) =>
          typeof acc === "object" && acc !== null
            ? (acc as Record<string, unknown>)[key]
            : undefined,
        source,
      );
    if (value !== undefined) picked[path] = value;
  }
  return JSON.stringify(picked);
};

/**
 * 读取既有持久化快照中的播放位置与曲目索引
 * 兼容迁移：position 移出插件 pick 后由本读路径接管既有 status 键
 * @returns 位置（毫秒）与 playIndex
 */
const readPersistedSnapshot = (): { position: number; playIndex: number } => {
  try {
    const raw = localStorage.getItem(STATUS_STORAGE_KEY);
    if (!raw) return { position: 0, playIndex: -1 };
    const data = JSON.parse(raw) as { position?: unknown; playIndex?: unknown };
    const position =
      typeof data.position === "number" && Number.isFinite(data.position) && data.position > 0
        ? data.position
        : 0;
    const playIndex =
      typeof data.playIndex === "number" && Number.isFinite(data.playIndex) ? data.playIndex : -1;
    return { position, playIndex };
  } catch {
    return { position: 0, playIndex: -1 };
  }
};

/**
 * 把播放位置与当前 playIndex 成对写入持久化快照
 * 写盘成功后才更新去重记忆，失败时下一轮脏检查自动重试
 * @param pos - 与当前 playIndex 属于同一曲目的播放位置（毫秒）
 * @returns 是否写入成功
 */
const writePersistedPosition = (pos: number): boolean => {
  const index = livePlayIndex?.value ?? persistedPositionIndex;
  try {
    const raw = localStorage.getItem(STATUS_STORAGE_KEY);
    const data = raw ? JSON.parse(raw) : {};
    if (typeof data !== "object" || data === null || Array.isArray(data)) return false;
    data.position = pos;
    data.playIndex = index;
    localStorage.setItem(STATUS_STORAGE_KEY, JSON.stringify(data));
  } catch (error) {
    console.warn("[status] 播放位置持久化失败", error);
    return false;
  }
  persistedPosition = pos;
  persistedPositionIndex = index;
  return true;
};

/** 清除待执行的节流写入定时器 */
const cancelPendingPositionSave = (): void => {
  if (positionSaveTimer !== null) {
    clearTimeout(positionSaveTimer);
    positionSaveTimer = null;
  }
};

/** 当前实时位置是否归属当前 playIndex，切歌与载入交错的窗口内禁止写入 */
const positionOwnedByLiveIndex = (): boolean =>
  positionOwnerIndex === (livePlayIndex?.value ?? persistedPositionIndex);

/**
 * 立即持久化当前播放位置，供暂停、seek、切歌、结束与页面卸载时落盘
 * @returns 是否实际写入
 */
export const flushPersistedPosition = (): boolean => {
  cancelPendingPositionSave();
  const pos = livePosition?.value ?? persistedPosition;
  if (pos === persistedPosition) return false;
  if (!positionOwnedByLiveIndex()) return false;
  return writePersistedPosition(pos);
};

/** 页面卸载时的位置落盘回调 */
const onPageHide = (): void => {
  flushPersistedPosition();
};

/**
 * 持久化插件专用 storage：相同 pick 载荷去重跳过写盘，整包写时回填与索引配对的位置
 * position 已移出 pick，纯位置变更不再逐次触发同步 localStorage 写
 */
const statusStorage = {
  /**
   * 读取持久化数据
   * @param key - 持久化键
   * @returns 存储的原始 JSON
   */
  getItem: (key: string): string | null => localStorage.getItem(key),
  /**
   * 写入持久化数据，载荷与上次一致时视为纯位置变更，跳过真实写盘
   * 写入成功后才记忆载荷，失败（如配额超限）不吞错，下次变更自动重试
   * @param key - 持久化键
   * @param value - 插件序列化后的 pick 载荷
   */
  setItem: (key: string, value: string): void => {
    if (value === lastPickPayload) return;
    const data = JSON.parse(value) as Record<string, unknown>;
    if (persistedPositionIndex === (livePlayIndex?.value ?? persistedPositionIndex)) {
      data.position = persistedPosition;
    }
    try {
      localStorage.setItem(key, JSON.stringify(data));
    } catch (error) {
      console.warn("[status] 状态持久化写入失败", error);
      throw error;
    }
    lastPickPayload = value;
  },
};

/**
 * 释放位置持久化的订阅、定时器与页面卸载监听，并复位模块状态（测试路径使用）
 */
export const disposePositionPersistence = (): void => {
  cancelPendingPositionSave();
  stopPositionWatch?.();
  stopPositionWatch = null;
  stopStateWatch?.();
  stopStateWatch = null;
  stopPlayIndexWatch?.();
  stopPlayIndexWatch = null;
  if (pagehideHooked) {
    pagehideHooked = false;
    window.removeEventListener("pagehide", onPageHide);
  }
  livePosition = null;
  livePlayIndex = null;
  persistedPosition = 0;
  persistedPositionIndex = -1;
  positionOwnerIndex = -1;
  lastPickPayload = null;
  positionHydrated = false;
  hydratedPlayIndex = Number.MAX_SAFE_INTEGER;
};

export const useStatusStore = defineStore(
  "status",
  () => {
    /** 播放状态 */
    const state = ref<PlayerState>("idle");
    /** 播放位置 */
    const position = ref(0);
    /** 播放时长 */
    const duration = ref(0);
    /** 音频线性增益 */
    const volume = ref(1);
    /** 当前音源 */
    const currentSource = ref<string | null>(null);
    /** 输出设备 */
    const outputDevices = ref<AudioDevice[]>([]);
    /** 歌曲加载 */
    const trackLoading = ref(false);
    /** 原生输出回调正在混合相邻两曲 */
    const transitioning = ref(false);
    /** 正在进行的过渡类型 */
    const transitionMode = ref<"crossfade" | "automix">("crossfade");
    /** 全屏播放器展开状态 */
    const isPlayerExpanded = ref(false);
    /** 外层播放队列 */
    const outerQueueOpen = ref(false);
    /** 播放器播放队列 */
    const fullQueueOpen = ref(false);
    /** 搜索弹窗状态 */
    const searchOpen = ref(false);
    /** 评论弹窗状态 */
    const commentsOpen = ref(false);
    /** 评论弹窗当前歌曲 */
    const commentsTrack = shallowRef<Track | null>(null);
    /** 音频输出信息弹窗状态 */
    const audioInfoOpen = ref(false);
    /** 全屏播放器是否展示歌词 */
    const showLyric = ref(true);
    /** 当前播放索引 */
    const playIndex = ref(-1);
    /** 循环模式 */
    const repeatMode = ref<RepeatMode>("list");
    /** 随机模式 */
    const shuffleMode = ref<ShuffleMode>("off");
    /** 心动模式 */
    const heartMode = ref(false);
    /** 私人 FM 模式 */
    const fmMode = ref(false);
    /** 私人 FM 选项偏好 */
    const fmOptions = ref<PersonalFmOptions>({ mode: "DEFAULT" });
    /** 播放速度（0.5 ~ 2.0） */
    const speed = ref(1.0);
    /** 音调偏移（半音 -12 ~ 12） */
    const pitch = ref(0);
    /** 音调同步：true = 变速保音调（默认） */
    const pitchSync = ref(true);
    /**定时关闭 */
    const autoClose = reactive({
      enable: false,
      duration: 30, // 分钟
      endTime: 0, // Unix ms
      waitSongEnd: false,
      remainTime: 0, // 秒
    });
    /** AB 循环 */
    const abLoop = reactive({
      enable: false,
      pointA: null as number | null,
      pointB: null as number | null,
    });
    /** 当前曲目歌词偏移（ms，正值为歌词提前） */
    const lyricOffsetMs = ref(0);
    /** 搜索页选中的平台 */
    const searchPlatform = ref<Platform>("netease");
    /** 侧栏「我的歌单」当前展示来源 */
    const myPlaylistSource = ref<ContentScope>("local");
    /** 「我喜欢的音乐」页当前 tab */
    const likedPageTab = ref<ContentScope>("local");
    /** 设置弹窗上次手动选择的大分类 */
    const settingsCategory = ref("");
    /** 歌曲列表排序字段 */
    const sortField = ref<SortField>("none");
    /** 歌曲列表排序方向 */
    const sortOrder = ref<SortOrder>("asc");
    /** 是否正在播放 */
    const isPlaying = computed(() => state.value === "playing");
    /** 是否暂停 */
    const isPaused = computed(() => state.value === "paused");
    /** 是否加载中 */
    const isLoading = computed(() => trackLoading.value);
    /** 播放进度 */
    const progress = computed(() => (duration.value > 0 ? position.value / duration.value : 0));
    /**
     * 当前播放索引对应的 Track，从队列按 playIndex 实时读取
     * 与 media.track 的区别：playIndex 变化后立即更新，用于 player.ts 决定下一步该 load 哪首
     * media.track 在 load 成功后才更新，用于组件显示已加载完成的歌曲信息
     */
    const currentTrack = computed(() => queue.getTrack(playIndex.value));
    /** 当前队列项对应的播放来源上下文 */
    const currentPlaybackContext = computed(() => queue.getQueueItem(playIndex.value)?.context);

    /** 打开指定歌曲评论 */
    const showComments = (track: Track): void => {
      commentsTrack.value = track;
      commentsOpen.value = true;
    };

    // 位置持久化：恢复既有快照，节流写入并在关键节点落盘，不再逐次跟随位置推送写盘
    const persisted = readPersistedSnapshot();
    persistedPosition = persisted.position;
    persistedPositionIndex = persisted.playIndex;
    positionOwnerIndex = persisted.playIndex;
    position.value = persisted.position;
    livePosition = position;
    livePlayIndex = playIndex;
    stopPositionWatch = watch(position, (pos) => {
      positionOwnerIndex = livePlayIndex?.value ?? positionOwnerIndex;
      if (pos === persistedPosition || positionSaveTimer !== null) return;
      positionSaveTimer = setTimeout(() => {
        positionSaveTimer = null;
        const latest = livePosition?.value ?? pos;
        if (latest === persistedPosition || !positionOwnedByLiveIndex()) return;
        writePersistedPosition(latest);
      }, POSITION_SAVE_INTERVAL_MS);
    });
    stopStateWatch = watch(state, (value) => {
      if (value === "paused" || value === "stopped" || value === "idle") flushPersistedPosition();
    });
    stopPlayIndexWatch = watch(playIndex, () => {
      if (!positionHydrated) return;
      // 与水合时记录的索引一致视为水合回放，保持恢复快照不动
      if (playIndex.value === hydratedPlayIndex) return;
      // 旧位置不再对应新索引：以新曲起点作为一致快照，载入后的位置推送再节流更新
      cancelPendingPositionSave();
      if (writePersistedPosition(0))
        positionOwnerIndex = livePlayIndex?.value ?? positionOwnerIndex;
    });
    if (!pagehideHooked) {
      pagehideHooked = true;
      window.addEventListener("pagehide", onPageHide);
    }

    return {
      state,
      position,
      duration,
      volume,
      currentSource,
      isPlaying,
      isPaused,
      isLoading,
      progress,
      trackLoading,
      transitioning,
      transitionMode,
      isPlayerExpanded,
      outerQueueOpen,
      fullQueueOpen,
      searchOpen,
      commentsOpen,
      commentsTrack,
      audioInfoOpen,
      showLyric,
      outputDevices,
      playIndex,
      repeatMode,
      shuffleMode,
      heartMode,
      fmMode,
      fmOptions,
      speed,
      pitch,
      pitchSync,
      autoClose,
      abLoop,
      lyricOffsetMs,
      searchPlatform,
      myPlaylistSource,
      likedPageTab,
      settingsCategory,
      sortField,
      sortOrder,
      currentTrack,
      currentPlaybackContext,
      showComments,
    };
  },
  {
    persist: {
      storage: statusStorage,
      pick: [...PERSIST_PICK_PATHS],
      afterHydrate: (context) => {
        positionHydrated = true;
        hydratedPlayIndex = livePlayIndex?.value ?? context.store.$state.playIndex;
        // 以水合后的 pick 子集作为去重基线，首次状态变更前的整包写可跳过
        lastPickPayload = serializePickSnapshot(context.store.$state);
      },
    },
  },
);
