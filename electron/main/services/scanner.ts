import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { JsScanEvent, JsScannedTrack } from "@splayer/audio-engine";
import { getEngine } from "./engine";
import {
  getAllTracks,
  upsertTracks,
  deleteTracksByPaths,
  getFileRecords,
  getCueTrackPathsByDirs,
  type UpsertTrack,
} from "@main/database";
import { broadcast } from "@main/utils/broadcast";
import { toCacheUrl } from "@main/utils/protocol";
import { toMs } from "@main/utils/time";
import { parseArtists, parseAlbum } from "@main/utils/metadata";
import { getCoverCacheDir, isWin } from "@main/utils/config";
import { libraryLog } from "@main/utils/logger";
import { getCueAudioPath, parseCueSheet, extractCuePath } from "./cue";
import { readFileAutoEncoding } from "@main/utils/encoding";

let scanning = false;
/** 扫描代次：startScan / cancelScan 递增，使旧回调（progress 批次、done 收尾）的滞后写入全部作废 */
let scanGeneration = 0;

/** 路径比较键，Windows 下保持大小写不敏感 */
const pathKey = (value: string): string => {
  const resolved = path.resolve(value);
  return isWin ? resolved.toLowerCase() : resolved;
};

/**
 * Rust 扫描/探测结果 → 数据库 Upsert 记录
 * id 由文件路径哈希生成，标签编辑回灌与扫描共用此规则
 */
export const scannedToUpsert = (track: JsScannedTrack): UpsertTrack => {
  const id = createHash("sha256").update(track.path).digest("hex").slice(0, 16);
  // 年份随 album JSON 持久化（无专辑名时不虚构 album，年份随之省略）
  const album = parseAlbum(track.album ?? "");
  return {
    id,
    path: track.path,
    title: track.title || track.path.split(/[/\\]/).pop() || track.path,
    track: track.track,
    disc: track.disc,
    genre: track.genre,
    artists: parseArtists(track.artist ?? ""),
    album: album ? { ...album, year: track.year ?? album.year } : undefined,
    duration: toMs(track.duration),
    cover: toCacheUrl(track.cover),
    codec: track.codec,
    sampleRate: track.sampleRate,
    bitRate: track.bitRate,
    channels: track.channels,
    bitsPerSample: track.bitsPerSample,
    fileSize: track.fileSize,
    mtime: track.mtime,
    ctime: track.ctime,
  };
};

/** 既有 CUE 分轨组：mtime 为 cue 文件印章，时长/大小为分轨解析时引用音频的印章 */
interface CueGroup {
  mtime: number;
  paths: string[];
  /** 容器整轨的入库路径 */
  audioPath?: string;
  /** 解析时音频总时长（末分轨 cueEndMs），用于识别音频被整文件替换 */
  audioDurationMs?: number;
  /** 解析时音频文件大小（分轨行 file_size） */
  audioFileSize?: number;
}

/** 同步 CUE 虚拟曲目到曲库；代次已过期（已取消/新一轮扫描接管）时不做任何写回 */
const syncCueTracks = async (
  generation: number,
  cueFiles: string[],
  dirs: string[],
  unavailableDirs: string[] = [],
): Promise<number> => {
  if (generation !== scanGeneration) return 0;
  const allTracks = getAllTracks();
  // 真实音频文件
  const audioByPath = new Map(
    allTracks.flatMap((track) =>
      !track.cuePath && track.path ? [[pathKey(track.path), track] as const] : [],
    ),
  );
  // 跳过未变化的 CUE
  const existingByCue = new Map<string, CueGroup>();
  for (const track of allTracks) {
    if (!track.cuePath || !track.path) continue;
    const key = pathKey(track.cuePath);
    const group = existingByCue.get(key);
    if (group) {
      group.paths.push(track.path);
      // 末分轨 cueEndMs 即解析时音频总时长，取最大值
      if (track.cueEndMs !== undefined && track.cueEndMs > (group.audioDurationMs ?? -1)) {
        group.audioDurationMs = track.cueEndMs;
      }
    } else {
      existingByCue.set(key, {
        mtime: track.mtime ?? -1,
        paths: [track.path],
        audioPath: track.cueAudioPath,
        audioDurationMs: track.cueEndMs,
        audioFileSize: track.fileSize,
      });
    }
  }

  const upserts: UpsertTrack[] = [];
  const nextPaths = new Set<string>();

  for (const cuePath of cueFiles) {
    try {
      const cueStat = await fs.stat(cuePath);
      const existing = existingByCue.get(pathKey(cuePath));
      // .cue 未变化：仍需核对引用音频没有整文件被替换，否则分轨时长/音质过期
      if (existing && existing.mtime === cueStat.mtimeMs) {
        const audio = existing.audioPath ? audioByPath.get(pathKey(existing.audioPath)) : undefined;
        // 容器行缺失（音频未入库/不可达）时无从比对，按原样保留
        const audioIntact =
          !audio ||
          (audio.duration === existing.audioDurationMs &&
            audio.fileSize === existing.audioFileSize);
        if (audioIntact) {
          for (const trackPath of existing.paths) nextPaths.add(trackPath);
          continue;
        }
      }
      const content = await readFileAutoEncoding(cuePath);
      const audioPath = getCueAudioPath(content, cuePath);
      if (!audioPath) continue;
      const audio = audioByPath.get(pathKey(audioPath));
      if (!audio || audio.duration <= 0) continue;
      const cueTracks = parseCueSheet(content, cuePath, audio.duration);
      for (const cueTrack of cueTracks) {
        const id = createHash("sha256").update(cueTrack.path).digest("hex").slice(0, 16);
        nextPaths.add(cueTrack.path);
        upserts.push({
          id,
          path: cueTrack.path,
          cuePath: cueTrack.cuePath,
          // 存容器整轨的真实入库路径（而非 CUE FILE 行解析值），保证与容器行 path 精确相等，据此隐藏容器
          cueAudioPath: audio.path,
          cueStartMs: cueTrack.cueStartMs,
          cueEndMs: cueTrack.cueEndMs,
          title: cueTrack.title,
          track: cueTrack.track,
          artists: cueTrack.artists,
          album: cueTrack.album,
          duration: cueTrack.duration,
          cover: audio.cover,
          codec: audio.quality?.codec,
          sampleRate: audio.quality?.sampleRate,
          bitRate: audio.quality?.bitRate,
          channels: audio.quality?.channels,
          bitsPerSample: audio.quality?.bitsPerSample,
          fileSize: audio.fileSize ?? cueStat.size,
          mtime: cueStat.mtimeMs,
          ctime: cueStat.ctimeMs,
        });
      }
    } catch (error) {
      libraryLog.warn(`解析 CUE 失败 [${cuePath}]:`, error);
      // 解析失败时保留既有分轨，避免误删
      const existing = existingByCue.get(pathKey(cuePath));
      if (existing) {
        for (const trackPath of existing.paths) nextPaths.add(trackPath);
      }
    }
  }

  // 写回前复核代次：取消/新一轮扫描后丢弃本次累积的全部写入
  if (generation !== scanGeneration) return 0;
  if (upserts.length > 0) upsertTracks(upserts);
  const stalePaths = getCueTrackPathsByDirs(dirs).filter((trackPath) => {
    if (nextPaths.has(trackPath)) return false;
    // 不可达目录下的分轨不删除：从虚拟路径提取真实 cuePath 做目录判断
    const realCuePath = extractCuePath(trackPath);
    if (!realCuePath) return true;
    return !unavailableDirs.some((dir) => realCuePath.startsWith(dir));
  });
  if (stalePaths.length > 0) deleteTracksByPaths(stalePaths);
  return nextPaths.size;
};

/** 完成 Rust 扫描后的收尾同步；代次已过期时整体作废，不写回也不复位扫描状态 */
const finishScan = async (
  generation: number,
  dirs: string[],
  event: JsScanEvent,
): Promise<void> => {
  if (generation !== scanGeneration) return;
  if (event.removedPaths && event.removedPaths.length > 0) {
    deleteTracksByPaths(event.removedPaths);
    libraryLog.info(`清理 ${event.removedPaths.length} 个已删除文件`);
  }
  const cueCount = await syncCueTracks(
    generation,
    event.cueFiles ?? [],
    dirs,
    event.unavailableDirs ?? [],
  );
  if (generation !== scanGeneration) return;
  scanning = false;
  broadcast("library:scanProgress", {
    phase: "done",
    total: event.total,
    scanned: event.scanned,
  });
  libraryLog.info(`扫描完成: ${event.scanned}/${event.total} 个文件，CUE 分轨 ${cueCount} 首`);
};

/** 是否正在扫描 */
export const isScanning = (): boolean => scanning;

/**
 * 开始扫描
 * @param dirs 扫描目录列表
 * @param incremental 是否增量扫描（跳过未变化的文件）
 */
export const startScan = (dirs: string[], incremental = true): void => {
  if (scanning) {
    libraryLog.warn("已有扫描任务进行中，跳过");
    return;
  }
  if (dirs.length === 0) {
    libraryLog.warn("无扫描目录，跳过");
    return;
  }

  // 新代次作废上一轮在途回调（含已排队未处理的 done 收尾），防止旧收尾写回并干扰新一轮扫描
  scanGeneration++;
  const generation = scanGeneration;
  scanning = true;
  libraryLog.info(`开始扫描 ${dirs.length} 个目录 (增量=${incremental})`);

  // 增量扫描时传入已有文件记录，Rust 端会比对 mtime/size 跳过未变化的文件
  const incrementalData = incremental ? getFileRecords() : undefined;

  const engine = getEngine();
  engine.scanDirs(
    dirs,
    (event: JsScanEvent) => {
      switch (event.eventType) {
        case "progress": {
          // 非当前代次（已取消/新一轮接管）或已收尾：丢弃滞后批次，避免写回已删除目录的曲目
          if (generation !== scanGeneration || !scanning) break;
          // 批量写入数据库
          if (event.tracks && event.tracks.length > 0) {
            upsertTracks(event.tracks.map(scannedToUpsert));
          }
          broadcast("library:scanProgress", {
            phase: "scanning",
            total: event.total,
            scanned: event.scanned,
            current: event.current,
          });
          break;
        }
        case "done": {
          void finishScan(generation, dirs, event).catch((error) => {
            libraryLog.error("扫描收尾失败:", error);
            // 只有当前代次负责复位扫描状态并广播；过期收尾不得影响新一轮扫描
            if (generation === scanGeneration) {
              scanning = false;
              broadcast("library:scanProgress", {
                phase: "done",
                total: event.total,
                scanned: event.scanned,
              });
            }
          });
          break;
        }
      }
    },
    getCoverCacheDir(),
    incrementalData,
  );
};

/** 取消正在进行的扫描 */
export const cancelScan = (): void => {
  if (!scanning) return;
  // 先递增代次：取消后触发的旧 progress/done 回调全部因代次不符被丢弃
  scanGeneration++;
  const engine = getEngine();
  engine.cancelScan();
  scanning = false;
  libraryLog.info("已发送扫描取消信号");
};
