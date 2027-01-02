import { cancelPreparedTrack } from "@main/services/playerPreload";
import { clearMotionCover, motionCoverStats } from "@main/services/motionCover";
import { getMotionCoverCacheDir } from "@main/utils/config";
import { dialog, ipcMain, type WebContents } from "electron";
import path from "node:path";
import fs from "node:fs/promises";
import { existsSync, type Dirent } from "node:fs";
import { store } from "@main/store";
import {
  getAppCacheDir,
  getCoverCacheDir,
  getArtistCacheDir,
  getBackgroundsDir,
  getSongCacheDir,
} from "@main/utils/config";
import { syncCoverCacheDir } from "@main/services/engine";
import {
  initImageCacheEviction,
  pinCacheFile,
  purgeImageCacheRecency,
  resolveBackgroundPinPath,
  unpinCacheFile,
} from "@main/services/imageCacheEviction";
import { getDb } from "@main/database";
import { clearLyricCache } from "@main/database/lyricCache";
import { clearLyricTtmlCache } from "@main/database/lyricTtmlCache";
import { clearLyricMatchCache } from "@main/database/lyricMatchCache";
import * as songCache from "@main/services/songCache";
import type { TrackSource } from "@shared/types/player";
import type { QualityProvenance, ResolvedAudioFile } from "@shared/types/quality";
import { validateQualityProvenance } from "@shared/utils/qualityProvenance";
import { systemLog } from "@main/utils/logger";
import { defaultCacheDir } from "@main/utils/paths";

/** 已知的缓存类别 */
export type CacheCategory =
  | "covers"
  | "artists"
  | "backgrounds"
  | "songs"
  | "motionCovers"
  | "lyric"
  | "lyricTTML"
  | "lyricMatch";

/** 缓存介质 */
export type CacheKind = "file" | "db";

/** 单类别的占用情况 */
export interface CacheStat {
  id: CacheCategory;
  kind: CacheKind;
  /** 显示用路径或来源 */
  path: string;
  size: number;
}

/**
 * 递归累计目录占用
 * @param dir - 目录路径
 * @returns 占用字节数
 */
const dirSize = async (dir: string): Promise<number> => {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  const sizes = await Promise.all(
    entries.map(async (entry) => {
      const full = path.join(dir, entry.name);
      try {
        if (entry.isDirectory()) return await dirSize(full);
        if (entry.isFile()) return (await fs.stat(full)).size;
      } catch {}
      return 0;
    }),
  );
  return sizes.reduce((sum, item) => sum + item, 0);
};

/**
 * 清空目录但保留目录本身，并同步清除该目录的读取近因记录
 * @param dir - 目录路径
 */
const clearDir = async (dir: string): Promise<void> => {
  if (!existsSync(dir)) return;
  const entries = await fs.readdir(dir);
  await Promise.all(
    entries.map((name) => fs.rm(path.join(dir, name), { recursive: true, force: true })),
  );
  purgeImageCacheRecency(dir);
};

/**
 * 目录是否为空（不存在视为空）
 * @param dir - 目录路径
 * @returns 是否为空
 */
const isDirEmpty = async (dir: string): Promise<boolean> => {
  if (!existsSync(dir)) return true;
  const entries = await fs.readdir(dir);
  return entries.length === 0;
};

/**
 * sqlite 单表占用：取所有 TEXT/BLOB 字段 length 之和
 * @param table - 表名
 * @param columns - 列名列表
 * @returns 占用字节数
 */
const tableSize = (table: string, columns: string[]): number => {
  try {
    const expr = columns.map((c) => `COALESCE(length(${c}), 0)`).join(" + ");
    const row = getDb().prepare(`SELECT SUM(${expr}) AS total FROM ${table}`).get() as
      { total: number | null } | undefined;
    return row?.total ?? 0;
  } catch {
    return 0;
  }
};

/**
 * 类别 → 介质 / 占用统计 / 路径展示 / 清空动作
 * @param category - 类别
 * @returns 介质 / 占用统计 / 路径展示 / 清空动作
 */
const categoryHandlers: Record<
  CacheCategory,
  {
    kind: CacheKind;
    path: () => string;
    size: () => number | Promise<number>;
    clear: () => void | Promise<void>;
  }
> = {
  covers: {
    kind: "file",
    path: getCoverCacheDir,
    size: () => dirSize(getCoverCacheDir()),
    clear: () => clearDir(getCoverCacheDir()),
  },
  artists: {
    kind: "file",
    path: getArtistCacheDir,
    size: () => dirSize(getArtistCacheDir()),
    clear: () => clearDir(getArtistCacheDir()),
  },
  backgrounds: {
    kind: "file",
    path: getBackgroundsDir,
    size: () => dirSize(getBackgroundsDir()),
    clear: () => clearDir(getBackgroundsDir()),
  },
  songs: {
    kind: "file",
    path: getSongCacheDir,
    size: () => songCache.stats().size,
    clear: () => {
      cancelPreparedTrack();
      return songCache.clearAll();
    },
  },
  motionCovers: {
    kind: "file",
    path: getMotionCoverCacheDir,
    size: async () => (await motionCoverStats()).totalBytes,
    clear: async () => {
      await clearMotionCover();
    },
  },
  lyric: {
    kind: "db",
    path: () => "lyric_cache",
    size: () => tableSize("lyric_cache", ["data"]),
    clear: clearLyricCache,
  },
  lyricTTML: {
    kind: "db",
    path: () => "lyric_ttml_cache",
    size: () => tableSize("lyric_ttml_cache", ["content"]),
    clear: clearLyricTtmlCache,
  },
  lyricMatch: {
    kind: "db",
    path: () => "lyric_match_cache",
    size: () => tableSize("lyric_match_cache", ["fingerprint", "platform_id", "extra"]),
    clear: clearLyricMatchCache,
  },
};

/**
 * 按介质类型获取类别列表
 * @param kind - 介质类型
 * @returns 类别列表
 */
const idsByKind = (kind: CacheKind): CacheCategory[] =>
  (Object.keys(categoryHandlers) as CacheCategory[]).filter(
    (id) => categoryHandlers[id].kind === kind,
  );

/** 每个 sender 同时钉住的活动背景数上限 */
const MAX_ACTIVE_BG_PINS_PER_SENDER = 4;

/** sender → 已钉活动背景路径键（插入序） */
const activeBackgroundPins = new Map<WebContents, string[]>();
const backgroundSenderSubscriptions = new WeakSet<WebContents>();

/**
 * 解除某 sender 的全部活动背景钉住
 * @param sender - 来源 webContents
 */
const unpinActiveBackgrounds = (sender: WebContents): void => {
  const keys = activeBackgroundPins.get(sender);
  if (!keys) return;
  for (const key of keys) unpinCacheFile(key);
  activeBackgroundPins.delete(sender);
};

/** 注册缓存相关 IPC；同时启动封面/头像/背景的可重建缓存容量维护 */
export const registerCacheIpc = (): void => {
  initImageCacheEviction();

  /**
   * 渲染端上报当前活动背景图，容量维护永不删除
   * 只接受 backgrounds 目录内的 cache:// URL 或绝对路径，其余一律不钉；
   * 上报变化先解除旧钉，sender 销毁时整体解钉，单 sender 有钉住上限
   */
  ipcMain.handle("cache:setActiveBackground", (event, src: string | null): boolean => {
    const sender = event.sender;
    unpinActiveBackgrounds(sender);
    const resolved = src ? resolveBackgroundPinPath(src) : null;
    if (!resolved) return false;

    let keys = activeBackgroundPins.get(sender);
    if (!keys) {
      keys = [];
      activeBackgroundPins.set(sender, keys);
      if (!backgroundSenderSubscriptions.has(sender)) {
        backgroundSenderSubscriptions.add(sender);
        sender.once("destroyed", () => unpinActiveBackgrounds(sender));
      }
    }
    if (keys.length >= MAX_ACTIVE_BG_PINS_PER_SENDER) return false;
    pinCacheFile(resolved);
    keys.push(resolved);
    systemLog.info(`[cache] active background pinned: ${resolved}`);
    return true;
  });
  ipcMain.handle("cache:getStats", async (): Promise<CacheStat[]> => {
    const ids = Object.keys(categoryHandlers) as CacheCategory[];
    return Promise.all(
      ids.map(async (id) => ({
        id,
        kind: categoryHandlers[id].kind,
        path: categoryHandlers[id].path(),
        size: await categoryHandlers[id].size(),
      })),
    );
  });

  ipcMain.handle("cache:clear", async (_event, id: CacheCategory): Promise<void> => {
    const handler = categoryHandlers[id];
    if (!handler) return;
    try {
      await handler.clear();
      systemLog.info(`[cache] cleared ${id}`);
    } catch (err) {
      systemLog.error(`[cache] clear ${id} failed`, err);
      throw err;
    }
  });

  /** 一键清空：按介质分桶，避免误删另一类 */
  ipcMain.handle("cache:clearAllByKind", async (_event, kind: CacheKind): Promise<void> => {
    const ids = idsByKind(kind);
    await Promise.all(ids.map((id) => categoryHandlers[id].clear()));
    systemLog.info(`[cache] cleared all (${kind})`);
  });

  ipcMain.handle("cache:getDir", (): string => getAppCacheDir());

  /**
   * 切换缓存目录
   * - 用户必须选择空目录才允许切换
   * - 切换前清空旧目录下的文件类缓存
   */
  ipcMain.handle(
    "cache:pickDir",
    async (): Promise<{ ok: boolean; dir: string; reason?: "canceled" | "notEmpty" }> => {
      const current = getAppCacheDir();
      const result = await dialog.showOpenDialog({
        title: "选择缓存目录",
        properties: ["openDirectory", "createDirectory"],
      });
      if (result.canceled || result.filePaths.length === 0) {
        return { ok: false, dir: current, reason: "canceled" };
      }
      const next = result.filePaths[0];
      if (!(await isDirEmpty(next))) {
        return { ok: false, dir: current, reason: "notEmpty" };
      }
      await Promise.all(idsByKind("file").map((id) => categoryHandlers[id].clear()));
      store.set("cache.dir", next);
      purgeImageCacheRecency();
      syncCoverCacheDir();
      songCache.reloadDir();
      systemLog.info(`[cache] dir switched to ${next}`);
      return { ok: true, dir: next };
    },
  );

  /** 还原默认缓存目录 */
  ipcMain.handle("cache:resetDir", async (): Promise<string> => {
    await Promise.all(idsByKind("file").map((id) => categoryHandlers[id].clear()));
    store.set("cache.dir", null);
    purgeImageCacheRecency();
    syncCoverCacheDir();
    songCache.reloadDir();
    return defaultCacheDir;
  });

  /** 歌曲文件级缓存：命中查询 */
  ipcMain.handle("cache:song:lookup", (_event, cacheKey: string): Promise<string | null> =>
    songCache.lookup(cacheKey),
  );

  /** 歌曲文件级缓存：命中查询（含随存的音质依据，旧记录无 provenance 按未知来源处理） */
  ipcMain.handle(
    "cache:song:lookupInfo",
    (_event, cacheKey: string): Promise<ResolvedAudioFile | null> => songCache.lookupInfo(cacheKey),
  );

  /** 歌曲文件级缓存：排队下载（跨进程 provenance 先经 validateQualityProvenance 过滤） */
  ipcMain.handle(
    "cache:song:fetch",
    (
      _event,
      cacheKey: string,
      source: TrackSource,
      streamUrl: string,
      preloadId?: string,
      qualityProvenance?: QualityProvenance,
    ): Promise<string | null> =>
      songCache.fetchAsync(
        cacheKey,
        source,
        streamUrl,
        preloadId,
        validateQualityProvenance(qualityProvenance),
      ),
  );

  /** 歌曲文件级缓存：取消进行中的下载 */
  ipcMain.handle("cache:song:cancel", (_event, cacheKey: string): void => {
    songCache.cancel(cacheKey);
  });
};
