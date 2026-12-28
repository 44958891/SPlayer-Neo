/**
 * 动态封面来源分发（网易云 + Apple Music）
 *
 * netease：登录后按歌曲 id 查询动态封面元数据 → 有界下载 mp4；
 * apple：纯公开文字链路（iTunes 检索 → 专辑页 → videoArtwork m3u8）→
 * HLS 全量分段组装 fMP4；两路均经 ISO BMFF 轨道解析确认全部轨道为 vide
 * 且含实际媒体数据后原子落盘，任一步无法确认无声即返回 null 回退静态封面
 */

import fs from "node:fs/promises";
import path from "node:path";
import { callNetease, getNeteaseCookies } from "@main/apis/netease";
import { getMotionCoverRecord, setMotionCoverRecord } from "@main/database/motionCoverCache";
import { store } from "@main/store";
import { getMotionCoverCacheDir } from "@main/utils/config";
import { motionCoverLog } from "@main/utils/logger";
import { toCacheUrl } from "@main/utils/protocol";
import { isSilentVideoProbe, probeMp4Tracks } from "@main/utils/mp4";
import type {
  MotionCoverConfig,
  MotionCoverResult,
  MotionCoverSourceId,
} from "@shared/types/motionCover";
import type { Track } from "@shared/types/player";
import {
  APPLE_HOST_SUFFIXES,
  MAX_PAGE_BYTES,
  resolveAppleCover,
  type AppleResolveContext,
} from "./apple";
import {
  clearMotionCoverFiles,
  clipFileName,
  ensureCacheDir,
  statMotionCoverCache,
  touchClip,
  trimMotionCoverCache,
  writeClipAtomic,
} from "./cacheStore";
import { createOwnerRegistry, type OwnerRegistry } from "./owners";
import { clearVerified, markVerified, unmarkVerified } from "./verified";

/** 单个封面视频的字节上限 */
const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** 请求超时 */
const TIMEOUT_MS = 15_000;
/** 重定向跳数上限 */
const MAX_REDIRECTS = 4;
/** 同时进行的解析任务上限 */
const MAX_CONCURRENT_RESOLVES = 2;
/** 等待队列上限，超出直接返回未命中 */
const MAX_PENDING_RESOLVES = 32;
/** 网络失败后的内存级短退避 */
const FAILURE_BACKOFF_MS = 60_000;
/** 失败记录容量上限，超限清理过期项 */
const FAILURE_MAP_LIMIT = 500;
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36";

/** 配置缺省值；settings.json 顶层 motionCover 缺失或字段非法时整体回退 */
const MOTION_COVER_DEFAULTS: MotionCoverConfig = {
  enabled: false,
  sourcePriority: ["netease"],
  cacheLimitMb: 512,
};

/** 允许下载视频的主机后缀（网易云封面 CDN） */
const NETEASE_HOST_SUFFIXES = [".music.126.net"];

/** 进行中的共享任务 */
interface SharedTask {
  promise: Promise<unknown>;
}

/** 共享所有权登记：同键任务被多使用方共享，全部退出才中止 */
const registry: OwnerRegistry = createOwnerRegistry();
/** 进行中共享任务表（解析任务与下载任务），容量受并发上限约束 */
const sharedTasks = new Map<string, SharedTask>();

/** 缓存清空的代际计数，晚到的下载写盘依此丢弃 */
let cacheGeneration = 0;

/** 曲目键的网络失败时间戳 */
const recentFailures = new Map<string, number>();

/** 并发槽位 */
const slots = { running: 0, queue: [] as (() => void)[] };

/**
 * 读取动态封面配置并做运行时校验
 * @returns 有效配置
 */
const readMotionCoverConfig = (): MotionCoverConfig => {
  const raw = store.get("motionCover" as Parameters<typeof store.get>[0]) as
    Partial<MotionCoverConfig> | undefined;
  if (!raw || typeof raw !== "object") return MOTION_COVER_DEFAULTS;
  const priority = Array.isArray(raw.sourcePriority)
    ? raw.sourcePriority.filter(
        (id): id is MotionCoverSourceId => id === "netease" || id === "apple",
      )
    : [];
  return {
    enabled: typeof raw.enabled === "boolean" ? raw.enabled : MOTION_COVER_DEFAULTS.enabled,
    // 未实现或非法的来源忽略，仅保留真实可用的 netease 与 apple
    sourcePriority: priority.length > 0 ? priority : MOTION_COVER_DEFAULTS.sourcePriority,
    cacheLimitMb:
      typeof raw.cacheLimitMb === "number" && raw.cacheLimitMb > 0
        ? raw.cacheLimitMb
        : MOTION_COVER_DEFAULTS.cacheLimitMb,
  };
};

/**
 * 校验下载地址：仅 https、无内嵌凭证、无显式端口、主机在白名单后缀内
 * @param url - 目标地址
 * @param suffixes - 允许的主机后缀列表
 * @returns 是否允许
 */
const isAllowedUrl = (url: string, suffixes: string[]): boolean => {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password || parsed.port) return false;
    const host = parsed.hostname.toLowerCase();
    return suffixes.some((suffix) => host.endsWith(suffix));
  } catch {
    return false;
  }
};

/**
 * 生成不含查询串的日志地址，避免泄漏签名参数
 * @param url - 原始地址
 * @returns 安全日志地址
 */
const safeLogUrl = (url: string): string => {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "<invalid-url>";
  }
};

/**
 * 受约束的 GET：仅白名单 https、逐跳手动校验重定向并取消前跳响应体
 * @param url - 目标地址
 * @param signal - 中止信号
 * @param suffixes - 允许的主机后缀列表
 * @returns 响应与最终落地地址
 */
const guardFetchTracked = async (
  url: string,
  signal: AbortSignal,
  suffixes: string[],
): Promise<{ res: Response; url: string }> => {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (!isAllowedUrl(current, suffixes))
      throw new Error(`host not allowed: ${safeLogUrl(current)}`);
    const res = await fetch(current, {
      headers: { "User-Agent": USER_AGENT },
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]),
    });
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      void res.body?.cancel().catch(() => {});
      if (!location) throw new Error(`redirect without location: ${safeLogUrl(current)}`);
      current = new URL(location, current).href;
      continue;
    }
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${res.status} ${safeLogUrl(current)}`);
    }
    return { res, url: current };
  }
  throw new Error(`too many redirects: ${safeLogUrl(url)}`);
};

/**
 * 受约束的 GET（网易云白名单）
 * @param url - 目标地址
 * @param signal - 中止信号
 * @returns 响应
 */
const guardFetch = (url: string, signal: AbortSignal): Promise<Response> =>
  guardFetchTracked(url, signal, NETEASE_HOST_SUFFIXES).then(({ res }) => res);

/**
 * 有界读取响应体，超出上限抛错；读取受中止信号与超时共同约束
 * @param res - 响应
 * @param signal - 中止信号
 * @param maxBytes - 字节上限，缺省为单文件上限
 * @returns 文件字节
 */
const readBodyCapped = async (
  res: Response,
  signal: AbortSignal,
  maxBytes: number = MAX_FILE_BYTES,
): Promise<Uint8Array> => {
  const length = Number(res.headers.get("content-length") ?? 0);
  if (length > maxBytes) throw new Error("clip too large");
  if (!res.body) throw new Error("empty body");
  const reader = res.body.getReader();
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]);
  const abortPromise = new Promise<never>((_, reject) => {
    timeout.addEventListener("abort", () => reject(new Error("read aborted")), { once: true });
  });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), abortPromise]);
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new Error("clip too large");
        }
        chunks.push(value);
      }
    }
  } catch (err) {
    // 超时或中止路径同样释放底层流
    await reader.cancel().catch(() => {});
    throw err;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

/**
 * 获取（或复用进行中的）共享任务
 * @param key - 任务键
 * @param owner - 使用方键
 * @param start - 任务启动函数
 * @returns 任务 Promise
 */
const ensureShared = <T>(
  key: string,
  owner: string,
  start: (signal: AbortSignal) => Promise<T>,
): Promise<T> => {
  const existing = sharedTasks.get(key) as { promise: Promise<T> } | undefined;
  if (existing) {
    registry.addOwner(key, owner);
    return existing.promise.finally(() => registry.removeOwner(key, owner));
  }
  const controller = new AbortController();
  const promise = start(controller.signal).finally(() => {
    sharedTasks.delete(key);
    registry.unregister(key);
  });
  registry.register(key, () => controller.abort());
  sharedTasks.set(key, { promise });
  registry.addOwner(key, owner);
  return promise.finally(() => registry.removeOwner(key, owner));
};

/**
 * 是否处于网络失败短退避期
 * @param recordKey - 曲目键
 * @returns 是否退避中
 */
const isBackedOff = (recordKey: string): boolean => {
  const at = recentFailures.get(recordKey);
  if (!at) return false;
  if (Date.now() - at > FAILURE_BACKOFF_MS) {
    recentFailures.delete(recordKey);
    return false;
  }
  return true;
};

/**
 * 记录网络失败时间戳
 * @param recordKey - 曲目键
 */
const markFailure = (recordKey: string): void => {
  recentFailures.set(recordKey, Date.now());
  if (recentFailures.size > FAILURE_MAP_LIMIT) {
    const now = Date.now();
    for (const [key, at] of recentFailures) {
      if (now - at > FAILURE_BACKOFF_MS) recentFailures.delete(key);
    }
  }
};

/**
 * 下载封面视频（共享单飞：同地址只下载一次）
 * @param url - 视频地址
 * @param owner - 使用方键
 * @returns 视频字节；下载失败时 null
 */
const fetchClip = async (url: string, owner: string): Promise<Uint8Array | null> => {
  try {
    const res = await ensureShared(`dl|${url}`, owner, (signal) => guardFetch(url, signal));
    return await readBodyCapped(res, AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS)]));
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    motionCoverLog.warn(`动态封面下载失败：${safeLogUrl(url)} ${(err as Error).message}`);
    return null;
  }
};

/**
 * 校验字节流为无声纯视频并原子落盘；落盘前后核对缓存代际，晚到的写入直接丢弃
 * @param data - 视频字节
 * @param videoUrl - 来源地址（决定缓存文件名）
 * @param generation - 发起下载时的缓存代际
 * @returns cache:// 地址；无法确认无声或已过期时 null
 */
const serveBuffer = async (
  data: Uint8Array,
  videoUrl: string,
  generation: number,
): Promise<string | null> => {
  if (!isSilentVideoProbe(probeMp4Tracks(data))) {
    motionCoverLog.warn(`动态封面含音轨或结构不可确认，拒绝：${safeLogUrl(videoUrl)}`);
    return null;
  }
  if (cacheGeneration !== generation) return null;
  const dir = getMotionCoverCacheDir();
  await ensureCacheDir(dir);
  const name = clipFileName(videoUrl);
  const file = await writeClipAtomic(dir, name, data);
  if (cacheGeneration !== generation) {
    // 清空发生在下载期间，晚到的结果不得复活缓存
    await fs.rm(file, { force: true });
    return null;
  }
  markVerified(file);
  const removed = await trimMotionCoverCache(
    dir,
    readMotionCoverConfig().cacheLimitMb * 1024 * 1024,
  );
  for (const item of removed) unmarkVerified(item);
  motionCoverLog.info(`动态封面已缓存：${name}（${data.byteLength} 字节）`);
  return toCacheUrl(file) ?? null;
};

/**
 * 复用已缓存文件：先核对大小上限，读取后重新校验才对外提供
 * @param videoUrl - 来源地址
 * @returns cache:// 地址；文件缺失、超限或校验不过时 null
 */
const serveCachedFile = async (videoUrl: string): Promise<string | null> => {
  const file = path.join(getMotionCoverCacheDir(), clipFileName(videoUrl));
  const stat = await fs.stat(file).catch(() => null);
  if (!stat || !stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
  let data: Uint8Array;
  try {
    data = new Uint8Array(await fs.readFile(file));
  } catch {
    return null;
  }
  if (!isSilentVideoProbe(probeMp4Tracks(data))) {
    // 缓存内容损坏或非无声视频，删除后按未命中处理
    await fs.rm(file, { force: true });
    unmarkVerified(file);
    return null;
  }
  markVerified(file);
  await touchClip(file);
  return toCacheUrl(file) ?? null;
};

/**
 * 下载并落盘来源视频，成功校验后才写正面匹配记录
 * @param remote - 来源视频地址
 * @param recordKey - 曲目匹配键
 * @param owner - 使用方键
 * @param generation - 缓存代际
 * @returns 解析结果
 */
const downloadAndServe = async (
  remote: string,
  recordKey: string,
  owner: string,
  generation: number,
): Promise<MotionCoverResult | null> => {
  const data = await fetchClip(remote, owner);
  if (cacheGeneration !== generation) return null;
  if (!data) {
    // 网络失败仅短退避，不写任何数据库记录
    markFailure(recordKey);
    return null;
  }
  const url = await serveBuffer(data, remote, generation);
  if (cacheGeneration !== generation) return null;
  if (!url) {
    // 内容确认含音轨或不可确认，记为无动态封面走负 TTL 退避
    setMotionCoverRecord(recordKey, null);
    return null;
  }
  setMotionCoverRecord(recordKey, remote);
  return { url, cacheKey: recordKey, source: "netease" };
};

/**
 * 获取网易云动态封面，仅限已登录时的网易云曲目
 * @param track - 曲目
 * @param recordKey - 曲目匹配键
 * @param owner - 使用方键
 * @param generation - 缓存代际
 * @param signal - 中止信号
 * @returns 解析结果
 */
const resolveNcm = async (
  track: Track,
  recordKey: string,
  owner: string,
  generation: number,
  signal: AbortSignal,
): Promise<MotionCoverResult | null> => {
  if (track.source !== "netease" || !getNeteaseCookies().MUSIC_U) return null;
  signal.throwIfAborted();
  if (isBackedOff(recordKey)) return null;
  const record = getMotionCoverRecord(recordKey);
  if (record !== undefined) {
    if (record === null) return null;
    const cached = await serveCachedFile(record);
    signal.throwIfAborted();
    if (cached) return { url: cached, cacheKey: recordKey, source: "netease" };
    // 缓存文件缺失或损坏：按记录地址重新下载，不当作未命中
    return downloadAndServe(record, recordKey, owner, generation);
  }
  // 元数据请求原生不可中止，返回后先核对信号再继续
  const { body } = await callNetease("song_dynamic_cover", { id: track.id });
  signal.throwIfAborted();
  const remote: string | null = body?.data?.videoPlayUrl || null;
  if (!remote) {
    setMotionCoverRecord(recordKey, null);
    motionCoverLog.info(`${track.title}：无动态封面`);
    return null;
  }
  return downloadAndServe(remote, recordKey, owner, generation);
};

/**
 * 占用并发槽位执行；排队期间被取消直接返回 null，不执行任务
 * @param owner - 使用方键，用于排队取消
 * @param fn - 任务函数
 * @returns 任务结果，排队溢出或排队被取消时 null
 */
const withSlot = async <T>(owner: string, fn: () => Promise<T>): Promise<T | null> => {
  if (slots.running >= MAX_CONCURRENT_RESOLVES) {
    if (slots.queue.length >= MAX_PENDING_RESOLVES) return null;
    const waiter = registry.acquireWait(owner);
    try {
      await Promise.race([new Promise<void>((resolve) => slots.queue.push(resolve)), waiter.done]);
    } catch {
      return null;
    } finally {
      registry.releaseWait(waiter);
    }
  }
  slots.running++;
  try {
    return await fn();
  } finally {
    slots.running--;
    slots.queue.shift()?.();
  }
};

/**
 * 取消一个使用方发起的进行中请求
 * @param owner - 使用方键
 * @returns 被中止的任务数
 */
export const cancelMotionCover = (owner: string): number => registry.cancelOwner(owner);

/**
 * 取消使用方键以指定前缀开头的全部任务（渲染窗口销毁、清空缓存时调用）
 * @param prefix - 使用方键前缀
 * @returns 被中止的任务数
 */
export const cancelMotionCoverByPrefix = (prefix: string): number => registry.cancelPrefix(prefix);

/**
 * 构建 Apple 来源解析的宿主能力：约束读取、分段下载与既有落盘校验的闭包
 * @param generation - 发起解析时的缓存代际
 * @param signal - 中止信号
 * @returns 宿主能力
 */
const createAppleContext = (generation: number, signal: AbortSignal): AppleResolveContext => ({
  signal,
  textFetch: async (url, maxBytes) => {
    const { res } = await guardFetchTracked(url, signal, APPLE_HOST_SUFFIXES);
    return new TextDecoder().decode(await readBodyCapped(res, signal, maxBytes));
  },
  pageFetch: async (url) => {
    const { res, url: finalUrl } = await guardFetchTracked(url, signal, APPLE_HOST_SUFFIXES);
    return {
      html: new TextDecoder().decode(await readBodyCapped(res, signal, MAX_PAGE_BYTES)),
      finalUrl,
    };
  },
  fetchBytes: async (url) => {
    try {
      const { res } = await guardFetchTracked(url, signal, APPLE_HOST_SUFFIXES);
      return await readBodyCapped(res, signal);
    } catch (err) {
      if ((err as Error).name === "AbortError") throw err;
      motionCoverLog.warn(`动态封面分段下载失败：${safeLogUrl(url)} ${(err as Error).message}`);
      return null;
    }
  },
  serve: (data, sourceUrl) => serveBuffer(data, sourceUrl, generation),
  serveCached: (sourceUrl) => serveCachedFile(sourceUrl),
  markFailure,
  isBackedOff,
  isStale: () => cacheGeneration !== generation,
});

/**
 * 获取曲目的动态封面
 * @param track - 曲目
 * @param owner - 使用方键（`${senderId}|${requestId}`），用于共享取消
 * @returns 解析结果，无动态封面、被中止或无法确认无声时为 null
 */
export const resolveMotionCover = async (
  track: Track,
  owner: string,
): Promise<MotionCoverResult | null> => {
  const config = readMotionCoverConfig();
  if (!config.enabled || !track?.title || !track.artists?.length) return null;
  return withSlot(owner, async () => {
    for (const source of config.sourcePriority) {
      // 各来源按歌曲 id 维度匹配；Apple 来源按专辑身份检索，无平台登录要求
      const recordKey = `${source}|${track.id}`;
      try {
        const generation = cacheGeneration;
        const result = await ensureShared(`${source}|${recordKey}`, owner, (signal) =>
          source === "apple"
            ? resolveAppleCover(track, recordKey, createAppleContext(generation, signal))
            : resolveNcm(track, recordKey, owner, generation, signal),
        );
        if (result) return result;
      } catch (err) {
        if ((err as Error).name === "AbortError") return null;
        motionCoverLog.warn(`动态封面解析失败：${(err as Error).message}`);
        return null;
      }
    }
    return null;
  });
};

/**
 * 动态封面缓存统计
 * @returns 真实文件数与总字节
 */
export const motionCoverStats = async () => statMotionCoverCache(getMotionCoverCacheDir());

/**
 * 清空动态封面缓存：先中止全部在途任务并推进代际，晚到的下载写盘会被丢弃
 * @returns 被删除的文件数
 */
export const clearMotionCover = async (): Promise<number> => {
  cacheGeneration++;
  cancelMotionCoverByPrefix("");
  recentFailures.clear();
  const removed = await clearMotionCoverFiles(getMotionCoverCacheDir());
  clearVerified();
  const { clearMotionCoverCache } = await import("@main/database/motionCoverCache");
  clearMotionCoverCache();
  motionCoverLog.info("动态封面缓存已清空");
  return removed.length;
};
