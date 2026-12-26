import { describe, expect, it } from "vitest";
import {
  DISCOVERY_GENRE_OPTIONS,
  discoveryGenreOption,
  normalizeDiscoveryGenre,
} from "./discoveryGenre";

describe("discoveryGenre", () => {
  it("选项含 all 共 9 项，genre 标识唯一且 labelKey 对齐", () => {
    expect(DISCOVERY_GENRE_OPTIONS).toHaveLength(9);
    const genres = DISCOVERY_GENRE_OPTIONS.map((option) => option.genre);
    expect(new Set(genres).size).toBe(9);
    expect(genres[0]).toBe("all");
    for (const option of DISCOVERY_GENRE_OPTIONS) {
      expect(option.labelKey).toBe(`home.discovery.genre.${option.genre}`);
    }
  });

  it("风格词非空且与网易分类一致（all 除外）", () => {
    for (const option of DISCOVERY_GENRE_OPTIONS) {
      if (option.genre === "all") {
        expect(option.keyword).toBe("");
        expect(option.matchKeywords).toEqual([]);
      } else {
        expect(option.keyword.length).toBeGreaterThan(0);
        expect(option.neteaseCat).toBe(option.keyword);
        // 词表首项为关键词本身，保证搜索结果按主词保留
        expect(option.matchKeywords[0]).toBe(option.keyword);
      }
    }
  });

  it("discoveryGenreOption 返回对应选项", () => {
    expect(discoveryGenreOption("rock").keyword).toBe("摇滚");
    expect(discoveryGenreOption("all").neteaseCat).toBe("全部");
  });

  it("normalize 合法值原样返回，非法或缺失回退 all", () => {
    expect(normalizeDiscoveryGenre("jazz")).toBe("jazz");
    expect(normalizeDiscoveryGenre("pop")).toBe("pop");
    expect(normalizeDiscoveryGenre("metal")).toBe("all");
    expect(normalizeDiscoveryGenre("")).toBe("all");
    expect(normalizeDiscoveryGenre(null)).toBe("all");
    expect(normalizeDiscoveryGenre(undefined)).toBe("all");
    expect(normalizeDiscoveryGenre(42)).toBe("all");
  });
});
