import { createHash } from "node:crypto";
import type { PlaybackContext, Track } from "@shared/types/player";
import type { NeteaseScrobbleMode } from "@shared/types/settings";
import type {
  NeteaseScrobbleStatus,
  NeteaseScrobbleState,
  NeteaseScrobbleReason,
} from "@shared/types/neteaseScrobble";
import {
  isNeteaseScrobbleAccepted,
  neteaseScrobbleThresholdMs,
  toNeteaseScrobbleTrack,
  type NeteaseScrobbleTrack,
} from "@shared/utils/neteaseScrobble";
import { store } from "@main/store";
import { callNetease, getNeteaseCookies } from "@main/apis/netease";
import { neteaseLog } from "@main/utils/logger";
import { broadcast } from "@main/utils/broadcast";
import { createPlayProgress } from "@main/services/playProgress";

let current: NeteaseScrobbleTrack | null = null;
let lastPositionMs = 0;
let cycleId = 0;
let playing = false;
let ended = false;
let account = "";
let active = false;
let activeMode: NeteaseScrobbleMode = "ncbl";
let status: NeteaseScrobbleStatus = {
  state: "notEnabled",
  mode: "ncbl",
  at: 0,
  reason: "disabled",
};

/** 读取当前接口模式 */
const mode = (): NeteaseScrobbleMode =>
  store.get("system.neteaseScrobbleMode") === "legacy" ? "legacy" : "ncbl";
/** 读取打卡开关 */
const enabled = (): boolean => Boolean(store.get("system.neteaseScrobbleEnabled"));
/**
 * 生成仅在主进程内使用的会话标识
 * @param cookies - 登录快照
 */
const accountOf = (cookies: Record<string, string>): string =>
  cookies.MUSIC_U ? createHash("sha256").update(cookies.MUSIC_U).digest("hex") : "";

/** 返回不含曲目或账号信息的状态快照 */
const snapshot = (): NeteaseScrobbleStatus => ({
  ...status,
  ...(current
    ? {
        elapsedMs: progress.elapsedMs(),
        thresholdMs: neteaseScrobbleThresholdMs(current.durationSec),
      }
    : {}),
});

/**
 * 仅在低频状态转换时推送累计时长快照
 * @param state - 打卡状态
 * @param reason - 固定脱敏原因
 */
const publish = (state: NeteaseScrobbleState, reason: NeteaseScrobbleReason): void => {
  const nextMode = mode();
  if (status.state === state && status.reason === reason && status.mode === nextMode && status.at)
    return;
  status = { state, reason, mode: nextMode, at: Date.now() };
  broadcast("neteaseScrobble:status", snapshot());
};

/** 同步资格与账号边界，账号变化后从零累计 */
const syncEligibility = (): boolean => {
  const nextAccount = accountOf(getNeteaseCookies());
  const nextActive = enabled();
  const nextMode = mode();
  const changed = nextAccount !== account;
  if (changed || nextActive !== active || nextMode !== activeMode) {
    active = nextActive;
    activeMode = nextMode;
    account = nextAccount;
    cycleId++;
    progress.reset();
    if (!ended && active && nextAccount) progress.load(current?.durationSec ?? 0, current, playing);
  }
  if (!enabled()) {
    publish("notEnabled", "disabled");
    return false;
  }
  if (!account) {
    publish("notLoggedIn", "login");
    return false;
  }
  if (!current) {
    publish("ineligible", "track");
    return false;
  }
  if (
    changed ||
    status.state === "notEnabled" ||
    status.state === "notLoggedIn" ||
    status.state === "ineligible" ||
    status.mode !== mode()
  ) {
    publish("waiting", changed ? "accountChanged" : "listening");
  }
  return true;
};

/**
 * 达标提交；传输层有限重试耗尽后，等下一轮重新收听
 * @param track - 当前轮次元数据
 * @param playedMs - 累计实际播放时长
 */
const submit = (track: NeteaseScrobbleTrack, playedMs: number): void => {
  const requestCycle = cycleId;
  const requestAccount = account;
  const requestMode = mode();
  const cookies = getNeteaseCookies();
  /** 校验异步阶段仍属于原账号与轮次 */
  const isCurrent = (): boolean =>
    requestCycle === cycleId &&
    requestAccount === accountOf(getNeteaseCookies()) &&
    enabled() &&
    requestMode === mode();
  if (!isCurrent()) return;
  publish("submitting", "listening");
  const api = requestMode === "ncbl" ? "scrobble_v1" : "scrobble";
  void callNetease(api, {
    id: track.id,
    sourceid: track.sourceId,
    source: track.sourceType,
    sourceType: track.sourceType,
    resourceType: track.resourceType,
    time: Math.max(1, Math.min(track.durationSec, Math.round(playedMs / 1000))),
    total: track.durationSec,
    name: track.title,
    artist: track.artist,
    bitrate: track.bitrate,
    level: track.level,
    fee: track.fee,
    cookie: cookies,
    isCurrent,
  })
    .then((res) => {
      if (!isCurrent()) return;
      if (isNeteaseScrobbleAccepted(res)) {
        publish("accepted", "accepted");
        neteaseLog.info(`听歌打卡(${api}): 接口已接受`);
      } else {
        publish("failed", "rejected");
        neteaseLog.warn(`听歌打卡(${api}): 接口未接受`);
      }
    })
    .catch(() => {
      if (!isCurrent()) return;
      publish("failed", "transport");
      neteaseLog.warn(`听歌打卡(${api}): 请求失败`);
    });
};

const progress = createPlayProgress<NeteaseScrobbleTrack>({
  onThreshold: submit,
  shouldFire: () => enabled() && Boolean(account) && Boolean(current),
  thresholdMs: neteaseScrobbleThresholdMs,
});

/**
 * 加载新播放轮次
 * @param track - 权威曲目
 * @param context - 来源上下文
 * @param durationMs - 引擎时长
 * @param autoPlay - 是否自动播放
 */
export const onTrackLoaded = (
  track: Track | null,
  context: PlaybackContext | undefined,
  durationMs: number,
  autoPlay: boolean,
): void => {
  cycleId++;
  progress.reset();
  current = toNeteaseScrobbleTrack(track, context, durationMs);
  account = accountOf(getNeteaseCookies());
  active = enabled();
  activeMode = mode();
  playing = autoPlay;
  ended = false;
  lastPositionMs = 0;
  progress.load(current?.durationSec ?? 0, active && account ? current : null, playing);
  if (syncEligibility()) publish("waiting", "listening");
};

/**
 * 同曲自然结束后重新播放时建立新轮次
 * @param value - 是否正在播放
 */
export const onState = (value: boolean): void => {
  playing = value;
  syncEligibility();
  if (ended && value && current) {
    cycleId++;
    ended = false;
    lastPositionMs = 0;
    progress.reset();
    progress.load(current.durationSec, active && account ? current : null, true);
    if (syncEligibility()) publish("waiting", "listening");
  }
  progress.setPlaying(value);
};

/**
 * 推进时钟；seek 与倍速不改变实际时间阈值
 * @param positionMs - 源位置毫秒
 */
export const onPosition = (positionMs: number): void => {
  syncEligibility();
  if (
    !ended &&
    current &&
    progress.hasFired() &&
    positionMs < progress.thresholdMs() &&
    positionMs + 1000 < lastPositionMs
  ) {
    cycleId++;
    progress.rearm();
    if (syncEligibility()) publish("waiting", "listening");
  }
  lastPositionMs = positionMs;
  if (!ended) progress.tick();
};

/** 自然结束后结算，保留同曲重播元数据 */
export const onEnded = (): void => {
  syncEligibility();
  progress.setPlaying(false);
  playing = false;
  ended = true;
  if (status.state === "waiting") publish("waiting", "ended");
};

/** 查询状态及当前时长快照，不触发提交 */
export const getStatus = (): NeteaseScrobbleStatus => {
  syncEligibility();
  return snapshot();
};
