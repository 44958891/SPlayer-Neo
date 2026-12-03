/**
 * MV 独立下载服务
 *
 * 与音频 downloadManager 完全独立：任务仅驻内存（已结束最多保留 MAX_FINISHED 条），
 * 下载地址由主进程 mvProviders 按 source+vid 自行解析（getMvInfo / getMvPlayback）后按画质选择，
 * 不接受渲染层传入的任何 URL
 */

import fs from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { app, shell } from "electron";
import { getDownloadDir, getAppCacheDir } from "@main/utils/config";
import { broadcast } from "@main/utils/broadcast";
import { mvLog } from "@main/utils/logger";
import { getMvInfo, getMvPlayback } from "@main/services/mvProviders";
import { sanitizeSegment } from "@main/utils/filename";
import { isPlatform } from "@shared/types/platform";
import { mvKey } from "@shared/types/mv";
import type {
  MvDownloadRequest,
  MvDownloadTask,
  MvInfo,
  MvPlayback,
  MvReference,
} from "@shared/types/mv";

/** 同时下载上限 */
const MAX_ACTIVE = 2;
/** 已结束任务在内存中的保留上限 */
const MAX_FINISHED = 100;
/** 进度推送节流间隔 */
const PROGRESS_INTERVAL_MS = 1000;
/** MV vid 长度上限 */
const MAX_VID_LENGTH = 128;
/** 画质 ID 长度上限 */
const MAX_QUALITY_ID_LENGTH = 64;
/** 目录路径长度上限 */
const MAX_DIR_LENGTH = 1024;
/** 拒绝的响应 Content-Type 前缀：页面/接口数据/播放列表都不是 mp4 视频 */
const REJECTED_MIME_PREFIXES = [
  "text/html",
  "application/json",
  "application/xml",
  "text/xml",
  "application/vnd.apple.mpegurl",
  "application/x-mpegurl",
];

/** 是否拒绝的 MIME 类型 */
const isRejectedMime = (mime: string | null): boolean =>
  !!mime && REJECTED_MIME_PREFIXES.some((prefix) => mime.toLowerCase().startsWith(prefix));

/** 任务快照里的稳定错误码（渲染层按码做 i18n 映射，任何 URL/原始报错文本都不过渲染层） */
const MV_ERROR = {
  /** getMvPlayback/getMvInfo 解析失败或返回不合法（含跨源错配） */
  resolveFailed: "resolveFailed",
  /** 目标画质不在本次可用流列表 */
  qualityUnavailable: "qualityUnavailable",
  /** 该画质只有 hls 流，无法按文件下载 */
  noMp4Stream: "noMp4Stream",
  /** 流地址非法（非 http(s)） */
  badStreamUrl: "badStreamUrl",
  /** HTTP 状态非 2xx */
  httpError: "httpError",
  /** 响应被 MIME/容器校验拒绝（页面/接口数据/播放列表/非 mp4 容器） */
  notMp4: "notMp4",
  /** 已知总长与实收字节不一致（响应截断） */
  truncated: "truncatedResponse",
  /** 响应体为空 */
  emptyResponse: "emptyResponse",
  /** 其他未知错误 */
  unknown: "unknown",
} as const;

/** 携带稳定错误码抛出，收尾时经 mvCode 提取进任务快照 */
const failWith = (code: (typeof MV_ERROR)[keyof typeof MV_ERROR], detail: string): Error =>
  Object.assign(new Error(detail), { mvCode: code });

/**
 * 在指定偏移精确读满一段字节
 * @param fd - 文件句柄
 * @param buffer - 目标缓冲区
 * @param position - 读取起始偏移
 * @returns 是否读满（未读满说明文件被截断）
 */
const readExactAt = async (fd: FileHandle, buffer: Buffer, position: number): Promise<boolean> => {
  let read = 0;
  while (read < buffer.length) {
    const { bytesRead } = await fd.read(buffer, read, buffer.length - read, position + read);
    if (bytesRead === 0) return false;
    read += bytesRead;
  }
  return true;
};

/** 解析出的 box 头信息 */
interface ParsedBox {
  /** 4 字节类型 */
  type: string;
  /** box 总长度（含头） */
  size: number;
  /** 体起始偏移 */
  bodyStart: number;
  /** 体结束偏移（不含） */
  bodyEnd: number;
}

/**
 * 读取偏移处的 box 头
 * size=1 走 8 字节 largesize；size=0 表示延伸到 end（仅顶层 mdat 等合法）；
 * 头长溢出、类型非 4 字节可打印字符或体越界都按截断/损坏拒绝
 * @param fd - 文件句柄
 * @param offset - box 起始偏移
 * @param end - 所在层的结束边界
 * @param allowEmptySize - 是否允许 size=0（延伸到层尾）
 * @returns 合法 box 头，不合法返回 null
 */
const readBox = async (
  fd: FileHandle,
  offset: number,
  end: number,
  allowEmptySize: boolean,
): Promise<ParsedBox | null> => {
  if (offset + 8 > end) return null;
  const header = Buffer.alloc(8);
  if (!(await readExactAt(fd, header, offset))) return null;
  const type = header.toString("latin1", 4, 8);
  if (!/^[\x20-\x7e]{4}$/.test(type)) return null;
  let size = header.readUInt32BE(0);
  let bodyStart = offset + 8;
  if (size === 1) {
    const large = Buffer.alloc(8);
    if (!(await readExactAt(fd, large, bodyStart))) return null;
    const big = large.readBigUInt64BE(0);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    size = Number(big);
    bodyStart = offset + 16;
  } else if (size === 0) {
    if (!allowEmptySize) return null;
    size = end - offset;
  }
  if (size < bodyStart - offset) return null;
  if (offset + size > end) return null;
  return { type, size, bodyStart, bodyEnd: offset + size };
};

/**
 * 遍历一层 box，逐个交给检查器
 * @param fd - 文件句柄
 * @param start - 层起始偏移
 * @param end - 层结束偏移
 * @param visit - 单个 box 检查器
 * @returns 链是否完整（任何头不合法即 false）
 */
const walkBoxes = async (
  fd: FileHandle,
  start: number,
  end: number,
  visit: (box: ParsedBox) => Promise<void>,
): Promise<boolean> => {
  let offset = start;
  while (offset < end) {
    const box = await readBox(fd, offset, end, true);
    if (!box) return false;
    await visit(box);
    offset += box.size;
  }
  return true;
};

/**
 * 在 mdia 内查 hdlr 且 handler_type 为 vide（体偏移 8 处）
 * @param fd - 文件句柄
 * @param mdia - 已解析的 mdia box
 * @returns 是否存在视频 handler
 */
const mdiaHasVideoHandler = async (fd: FileHandle, mdia: ParsedBox): Promise<boolean> => {
  let found = false;
  const ok = await walkBoxes(fd, mdia.bodyStart, mdia.bodyEnd, async (box) => {
    if (box.type === "hdlr" && box.bodyEnd - box.bodyStart >= 12) {
      const body = Buffer.alloc(12);
      if (await readExactAt(fd, body, box.bodyStart)) {
        if (body.toString("latin1", 8, 12) === "vide") found = true;
      }
    }
  });
  return ok && found;
};

/**
 * 在 trak 内递归找 mdia→hdlr(vide)
 * @param fd - 文件句柄
 * @param trak - 已解析的 trak box
 * @returns 是否存在视频轨道
 */
const trakHasVideoHandler = async (fd: FileHandle, trak: ParsedBox): Promise<boolean> => {
  let found = false;
  const ok = await walkBoxes(fd, trak.bodyStart, trak.bodyEnd, async (box) => {
    if (box.type === "mdia" && (await mdiaHasVideoHandler(fd, box))) found = true;
  });
  return ok && found;
};

/**
 * 在 moov 内找任一含视频 handler 的 trak
 * @param fd - 文件句柄
 * @param moov - 已解析的 moov box
 * @returns 是否存在视频轨道
 */
const moovHasVideoTrack = async (fd: FileHandle, moov: ParsedBox): Promise<boolean> => {
  let found = false;
  const ok = await walkBoxes(fd, moov.bodyStart, moov.bodyEnd, async (box) => {
    if (box.type === "trak" && (await trakHasVideoHandler(fd, box))) found = true;
  });
  return ok && found;
};

/**
 * 最小 MP4 结构校验：ftyp 必须是首个 box，且顶层存在 mdat 与 moov，
 * moov 内至少一条 trak→mdia→hdlr(vide) 视频轨道
 *
 * 只读 box 头与 hdlr 的 12 字节体，不整载文件、不用字节门槛，
 * 结构完整但体积很小的文件照常通过；ftyp-only 截断件、纯音频轨道 mp4、
 * box 长度越界的损坏件一律拒绝
 * @param filePath - 已写完的临时分片
 * @returns 结构是否完整且含视频轨
 */
const hasVideoTrackStructure = async (filePath: string): Promise<boolean> => {
  let fd: FileHandle | null = null;
  try {
    const handle = await fsp.open(filePath, "r");
    fd = handle;
    const { size: fileSize } = await handle.stat();
    const ftyp = await readBox(handle, 0, fileSize, true);
    if (!ftyp || ftyp.type !== "ftyp") return false;
    let hasMdat = false;
    let hasVideo = false;
    const chainOk = await walkBoxes(handle, ftyp.size, fileSize, async (box) => {
      if (box.type === "mdat") hasMdat = true;
      if (box.type === "moov" && (await moovHasVideoTrack(handle, box))) hasVideo = true;
    });
    return chainOk && hasMdat && hasVideo;
  } catch {
    return false;
  } finally {
    if (fd) await fd.close().catch(() => {});
  }
};

/** 任务在内存中的完整形态（dir/info 仅供落盘使用，不进推送快照） */
interface MvPending {
  task: MvDownloadTask;
  request: MvDownloadRequest;
  controller: AbortController;
  /** 已校验的落盘目录（start 时固化） */
  dir: string;
  /** 入队时快照的元信息，落盘渲染文件名用 */
  info: MvInfo;
  dedupeKey: string;
  /** 上次进度推送时间，用于节流 */
  lastNotifyAt: number;
}

/** 全部内存任务（含排队/进行中/已结束），按 taskId */
const tasks = new Map<string, MvPending>();
/** 等待下载的 taskId，FIFO */
const queue: string[] = [];
/** 正在下载的 taskId 集合，上限 MAX_ACTIVE */
const active = new Set<string>();
/** 已结束任务 id，FIFO 淘汰超过 MAX_FINISHED 的最旧记录 */
const finishedOrder: string[] = [];

/**
 * 创建查重键：mvKey 产出 JSON tuple（["source","vid"]，自带闭合定界、无分隔符歧义）再拼画质段；
 * 同源同 vid 同画质才判定为重复，跨平台同 vid 互不拦截
 * @param reference - MV 身份
 * @param qualityId - 画质 ID
 * @returns 无歧义的组合键
 */
const downloadKey = (reference: MvReference, qualityId: string): string =>
  `${mvKey(reference)}::${qualityId}`;

/**
 * 同 key“创建请求”的在途登记：
 * 原实现查重后还要 await mv_info，窗口期内第二个并发请求会绕过查重建出重复任务；
 * 现在创建全程持有一份 in-flight promise，后来者等待其落位后按常规查重拒绝
 * （上游失败则原样复抛同一错误），key 含 source，不同平台互不影响
 */
const inflightStarts = new Map<string, Promise<MvDownloadTask>>();

/** 临时分片目录（与应用缓存同盘，落位时做跨盘安全移动） */
const tmpDir = (): string => path.join(getAppCacheDir(), "mv-downloads-tmp");

/**
 * 推送当前任务列表快照（新 → 旧），状态变化与节流后的进度共用一条通道
 */
const notify = (): void => {
  const snapshot = [...tasks.values()]
    .map((pending) => pending.task)
    .sort((a, b) => b.createdAt - a.createdAt);
  broadcast("mv:changed", snapshot);
};

/** 节流版推送：进度更新最多每秒一次，且不打扰隐藏窗口 */
const notifyThrottled = (pending: MvPending): void => {
  const now = Date.now();
  if (now - pending.lastNotifyAt < PROGRESS_INTERVAL_MS) return;
  pending.lastNotifyAt = now;
  const snapshot = [...tasks.values()]
    .map((item) => item.task)
    .sort((a, b) => b.createdAt - a.createdAt);
  broadcast("mv:changed", snapshot, true);
};

/**
 * 任务进入终态后登记并淘汰超限的最旧记录，保证内存有界
 * @param taskId - 已结束任务的 id
 */
const markFinished = (taskId: string): void => {
  if (finishedOrder.includes(taskId)) return;
  finishedOrder.push(taskId);
  while (finishedOrder.length > MAX_FINISHED) {
    const oldest = finishedOrder.shift();
    if (oldest !== undefined) tasks.delete(oldest);
  }
};

/**
 * 校验 MV 元信息（mvProviders.getMvInfo 返回），source/vid 必须与请求一致后取标题快照
 * @param info - getMvInfo(reference) 的返回值
 * @param reference - 请求携带的 MV 身份
 * @returns 校验通过的元信息
 */
const validateMvInfo = (info: unknown, reference: MvReference): MvInfo => {
  if (!info || typeof info !== "object") throw failWith(MV_ERROR.resolveFailed, "mv_info invalid");
  const meta = info as MvInfo;
  if (meta.source !== reference.source || meta.vid !== reference.vid) {
    throw failWith(MV_ERROR.resolveFailed, "mv_info mismatch");
  }
  if (typeof meta.title !== "string" || !meta.title.trim()) {
    throw failWith(MV_ERROR.resolveFailed, "mv_info invalid");
  }
  return meta;
};

/**
 * 校验取流结果（mvProviders.getMvPlayback 返回）：source/vid 须与请求一致，
 * 再按画质 ID 选择目标流
 * @param playback - getMvPlayback(reference) 的返回值
 * @param reference - 请求携带的 MV 身份
 * @param qualityId - 目标画质 ID
 * @returns 选中的 mp4 流
 */
const pickStream = (playback: unknown, reference: MvReference, qualityId: string) => {
  if (!playback || typeof playback !== "object") {
    throw failWith(MV_ERROR.resolveFailed, "mv_url invalid");
  }
  const result = playback as MvPlayback;
  if (
    result.source !== reference.source ||
    result.vid !== reference.vid ||
    !Array.isArray(result.streams) ||
    result.streams.length === 0
  ) {
    throw failWith(MV_ERROR.resolveFailed, "mv_url invalid");
  }
  const stream = result.streams.find((item) => item && item.id === qualityId);
  if (!stream) throw failWith(MV_ERROR.qualityUnavailable, `no stream for ${qualityId}`);
  if (stream.format !== "mp4") {
    throw failWith(MV_ERROR.noMp4Stream, `stream ${qualityId} is hls`);
  }
  let protocol = "";
  try {
    protocol = new URL(stream.url).protocol;
  } catch {
    // 非 URL 一律拒绝
  }
  if (protocol !== "http:" && protocol !== "https:") {
    throw failWith(MV_ERROR.badStreamUrl, "stream url invalid");
  }
  return stream;
};

/**
 * 校验落盘目录：必须是绝对路径；缺省回落应用下载目录
 * @param dir - renderer 传入的目录（来自 pickDownloadDir，或省略）
 * @returns 可用的绝对路径目录
 */
const resolveDir = (dir: string | undefined): string => {
  if (dir === undefined) return getDownloadDir();
  if (typeof dir !== "string" || !dir.trim() || dir.length > MAX_DIR_LENGTH) {
    throw new Error("下载目录无效");
  }
  if (!path.isAbsolute(dir)) throw new Error("下载目录无效");
  return dir;
};

/**
 * 由元信息渲染文件基名：歌手 - 标题 [画质]，非法字符清洗，兜底用 vid
 * @param info - 校验过的 MV 元信息
 * @param label - 画质显示名（可能为空）
 * @param vid - MV ID 兜底
 * @returns 不含扩展名的文件基名
 */
const renderBaseName = (info: MvInfo, label: string, vid: string): string => {
  const artistStr = (info.artists ?? [])
    .map((artist) => (artist && typeof artist.name === "string" ? artist.name : ""))
    .filter(Boolean)
    .join("/");
  const raw = artistStr ? `${artistStr} - ${info.title}` : info.title;
  const labelPart = label ? ` [${sanitizeSegment(label)}]` : "";
  const base = sanitizeSegment(`${raw}${labelPart}`);
  return base || sanitizeSegment(vid) || "mv";
};

/**
 * 独占落位：优先硬链接（同盘原子创建，目标已存在报 EEXIST 绝不覆盖），
 * 跨盘或不支持硬链接的文件系统回退 copyFile EXCL（内部按独占创建打开，同样不会覆盖）
 * @param src - 临时分片路径
 * @param dest - 目标成品路径
 * @returns true=落位成功（分片已清理）；false=目标已存在（调用方换序号重试）
 */
const placeExclusive = async (src: string, dest: string): Promise<boolean> => {
  try {
    await fsp.link(src, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code === "ENOENT") throw err;
    // EXDEV 跨盘 / EPERM、ENOSYS 等文件系统不支持硬链接：copyFile 独占模式兜底
    try {
      await fsp.copyFile(src, dest, fs.constants.COPYFILE_EXCL);
    } catch (copyErr) {
      if ((copyErr as NodeJS.ErrnoException).code === "EEXIST") return false;
      // 拷贝中途失败的半成品目标要清掉，不留损坏占位
      await fsp.unlink(dest).catch(() => {});
      throw copyErr;
    }
  }
  await fsp.unlink(src).catch(() => {});
  return true;
};

/**
 * 把流写到临时分片并按节流推进度
 * @returns 已接收字节数
 */
const streamToFile = async (
  body: ReadableStream<Uint8Array>,
  partPath: string,
  pending: MvPending,
  total: number,
  signal: AbortSignal,
): Promise<number> => {
  const reader = body.getReader();
  let received = 0;
  const source = (async function* read() {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        received += value.length;
        pending.task.receivedBytes = received;
        if (total > 0) pending.task.totalBytes = total;
        notifyThrottled(pending);
        yield value;
      }
    } finally {
      await reader.cancel().catch(() => {});
    }
  })();
  await pipeline(source, fs.createWriteStream(partPath), { signal });
  return received;
};

/** 单个任务的下载执行：取流 → 校验 → 落盘 → 原子收尾 */
const runTask = async (pending: MvPending): Promise<void> => {
  const { task, request, controller } = pending;
  const partPath = path.join(tmpDir(), `${task.id}.part`);
  try {
    task.state = "downloading";
    notify();

    const playback = await getMvPlayback({ source: request.source, vid: request.vid });
    const stream = pickStream(
      playback,
      { source: request.source, vid: request.vid },
      request.qualityId,
    );
    if (stream.label && !task.qualityLabel) task.qualityLabel = stream.label;
    if (stream.sizeBytes && stream.sizeBytes > 0) task.totalBytes = stream.sizeBytes;

    await fsp.mkdir(tmpDir(), { recursive: true });
    await fsp.mkdir(pending.dir, { recursive: true });

    const response = await fetch(stream.url, { signal: controller.signal });
    if (!response.ok || !response.body) {
      throw failWith(MV_ERROR.httpError, `HTTP ${response.status}`);
    }
    if (isRejectedMime(response.headers.get("content-type"))) {
      throw failWith(MV_ERROR.notMp4, `rejected mime ${response.headers.get("content-type")}`);
    }
    const total =
      Number(response.headers.get("content-length")) ||
      (stream.sizeBytes && stream.sizeBytes > 0 ? stream.sizeBytes : 0);
    if (total > 0) task.totalBytes = total;

    const received = await streamToFile(
      response.body as ReadableStream<Uint8Array>,
      partPath,
      pending,
      total,
      controller.signal,
    );
    if (received === 0) throw failWith(MV_ERROR.emptyResponse, "empty body");
    // 已知总长与实收不一致即截断：close-delimited 响应不会被 undici 拦下，这里兜底拒绝
    if (total > 0 && received !== total) {
      throw failWith(MV_ERROR.truncated, `received ${received} of ${total}`);
    }
    if (!(await hasVideoTrackStructure(partPath))) {
      throw failWith(MV_ERROR.notMp4, "not a valid mp4 with video track");
    }

    // 防覆盖：独占落位失败即换序号重试，并发同名任务各占各的文件，绝不覆盖
    const baseName = renderBaseName(pending.info, task.qualityLabel, request.vid);
    let finalPath = path.join(pending.dir, `${baseName}.mp4`);
    for (let seq = 2; !(await placeExclusive(partPath, finalPath)); seq++) {
      finalPath = path.join(pending.dir, `${baseName} (${seq}).mp4`);
    }

    task.state = "done";
    task.receivedBytes = received;
    task.totalBytes = total || received;
    task.fileName = path.basename(finalPath);
    notify();
    mvLog.info(`MV 下载完成 ${task.title} → ${finalPath}`);
  } catch (err) {
    await fsp.unlink(partPath).catch(() => {});
    if (controller.signal.aborted) {
      task.state = "cancelled";
    } else {
      task.state = "failed";
      // 快照只落稳定错误码供渲染层 i18n，原始报错（可能含 URL）只进日志
      task.error = (err as { mvCode?: string }).mvCode ?? MV_ERROR.unknown;
      mvLog.error(`MV 下载失败 ${task.title}:`, err);
    }
    notify();
  } finally {
    active.delete(task.id);
    markFinished(task.id);
    pump();
  }
};

/** 按并发上限持续填充下载槽位；任务结束后自动补位 */
const pump = (): void => {
  while (active.size < MAX_ACTIVE) {
    const taskId = queue.shift();
    if (taskId === undefined) return;
    const pending = tasks.get(taskId);
    if (!pending || active.has(taskId)) continue;
    active.add(taskId);
    void runTask(pending);
  }
};

/**
 * 入队一个 MV 下载任务：先按 source+vid 取 mv_info 固化标题快照，画质与 URL 一律到下载时再解析
 * @param request - renderer 请求，仅携带 source + vid + qualityId + 可选目录（不接受任何 URL）
 * @returns 创建后的任务快照
 */
export const startDownload = async (request: MvDownloadRequest): Promise<MvDownloadTask> => {
  if (!request || typeof request !== "object") throw new Error("下载参数无效");
  if (!isPlatform(request.source)) throw new Error("下载平台无效");
  const source = request.source;
  const vid = typeof request.vid === "string" ? request.vid.trim() : "";
  const qualityId = typeof request.qualityId === "string" ? request.qualityId.trim() : "";
  if (!vid || vid.length > MAX_VID_LENGTH) throw new Error("MV ID 无效");
  if (!qualityId || qualityId.length > MAX_QUALITY_ID_LENGTH) throw new Error("画质 ID 无效");
  const dir = resolveDir(request.dir);
  const reference: MvReference = { source: request.source, vid };
  const dedupeKey = downloadKey(reference, qualityId);

  // 同 key 创建在途：成功则任务已入队（下方查重必命中），
  // 失败则在这里原样复抛同一错误，不重复发起 info 请求
  const inflight = inflightStarts.get(dedupeKey);
  if (inflight) await inflight;

  const creation = (async (): Promise<MvDownloadTask> => {
    // 只有排队中/下载中拦重复；失败、取消、已完成都放行新任务，
    // 已完成重下不覆盖旧成品（落盘时自动追加序号）
    for (const pending of tasks.values()) {
      if (
        pending.dedupeKey === dedupeKey &&
        (pending.task.state === "queued" || pending.task.state === "downloading")
      ) {
        throw new Error("该 MV 画质已在下载队列中");
      }
    }

    // mv_info 拉取失败时错误经日志留存，IPC 只回传固定文案，避免上游报错（可能含 URL）过渲染层
    let info: MvInfo;
    try {
      info = validateMvInfo(await getMvInfo(reference), reference);
    } catch (err) {
      mvLog.warn(`MV 信息获取失败 ${vid}:`, err);
      throw new Error("MV 信息获取失败");
    }
    const task: MvDownloadTask = {
      id: crypto.randomUUID(),
      source,
      vid,
      title: info.title.trim(),
      qualityId,
      qualityLabel: "",
      state: "queued",
      receivedBytes: 0,
      createdAt: Date.now(),
    };
    tasks.set(task.id, {
      task,
      request: { source, vid, qualityId, dir },
      controller: new AbortController(),
      dir,
      info,
      dedupeKey,
      lastNotifyAt: 0,
    });
    // 入队前先取创建快照：pump 会同步启动下载并把任务推进到 downloading，
    // 调用方拿到的应是创建时刻的 queued 状态
    const snapshot = { ...task };
    queue.push(task.id);
    notify();
    pump();
    return snapshot;
  })();
  // 先登记在途再 await：登记与进入 await info 窗口发生在同一同步轮次内，
  // 并发的同 key 请求必然先命中登记表，封堵 check-then-act 竞态
  inflightStarts.set(dedupeKey, creation);
  try {
    return await creation;
  } finally {
    if (inflightStarts.get(dedupeKey) === creation) inflightStarts.delete(dedupeKey);
  }
};

/**
 * 取消任务：进行中的立即中断（收尾转 cancelled），排队中的直接出队
 * @param id - 任务 ID
 */
export const cancel = (id: string): void => {
  const pending = tasks.get(id);
  if (!pending || (pending.task.state !== "queued" && pending.task.state !== "downloading")) return;
  if (active.has(id)) {
    pending.controller.abort();
    return;
  }
  const idx = queue.indexOf(id);
  if (idx !== -1) queue.splice(idx, 1);
  pending.task.state = "cancelled";
  notify();
  markFinished(id);
};

/**
 * 列出当前内存中的全部任务快照（新 → 旧），上限见 MAX_FINISHED
 * @returns 任务列表
 */
export const list = (): MvDownloadTask[] =>
  [...tasks.values()].map((pending) => pending.task).sort((a, b) => b.createdAt - a.createdAt);

/**
 * 在文件管理器中显示已完成任务的文件；只接受内存中真实存在且已完成的任务 id
 * @param id - 任务 ID
 */
export const openFolder = async (id: string): Promise<void> => {
  const pending = tasks.get(id);
  if (!pending || pending.task.state !== "done" || !pending.task.fileName) {
    throw new Error("任务不存在或尚未完成");
  }
  const filePath = path.join(pending.dir, pending.task.fileName);
  if (!fs.existsSync(filePath)) throw new Error("文件已被移动或删除");
  shell.showItemInFolder(filePath);
};

/** 启动初始化：清理上次运行残留的分片，退出时中止全部在途下载 */
export const init = async (): Promise<void> => {
  const dir = tmpDir();
  try {
    const entries = await fsp.readdir(dir);
    await Promise.all(entries.map((name) => fsp.unlink(path.join(dir, name)).catch(() => {})));
  } catch {}
  app.on("before-quit", () => {
    for (const pending of tasks.values()) {
      if (active.has(pending.task.id)) pending.controller.abort();
    }
  });
};
