import type { NeteaseScrobbleMode } from "./settings";

export type NeteaseScrobbleState =
  "notEnabled" | "notLoggedIn" | "ineligible" | "waiting" | "submitting" | "accepted" | "failed";
export type NeteaseScrobbleReason =
  | "disabled"
  | "login"
  | "track"
  | "listening"
  | "ended"
  | "accepted"
  | "rejected"
  | "transport"
  | "accountChanged";

/** 仅包含脱敏状态，时间单位为毫秒 */
export interface NeteaseScrobbleStatus {
  state: NeteaseScrobbleState;
  mode: NeteaseScrobbleMode;
  at: number;
  reason: NeteaseScrobbleReason;
  elapsedMs?: number;
  thresholdMs?: number;
}

export interface NeteaseScrobbleApi {
  /** 查询最近状态及当前累计时长 */
  getStatus: () => Promise<NeteaseScrobbleStatus>;
  /** 订阅低频状态变化，返回取消订阅函数 */
  onStatus: (callback: (status: NeteaseScrobbleStatus) => void) => () => void;
}
