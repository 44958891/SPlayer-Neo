/**
 * 歌词候选匹配 - 跨平台共享工具
 *
 * 实现已上移至 ../../../../../shared/utils/candidateMatch，供主进程与渲染层（QQ MV 匹配等）共用
 */

export {
  normalize,
  normalizeTrackArtists,
  buildLyricSearchKeyword,
  pickBestCandidate,
  type LyricCandidate,
} from "../../../../../shared/utils/candidateMatch";
