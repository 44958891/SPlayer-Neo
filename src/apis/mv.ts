import type {
  MvCommentPage,
  MvCommentQuery,
  MvInfo,
  MvPlayback,
  MvReference,
} from "@shared/types/mv";
import type { Platform } from "@shared/types/platform";

/** 查询指定平台的 MV 候选
 * @param source - 搜索平台
 * @param keywords - 歌名和歌手关键词
 * @returns 独立 MV 展示信息
 */
export const searchMvs = (source: Platform, keywords: string): Promise<MvInfo[]> =>
  window.api.mv.search(source, keywords);

/** 获取 MV 展示信息
 * @param reference - 平台与视频 ID
 * @returns 标题、歌手及可用的展示信息
 */
export const fetchMvInfo = (reference: MvReference): Promise<MvInfo> =>
  window.api.mv.getInfo(reference);

/** 获取短期有效的播放地址
 * @param reference - 平台与视频 ID
 * @returns 实际可用的清晰度流列表
 */
export const fetchMvUrl = (reference: MvReference): Promise<MvPlayback> =>
  window.api.mv.getPlayback(reference);

/** 获取当前平台的 MV 专属评论
 * @param query - 平台、视频身份及分页条件
 * @returns MV 评论分页
 */
export const fetchMvComments = (query: MvCommentQuery): Promise<MvCommentPage> =>
  window.api.mv.getComments(query);
