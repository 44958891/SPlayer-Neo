/**
 * 动态封面跨进程类型
 */

import type { Track } from "./player";

/**
 *
 * 功能仅用于无声动态封面的视觉呈现，后端只返回经容器轨道解析确认无音轨的视频；
 * 任一来源无法确认 video-only 时返回 null，前端回退静态封面
 */

/** 动态封面来源 */
export type MotionCoverSourceId = "netease" | "apple";

/** settings.json 顶层 motionCover 配置 */
export interface MotionCoverConfig {
  /** 总开关，关闭时 resolve 恒为 null */
  enabled: boolean;
  /** 来源优先级，按序尝试取首个命中 */
  sourcePriority: MotionCoverSourceId[];
  /** 视频缓存目录容量上限（MB），超限按修改时间 LRU 淘汰 */
  cacheLimitMb: number;
}

/** 动态封面解析结果 */
export interface MotionCoverResult {
  /** 可直接播放的 cache:// 视频地址，文件已确认无音轨 */
  url: string;
  /** 匹配缓存键（曲目指纹或专辑键），同专辑曲目共享同一缓存键 */
  cacheKey: string;
  /** 命中来源 */
  source: MotionCoverSourceId;
}

/** 动态封面缓存统计 */
export interface MotionCoverStats {
  /** 缓存文件数 */
  count: number;
  /** 缓存总字节数 */
  totalBytes: number;
}

/** 渲染进程可用的动态封面 API */
export interface MotionCoverApi {
  /**
   * 解析曲目动态封面
   * @param track - 曲目
   * @param requestId - 可选请求标识，切歌后以同标识 cancel 可中止旧请求；省略时归入默认组
   * @returns 解析结果，无动态封面、被中止或无法确认无声时为 null
   */
  resolve: (track: Track, requestId?: string) => Promise<MotionCoverResult | null>;
  /**
   * 取消该标识发起的进行中请求；仅当无其他使用者共享时才真正中止
   * @param requestId - 请求标识
   */
  cancel: (requestId: string) => Promise<void>;
  /** 缓存统计（真实文件数与总字节） */
  stats: () => Promise<MotionCoverStats>;
  /** 清空视频文件与匹配缓存 */
  clear: () => Promise<void>;
}
