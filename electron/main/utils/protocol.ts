import path from "node:path";
import { net, protocol, session } from "electron";
import { pathToFileURL } from "node:url";
import { getAppCacheDir, getArtistAvatarDir } from "./config";
import { isSafeAvatarFileName } from "@main/services/artistAvatar/imageMeta";
import { isVerifiedMotionCoverFile } from "@main/services/motionCover/verified";
import { noteCacheAccess } from "@main/services/imageCacheEviction";

/** cache:// 协议方案名 */
const SCHEME = "cache";
const STREAMING_COVER_SCHEME = "streaming-cover";
const ARTIST_AVATAR_SCHEME = "artist-avatar";
export const MAIN_PARTITION = "persist:main";

/**
 * 注册 cache:// 协议方案
 * 必须在 app.whenReady 之前调用
 */
export const registerCacheScheme = (): void => {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: {
        standard: true,
        corsEnabled: true,
        secure: true,
        supportFetchAPI: true,
        bypassCSP: true,
        stream: true,
      },
    },
    {
      scheme: ARTIST_AVATAR_SCHEME,
      privileges: {
        standard: true,
        corsEnabled: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
      },
    },
    {
      scheme: STREAMING_COVER_SCHEME,
      privileges: {
        standard: true,
        corsEnabled: true,
        secure: true,
        supportFetchAPI: true,
        bypassCSP: true,
        stream: true,
      },
    },
  ]);
};

/**
 * 读取独立保存的歌手头像，只接受服务生成的文件名
 * @param request - 图片协议请求
 * @returns 头像响应或拒绝状态
 */
export const artistAvatarHandler = (request: Request): Response | Promise<Response> => {
  try {
    const url = new URL(request.url);
    if (
      url.protocol !== `${ARTIST_AVATAR_SCHEME}:` ||
      url.hostname !== "image" ||
      url.username ||
      url.password ||
      url.port
    ) {
      return new Response(null, { status: 403 });
    }
    const filename = decodeURIComponent(url.pathname.slice(1));
    if (!isSafeAvatarFileName(filename)) return new Response(null, { status: 403 });
    return net.fetch(pathToFileURL(path.join(getArtistAvatarDir(), filename)).href);
  } catch {
    return new Response(null, { status: 400 });
  }
};

/** cache:// 协议的处理函数 */
const cacheHandler = (request: Request): Response | Promise<Response> => {
  // 剥离查询串：?v=xxx 仅用于封面替换后的缓存失效，不参与路径解析
  const withoutQuery = request.url.split("?")[0];
  let relativePath: string;
  try {
    relativePath = decodeURIComponent(withoutQuery.slice(`${SCHEME}://`.length));
  } catch {
    return new Response(null, { status: 400 });
  }
  const root = getAppCacheDir();
  const resolved = path.resolve(root, relativePath);
  // 防 cache://../ 逃逸：解析后的绝对路径必须仍在缓存根目录内
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;
  if (resolved !== root && !resolved.startsWith(rootWithSep)) {
    return new Response(null, { status: 403 });
  }
  // 动态封面子目录严格白名单：只放行经过无声校验的文件；前缀判断大小写不敏感，防 Windows 变体绕过
  const normalizedRelative = relativePath.toLowerCase().replace(/\\/g, "/");
  if (normalizedRelative === "motion-covers" || normalizedRelative.startsWith("motion-covers/")) {
    if (!isVerifiedMotionCoverFile(resolved)) return new Response(null, { status: 403 });
  }
  // 记录封面/头像/背景的读取时间，供容量维护做 LRU 近似（同步内存操作）
  noteCacheAccess(resolved);
  return net.fetch(`file://${resolved.replace(/\\/g, "/")}`);
};

/**
 * 注册 cache:// 协议处理
 * 在 app.whenReady 之后调用
 * 格式：cache://covers/xxx.jpg、cache://artists/xxx.jpg
 */
export const handleCacheProtocol = (): void => {
  protocol.handle(SCHEME, cacheHandler);
  protocol.handle(ARTIST_AVATAR_SCHEME, artistAvatarHandler);
};

/**
 * 在指定 partition 的 session 上注册 cache:// 协议处理
 */
export const handleCacheProtocolOnPartition = (partition: string): void => {
  const partitionProtocol = session.fromPartition(partition).protocol;
  partitionProtocol.handle(SCHEME, cacheHandler);
  partitionProtocol.handle(ARTIST_AVATAR_SCHEME, artistAvatarHandler);
};

/**
 * 将 app-cache 下的磁盘路径转为 cache:// 协议 URL
 * @param filePath 磁盘路径（如 C:/.../app-cache/covers/xxx.jpg）
 * @returns cache://covers/xxx.jpg 或 undefined
 */
export const toCacheUrl = (filePath: string | undefined | null): string | undefined => {
  if (!filePath) return undefined;
  const relative = path.relative(getAppCacheDir(), filePath);
  // 路径不在缓存根目录下时拒绝生成 URL，避免产出可逃逸的 cache:// 链接
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  return `${SCHEME}://${relative.replace(/\\/g, "/")}`;
};
