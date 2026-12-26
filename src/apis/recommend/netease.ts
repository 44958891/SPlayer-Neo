import type { Track } from "@shared/types/player";
import type { CoverItem } from "@/types/artist";
import type { NeteaseSong, PersonalFmOptions } from "@/types/netease";
import { netease as neteaseApi } from "@/apis/netease";
import { songsToTracks, withPicSize, toPlaylist, toArtist } from "@/utils/format/netease";
import { playlistToCoverItem, artistToCoverItem } from "@/utils/format/coverItem";

/** 每日推荐歌曲（每日 30 首，需登录） */
export const fetchDailySongs = async (): Promise<Track[]> => {
  const body = await neteaseApi.recommend_songs({ timestamp: Date.now() });
  return songsToTracks(body?.data?.dailySongs);
};

/**
 * 心动模式智能播放列表
 * @param seedId - 种子歌曲 id
 * @param playlistId - 歌单 id（「我喜欢的音乐」）
 * @returns 智能推荐的 Track 列表
 */
export const fetchHeartModeList = async (seedId: string, playlistId: string): Promise<Track[]> => {
  const body = await neteaseApi.playmode_intelligence<{ data?: { songInfo: NeteaseSong }[] }>({
    id: seedId,
    pid: playlistId,
  });
  return songsToTracks((body?.data ?? []).map((item) => item.songInfo));
};

/**
 * 获取一批私人 FM 推荐曲目
 * @param options - 可选的 FM 模式与场景选项
 * @returns 推荐的 Track 列表
 */
export const fetchPersonalFm = async (options?: PersonalFmOptions): Promise<Track[]> => {
  const body = await neteaseApi.personal_fm<{ data?: NeteaseSong[] }>({
    ...(options?.mode ? { mode: options.mode } : {}),
    ...(options?.submode ? { submode: options.submode } : {}),
    ...(options?.limit ? { limit: options.limit } : {}),
  });
  return songsToTracks(body?.data ?? []);
};

/**
 * 私人 FM 减少推荐
 * @param songId - 歌曲 id
 * @param playedSec - 实际播放秒数，作为算法反馈
 */
export const submitFmTrash = async (songId: string, playedSec?: number): Promise<void> => {
  await neteaseApi.fm_trash({
    id: songId,
    ...(playedSec !== undefined ? { time: playedSec } : {}),
  });
};

/** 首页推荐区块展示数 */
const HOME_GRID_LIMIT = 12;
/** personalized 拉取数 */
const PERSONALIZED_FETCH_LIMIT = 20;

interface RawRecommendPlaylist {
  id: number | string;
  name: string;
  picUrl?: string;
  copywriter?: string;
  trackCount?: number;
}

/** 推荐歌单原始结构 → 封面卡片 */
const playlistToCover = (raw: RawRecommendPlaylist): CoverItem => ({
  id: String(raw.id),
  title: raw.name,
  cover: withPicSize(raw.picUrl),
  subtitle: raw.copywriter || undefined,
  trackCount: raw.trackCount ?? 0,
});

/**
 * 推荐歌单
 * 已登录取每日专属歌单（recommend/resource），未登录取通用推荐（personalized）；
 * 过滤掉「私人雷达」类个性化歌单
 * @param loggedIn - 是否已登录
 * @returns 歌单封面卡片列表
 */
export const fetchRecommendPlaylists = async (loggedIn: boolean): Promise<CoverItem[]> => {
  const list = loggedIn
    ? ((await neteaseApi.recommend_resource<{ recommend?: RawRecommendPlaylist[] }>())?.recommend ??
      [])
    : ((
        await neteaseApi.personalized<{ result?: RawRecommendPlaylist[] }>({
          limit: PERSONALIZED_FETCH_LIMIT,
        })
      )?.result ?? []);
  return list
    .filter((raw) => !raw.name.includes("雷达"))
    .slice(0, HOME_GRID_LIMIT)
    .map(playlistToCover);
};

/** 发现歌单候选池拉取数（公开 personalized 匿名实测支持 60） */
const DISCOVERY_POOL_LIMIT = 60;

/**
 * 发现歌单候选池
 * 走公开 personalized 接口（匿名可用、与登录账号无关），拉满候选供跨平台发现服务去重选取
 * @param limit - 拉取数量，默认 60
 * @returns 歌单封面卡片列表（已过滤雷达类个性化歌单）
 */
export const fetchDiscoveryPlaylistPool = async (
  limit = DISCOVERY_POOL_LIMIT,
): Promise<CoverItem[]> => {
  const body = await neteaseApi.personalized<{ result?: RawRecommendPlaylist[] }>({ limit });
  return (body?.result ?? []).filter((raw) => !raw.name.includes("雷达")).map(playlistToCover);
};

/** 分类歌单原始结构（top_playlist 项） */
interface RawCategoryPlaylist {
  id: number | string;
  name: string;
  coverImgUrl?: string;
  trackCount?: number;
  creator?: { nickname?: string };
}

/**
 * 发现歌单分类候选页
 * 走官方分类标签页 top_playlist（匿名可用、与登录态无关），cat 为服务端真实筛选
 * @param cat - 网易官方分类名（discoveryGenre 的 neteaseCat）
 * @param limit - 页大小
 * @param offset - 偏移量
 * @returns 候选列表与分类内总数 total（供分页估算）
 */
export const fetchNeteaseCategoryPlaylists = async (
  cat: string,
  limit: number,
  offset: number,
): Promise<{ items: CoverItem[]; total?: number }> => {
  const body = await neteaseApi.top_playlist<{
    playlists?: RawCategoryPlaylist[];
    total?: number;
  }>({ cat, order: "hot", limit, offset });
  const items = (body?.playlists ?? []).map((raw) => ({
    id: String(raw.id),
    title: raw.name,
    cover: withPicSize(raw.coverImgUrl),
    subtitle: raw.creator?.nickname || undefined,
    trackCount: raw.trackCount ?? 0,
  }));
  return { items, total: body?.total };
};

/** 雷达歌单固定 id（私人 / 会员 / 时光 / 乐迷 / 宝藏 / 新歌 / 神秘） */
const RADAR_PLAYLIST_IDS = [
  "3136952023",
  "8402996200",
  "5320167908",
  "5327906368",
  "5362359247",
  "5300458264",
  "5341776086",
];

/**
 * 雷达歌单
 * 按固定 id 逐个取歌单详情组装成封面卡片，个别失败不影响整体
 * @returns 雷达歌单封面卡片列表
 */
export const fetchRadarPlaylists = async (): Promise<CoverItem[]> => {
  const results = await Promise.allSettled(
    RADAR_PLAYLIST_IDS.map((id) => neteaseApi.playlist_detail({ id })),
  );
  const covers: CoverItem[] = [];
  for (const result of results) {
    if (result.status === "fulfilled" && result.value?.playlist) {
      covers.push(playlistToCoverItem(toPlaylist(result.value.playlist)));
    }
  }
  return covers;
};

/**
 * 热门歌手
 * @returns 歌手封面卡片列表
 */
export const fetchArtists = async (): Promise<CoverItem[]> => {
  const body = await neteaseApi.top_artists<{ artists?: unknown[] }>({ limit: HOME_GRID_LIMIT });
  return (body?.artists ?? []).map((raw) => artistToCoverItem(toArtist(raw)));
};
