/**
 * 发现歌单风格合同：类型、选项顺序与持久值解析的唯一来源
 */

/** 发现歌单风格，all 保持原全平台随机规则 */
export type DiscoveryGenre =
  "all" | "pop" | "rock" | "folk" | "electronic" | "instrumental" | "hiphop" | "classical" | "jazz";

/** 单个风格的平台筛选信息 */
export interface DiscoveryGenreOption {
  /** 风格标识（含 all） */
  genre: DiscoveryGenre;
  /** 搜索类平台（QQ / 酷狗 / 酷我）关键词与咪咕标题匹配词；all 不参与筛选为空串 */
  keyword: string;
  /** 搜索平台结果的相关性保留词表（含 keyword 与同义词，拉丁词忽略大小写） */
  matchKeywords: string[];
  /** 网易官方歌单分类名（top_playlist 的 cat 参数） */
  neteaseCat: string;
  /** UI 文案 key（locales 由 UI 层维护） */
  labelKey: string;
}

/** 风格选项，数组顺序即 UI 展示顺序 */
export const DISCOVERY_GENRE_OPTIONS: DiscoveryGenreOption[] = [
  {
    genre: "all",
    keyword: "",
    matchKeywords: [],
    neteaseCat: "全部",
    labelKey: "home.discovery.genre.all",
  },
  {
    genre: "pop",
    keyword: "流行",
    matchKeywords: ["流行", "pop"],
    neteaseCat: "流行",
    labelKey: "home.discovery.genre.pop",
  },
  {
    genre: "rock",
    keyword: "摇滚",
    matchKeywords: ["摇滚", "rock"],
    neteaseCat: "摇滚",
    labelKey: "home.discovery.genre.rock",
  },
  {
    genre: "folk",
    keyword: "民谣",
    matchKeywords: ["民谣", "folk"],
    neteaseCat: "民谣",
    labelKey: "home.discovery.genre.folk",
  },
  {
    genre: "electronic",
    keyword: "电子",
    matchKeywords: ["电子", "电音", "edm", "electronic"],
    neteaseCat: "电子",
    labelKey: "home.discovery.genre.electronic",
  },
  {
    genre: "instrumental",
    keyword: "轻音乐",
    matchKeywords: ["轻音乐", "纯音乐", "轻音", "钢琴", "器乐", "氛围"],
    neteaseCat: "轻音乐",
    labelKey: "home.discovery.genre.instrumental",
  },
  {
    genre: "hiphop",
    keyword: "说唱",
    matchKeywords: ["说唱", "嘻哈", "rap", "hip-hop", "hip hop", "hiphop"],
    neteaseCat: "说唱",
    labelKey: "home.discovery.genre.hiphop",
  },
  {
    genre: "classical",
    keyword: "古典",
    matchKeywords: ["古典", "交响", "弦乐", "classical"],
    neteaseCat: "古典",
    labelKey: "home.discovery.genre.classical",
  },
  {
    genre: "jazz",
    keyword: "爵士",
    matchKeywords: ["爵士", "jazz", "蓝调"],
    neteaseCat: "爵士",
    labelKey: "home.discovery.genre.jazz",
  },
];

/** 风格标识集合，用于持久值容错 */
const GENRE_SET = new Set<string>(DISCOVERY_GENRE_OPTIONS.map((option) => option.genre));

/**
 * 按风格标识取选项
 * @param genre - 合法风格标识
 * @returns 对应选项
 */
export const discoveryGenreOption = (genre: DiscoveryGenre): DiscoveryGenreOption =>
  DISCOVERY_GENRE_OPTIONS.find((option) => option.genre === genre) as DiscoveryGenreOption;

/**
 * 容错解析持久化的风格值（settings.home.discoveryGenre）
 * @param value - 任意持久值
 * @returns 合法风格，非法或缺失时回退 all
 */
export const normalizeDiscoveryGenre = (value: unknown): DiscoveryGenre =>
  typeof value === "string" && GENRE_SET.has(value) ? (value as DiscoveryGenre) : "all";
