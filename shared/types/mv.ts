import type { MusicCommentPage } from "./comment";
import type { Platform } from "./platform";

/** 已验证具备 MV 播放取链的平台
 * @param source - 音乐平台
 * @returns 是否支持当前内嵌 MV 播放
 */
export const isMvPlaybackPlatform = (source: Platform): boolean => source !== "kuwo";

/** 平台与视频 ID 共同确定 MV 身份 */
export interface MvReference {
  source: Platform;
  vid: string;
}

/** 独立 MV 资源，不写入音频播放队列 */
export interface MvInfo extends MvReference {
  title: string;
  artists: { id?: string; name: string }[];
  cover?: string;
  description?: string;
  /** 时长，毫秒 */
  durationMs?: number;
  /** 发布时间，毫秒 */
  publishTime?: number;
  playCount?: number;
  /** 已确认能查询该平台 MV 专属评论 */
  commentsSupported?: boolean;
}

/** 本次解析可用的视频清晰度 */
export interface MvStream {
  id: string;
  label: string;
  url: string;
  format: "mp4" | "hls";
  width?: number;
  height?: number;
  sizeBytes?: number;
}

/** 短期有效的播放地址，不保存到收藏 */
export interface MvPlayback extends MvReference {
  streams: MvStream[];
  expiresAt?: number;
}

/** 仅保存 MV 展示信息及收藏时间 */
export interface MvFavorite extends MvInfo {
  createdAt: number;
}

export type MvDownloadState = "queued" | "downloading" | "done" | "failed" | "cancelled";

/** 视频专用下载快照，不包含带签名 URL */
export interface MvDownloadTask extends MvReference {
  id: string;
  title: string;
  qualityId: string;
  qualityLabel: string;
  state: MvDownloadState;
  receivedBytes: number;
  totalBytes?: number;
  fileName?: string;
  error?: string;
  createdAt: number;
}

/** 主进程重新解析资源，渲染层不能指定任意下载地址 */
export interface MvDownloadRequest extends MvReference {
  qualityId: string;
  dir?: string;
}

export interface MvApi {
  search(source: Platform, keywords: string): Promise<MvInfo[]>;
  getInfo(reference: MvReference): Promise<MvInfo>;
  getPlayback(reference: MvReference): Promise<MvPlayback>;
  getComments(query: MvCommentQuery): Promise<MvCommentPage>;
  listFavorites(): Promise<MvFavorite[]>;
  addFavorite(info: MvInfo): Promise<MvFavorite>;
  removeFavorite(reference: MvReference): Promise<void>;
  listDownloads(): Promise<MvDownloadTask[]>;
  startDownload(request: MvDownloadRequest): Promise<MvDownloadTask>;
  cancelDownload(id: string): Promise<void>;
  openDownloadFolder(id: string): Promise<void>;
  pickDownloadDir(): Promise<string | null>;
  onDownloadChanged(callback: (tasks: MvDownloadTask[]) => void): () => void;
}

/** 评论查询携带平台与 MV 身份 */
export interface MvCommentQuery extends MvReference {
  type: "hot" | "new";
  page: number;
  limit: number;
  cursor?: string;
}

export type MvCommentPage = MusicCommentPage;

/** 生成跨平台不冲突的资源键
 * @param reference - MV 身份
 * @returns 平台与 ID 的组合键
 */
export const mvKey = (reference: MvReference): string =>
  JSON.stringify([reference.source, reference.vid]);
