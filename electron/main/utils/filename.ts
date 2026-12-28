/**
 * 下载文件名工具：模板渲染 + 非法字符清洗 + 重名序号
 */

import { existsSync } from "node:fs";
import type { DownloadFolderScheme } from "@shared/types/download";

/** 模板占位符取值 */
interface TemplateVars {
  artist: string;
  title: string;
  album: string;
}

/** 文件名非法字符 */
const ILLEGAL = /[\\/:*?"<>|]/g;

/** 清洗单个路径段：去非法字符、压缩空白、去首尾空白与点 */
export const sanitizeSegment = (name: string): string =>
  name
    .replace(ILLEGAL, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .trim();

/** 填充占位符 {artist} {title} {album} */
const fillTemplate = (template: string, vars: TemplateVars): string =>
  template
    .replace(/\{artist\}/g, vars.artist)
    .replace(/\{title\}/g, vars.title)
    .replace(/\{album\}/g, vars.album);

/** 智能分类对应的子文件夹段（清洗后丢弃空段） */
const folderSegments = (scheme: DownloadFolderScheme, vars: TemplateVars): string[] => {
  const raw =
    scheme === "artist"
      ? [vars.artist]
      : scheme === "artist-album"
        ? [vars.artist, vars.album]
        : [];
  return raw.map(sanitizeSegment).filter(Boolean);
};

/**
 * 组合下载的相对子目录与文件名（不含扩展名）
 *
 * 文件名整段视作单一名字，内部 / 不生成子目录；子目录仅由智能分类决定。
 * @param scheme - 文件智能分类
 * @param fileTemplate - 文件名模板（不含子目录）
 * @param vars - 占位符取值
 * @returns relDir 相对子目录（可能为空串），baseName 文件名
 */
export const renderDownloadPath = (
  scheme: DownloadFolderScheme,
  fileTemplate: string,
  vars: TemplateVars,
): { relDir: string; baseName: string } => {
  const baseName =
    sanitizeSegment(fillTemplate(fileTemplate, vars)) || sanitizeSegment(vars.title) || "untitled";
  return { relDir: folderSegments(scheme, vars).join("/"), baseName };
};

/**
 * 目标已存在时追加序号 name (2).ext
 * @param pathWithoutExt - 不含扩展名的完整路径
 * @param ext - 扩展名（含点，可空）
 * @returns 不冲突的完整路径
 */
export const dedupePath = (pathWithoutExt: string, ext: string): string => {
  let target = `${pathWithoutExt}${ext}`;
  for (let seq = 2; existsSync(target); seq++) {
    target = `${pathWithoutExt} (${seq})${ext}`;
  }
  return target;
};

/**
 * 在已知音频扩展名中查找已存在的同名文件
 *
 * skip 策略下无法预知真实扩展名（实测编解码器要等下载完才知道），
 * 逐个扩展名探测才能可靠命中「已经下载过」的文件。
 * @param pathWithoutExt - 不含扩展名的完整路径
 * @returns 已存在的文件路径，未命中返回 null
 */
export const findExistingAudio = (pathWithoutExt: string): string | null => {
  for (const ext of KNOWN_EXTS) {
    const candidate = `${pathWithoutExt}${ext}`;
    if (existsSync(candidate)) return candidate;
  }
  return null;
};

/** Content-Type → 扩展名（含点） */
const MIME_EXT: Record<string, string> = {
  "audio/flac": ".flac",
  "audio/x-flac": ".flac",
  "audio/mpeg": ".mp3",
  "audio/mp3": ".mp3",
  "audio/mp4": ".m4a",
  "audio/x-m4a": ".m4a",
  "audio/aac": ".aac",
  "audio/ogg": ".ogg",
  "audio/opus": ".opus",
  "audio/wav": ".wav",
  "audio/x-wav": ".wav",
};

/**
 * 已知音频扩展名（下载落盘可能产生的全部后缀）
 *
 * 下载跳过检测、扩展名回退都依赖这份清单：少一个后缀就会漏判
 * 「同名不同容器」的已存在文件，导致重复下载。
 */
export const KNOWN_EXTS: ReadonlySet<string> = new Set([
  ".flac",
  ".mp3",
  ".m4a",
  ".aac",
  ".ogg",
  ".oga",
  ".opus",
  ".wav",
  ".ape",
  ".wma",
  ".wv",
  ".aiff",
  ".aif",
  ".alac",
  ".tta",
  ".dsf",
  ".dff",
  ".mka",
]);

/**
 * 编解码器 → 扩展名
 *
 * 编解码器由解码器实测得出，是扩展名唯一可信的来源：
 * 音源声明的格式常缺失，CDN 的 Content-Type 经常一律给 audio/mpeg，
 * URL 后缀也不可靠（无损文件挂在 .mp3 路径下）。三者任一优先都会让
 * 母带/无损文件落成 .mp3，播放器与文件管理器显示的格式与内容不符。
 */
const CODEC_EXT: Record<string, string> = {
  flac: ".flac",
  alac: ".m4a",
  mp3: ".mp3",
  mp2: ".mp3",
  aac: ".aac",
  vorbis: ".ogg",
  opus: ".opus",
  wav: ".wav",
  ape: ".ape",
  wavpack: ".wv",
  aiff: ".aiff",
  tta: ".tta",
  dsd: ".dsf",
};

/**
 * 由实测编解码器推断扩展名（含点）
 * @param codec - 解码器报告的编解码器名（如 flac / mp3 / pcm_s16le）
 * @returns 扩展名；无法识别时返回 null，由调用方回退
 */
export const extFromCodec = (codec: string | undefined | null): string | null => {
  if (!codec) return null;
  const key = codec.trim().toLowerCase();
  if (CODEC_EXT[key]) return CODEC_EXT[key];
  // PCM 家族（wav 容器内的裸流）统一落 .wav
  if (key.startsWith("pcm_")) return ".wav";
  // DSD 家族（dsd_lsbf / dsd_msbf / dsd_lsbf_planar …）统一落 .dsf
  if (key.startsWith("dsd_")) return ".dsf";
  return null;
};

/** 文件名基名的扩展名对照 KNOWN_EXTS 白名单；只取扩展名，基名与分隔符不进入落盘路径 */
const dispositionNameExt = (name: string | undefined): string | undefined => {
  if (!name) return undefined;
  const base = name.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  // dot <= 0：无扩展名，或 ".flac" 这类无基名的隐藏文件名
  if (dot <= 0) return undefined;
  const ext = base.slice(dot + 1).toLowerCase();
  return KNOWN_EXTS.has(`.${ext}`) ? `.${ext}` : undefined;
};

/** filename*=charset'lang'value，按前两个引号精确拆分；仅支持 UTF-8，非法序列按字面值 */
const decodeFilenameStar = (raw: string): string | undefined => {
  const match = raw.match(/^([^']*)'[^']*'(.*)$/);
  if (!match) return undefined;
  const charset = match[1].trim().toLowerCase();
  if (charset !== "utf-8" && charset !== "utf8") return undefined;
  try {
    return decodeURIComponent(match[2]);
  } catch {
    return match[2];
  }
};

/**
 * 从响应 Content-Disposition 文件名提取白名单内的扩展名（含点）
 *
 * 插件音源地址常无路径后缀（302 到 CDN），响应文件名扩展名是候选格式信号之一，
 * 实际扩展名仍以落盘前探测的编解码器为准。filename* 仅支持 UTF-8；普通 filename
 * 保留字面值不做百分号解码。未知或恶意值返回 undefined 由调用方回退
 * @param disposition - 响应头 content-disposition
 * @returns 白名单内的扩展名（含点）；无法识别时返回 undefined
 */
export const extensionFromDisposition = (
  disposition: string | null | undefined,
): string | undefined => {
  if (!disposition) return undefined;
  const star = disposition.match(/filename\*\s*=\s*([^;]+)/i)?.[1];
  if (star) {
    const ext = dispositionNameExt(decodeFilenameStar(star.trim()));
    if (ext) return ext;
  }
  const plain = disposition.match(/filename\s*=\s*("([^"]*)"|[^";]+)/i);
  const name = (plain?.[2] ?? plain?.[1])?.trim().replace(/^"|"$/g, "");
  return dispositionNameExt(name);
};

/**
 * 推断下载文件扩展名（含点）
 * 优先级：可信 Content-Disposition → 已声明格式 → Content-Type → URL 路径后缀 → 兜底 .mp3
 * @param declaredFormat - 已声明格式（用户选择音质对应的目标声明）
 * @param contentType - 响应 Content-Type
 * @param url - 音频 URL
 * @param dispositionExt - extensionFromDisposition 提取的可信扩展名；无则省略
 */
export const resolveExtension = (
  declaredFormat: string | undefined,
  contentType: string | null,
  url: string,
  dispositionExt?: string,
): string => {
  if (dispositionExt && KNOWN_EXTS.has(dispositionExt)) return dispositionExt;
  if (declaredFormat) {
    const ext = declaredFormat.startsWith(".") ? declaredFormat : `.${declaredFormat}`;
    if (KNOWN_EXTS.has(ext.toLowerCase())) return ext.toLowerCase();
  }
  if (contentType) {
    const mime = contentType.split(";")[0].trim().toLowerCase();
    if (MIME_EXT[mime]) return MIME_EXT[mime];
  }
  const match = url.split("?")[0].match(/\.([a-z0-9]{2,5})$/i);
  if (match) {
    const ext = `.${match[1].toLowerCase()}`;
    if (KNOWN_EXTS.has(ext)) return ext;
  }
  return ".mp3";
};
