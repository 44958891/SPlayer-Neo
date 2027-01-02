import type { TimelineParam } from "@splayer/media-ctrl";

/** 合并常规时间轴更新，状态切换与主动操作可强制立即同步
 * @param send - 实际时间轴写入
 * @param now - 单调时钟
 * @returns 时间轴节流器
 */
export const createMediaTimeline = (
  send: (value: TimelineParam) => void,
  now = () => performance.now(),
) => {
  let latest: TimelineParam | null = null;
  let lastSentAt = -Infinity;
  let lastSent: TimelineParam | null = null;
  return {
    /** 写入最新位置，常规位置推送最多每秒一次
     * @param value - 最新显示时间轴，单位毫秒
     * @param force - 是否立即同步
     */
    update(value: TimelineParam, force = false): void {
      latest = { ...value };
      if (force || !lastSent || value.totalMs !== lastSent.totalMs || now() - lastSentAt >= 1000) {
        send(latest);
        lastSent = latest;
        lastSentAt = now();
      }
    },
    /** 将已知最新位置立即同步，供暂停和倍速变化调用 */
    flush(): void {
      if (latest) this.update(latest, true);
    },
    /** 换曲后清除旧时间轴，避免状态事件补发上一曲位置 */
    reset(): void {
      latest = null;
      lastSent = null;
      lastSentAt = -Infinity;
    },
  };
};
