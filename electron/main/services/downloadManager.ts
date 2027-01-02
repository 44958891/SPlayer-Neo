/**
 * 下载管理服务
 *
 * 渲染层构建好请求后交给本服务：整批入队、串行下载，轮到某任务且
 * 缺少 URL 时经 download:resolve 向渲染层即时索取
 */

import fs from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { app } from "electron";
import { store } from "@main/store";
import { getDownloadDir, getCoverCacheDir, getAppCacheDir } from "@main/utils/config";
import { broadcast } from "@main/utils/broadcast";
import { downloadLog } from "@main/utils/logger";
import { getEngine } from "@main/services/engine";
import { fetchBytes } from "@main/utils/fetchBytes";
import { resolveStreamingMediaSource } from "@main/services/streaming/mediaSource";
import {
  renderDownloadPath,
  dedupePath,
  resolveExtension,
  extensionFromDisposition,
  extFromCodec,
  findExistingAudio,
  KNOWN_EXTS,
} from "@main/utils/filename";
import { levelMeets, levelOfQuality, qualityRank, type QualityLevel } from "@shared/utils/quality";
import { validateQualityProvenance } from "@shared/utils/qualityProvenance";
import { findPlatformQuality } from "@shared/utils/platformQuality";
import { downloadQualityMeets } from "@shared/utils/downloadQuality";
import * as db from "@main/database/downloads";
import { ErrorCode } from "@shared/types/errors";
import type { JsTagWriteRequest } from "@splayer/audio-engine";
import type { AudioQuality } from "@shared/types/player";
import type { ResolvedAudioFile } from "@shared/types/quality";
import type {
  DownloadRequest,
  DownloadResolvePayload,
  DownloadResolution,
  DownloadTask,
  DownloadTrackIdentity,
  EnqueueResult,
} from "@shared/types/download";

/** 进度推送节流间隔 */
const PROGRESS_INTERVAL_MS = 250;
/** 拒绝的响应 Content-Type 前缀（命中即非音频） */
const REJECTED_MIME_PREFIXES = ["text/html", "application/json", "application/xml", "text/xml"];

/** 是否拒绝的 MIME 类型 */
const isRejectedMime = (mime: string | null): boolean =>
  !!mime && REJECTED_MIME_PREFIXES.some((prefix) => mime.toLowerCase().startsWith(prefix));

/** 首字节是否像音频 */
const looksLikeAudio = async (filePath: string): Promise<boolean> => {
  let fd: FileHandle | null = null;
  try {
    fd = await fsp.open(filePath, "r");
    const buf = Buffer.alloc(4);
    const { bytesRead } = await fd.read(buf, 0, 4, 0);
    if (bytesRead === 0) return false;
    return buf[0] !== 0x3c && buf[0] !== 0x7b && buf[0] !== 0x5b;
  } catch {
    return false;
  } finally {
    if (fd) await fd.close().catch(() => {});
  }
};

interface Pending {
  req: DownloadRequest;
  task: DownloadTask;
  controller: AbortController;
  dedupeKey: string;
  /** 已被删除：收尾的状态广播应被丢弃，避免删行后又被写回 */
  removed?: boolean;
}

/** 全部未结束任务（排队中 + 进行中），按 taskId */
const tasks = new Map<string, Pending>();
/** 等待下载的 taskId，FIFO */
const queue: string[] = [];
/** 正在下载的 taskId 集合（并发下载，上限见 maxConcurrency） */
const active = new Set<string>();

/** 并发上限；每次 pump 时从设置读取，改设置后下一个任务即生效 */
const maxConcurrency = (): number => {
  const raw = Number(store.get("download.concurrency"));
  if (!Number.isFinite(raw)) return 1;
  return Math.min(6, Math.max(1, Math.floor(raw)));
};

/** 渲染层解析结果的等待门 */
interface ResolutionGate {
  resolve: (res: DownloadResolution) => void;
  reject: (err: Error) => void;
}

/** 轮到下载但缺 URL 的任务，按 taskId 等待渲染层回传解析 */
const resolutionGates = new Map<string, ResolutionGate>();

/** 临时分片目录（与用户下载目录隔离） */
const tmpDir = (): string => path.join(getAppCacheDir(), "downloads-tmp");

/** 去重键：同一首歌同一档位只下一次；具体选择并入键，区分同等级的不同品牌档位 */
const dedupeKeyOf = (req: DownloadRequest): string =>
  `${req.track.source}:${req.track.id}:${req.qualityLevel}:${req.qualitySelection ?? ""}`;

/** 合并艺术家名 */
const artistString = (req: DownloadRequest): string =>
  req.track.artists.map((artist) => artist.name).join("/");

/**
 * 取多个档位中的最高者（忽略缺省值），升级下限按「目标档位 vs 原文件实测」取最高
 * @param levels - 候选档位，允许 null/undefined
 * @returns 最高档位；全部缺省返回 null
 */
const maxQualityLevel = (...levels: (QualityLevel | null | undefined)[]): QualityLevel | null => {
  let best: QualityLevel | null = null;
  for (const level of levels) {
    if (level && (!best || qualityRank(level) > qualityRank(best))) best = level;
  }
  return best;
};

/** 本地同名检测认可的音频扩展名（与下载落盘清单同源，避免两处漂移） */
const LOCAL_AUDIO_EXTS = KNOWN_EXTS;

/**
 * 读取目录下音频文件的基名集合（小写）
 * @returns 基名集合；目录不存在或不可读返回 null
 */
const audioBaseNames = async (dir: string): Promise<Set<string> | null> => {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const names = new Set<string>();
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (!LOCAL_AUDIO_EXTS.has(ext)) continue;
    names.add(entry.name.slice(0, entry.name.length - ext.length).toLowerCase());
  }
  return names;
};

/**
 * 下载目录是否已有同名音频（任意音频扩展名，大小写不敏感）
 * @param cache 批量入队时的目录快照缓存（relDir → 基名集合），避免重复扫描
 */
const localTrackExists = async (
  req: DownloadRequest,
  cache?: Map<string, Set<string> | null>,
): Promise<boolean> => {
  const { relDir, baseName } = renderDownloadPath(
    store.get("download.folderScheme"),
    store.get("download.fileTemplate"),
    {
      artist: artistString(req),
      title: req.track.title,
      album: req.track.album?.name ?? "",
    },
  );
  let names = cache?.get(relDir);
  if (names === undefined) {
    names = await audioBaseNames(path.join(getDownloadDir(), relDir));
    cache?.set(relDir, names);
  }
  return names?.has(baseName.toLowerCase()) === true;
};

/** 广播任务状态 */
const broadcastState = (task: DownloadTask): void => {
  // 已删除的任务：收尾态（如中断产生的 canceled）不再写回 DB / 推送，否则会在删行后复活
  if (tasks.get(task.taskId)?.removed) return;
  db.upsert(task);
  broadcast("download:state", task);
};

/** 跨盘安全移动 */
const moveFile = async (src: string, dest: string): Promise<void> => {
  try {
    await fsp.rename(src, dest);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EXDEV") {
      await fsp.copyFile(src, dest);
      await fsp.unlink(src);
    } else {
      throw err;
    }
  }
};

/**
 * 把流写到临时文件并按节流推进度
 * @returns 已接收字节数
 */
const streamToFile = async (
  body: ReadableStream<Uint8Array>,
  partPath: string,
  taskId: string,
  total: number,
  signal: AbortSignal,
): Promise<number> => {
  const reader = body.getReader();
  let received = 0;
  let lastTs = 0;
  // 交给 pipeline 管理写入流
  const source = (async function* read() {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        received += value.length;
        const now = Date.now();
        if (now - lastTs >= PROGRESS_INTERVAL_MS) {
          lastTs = now;
          broadcast("download:progress", { taskId, received, total }, true);
        }
        yield value;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  })();
  await pipeline(source, fs.createWriteStream(partPath), { signal });
  return received;
};

/** 正整数且不超过 native writer 的 u32 上限，越界值不写入（binding 会拒绝整个请求） */
const positiveInt = (value: number | undefined): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 0xffffffff
    ? value
    : undefined;

/** 写入标签（封面/元信息/歌词）；只写真实已有信息，失败返回 false 但不影响音频文件 */
const applyTags = async (req: DownloadRequest, filePath: string): Promise<boolean> => {
  const { tagOptions } = req;
  const writeRequest: JsTagWriteRequest = { path: filePath };
  let hasWrite = false;
  if (tagOptions.embedMeta) {
    const title = req.track.title.trim();
    const artist = artistString(req);
    const albumName = req.track.album?.name?.trim();
    const albumArtist = req.track.album?.artist?.trim();
    const genre = req.track.genre?.trim();
    const year = positiveInt(req.track.year ?? req.track.album?.year);
    const trackNumber = positiveInt(req.track.track);
    const discNumber = positiveInt(req.track.disc);
    if (title) {
      writeRequest.title = title;
      hasWrite = true;
    }
    if (artist) {
      writeRequest.artist = artist;
      hasWrite = true;
    }
    if (albumName) {
      writeRequest.album = albumName;
      hasWrite = true;
    }
    if (albumArtist) {
      writeRequest.albumArtist = albumArtist;
      hasWrite = true;
    }
    if (year) {
      writeRequest.year = year;
      hasWrite = true;
    }
    if (genre) {
      writeRequest.genre = genre;
      hasWrite = true;
    }
    if (trackNumber) {
      writeRequest.trackNumber = trackNumber;
      hasWrite = true;
    }
    if (discNumber) {
      writeRequest.discNumber = discNumber;
      hasWrite = true;
    }
  }
  if (tagOptions.embedLyric && req.lyricText) {
    writeRequest.lyrics = req.lyricText;
    hasWrite = true;
  }
  if (tagOptions.embedCover && req.coverUrl) {
    const cover = await fetchBytes(req.coverUrl, { requireImage: true });
    if (cover) {
      writeRequest.cover = cover;
      hasWrite = true;
    } else {
      downloadLog.warn(`封面下载失败，跳过封面: ${req.coverUrl}`);
    }
  }
  if (!hasWrite) return true;
  try {
    const results = await getEngine().writeTrackTags([writeRequest], getCoverCacheDir());
    return results[0]?.success === true;
  } catch (err) {
    downloadLog.warn(`写标签失败 ${filePath}:`, err);
    return false;
  }
};

/** 写同名歌词文件，失败仅告警不影响音频 */
const writeSidecar = async (filePath: string, text: string): Promise<void> => {
  try {
    await fsp.writeFile(filePath, text, "utf-8");
  } catch (err) {
    downloadLog.warn(`写歌词文件失败 ${filePath}:`, err);
  }
};

/** 按开关写 .lrc（所选格式）与 .ttml（完整） */
const writeLyricFiles = async (req: DownloadRequest, audioPath: string): Promise<void> => {
  const base = audioPath.slice(0, audioPath.length - path.extname(audioPath).length);
  if (req.tagOptions.writeLrc && req.lyricText) await writeSidecar(`${base}.lrc`, req.lyricText);
  if (req.tagOptions.saveTtml && req.ttmlText) await writeSidecar(`${base}.ttml`, req.ttmlText);
};

/** 渲染层解析回传的等待上限；渲染进程重载/漏回响应时不无限占用下载槽位 */
const RESOLUTION_TIMEOUT_MS = 30000;

/** 等待渲染层补全解析；任务被取消/删除时经中断信号立即拒绝，迟迟不回传则超时拒绝 */
const waitForResolution = (taskId: string, signal: AbortSignal): Promise<DownloadResolution> =>
  new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | null = setTimeout(() => {
      timer = null;
      resolutionGates.delete(taskId);
      signal.removeEventListener("abort", onAbort);
      reject(
        Object.assign(new Error("resolution timeout"), {
          errorCode: ErrorCode.URL_RESOLVE_FAILED,
        }),
      );
    }, RESOLUTION_TIMEOUT_MS);
    const onAbort = (): void => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolutionGates.delete(taskId);
      reject(new Error("resolution aborted"));
    };
    const gate: ResolutionGate = {
      resolve: (res) => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        resolutionGates.delete(taskId);
        signal.removeEventListener("abort", onAbort);
        resolve(res);
      },
      reject: (err) => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        resolutionGates.delete(taskId);
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    };
    resolutionGates.set(taskId, gate);
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });

/** 渲染层回传解析结果 */
export const submitResolution = (taskId: string, res: DownloadResolution): void => {
  resolutionGates.get(taskId)?.resolve(res);
};

/** 校验跨进程传入的错误码是否为已知 ErrorCode，防止任意字符串注入任务记录
 * @param value - 渲染层回传的错误码
 * @returns 是否为枚举内的合法错误码
 */
const isKnownErrorCode = (value: unknown): value is ErrorCode =>
  typeof value === "string" && (Object.values(ErrorCode) as string[]).includes(value);

/** 渲染层解析失败，任务按失败收尾；错误码经白名单校验后随任务落库，缺省或非法按 UNKNOWN 兜底
 * @param taskId - 任务 ID
 * @param errorCode - 渲染层解析失败的具体原因码
 */
export const failResolution = (taskId: string, errorCode?: string): void => {
  const gate = resolutionGates.get(taskId);
  if (!gate) return;
  const code = isKnownErrorCode(errorCode) ? errorCode : undefined;
  gate.reject(Object.assign(new Error("resolve failed"), code ? { errorCode: code } : {}));
};

/** 实际下载 + 落盘 + 写标签 */
const runTask = async (
  req: DownloadRequest,
  task: DownloadTask,
  controller: AbortController,
): Promise<void> => {
  const partPath = path.join(tmpDir(), `${req.taskId}.part`);
  /** 已换到临时位、校验中/待落位的候选文件（失败时需清理） */
  let verifiedPath: string | null = null;

  try {
    // 轮到才向渲染层即时解析
    if (!req.url) {
      const payload: DownloadResolvePayload = {
        taskId: req.taskId,
        track: req.track,
        qualityLevel: req.qualityLevel,
        qualitySelection: req.qualitySelection,
        tagOptions: req.tagOptions,
        coverUrl: req.coverUrl,
        lyricFileFormat: req.lyricFileFormat,
      };
      const resolution = waitForResolution(req.taskId, controller.signal);
      broadcast("download:resolve", payload);
      Object.assign(req, await resolution);
    }
    const audioUrl =
      req.track.source === "streaming" && req.track.serverId && req.track.originalId
        ? (
            await resolveStreamingMediaSource(
              req.track.serverId,
              req.track.originalId,
              crypto.randomUUID(),
              controller.signal,
            )
          ).url
        : req.url;
    if (!audioUrl) throw new Error("missing download url");

    const downloadDir = req.targetDir ?? getDownloadDir();
    const { relDir, baseName } = renderDownloadPath(
      store.get("download.folderScheme"),
      store.get("download.fileTemplate"),
      {
        artist: artistString(req),
        title: req.track.title,
        album: req.track.album?.name ?? "",
      },
    );
    // 音质升级直接落到原文件所在目录，不套用文件夹分类
    const targetDir = req.targetDir ? downloadDir : path.join(downloadDir, relDir);
    const finalNoExt = path.join(targetDir, baseName);
    // 升级任务强制覆盖写：目标位可能正是待替换的原文件
    const policy = req.replaceSourcePath ? "overwrite" : store.get("download.overwritePolicy");

    // skip 策略：同名文件可能因实测编解码器而落在不同扩展名下，逐个探测
    if (policy === "skip") {
      const existing = findExistingAudio(finalNoExt);
      if (existing) {
        task.status = "done";
        task.filePath = existing;
        task.finishedAt = Date.now();
        broadcastState(task);
        return;
      }
    }

    await fsp.mkdir(tmpDir(), { recursive: true });
    await fsp.mkdir(targetDir, { recursive: true });

    const response = await fetch(audioUrl, { signal: controller.signal });
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status}`);
    }
    const mime = response.headers.get("content-type");
    if (isRejectedMime(mime)) throw new Error(`rejected mime ${mime}`);
    const total = Number(response.headers.get("content-length")) || req.declaredSize || 0;
    // 插件音源地址常无路径后缀（302 到 CDN），响应文件名扩展名是候选信号，实际以探测编解码器为准
    const dispositionExt = extensionFromDisposition(response.headers.get("content-disposition"));

    const received = await streamToFile(
      response.body as ReadableStream<Uint8Array>,
      partPath,
      req.taskId,
      total,
      controller.signal,
    );
    if (received === 0) throw new Error("empty body");
    if (!(await looksLikeAudio(partPath))) throw new Error("not audio");

    const ext = resolveExtension(req.declaredFormat, mime, audioUrl, dispositionExt);
    // 带正确扩展名换到临时位：引擎探测按内容解析，扩展名兜底更稳
    const partWithExt = path.join(tmpDir(), `${req.taskId}${ext}`);
    await moveFile(partPath, partWithExt);
    verifiedPath = partWithExt;

    // 升级任务：此刻原文件尚未被动过，探测其档位参与下限取最高
    const replaceSource =
      req.replaceSourcePath && fs.existsSync(req.replaceSourcePath) ? req.replaceSourcePath : null;
    const probedLevel = replaceSource ? await probeFileLevel(replaceSource) : null;
    // 选择项对应的平台音质选项；未带选择的下载为空
    const selectionOption = req.qualitySelection
      ? findPlatformQuality(req.qualitySelection)
      : undefined;
    // 品牌目标按平台保证规格校验，显式物理下限与原文件实测仍参与升级保护
    const selectionFloor = selectionOption?.requiresDeclaration
      ? (selectionOption.minimumLevel ?? (selectionOption.family === "premium" ? "hi-res" : null))
      : (selectionOption?.level ?? req.qualityLevel);
    const minLevel: QualityLevel | null = replaceSource
      ? selectionOption
        ? maxQualityLevel(req.minLevel, selectionFloor, probedLevel)
        : maxQualityLevel(req.minLevel, probedLevel, req.qualityLevel)
      : req.track.source === "streaming"
        ? null
        : selectionFloor;

    // 先校验候选文件再落位覆盖：无效数据（音源加密/损坏）必拒；
    // 实际档位低于下限也拒。杜绝"先覆盖再发现是垃圾"导致原文件丢失
    const quality = await verifyDownloadCandidate(partWithExt, minLevel);
    // 带平台具体选择时按选择项校验（声明档位、来源平台、品牌档位映射）；
    // 未带选择返回 undefined，保持原有通用下限行为
    if (
      downloadQualityMeets({
        selection: req.qualitySelection,
        qualityLevel: req.qualityLevel,
        source: req.track.source,
        provenance: validateQualityProvenance(req.qualityProvenance),
        quality,
      }) === false
    ) {
      throw Object.assign(
        new Error(
          `declared quality not met: ${req.qualitySelection} got ${levelOfQuality(quality)}`,
        ),
        {
          errorCode: ErrorCode.DOWNLOAD_QUALITY_NOT_MET,
          actualLevel: levelOfQuality(quality),
          requiredLevel: req.qualityLevel,
        },
      );
    }
    verifiedPath = null;

    // 扩展名以解码器实测编解码器为准：插件声明格式常缺失、CDN 的 Content-Type
    // 一律 audio/mpeg，会让母带/无损文件落成 .mp3（内容其实是 FLAC）
    const finalExt = extFromCodec(quality.codec) ?? ext;
    const desiredPath = `${finalNoExt}${finalExt}`;
    // 升级任务允许覆盖，但只能覆盖「被替换的那个文件」：
    // 升级常伴随扩展名变化（a.mp3 实为 flac → a.flac），若目录里另有一个
    // 同基名的 a.flac（用户保留的另一版本），直接覆盖会把它删掉
    const overwriteTarget = req.replaceSourcePath ? replaceSource : null;
    const finalPath =
      policy !== "overwrite" || (desiredPath !== overwriteTarget && fs.existsSync(desiredPath))
        ? dedupePath(finalNoExt, finalExt)
        : desiredPath;
    await moveFile(partWithExt, finalPath);

    await writeLyricFiles(req, finalPath);
    const tagOk = await applyTags(req, finalPath);

    // 最终 stat 在写标签之后取：写标签走 temp+rename 会刷新 mtime，
    // size+mtime 是 provenance 复用时识别"就是这个文件"的印章
    const finalStat = await fsp.stat(finalPath);
    // provenance 只认本次请求/解析回传的证据：track 上残留的旧品牌（历史播放/目录推定）
    // 不代表本次文件来源，本次未回传时必须清空而不是继承
    task.track = {
      ...task.track,
      quality,
      qualityProvenance: validateQualityProvenance(req.qualityProvenance),
      fileSize: finalStat.size,
      mtime: Math.floor(finalStat.mtimeMs),
    };
    task.probed = true;
    task.status = "done";
    task.received = received;
    task.total = total || received;
    task.filePath = finalPath;
    task.tagWarning = !tagOk;
    task.finishedAt = Date.now();
    // 音质升级：新文件落定后才删原文件，失败不影响新文件
    if (replaceSource && replaceSource !== finalPath) {
      await fsp.unlink(replaceSource).catch((err) => {
        downloadLog.warn(`升级后删除原文件失败 ${replaceSource}:`, err);
      });
      // 新旧文件同基名（升级只换扩展名），清理旧附档时必须跳过刚为新文件写出的那份，
      // 否则 writeLyricFiles 刚写的 .lrc/.ttml 会被当成旧文件附档删掉
      await deleteSourceSidecars(replaceSource, finalPath);
    }
    broadcastState(task);
    downloadLog.info(`完成 ${req.track.title} → ${finalPath}`);
  } catch (err) {
    await fsp.unlink(partPath).catch(() => {});
    if (verifiedPath) await fsp.unlink(verifiedPath).catch(() => {});
    if (controller.signal.aborted) {
      task.status = "canceled";
    } else {
      task.status = "failed";
      // 校验类错误带专属错误码（前端据此提示"原文件已保留"）
      task.errorCode = (err as { errorCode?: ErrorCode }).errorCode ?? ErrorCode.UNKNOWN;
      downloadLog.error(`失败 ${req.track.title}:`, err);
    }
    task.finishedAt = Date.now();
    broadcastState(task);
  }
};

/**
 * 引擎探测文件的真实音质；无法解析返回 null
 *
 * 必须走只读探测：以前借 writeTrackTags 传空字段"顺便探测"，而写入实现是
 * temp + rename，即使一个标签都不改也会重写文件、刷新修改时间，表现为
 * 「打开软件后本地歌曲文件的修改时间被统一刷成启动时间」。
 */
const readFileQuality = async (filePath: string): Promise<AudioQuality | null> => {
  const scanned = await getEngine().probeTrackFile(filePath, getCoverCacheDir());
  if (!scanned?.codec || scanned.codec === "unknown") return null;
  return {
    codec: scanned.codec,
    sampleRate: scanned.sampleRate,
    bitsPerSample: scanned.bitsPerSample,
    bitRate: scanned.bitRate,
    channels: scanned.channels,
  };
};

/** 探测磁盘上某文件的真实档位；无法解析返回 null */
const probeFileLevel = async (filePath: string): Promise<QualityLevel | null> => {
  try {
    const quality = await readFileQuality(filePath);
    return quality ? levelOfQuality(quality) : null;
  } catch (err) {
    downloadLog.warn(`探测文件音质失败 ${filePath}:`, err);
    return null;
  }
};

/**
 * 校验下载候选文件并返回其真实音质
 * - 解析不出编解码器（音源返回加密/损坏数据）→ DOWNLOAD_INVALID_FILE
 * - 实际档位低于要求下限 → DOWNLOAD_QUALITY_NOT_MET
 * @param minLevel - 允许落盘的最低档位。
 *   升级场景带平台选择传「显式下限、selection 物理下限与原文件档位取最高」，
 *   无选择传「请求显式下限/请求档位 与 原文件档位取最高」；普通下载传「请求档位」。
 *   传 null 才表示不做档位限制（仅用于流媒体与空间等无法声明物理规格的来源）。
 */
const verifyDownloadCandidate = async (
  filePath: string,
  minLevel: QualityLevel | null,
): Promise<AudioQuality> => {
  const quality = await readFileQuality(filePath);
  if (!quality) {
    throw Object.assign(new Error("invalid audio content"), {
      errorCode: ErrorCode.DOWNLOAD_INVALID_FILE,
    });
  }
  if (minLevel && !levelMeets(quality, minLevel)) {
    // 实际档位 / 要求档位都带进 message，供下载页展示具体原因
    throw Object.assign(
      new Error(`quality below required: ${levelOfQuality(quality)} < ${minLevel}`),
      {
        errorCode: ErrorCode.DOWNLOAD_QUALITY_NOT_MET,
        actualLevel: levelOfQuality(quality),
        requiredLevel: minLevel,
      },
    );
  }
  return quality;
};

/** 探测已下载文件的真实音质并回填任务（历史任务回填用，不校验档位） */
const probeTaskQuality = async (task: DownloadTask, filePath: string): Promise<void> => {
  try {
    const quality = await readFileQuality(filePath);
    if (!quality) return;
    task.track = { ...task.track, quality };
    task.probed = true;
  } catch (err) {
    downloadLog.warn(`探测下载文件音质失败 ${task.track.title}:`, err);
  }
};

/** 启动时回填旧下载任务的实际文件音质（每个任务只探一次） */
const backfillTaskQuality = async (): Promise<void> => {
  for (const task of db.listAll()) {
    if (task.status !== "done" || task.probed || !task.filePath) continue;
    if (
      !(await fsp
        .access(task.filePath)
        .then(() => true)
        .catch(() => false))
    )
      continue;
    await probeTaskQuality(task, task.filePath);
    if (task.probed) {
      db.upsert(task);
      broadcast("download:state", task);
    }
  }
};

/** 按并发上限持续填充下载槽位；任务完成后自动补位 */
const pump = (): void => {
  while (active.size < maxConcurrency()) {
    const taskId = queue.shift();
    if (taskId === undefined) return;
    const pending = tasks.get(taskId);
    if (!pending) continue;
    if (active.has(taskId)) continue;
    active.add(taskId);
    pending.task.status = "downloading";
    broadcastState(pending.task);
    void runTask(pending.req, pending.task, pending.controller)
      .catch((error) => downloadLog.error("[download] task crashed", taskId, error))
      .finally(() => {
        tasks.delete(taskId);
        active.delete(taskId);
        pump();
      });
  }
};

/** 入队下载（start / retry 共用，按 taskId 覆盖任务行） */
const enqueueOne = async (
  req: DownloadRequest,
  completedByQuality?: Map<string, DownloadTask[]>,
  localSnapshot?: Map<string, Set<string> | null>,
): Promise<EnqueueResult> => {
  if (tasks.has(req.taskId)) return { ok: false, reason: "queued" };
  const dedupeKey = dedupeKeyOf(req);
  for (const pending of tasks.values()) {
    if (pending.dedupeKey === dedupeKey) return { ok: false, reason: "queued" };
  }
  // 音质升级任务不受"已下载过/下载目录同名"拦截：目标位正是原文件，属预期覆盖
  const isUpgrade = !!req.replaceSourcePath;
  // 已下载过同曲同音质且文件仍在 → 拦下
  if (!isUpgrade) {
    let completed = completedByQuality?.get(req.qualityLevel);
    if (!completed) {
      completed = db.listCompletedByQuality(req.qualityLevel);
      completedByQuality?.set(req.qualityLevel, completed);
    }
    const downloaded = completed.find(
      (task) =>
        task.track.source === req.track.source &&
        task.track.id === req.track.id &&
        (task.qualitySelection ?? undefined) === (req.qualitySelection ?? undefined),
    );
    if (downloaded?.filePath && fs.existsSync(downloaded.filePath)) {
      return { ok: false, reason: "downloaded" };
    }
    // 下载目录已有同名音频（无论来源）→ 拦下
    if (store.get("download.skipExistingLocal") && (await localTrackExists(req, localSnapshot))) {
      return { ok: false, reason: "existsLocal" };
    }
  }
  const task: DownloadTask = {
    taskId: req.taskId,
    status: "queued",
    // 重试复用的旧任务 track 可能残留上次解析的 provenance，剥离后只认本次请求/解析回传
    track: { ...req.track, qualityProvenance: undefined },
    qualityLevel: req.qualityLevel,
    qualitySelection: req.qualitySelection,
    received: 0,
    total: req.declaredSize ?? 0,
    targetDir: req.targetDir,
    replaceSourcePath: req.replaceSourcePath,
    minLevel: req.minLevel,
    createdAt: Date.now(),
  };
  tasks.set(req.taskId, { req, task, controller: new AbortController(), dedupeKey });
  queue.push(req.taskId);
  broadcastState(task);
  void pump();
  return { ok: true };
};

export const enqueue = (req: DownloadRequest): Promise<EnqueueResult> => enqueueOne(req);

/** 批量入队：同一音质只读取一次已完成历史，同一子目录只扫描一次磁盘 */
export const enqueueMany = async (reqs: DownloadRequest[]): Promise<EnqueueResult[]> => {
  const completedByQuality = new Map<string, DownloadTask[]>();
  const localSnapshot = new Map<string, Set<string> | null>();
  const results: EnqueueResult[] = [];
  for (const req of reqs) {
    results.push(await enqueueOne(req, completedByQuality, localSnapshot));
  }
  return results;
};

/** 取消任务：进行中则中断，排队中则移出并置为已取消 */
export const cancel = (taskId: string): void => {
  const pending = tasks.get(taskId);
  if (!pending) return;
  if (active.has(taskId)) {
    pending.controller.abort();
    return;
  }
  const idx = queue.indexOf(taskId);
  if (idx !== -1) queue.splice(idx, 1);
  tasks.delete(taskId);
  pending.task.status = "canceled";
  pending.task.finishedAt = Date.now();
  broadcastState(pending.task);
};

/** 下载附带的歌词文件可能的扩展名 */
const LYRIC_SIDECAR_EXTS = [".lrc", ".qrc", ".yrc", ".krc", ".ttml", ".lys"];

/**
 * unlink 并上报失败；目标本就不存在（ENOENT）视为已删除不告警
 * @param target - 待删除文件路径
 * @returns 是否已删除（含目标不存在的情况）
 */
const unlinkReported = async (target: string): Promise<boolean> => {
  try {
    await fsp.unlink(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return true;
    downloadLog.warn(`删除文件失败 ${target}:`, err);
    return false;
  }
};

/**
 * 删除原音频文件的同名歌词附档（音质升级替换原文件时清理）
 * @param filePath - 被替换掉的原音频路径
 * @param keepAudioPath - 新文件路径；两者基名相同时，跳过新文件自己的附档
 */
const deleteSourceSidecars = async (filePath: string, keepAudioPath?: string): Promise<void> => {
  const base = filePath.slice(0, filePath.length - path.extname(filePath).length);
  const keepBase = keepAudioPath
    ? keepAudioPath.slice(0, keepAudioPath.length - path.extname(keepAudioPath).length)
    : null;
  // 同基名说明是"原地升级"，附档路径与新文件完全重合，删了就等于删掉刚写好的歌词
  if (keepBase !== null && keepBase === base) return;
  await Promise.all(LYRIC_SIDECAR_EXTS.map((ext) => unlinkReported(`${base}${ext}`)));
};

/**
 * 删除已下载的音频文件及同名歌词文件；音频被其他已完成任务共享引用时整体保留
 * @param filePath 音频文件路径
 */
const deleteDownloadedFile = async (filePath: string): Promise<void> => {
  // 先删记录行再查引用：查到的即其他任务，命中则保留音频与附档，避免物理删除共用文件
  if (db.hasOtherCompletedByPath(filePath)) {
    downloadLog.info(`文件仍被其他下载记录引用，保留 ${filePath}`);
    return;
  }
  await unlinkReported(filePath);
  const base = filePath.slice(0, filePath.length - path.extname(filePath).length);
  await Promise.all(LYRIC_SIDECAR_EXTS.map((ext) => unlinkReported(`${base}${ext}`)));
};

/**
 * 删除一条任务记录；落盘文件与歌词附档仅在无其他记录引用时删除，unlink 失败会记录告警
 * @param taskId 任务 ID
 */
export const remove = (taskId: string): void => {
  const pending = tasks.get(taskId);
  if (pending) {
    pending.removed = true;
    if (active.has(taskId)) {
      // 进行中：中断即可，收尾的 canceled 广播会被 removed 守卫拦掉，行随后由 db.remove 删除
      pending.controller.abort();
    } else {
      const idx = queue.indexOf(taskId);
      if (idx !== -1) queue.splice(idx, 1);
      tasks.delete(taskId);
    }
  }
  const filePath = db.findById(taskId)?.filePath;
  db.remove(taskId);
  if (filePath) void deleteDownloadedFile(filePath);
};

/** 清空已结束任务 */
export const clearFinished = (): void => db.clearFinished();

/** 列出全部任务 */
export const list = (): DownloadTask[] => db.listAll();

/**
 * 查找仍存在的已下载文件，失效记录继续尝试下一条
 * @param track - 待播放歌曲的身份
 * @returns 最近完成且仍存在的非空文件路径，未命中返回 null
 */
export const lookupDownloadedFile = async (
  track: DownloadTrackIdentity,
): Promise<string | null> => {
  if (track.source === "local") return null;
  for (const filePath of db.listCompletedPaths(track)) {
    try {
      const stat = await fsp.stat(filePath);
      if (stat.isFile() && stat.size > 0) return filePath;
    } catch {
      // 下载文件可能已被用户移动或删除，保留记录供下载页查看
    }
  }
  return null;
};

/**
 * 文件印章校验：size+mtime 与落盘记录一致才允许复用随存的 provenance
 * 文件被移动、替换或老记录没存印章时一律降级为 generic（不带 provenance）
 * @param record - 任务行里随存的音质信息
 * @param stat - 当前文件 stat
 * @returns 是否匹配，时间戳与原生扫描器一致截断为整数毫秒
 */
const stampMatches = (record: { fileSize?: number; mtime?: number }, stat: fs.Stats): boolean =>
  record.mtime !== undefined &&
  record.fileSize !== undefined &&
  record.fileSize === stat.size &&
  record.mtime === Math.floor(stat.mtimeMs);

/**
 * 按歌曲身份查找仍存在的已下载文件及随存音质依据
 * provenance 只在文件印章（size+mtime）与落盘记录一致时回传，实际音质仍以播放解码为准
 * @param track - 待播放歌曲的身份
 * @returns 最近完成且仍存在的文件信息，未命中返回 null
 */
export const lookupDownloadedFileInfo = async (
  track: DownloadTrackIdentity,
): Promise<ResolvedAudioFile | null> => {
  if (track.source === "local") return null;
  for (const record of db.listCompletedRecords(track)) {
    try {
      const stat = await fsp.stat(record.path);
      if (!stat.isFile() || stat.size === 0) continue;
      return {
        path: record.path,
        quality: stampMatches(record, stat) ? record.quality : undefined,
        qualityProvenance: stampMatches(record, stat) ? record.qualityProvenance : undefined,
      };
    } catch {
      // 下载文件可能已被用户移动或删除，保留记录供下载页查看
    }
  }
  return null;
};

/**
 * 按精确路径查询已下载文件的随存音质依据（本地播放回放识别用，单行查询单次 stat）
 * @param filePath - 音频文件绝对路径
 * @returns 文件仍存在时返回其信息；文件被替换时 provenance 降级 generic，不存在返回 null
 */
export const lookupDownloadedFileInfoByPath = async (
  filePath: string,
): Promise<ResolvedAudioFile | null> => {
  const record = db.findCompletedByPath(filePath);
  if (!record) return null;
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size === 0) return null;
  const trusted = stampMatches(record, stat);
  return {
    path: filePath,
    quality: trusted ? record.quality : undefined,
    qualityProvenance: trusted ? record.qualityProvenance : undefined,
  };
};

/** 启动初始化 */
export const init = async (): Promise<void> => {
  db.markInterrupted();
  void backfillTaskQuality();
  const dir = tmpDir();
  try {
    const entries = await fsp.readdir(dir);
    await Promise.all(entries.map((name) => fsp.unlink(path.join(dir, name)).catch(() => {})));
  } catch {}
  app.on("before-quit", () => {
    for (const pending of tasks.values()) pending.controller.abort();
  });
};
