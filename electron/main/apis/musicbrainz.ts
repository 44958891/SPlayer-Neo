/**
 * 旧歌手头像入口（MusicBrainz + TheAudioDB 已退役）
 *
 * 兼容 shim：实现已迁移至 services/artistAvatar（官方网易 → QQ 源），
 * 现有 import 无需改动；新代码一律 import "@main/services/artistAvatar"
 */

export { fetchArtistAvatar, prefetchArtistAvatars } from "@main/services/artistAvatar";
