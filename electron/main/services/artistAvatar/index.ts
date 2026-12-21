/**
 * 歌手头像服务公共出口：引擎 API + 事件通道
 * 协议注册在 @main/utils/protocol（scheme 特权）与 core/index（handler 接线）
 */

export {
  applyArtistAvatarCandidate,
  cancelArtistAvatarQueue,
  fetchArtistAvatar,
  initArtistAvatarEngine,
  lookupArtistAvatars,
  matchArtistAvatarCandidates,
  pickLocalArtistAvatar,
  prefetchArtistAvatars,
  queueArtistAvatars,
  refreshArtistAvatar,
  resolveArtistAvatar,
  setArtistAvatarManualLock,
  AvatarPickCanceled,
  ARTIST_AVATAR_RESOLVED_CHANNEL,
} from "./engine";
export { isSafeAvatarFileName, avatarUrlForFileName } from "./imageMeta";
