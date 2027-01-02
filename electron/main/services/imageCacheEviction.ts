import fsp from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";
import {
  getAppCacheDir,
  getArtistCacheDir,
  getBackgroundsDir,
  getCoverCacheDir,
  isWin,
} from "@main/utils/config";

/** covers 缩略图容量上限：1 GiB（约数万张 300px 缩略图） */
const COVERS_CAPACITY_BYTES = 1024 * 1024 * 1024;
/** artists 旧版头像缓存容量上限：256 MiB */
const ARTISTS_CAPACITY_BYTES = 256 * 1024 * 1024;
/** backgrounds 背景图容量上限：256 MiB */
const BACKGROUNDS_CAPACITY_BYTES = 256 * 1024 * 1024;
/** 最小保护年龄：写入不足一天的文件一律不删，覆盖新写入与进行中的写盘 */
const MIN_AGE_MS = 24 * 60 * 60 * 1000;
/** backgrounds 目录的最小保护年龄：活动背景只在窗口加载时读一次，短热窗会漏保护 */
const BACKGROUND_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** 热保护窗口：最近这么短时间内被读取过的文件不删 */
const HOT_WINDOW_MS = 30 * 60 * 1000;
/** 单轮维护最多删除文件数，超出留到下一轮，避免长任务 */
const MAX_DELETE_PER_PASS = 400;
/** 单轮单目录最多记录的候选文件数，超出推迟到下一轮，保证内存有界 */
const MAX_SCAN_ENTRIES = 50000;
/** readdir 分块大小，块间让出事件循环 */
const SCAN_CHUNK = 200;
/** 读取近因表容量上限，超出时修剪过期项 */
const RECENCY_MAX_ENTRIES = 50000;
/** 启动后首轮维护延迟，避开启动与扫描高峰 */
const FIRST_RUN_DELAY_MS = 3 * 60 * 1000;
/** 周期维护间隔 */
const RUN_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** 单轮删满仍未降到容量内时的重试间隔 */
const OVER_RETRY_MS = 30 * 1000;

/** 单个待评估缓存文件 */
export interface CacheFileEntry {
  /** 文件名 */
  name: string;
  /** 绝对路径 */
  path: string;
  /** 字节数 */
  size: number;
  /** 扫描时的 mtime，删除前用于一致性复核 */
  mtimeMs: number;
  /** 最近一次写入/访问时间（atime 与 mtime 取大者） */
  lastActiveMs: number;
  /** 进程内记录的最近读取时间，缺省表示本会话未被读取 */
  accessedMs?: number;
}

/** 淘汰评估策略 */
export interface EvictionPolicy {
  /** 目录容量上限（字节） */
  capacityBytes: number;
  /** 最小保护年龄 */
  minAgeMs: number;
  /** 热保护窗口 */
  hotWindowMs: number;
  /** 单轮最多删除数 */
  maxDelete: number;
  /** 评估基准时间 */
  nowMs: number;
  /** 额外钉住的绝对路径集合 */
  pinned?: Set<string>;
}

/** 淘汰评估结果 */
export interface EvictionPlan {
  /** 本轮应删除的文件，按最久未用优先 */
  victims: CacheFileEntry[];
  /** 目录内文件总字节数 */
  totalBytes: number;
  /** 删除 victims 后的预计字节数 */
  remainingBytes: number;
  /** 因年龄/钉住/热读被保护的文件数 */
  protectedCount: number;
  /** 候选数达到扫描上限，剩余文件推迟到下一轮 */
  overflow: boolean;
}

/** 单目录维护结果 */
export interface ImageCacheDirResult {
  /** 目录路径 */
  dir: string;
  /** 容量上限 */
  capacityBytes: number;
  /** 维护前总字节数 */
  totalBytes: number;
  /** 本轮删除文件数 */
  deleted: number;
  /** 本轮释放字节数 */
  deletedBytes: number;
  /** 单轮删满仍未降到容量内，需要下一轮继续 */
  deferred: boolean;
}

/** 维护运行结果 */
export interface ImageCacheRunResult {
  /** 缓存维护是否启用 */
  enabled: boolean;
  /** 各目录结果 */
  dirs: ImageCacheDirResult[];
}

/** 维护参数（测试注入用，缺省按生产默认） */
export interface MaintainOptions {
  /** 目录与容量覆盖 */
  dirs?: Array<{
    dir: string;
    capacityBytes: number;
    /** 只淘汰库内无引用的孤儿文件；库引用集合不可用时整个目录不删 */
    protectRegistered?: boolean;
    /** 该目录的最小保护年龄覆盖（如 backgrounds 用更长窗口） */
    minAgeMs?: number;
  }>;
  /** 库注册引用覆盖（测试注入）；生产按目录自动从库加载 */
  registeredPins?: Set<string>;
  /** 最小保护年龄覆盖 */
  minAgeMs?: number;
  /** 热保护窗口覆盖 */
  hotWindowMs?: number;
  /** 单轮删除上限覆盖 */
  maxDeletePerPass?: number;
  /** 评估基准时间覆盖 */
  nowMs?: number;
  /** 评估完成、尚未删除时的回调（测试注入，用于复核计划外的新活跃） */
  onPlanned?: (victims: CacheFileEntry[]) => void | Promise<void>;
}

/** 最近读取记录：规范化路径 → 时间戳，插入序即时间序 */
const recency = new Map<string, number>();

/** 显式钉住的规范化路径集合 */
const pinnedFiles = new Set<string>();

/** 规范化路径为比较键，Windows 下大小写不敏感 */
const pathKey = (p: string): string =>
  isWin ? path.normalize(p).toLowerCase() : path.normalize(p);

/**
 * 修剪读取近因表：先删过期项，仍超限时按插入序删最旧项
 */
const pruneRecency = (): void => {
  if (recency.size <= RECENCY_MAX_ENTRIES) return;
  const expireBefore = Date.now() - HOT_WINDOW_MS;
  for (const [key, ts] of recency) {
    if (ts < expireBefore) recency.delete(key);
    if (recency.size <= RECENCY_MAX_ENTRIES) return;
  }
  for (const key of recency.keys()) {
    recency.delete(key);
    if (recency.size <= RECENCY_MAX_ENTRIES) break;
  }
};

/**
 * 记录一次图片缓存读取，供容量维护做 LRU 近似
 * 只关心三个受管目录；同步内存操作，协议热路径可安全调用
 * @param filePath - 协议解析出的绝对路径
 */
export const noteCacheAccess = (filePath: string): void => {
  try {
    const root = getAppCacheDir();
    const relative = path.relative(root, filePath);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return;
    const dirName = relative.split(path.sep)[0];
    if (dirName !== "covers" && dirName !== "artists" && dirName !== "backgrounds") return;
    recency.set(pathKey(filePath), Date.now());
    pruneRecency();
  } catch {}
};

/**
 * 清除读取近因记录
 * @param dir - 只清除该目录下的记录；缺省清空全部
 */
export const purgeImageCacheRecency = (dir?: string): void => {
  if (!dir) {
    recency.clear();
    return;
  }
  const prefix = pathKey(dir) + path.sep;
  for (const key of recency.keys()) {
    if (key === pathKey(dir) || key.startsWith(prefix)) recency.delete(key);
  }
};

/**
 * 把渲染端上报的背景 src 归一为 backgrounds 目录内的绝对路径
 * 只接受 cache:// URL（剥查询串/解码）或 backgrounds 内绝对路径；目录外、逃逸路径、远程 URL 一律拒绝
 * @param src - 渲染端 theme store 的背景 src
 * @returns backgrounds 内绝对路径；不属于 backgrounds 时返回 null
 */
export const resolveBackgroundPinPath = (src: string): string | null => {
  if (!src) return null;
  let resolved: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(src)) {
    if (!src.toLowerCase().startsWith("cache://")) return null;
    const withoutQuery = src.slice("cache://".length).split("?")[0];
    let relative = withoutQuery;
    try {
      relative = decodeURIComponent(relative);
    } catch {
      return null;
    }
    resolved = path.join(getAppCacheDir(), relative);
  } else {
    resolved = path.resolve(src);
  }
  const prefix = pathKey(getBackgroundsDir()) + path.sep;
  const key = pathKey(resolved);
  return key.startsWith(prefix) ? resolved : null;
};

/**
 * 钉住文件，容量维护永不删除
 * @param filePath - 文件绝对路径
 */
export const pinCacheFile = (filePath: string): void => {
  pinnedFiles.add(pathKey(filePath));
};

/**
 * 解除钉住
 * @param filePath - 文件绝对路径
 */
export const unpinCacheFile = (filePath: string): void => {
  pinnedFiles.delete(pathKey(filePath));
};

/**
 * 维护日志；主进程 logger 加载失败时静默降级
 * @param message - 日志内容
 */
const logInfo = async (message: string): Promise<void> => {
  try {
    const { systemLog } = await import("@main/utils/logger");
    systemLog.info(message);
  } catch {}
};

/**
 * 维护告警；主进程 logger 加载失败时静默降级
 * @param message - 日志内容
 * @param err - 附带错误
 */
const logWarn = async (message: string, err?: unknown): Promise<void> => {
  try {
    const { systemLog } = await import("@main/utils/logger");
    systemLog.warn(message, err);
  } catch {}
};

/**
 * 缓存维护是否启用（settings 可置 cache.imageEviction.enabled = false 关停）
 * 惰性读取主配置，避免本模块被轻量环境静态引入时拖入主配置依赖
 * @returns 是否启用
 */
const isEvictionEnabled = async (): Promise<boolean> => {
  try {
    const { store } = await import("@main/store");
    return store.get("cache.imageEviction.enabled") !== false;
  } catch {
    return true;
  }
};

/**
 * 判断文件是否受保护：钉住、写入年龄不足、或近期被读取过
 * @param entry - 待评估文件
 * @param policy - 评估策略
 * @returns 是否受保护
 */
const isProtected = (entry: CacheFileEntry, policy: EvictionPolicy): boolean => {
  if (pinnedFiles.has(pathKey(entry.path))) return true;
  if (policy.pinned?.has(pathKey(entry.path))) return true;
  if (policy.nowMs - entry.lastActiveMs < policy.minAgeMs) return true;
  if (entry.accessedMs !== undefined && policy.nowMs - entry.accessedMs < policy.hotWindowMs)
    return true;
  return false;
};

/**
 * 纯评估：按容量从最久未用文件开始挑出受害者
 * 保护序：显式/自动钉住 > 最小年龄 > 近期读取；同批内 lastUse 越小越先淘汰
 * @param entries - 目录扫描得到的文件列表
 * @param policy - 评估策略
 * @returns 淘汰计划
 */
export const selectEvictionVictims = (
  entries: CacheFileEntry[],
  policy: EvictionPolicy,
): EvictionPlan => {
  const lastUse = (entry: CacheFileEntry): number =>
    Math.max(entry.lastActiveMs, entry.accessedMs ?? 0);

  let totalBytes = 0;
  let protectedCount = 0;
  let newest: CacheFileEntry | null = null;
  const candidates: CacheFileEntry[] = [];

  for (const entry of entries) {
    totalBytes += entry.size;
    if (isProtected(entry, policy)) {
      protectedCount += 1;
      continue;
    }
    if (!newest || lastUse(entry) > lastUse(newest)) newest = entry;
    candidates.push(entry);
  }

  const victims: CacheFileEntry[] = [];
  let remainingBytes = totalBytes;
  candidates.sort((a, b) => lastUse(a) - lastUse(b));
  if (totalBytes > policy.capacityBytes) {
    for (const candidate of candidates) {
      if (remainingBytes <= policy.capacityBytes) break;
      if (victims.length >= policy.maxDelete) break;
      victims.push(candidate);
      remainingBytes -= candidate.size;
    }
  }

  // 自动钉住：最新写入/最新读取的文件视为活跃引用（当前背景、当前封面等近似）
  if (newest) {
    const newestKey = pathKey(newest.path);
    const index = victims.findIndex((victim) => pathKey(victim.path) === newestKey);
    if (index >= 0) {
      victims.splice(index, 1);
      remainingBytes += newest.size;
      protectedCount += 1;
    }
  }

  return {
    victims,
    totalBytes,
    remainingBytes,
    protectedCount,
    overflow: entries.length >= MAX_SCAN_ENTRIES,
  };
};

/**
 * 让出事件循环
 */
const yieldTick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * 有界扫描单个缓存目录，只收常规文件
 * 目录与符号链接一律跳过（不 stat 跟随、不递归、不删除），块间让出事件循环
 * @param dir - 目录绝对路径
 * @returns 文件条目列表；目录不存在返回空
 */
const scanCacheDir = async (dir: string): Promise<CacheFileEntry[]> => {
  let dirents: Dirent[];
  try {
    dirents = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const entries: CacheFileEntry[] = [];
  for (let start = 0; start < dirents.length; start += SCAN_CHUNK) {
    const chunk = dirents.slice(start, start + SCAN_CHUNK);
    for (const dirent of chunk) {
      if (!dirent.isFile()) continue;
      if (entries.length >= MAX_SCAN_ENTRIES) return entries;
      const full = path.join(dir, dirent.name);
      try {
        // lstat 不跟随符号链接；readdir 名字不含路径分隔符，join 不会逃出目录
        const st = await fsp.lstat(full);
        if (!st.isFile()) continue;
        const accessedMs = recency.get(pathKey(full));
        entries.push({
          name: dirent.name,
          path: full,
          size: st.size,
          mtimeMs: st.mtimeMs,
          lastActiveMs: Math.max(st.atimeMs, st.mtimeMs),
          ...(accessedMs !== undefined ? { accessedMs } : {}),
        });
      } catch {}
    }
    if (start + SCAN_CHUNK < dirents.length) await yieldTick();
  }
  return entries;
};

/**
 * 维护单个目录：扫描 → 评估 → 删除
 * 删除逐个进行；每个删除前复核近因/库引用/lstat 一致性，扫描后变活跃的文件本轮跳过
 * 单个失败（如文件被占用）不影响其余
 * @param dir - 目录绝对路径
 * @param capacityBytes - 容量上限
 * @param policy - 公共策略参数
 * @param protectRegistered - 是否按库注册引用保护（引用不可用时整目录不删）
 * @param registeredPins - 本目录的库注册引用集合
 * @param dirMinAgeMs - 本目录的最小保护年龄覆盖
 * @param onPlanned - 评估完成、尚未删除时的回调（测试注入）
 * @returns 单目录维护结果
 */
const maintainCacheDir = async (
  dir: string,
  capacityBytes: number,
  policy: EvictionPolicy,
  protectRegistered = false,
  registeredPins?: Set<string> | null,
  dirMinAgeMs?: number,
  onPlanned?: (victims: CacheFileEntry[]) => void | Promise<void>,
): Promise<ImageCacheDirResult> => {
  const entries = await scanCacheDir(dir);
  // 库不可用时按全保护处理，绝不盲删注册引用
  if (protectRegistered && !registeredPins) {
    return {
      dir,
      capacityBytes,
      totalBytes: entries.reduce((sum, entry) => sum + entry.size, 0),
      deleted: 0,
      deletedBytes: 0,
      deferred: false,
    };
  }
  const plan = selectEvictionVictims(entries, {
    ...policy,
    capacityBytes,
    ...(dirMinAgeMs !== undefined ? { minAgeMs: dirMinAgeMs } : {}),
    ...(registeredPins ? { pinned: registeredPins } : {}),
  });
  await onPlanned?.(plan.victims);

  // 提交删除前刷新库注册引用：计划期间可能有新扫描/探测把旧孤儿重新注册进库
  // 刷新不可用时同样按全保护处理（fail-closed）
  const committedPins = protectRegistered ? await loadRegisteredCoverPaths() : undefined;
  const failClosed = protectRegistered && !committedPins;

  let deleted = 0;
  let deletedBytes = 0;
  for (const victim of plan.victims) {
    if (failClosed) break;
    const key = pathKey(victim.path);
    // 扫描后新出现的读取记录（时间戳与计划时不同）说明文件变活跃，本轮跳过
    const freshAccess = recency.get(key);
    if (freshAccess !== undefined && freshAccess !== victim.accessedMs) continue;
    if (committedPins?.has(key)) continue;
    try {
      // mtime/size 变了说明扫描后被重写（进行中的写盘），不删旧句柄指向的内容
      const fresh = await fsp.lstat(victim.path);
      if (!fresh.isFile() || fresh.mtimeMs !== victim.mtimeMs || fresh.size !== victim.size)
        continue;
    } catch {
      continue;
    }
    try {
      await fsp.unlink(victim.path);
      recency.delete(key);
      deleted += 1;
      deletedBytes += victim.size;
    } catch {}
  }

  if (deleted > 0) {
    await logInfo(
      `[imageCacheEvict] dir=${path.basename(dir)} deleted=${deleted} freed=${deletedBytes} total=${plan.totalBytes} cap=${capacityBytes}`,
    );
  }

  // 仍超容：仅当本轮因删除上限或扫描截断而未尽时才续轮，钉住占满时不再空转
  const batchLimited = plan.victims.length >= policy.maxDelete;
  return {
    dir,
    capacityBytes,
    totalBytes: plan.totalBytes,
    deleted,
    deletedBytes,
    deferred: plan.remainingBytes > capacityBytes && (plan.overflow || batchLimited),
  };
};

/** 非测试注入时的受管目录条目 */
type ManagedDir = NonNullable<MaintainOptions["dirs"]>[number];

/**
 * 生产默认的受管目录与容量
 * 只含三个可重建缓存；artist-avatars 独立持久目录、songs/motion-covers 有各自机制，均不在列
 * covers 的文件是曲库缩略图的落盘形态：库内 track.cover 直接引用，删除即永久空图
 * （只有重扫/重探测/播放解码才会重建），因此 covers 只清理库不引用的孤儿
 * @returns 目录与容量列表
 */
const defaultManagedDirs = (): ManagedDir[] => [
  { dir: getCoverCacheDir(), capacityBytes: COVERS_CAPACITY_BYTES, protectRegistered: true },
  { dir: getArtistCacheDir(), capacityBytes: ARTISTS_CAPACITY_BYTES },
  {
    dir: getBackgroundsDir(),
    capacityBytes: BACKGROUNDS_CAPACITY_BYTES,
    minAgeMs: BACKGROUND_MIN_AGE_MS,
  },
];

/**
 * 把库内 cover 值归一为本地绝对路径
 * 库存的是 cache:// URL（scanner 以 toCacheUrl 落库，含历史 %2F 编码变体），CUE 整轨旧数据可能是绝对路径
 * @param cover - 库内 cover 原始值
 * @returns 绝对路径；远程/流媒体等非本地引用返回 null
 */
const coverRefToPath = (cover: string): string | null => {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(cover)) {
    if (!cover.toLowerCase().startsWith("cache://")) return null;
    // 剥离 ?v= 失效参数再解码 %2F 等编码，得到与协议处理一致的相对路径
    const withoutQuery = cover.slice("cache://".length).split("?")[0];
    let relative = withoutQuery;
    try {
      relative = decodeURIComponent(relative);
    } catch {}
    return path.join(getAppCacheDir(), relative);
  }
  return cover;
};

/**
 * 从曲库加载全部注册封面路径（track.cover 引用，只读查询）
 * 只接受能确定落在 covers 目录内的引用；出现异常形态时按全保护处理（fail-closed），
 * 宁可本轮不清理也绝不冒删除曲库缩略图的风险
 * 数据库惰性引入：本模块会被协议层静态引入，避免拖起 better-sqlite3 依赖链
 * @returns 规范化路径集合；库不可用或引用异常时返回 null，调用方按全保护处理
 */
const loadRegisteredCoverPaths = async (): Promise<Set<string> | null> => {
  try {
    const { getDb } = await import("@main/database");
    const rows = getDb()
      .prepare("SELECT cover FROM tracks WHERE cover IS NOT NULL")
      .all() as Array<{
      cover: string;
    }>;
    const prefix = pathKey(getCoverCacheDir()) + path.sep;
    const keys = new Set<string>();
    for (const row of rows) {
      const resolved = coverRefToPath(row.cover);
      if (!resolved) continue;
      const key = pathKey(resolved);
      if (!key.startsWith(prefix)) {
        await logWarn(`[imageCacheEvict] unexpected cover ref, protect all: ${row.cover}`);
        return null;
      }
      keys.add(key);
    }
    return keys;
  } catch (err) {
    await logWarn("[imageCacheEvict] load registered covers failed, skip covers eviction", err);
    return null;
  }
};

let activeRun: Promise<ImageCacheRunResult> | null = null;
let rerunRequested = false;

/**
 * 实际执行一轮维护
 * @param options - 可选注入参数
 * @returns 运行结果
 */
const runMaintenance = async (options?: MaintainOptions): Promise<ImageCacheRunResult> => {
  if (!(await isEvictionEnabled())) return { enabled: false, dirs: [] };
  const policy: EvictionPolicy = {
    capacityBytes: Number.POSITIVE_INFINITY,
    minAgeMs: options?.minAgeMs ?? MIN_AGE_MS,
    hotWindowMs: options?.hotWindowMs ?? HOT_WINDOW_MS,
    maxDelete: options?.maxDeletePerPass ?? MAX_DELETE_PER_PASS,
    nowMs: options?.nowMs ?? Date.now(),
  };
  const managed = options?.dirs ?? defaultManagedDirs();
  const dirs: ImageCacheDirResult[] = [];
  for (const target of managed) {
    const pins = target.protectRegistered
      ? (options?.registeredPins ?? (await loadRegisteredCoverPaths()))
      : undefined;
    dirs.push(
      await maintainCacheDir(
        target.dir,
        target.capacityBytes,
        policy,
        target.protectRegistered ?? false,
        pins,
        target.minAgeMs,
        options?.onPlanned,
      ),
    );
  }
  // 仅生产默认运行才自动补轮：单轮删满仍未达标时短暂延迟后重试
  if (!options && dirs.some((item) => item.deferred)) {
    setTimeout(() => {
      void maintainImageCaches().catch(() => {});
    }, OVER_RETRY_MS).unref?.();
  }
  return { enabled: true, dirs };
};

/**
 * 执行一轮图片缓存容量维护
 * 同一时间只允许一轮在跑；运行中的新请求合并，结束后视需要补跑一轮
 * @param options - 可选注入参数（测试用；传入即不触发自动补轮）
 * @returns 运行结果
 */
export const maintainImageCaches = (options?: MaintainOptions): Promise<ImageCacheRunResult> => {
  if (activeRun) {
    if (options) return activeRun;
    rerunRequested = true;
    return activeRun;
  }
  activeRun = runMaintenance(options).finally(() => {
    activeRun = null;
    if (rerunRequested) {
      rerunRequested = false;
      void maintainImageCaches().catch(() => {});
    }
  });
  return activeRun;
};

let firstRunTimer: NodeJS.Timeout | null = null;
let intervalTimer: NodeJS.Timeout | null = null;
let initialized = false;

/**
 * 启动周期性容量维护：启动延迟首轮 + 固定间隔轮次，退出时清理定时器
 * 幂等，重复调用忽略；退出由统一生命周期调用 stopImageCacheEviction
 * @param options - 可选时序覆盖（测试用）
 */
export const initImageCacheEviction = (options?: {
  firstDelayMs?: number;
  intervalMs?: number;
}): void => {
  if (initialized) return;
  initialized = true;

  const schedule = (): void => {
    intervalTimer = setInterval(() => {
      void maintainImageCaches().catch(() => {});
    }, options?.intervalMs ?? RUN_INTERVAL_MS);
    intervalTimer.unref?.();
  };
  firstRunTimer = setTimeout(() => {
    void maintainImageCaches().catch(() => {});
    schedule();
  }, options?.firstDelayMs ?? FIRST_RUN_DELAY_MS);
  firstRunTimer.unref?.();
};

/** 停止缓存维护定时器，由统一退出流程调用 */
export const stopImageCacheEviction = (): void => {
  if (firstRunTimer) clearTimeout(firstRunTimer);
  if (intervalTimer) clearInterval(intervalTimer);
  firstRunTimer = null;
  intervalTimer = null;
  initialized = false;
};
