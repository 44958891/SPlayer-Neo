/**
 * 本地歌词库
 *
 * 多目录歌词仓库，目录顺序即优先级。递归扫描 .ttml / .lrc / .lys / .ass / .srt
 * 建立有界索引（平台 ID / 文件名 ID / 归一化标题 → 候选文件），命中返回原文与
 * 实际格式，交由渲染层 parseLyric 按格式解析。目录经 FSWatcher 失效后单飞重建，
 * 无后台轮询；仅保留路径与小键，不驻留文件内容
 */

import { watch, type FSWatcher } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { readFileAutoEncoding } from "@main/utils/encoding";
import { coreLog } from "@main/utils/logger";
import { store } from "@main/store";
import { normalize } from "@main/apis/common/lyric/utils";
import { buildFingerprint, getMatchedId } from "@main/database/lyricMatchCache";
import { DEFAULT_LYRIC_FORMAT_ORDER, type LyricLocalHit } from "@shared/types/lyrics";
import { parseLyric, type LyricFormat } from "lyric-kit";
import type { Track } from "@shared/types/player";

/** 启用的歌词库目录数上限 */
const MAX_REPO_DIRS = 16;
/** 单目录索引条目（文件 + 子目录）上限，超出即截断并告警 */
const MAX_INDEX_ENTRIES = 50000;
/** 递归进入的子目录数上限 */
const MAX_SCAN_DIRS = 2000;
/** 参与匹配的单文件体积上限，超大的异常文件直接跳过 */
const MAX_LYRIC_FILE_BYTES = 8 * 1024 * 1024;

const formats: Record<string, LyricFormat> = {
  ".ttml": "ttml",
  ".lrc": "lrc",
  ".lys": "lys",
  ".ass": "ass",
  ".srt": "srt",
};

interface Candidate {
  file: string;
  format: LyricFormat;
  /** 归一化的候选歌手，缺失为空串 */
  artist: string;
  /** 所属目录在 repoDirs 中的位置，目录顺序优先于格式 */
  dirIndex: number;
}

type RepoIndex = Map<string, Candidate[]>;

interface RepoEntry {
  watcher: FSWatcher;
  index: Promise<RepoIndex>;
  dirIndex: number;
}

const repositories = new Map<string, RepoEntry>();

interface TTMLMeta {
  name?: string;
  artist?: string;
  ncmIds: string[];
  qqIds: string[];
}

/** XML 预定义命名实体映射 */
const XML_NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

/**
 * 解码 XML 属性值中的命名实体与数字字符引用（单次扫描避免双重解码）
 * @param text - 原始 XML 属性文本
 * @returns 解码后的纯文本
 */
const decodeXmlEntities = (text: string): string =>
  text.replace(
    /&(?:#(\d+)|#x([0-9a-fA-F]+)|(amp|lt|gt|quot|apos));/gi,
    (match, dec?: string, hex?: string, named?: string) => {
      if (named) return XML_NAMED_ENTITIES[named.toLowerCase()] ?? match;
      const code = dec ? Number.parseInt(dec, 10) : Number.parseInt(hex!, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    },
  );

/**
 * 从 XML 标签文本中读取并解码指定属性（兼容双引号与单引号包裹）
 * @param tag - 单个标签文本
 * @param name - 属性名
 * @returns 解码后的属性值
 */
const readAttr = (tag: string, name: string): string | undefined => {
  const match = tag.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"));
  const raw = match?.[1] ?? match?.[2];
  return raw === undefined ? undefined : decodeXmlEntities(raw);
};

/**
 * 从 TTML 文本头部提取 AMLL 元信息
 * @param text - TTML 原文
 * @returns 提取出的标题、歌手与平台 ID 列表
 */
export const extractMeta = (text: string): TTMLMeta => {
  const bodyAt = text.indexOf("<body");
  const head = bodyAt > 0 ? text.slice(0, bodyAt) : text.slice(0, 8000);
  const meta: TTMLMeta = { ncmIds: [], qqIds: [] };
  for (const tag of head.matchAll(/<amll:meta\b[^>]*>/gi)) {
    const key = readAttr(tag[0], "key");
    const value = readAttr(tag[0], "value");
    if (!key || !value) continue;
    if (key === "musicName" && !meta.name) meta.name = value;
    else if (key === "artists" && !meta.artist) meta.artist = value;
    else if (key === "ncmMusicId") meta.ncmIds.push(value);
    else if (key === "qqMusicId") meta.qqIds.push(value);
  }
  return meta;
};

/** 单目录扫描的预算与截断标记 */
interface ScanBudget {
  entries: number;
  files: number;
  dirs: number;
  oversize: number;
}

/**
 * 递归索引一个歌词目录，仅保存匹配键和文件位置
 * @param root - 歌词库根目录
 * @param dirIndex - 目录在 repoDirs 中的位置
 * @returns 平台 ID、文件名 ID 和标题对应的候选文件
 */
const buildIndex = async (root: string, dirIndex: number): Promise<RepoIndex> => {
  const index: RepoIndex = new Map();
  const budget: ScanBudget = { entries: 0, files: 0, dirs: 0, oversize: 0 };

  /**
   * 深度优先扫描，超出预算即停止本轮索引
   * @param dir - 当前目录
   * @returns 是否因条目上限提前截断
   */
  const visit = async (dir: string): Promise<boolean> => {
    if (budget.dirs >= MAX_SCAN_DIRS || budget.entries >= MAX_INDEX_ENTRIES) return true;
    budget.dirs++;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (budget.entries >= MAX_INDEX_ENTRIES) return true;
      budget.entries++;
      const file = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (await visit(file)) return true;
        continue;
      }
      const format = formats[extname(entry.name).toLowerCase()];
      if (!entry.isFile() || !format) continue;
      const size = await stat(file)
        .then((s) => s.size)
        .catch(() => 0);
      if (size > MAX_LYRIC_FILE_BYTES) {
        budget.oversize++;
        continue;
      }

      const keys: string[] = [];
      let title: string | undefined;
      let artist: string | undefined;
      if (format === "ttml" || format === "lrc" || format === "lys") {
        const text = await readFileAutoEncoding(file).catch(() => "");
        if (format === "ttml") {
          const meta = extractMeta(text);
          keys.push(
            ...meta.ncmIds.map((id) => "netease:" + id),
            ...meta.qqIds.map((id) => "qqmusic:" + id),
          );
          title = meta.name;
          artist = meta.artist;
        } else {
          const tags = text.slice(0, 4096).matchAll(/^[ \t]*\[(ti|ar):(.+?)\][ \t]*\r?$/gim);
          for (const [, key, value] of tags) {
            if (!value.trim()) continue;
            if (key.toLowerCase() === "ti") title = value;
            else artist = value;
          }
        }
      }
      // 带平台 ID 的 TTML 只按其声明的 ID 建索引，避免不同平台的数字 ID 串歌
      const fileId = entry.name.match(/(?:^|\.)(\d+)\.[^.]+$/)?.[1];
      if (fileId && keys.length === 0) keys.push("file:" + fileId);
      const titleKey = normalize(title);
      if (titleKey) keys.push("title:" + titleKey);
      const candidate: Candidate = { file, format, artist: normalize(artist), dirIndex };
      for (const key of keys) {
        const list = index.get(key);
        if (list) list.push(candidate);
        else index.set(key, [candidate]);
      }
      budget.files++;
    }
    return false;
  };

  const truncated = await visit(root);
  if (truncated)
    coreLog.warn(
      `[localLyric] 目录 ${root} 扫描达到上限（条目 ${MAX_INDEX_ENTRIES} 或子目录 ${MAX_SCAN_DIRS}），索引已截断`,
    );
  if (budget.oversize > 0)
    coreLog.warn(
      `[localLyric] 目录 ${root} 跳过 ${budget.oversize} 个超过 ${MAX_LYRIC_FILE_BYTES} 字节的文件`,
    );
  coreLog.info(`[localLyric] 索引完成：${budget.files} 个文件 @ ${root}`);
  return index;
};

/** 释放已移除、停用或被重排出原位置的目录监听器与索引 */
export const pruneLocalLyricRepos = (): void => {
  const dirs = store.get("localLyric.enableLocalLyricOverride")
    ? (store.get("localLyric.repoDirs") ?? [])
    : [];
  for (const [dir, repo] of repositories) {
    if (dirs[repo.dirIndex] === dir) continue;
    repo.watcher.close();
    repositories.delete(dir);
  }
};

/**
 * 复用目录索引及进行中的扫描，文件变化后交给下次匹配重建
 * @param dir - 歌词库根目录
 * @param dirIndex - 目录在 repoDirs 中的位置
 * @returns 当前目录的索引
 */
const getIndex = (dir: string, dirIndex: number): Promise<RepoIndex> => {
  const cached = repositories.get(dir);
  if (cached) return cached.index;

  let watcher: FSWatcher;
  /** 关闭当前监听，旧事件不能清掉后续建立的索引 */
  const invalidate = (): void => {
    if (repositories.get(dir)?.watcher === watcher) repositories.delete(dir);
    watcher.close();
  };
  try {
    watcher = watch(dir, { recursive: true, persistent: false }, (event, name) => {
      if (event === "rename" || !name || formats[extname(name).toLowerCase()]) invalidate();
    });
    watcher.once("error", invalidate);
  } catch {
    // 目录暂时离线或不支持监听时仍可按需读取
    return buildIndex(dir, dirIndex);
  }
  const index = buildIndex(dir, dirIndex).catch((error) => {
    invalidate();
    throw error;
  });
  repositories.set(dir, { watcher, index, dirIndex });
  return index;
};

/**
 * 按平台 ID、标题和已匹配的平台记录依次查找歌词
 * @param track - 当前歌曲
 * @param order - 用户设置的歌词格式优先级
 * @returns 命中的歌词原文与格式，未命中返回 null
 */
export const matchLocalLyric = async (
  track: Track,
  order: readonly LyricFormat[] = DEFAULT_LYRIC_FORMAT_ORDER,
): Promise<LyricLocalHit | null> => {
  const configured = [...new Set(store.get("localLyric.repoDirs") ?? [])];
  if (!store.get("localLyric.enableLocalLyricOverride") || !configured.length) return null;
  const dirs = configured.slice(0, MAX_REPO_DIRS);
  if (configured.length > dirs.length)
    coreLog.warn(`[localLyric] 歌词库目录超过 ${MAX_REPO_DIRS} 个，仅启用前 ${dirs.length} 个`);
  const indexes = await Promise.all(dirs.map((dir, dirIndex) => getIndex(dir, dirIndex)));
  if (indexes.every((index) => !index.size)) return null;
  const attempted = new Set<string>();
  const formatRank = new Map(order.map((format, i) => [format, i]));

  /**
   * 候选歌手与目标歌手的匹配分层：0 精确、1 互含、2 无法区分
   * @param candidate - 归一化的候选歌手
   * @param want - 归一化的目标歌手
   * @returns 匹配顺序，数值越小越优先
   */
  const artistRank = (candidate: string, want: string): number => {
    if (!want || !candidate) return 2;
    if (candidate === want) return 0;
    return candidate.includes(want) || want.includes(candidate) ? 1 : 2;
  };

  /**
   * 按候选键收集并排序，身份匹配不过关的候选直接排除
   * @param keys - 歌曲对应的索引键
   * @param want - 归一化的目标首位歌手
   * @param strict - 是否按歌手过滤同名候选（标题匹配用，ID 匹配不用）
   * @returns 首个可读且非空的歌词，无法唯一确定身份时返回 null
   */
  const readMatch = async (
    keys: string[],
    want = "",
    strict = false,
  ): Promise<LyricLocalHit | null> => {
    const collected: Candidate[] = [];
    for (const index of indexes) {
      for (const key of keys) {
        const files = index.get(key);
        if (files) collected.push(...files);
      }
    }
    const seen = new Set<string>();
    let candidates = collected.filter((c) => !seen.has(c.file) && seen.add(c.file));
    if (strict) {
      const known = candidates.filter((c) => c.artist);
      const unknown = candidates.filter((c) => !c.artist);
      if (want) {
        // 明确不同歌手的候选排除；未知歌手候选视为可能的同一首歌，按目录与格式取
        const matched = known.filter(
          (c) => c.artist === want || c.artist.includes(want) || want.includes(c.artist),
        );
        candidates = matched.length ? matched : unknown;
      } else {
        // 目标歌手未知且同名候选来自不同歌手时才是歧义，不以路径任取
        const artists = new Set(known.map((c) => c.artist));
        if (artists.size > 1) return null;
      }
    }
    if (!candidates.length) return null;
    candidates = candidates.sort(
      (a, b) =>
        artistRank(a.artist, want) - artistRank(b.artist, want) ||
        a.dirIndex - b.dirIndex ||
        (formatRank.get(a.format) ?? formatRank.size) -
          (formatRank.get(b.format) ?? formatRank.size),
    );
    for (const { file, format } of candidates) {
      if (attempted.has(file)) continue;
      attempted.add(file);
      // 索引后文件可能增大，命中读取前复查体积上限
      const size = await stat(file)
        .then((s) => s.size)
        .catch(() => 0);
      if (size > MAX_LYRIC_FILE_BYTES) continue;
      const text = await readFileAutoEncoding(file).catch(() => "");
      if (!text.trim()) continue;
      // TTML 解析依赖 DOMParser（主进程不可用），保持非空校验；
      // 其余格式解析不出任何行视为空歌词，不阻塞后续候选
      if (format !== "ttml") {
        try {
          if (!parseLyric({ content: text, format }).lines.length) continue;
        } catch {
          continue;
        }
      }
      return { content: text, format };
    }
    return null;
  };

  /**
   * 在对应平台查 ID，纯数字歌曲 ID 同时兼容文件名匹配
   * @param platform - ID 所属平台
   * @param id - 歌曲主 ID
   * @param extraId - QQ 音乐的备用歌曲 ID
   * @returns 匹配到的歌词
   */
  const readById = (platform: "netease" | "qqmusic", id: string, extraId?: string) => {
    const keys = [platform + ":" + id];
    if (extraId) keys.push(platform + ":" + extraId);
    const numericId = platform === "qqmusic" && extraId && /^\d+$/.test(extraId) ? extraId : id;
    if (/^\d+$/.test(numericId)) keys.push("file:" + numericId);
    return readMatch(keys);
  };
  if (track.source === "netease" || track.source === "qqmusic") {
    const hit = await readById(
      track.source,
      track.id,
      track.source === "qqmusic" ? track.extId : undefined,
    );
    if (hit) return hit;
  }
  const titleHit = await readMatch(
    ["title:" + normalize(track.title)],
    normalize(track.artists[0]?.name),
    true,
  );
  if (titleHit) return titleHit;

  const fingerprint = buildFingerprint(track);
  for (const platform of ["netease", "qqmusic"] as const) {
    const match = getMatchedId(fingerprint, platform);
    if (!match) continue;
    const hit = await readById(platform, match.platformId, match.extra?.mid);
    if (hit) return hit;
  }
  return null;
};
