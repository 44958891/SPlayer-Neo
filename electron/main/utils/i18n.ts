import type { LocaleCode } from "@shared/types/settings";

interface MainMessages {
  prev: string;
  play: string;
  pause: string;
  next: string;
  addToLiked: string;
  removeFromLiked: string;
  shuffle: string;
  sequential: string;
  repeatList: string;
  repeatOne: string;
  openDesktopLyric: string;
  closeDesktopLyric: string;
  openDynamicIsland: string;
  closeDynamicIsland: string;
  openTaskbarLyric: string;
  closeTaskbarLyric: string;
  quit: string;
}

const messages: Record<LocaleCode, MainMessages> = {
  "zh-CN": {
    prev: "上一曲",
    play: "播放",
    pause: "暂停",
    next: "下一曲",
    addToLiked: "添加到我喜欢",
    removeFromLiked: "从我喜欢中移除",
    shuffle: "随机播放",
    sequential: "顺序播放",
    repeatList: "列表循环",
    repeatOne: "单曲循环",
    openDesktopLyric: "开启桌面歌词",
    closeDesktopLyric: "关闭桌面歌词",
    openDynamicIsland: "开启灵动岛",
    closeDynamicIsland: "关闭灵动岛",
    openTaskbarLyric: "开启任务栏歌词",
    closeTaskbarLyric: "关闭任务栏歌词",
    quit: "退出",
  },
  "en-US": {
    prev: "Previous",
    play: "Play",
    pause: "Pause",
    next: "Next",
    addToLiked: "Add to Liked",
    removeFromLiked: "Remove from Liked",
    shuffle: "Shuffle",
    sequential: "Sequential",
    repeatList: "Repeat All",
    repeatOne: "Repeat One",
    openDesktopLyric: "Open Desktop Lyric",
    closeDesktopLyric: "Close Desktop Lyric",
    openDynamicIsland: "Open Dynamic Island",
    closeDynamicIsland: "Close Dynamic Island",
    openTaskbarLyric: "Open Taskbar Lyric",
    closeTaskbarLyric: "Close Taskbar Lyric",
    quit: "Quit",
  },
};

let currentLocale: LocaleCode = "zh-CN";

/** 受支持的语言白名单，IPC 入口与旧设置恢复路径运行时校验用 */
const SUPPORTED_LOCALES: readonly LocaleCode[] = ["zh-CN", "en-US"];

/**
 * 校验任意值是否为受支持的语言，损坏或旧设置的非法值按未支持处理
 * @param value - 待校验的值
 * @returns 是否命中语言白名单
 */
export const isSupportedLocale = (value: unknown): value is LocaleCode =>
  SUPPORTED_LOCALES.includes(value as LocaleCode);

/** 获取翻译文本，语言状态异常时回退默认语言 */
export const t = (key: keyof MainMessages): string =>
  (messages[currentLocale] ?? messages["zh-CN"])[key];

/**
 * 切换语言，非法值与未变化均不生效
 * @param locale - 目标语言
 * @returns 是否发生变化
 */
export const setLocale = (locale: LocaleCode): boolean => {
  if (!isSupportedLocale(locale) || currentLocale === locale) return false;
  currentLocale = locale;
  return true;
};

/** 获取当前语言 */
export const getLocale = (): LocaleCode => currentLocale;
