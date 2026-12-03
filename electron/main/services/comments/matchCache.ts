/**
 * 评论源歌曲匹配缓存
 *
 * 跨源评论按曲目搜索远端歌曲 id，翻页时重复搜索浪费请求；
 * 以 (评论源, 曲目) 为键缓存匹配结果，有界 LRU + TTL，杜绝无界增长
 */

const MAX_ENTRIES = 200;
const TTL = 10 * 60 * 1000;

interface MatchEntry {
  value: string | null;
  expireAt: number;
}

const cache = new Map<string, MatchEntry>();

/** 生成匹配缓存键 */
export const matchCacheKey = (parts: string[]): string => parts.join("\n");

/**
 * 读取匹配缓存
 * @param key - matchCacheKey 生成的键
 * @returns 命中返回匹配 id（可能为 null），未命中或过期返回 undefined
 */
export const matchCacheGet = (key: string): string | null | undefined => {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (entry.expireAt < Date.now()) {
    cache.delete(key);
    return undefined;
  }
  cache.delete(key);
  cache.set(key, entry);
  return entry.value;
};

/**
 * 写入匹配缓存（LRU 触达 + 超限淘汰最旧）
 * @param key - matchCacheKey 生成的键
 * @param value - 匹配到的远端 id，null 表示已确认无匹配
 */
export const matchCacheSet = (key: string, value: string | null): void => {
  if (cache.size >= MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { value, expireAt: Date.now() + TTL });
};

/** 清空匹配缓存（测试用） */
export const clearMatchCache = (): void => cache.clear();
