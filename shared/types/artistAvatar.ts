/**
 * 歌手头像跨进程合同
 *
 * 官方源（网易 → QQ → 酷狗 → 酷我）解析与手动锁定共用一套持久状态；
 * 渲染端只通过 LibraryApi 的 artistAvatar* 通道访问，不直接持有平台身份之外的数据
 */

/** 头像解析平台（官方源，不含 MB/AudioDB） */
export type ArtistAvatarPlatform = "netease" | "qqmusic" | "kugou" | "kuwo";

/** 代表曲目引用，候选消歧与自动匹配评分用 */
export interface ArtistAvatarTrackRef {
  /** 曲目名 */
  name: string;
  /** 所属专辑名 */
  album?: string;
  /** 时长（ms） */
  duration?: number;
}

/** 平台歌手候选（仅 provider 搜索结果可信，头像 URL 只作下载源不入库为可信数据） */
export interface ArtistAvatarCandidate {
  /** 平台歌手 ID（网易数字 id / QQ singerMID） */
  id: string;
  /** 所属平台 */
  platform: ArtistAvatarPlatform;
  /** 平台侧歌手名 */
  name: string;
  /** 平台头像 URL（http/https，仅官方 CDN） */
  avatar?: string;
  /** 平台侧别名 */
  aliases?: string[];
  /** 平台侧代表曲目（辅助消歧） */
  representativeTracks?: ArtistAvatarTrackRef[];
}

/** 候选搜索请求（match / apply 前的候选列表） */
export interface ArtistAvatarSearchRequest {
  /** 歌手名 */
  name: string;
  /** 本地已知名别名 */
  aliases?: string[];
  /** 代表曲目（上限 3，超限由主进程裁剪） */
  representativeTracks?: ArtistAvatarTrackRef[];
  /** 代表专辑名（上限 5） */
  representativeAlbums?: string[];
  /** 排除的平台歌手 ID */
  excludeIds?: string[];
  /** 候选数量上限 */
  limit?: number;
  /** 搜索源模式：auto 按源优先级依次兜底（自动解析默认）；both 所有源并列（候选挑选界面用） */
  sourceMode?: "auto" | "both";
}

/** provider 搜索结果 */
export interface ArtistAvatarProviderResult {
  /** 候选列表 */
  candidates: ArtistAvatarCandidate[];
  /** provider 高置信认定的单一候选 */
  resolved?: ArtistAvatarCandidate;
  /** 多个相近候选无法自动认定 */
  ambiguous: boolean;
}

/** renderer 已知的平台身份（收藏优先，只传 platform+id，头像由主进程重取） */
export interface KnownArtistIdentity {
  platform: ArtistAvatarPlatform;
  /** 平台歌手 ID */
  id: string;
}

/** 队列/单条解析请求 */
export interface ArtistAvatarQueueRequest {
  /** 歌手名 */
  name: string;
  /** 本地已知名别名 */
  aliases?: string[];
  /** 代表曲目（上限 3） */
  representativeTracks?: ArtistAvatarTrackRef[];
  /** 代表专辑名（上限 5） */
  representativeAlbums?: string[];
  /** renderer 已知平台身份，收藏优先 */
  preferred?: KnownArtistIdentity;
}

/** 头像持久记录（渲染端可见状态） */
export interface ArtistAvatarRecord {
  /** 规范化歌手名（trim + lower） */
  key: string;
  /** 首次出现的展示名 */
  name: string;
  /** artist-avatar:// 协议 URL（filename 含内容 hash，无图缺省） */
  avatar?: string;
  /** 解析状态：ready 有图未过期 / stale 有图超 30d / missing 无图 / pending 队列或在途 */
  status: "ready" | "stale" | "missing" | "pending";
  /** 解析来源平台 */
  provider?: ArtistAvatarPlatform;
  /** 来源平台歌手 ID */
  providerId?: string;
  /** 手动锁定（auto 结果不得覆盖） */
  locked: boolean;
  /** 锁定来源 */
  lockSource?: "manual-candidate" | "manual-image";
  /** 最近一次状态落库时间 */
  updatedAt: number;
  /** 写入代次，单调递增，防 manual/auto 竞态 */
  revision: number;
  /** 无图原因（missing 时） */
  missReason?: "not-found" | "network" | "invalid";
}
