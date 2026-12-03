import { EventEmitter } from "node:events";
import type { PluginUsageCounts, PluginUsageSnapshot } from "@shared/types/plugin";
import { pluginLog } from "@main/utils/logger";
import { getDb } from "./index";

const changes = new EventEmitter();
let notifyTimer: ReturnType<typeof setTimeout> | null = null;

/** 将时间转换为本地调用日期
 * @param date - 调用时间
 * @returns 本地年月日
 */
export const pluginUsageDay = (date = new Date()): string =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** 订阅合并后的聚合计数变化
 * @param callback - 失效回调
 * @returns 取消订阅函数
 */
export const onPluginUsageChanged = (callback: () => void): (() => void) => {
  changes.on("changed", callback);
  return () => changes.off("changed", callback);
};

/** 合并连续写入产生的通知，避免每个请求推送 IPC */
const notifyChanged = (): void => {
  if (notifyTimer || changes.listenerCount("changed") === 0) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    changes.emit("changed");
  }, 100);
  notifyTimer.unref();
};

/** 计算最近 90 个本地自然日的起点
 * @returns 最早保留日期
 */
const retentionDay = (): string => {
  const date = new Date();
  date.setDate(date.getDate() - 89);
  return pluginUsageDay(date);
};

/** 原子增加永久累计和调用日汇总，清理过期日明细
 * @param pluginId - 插件标识
 * @param day - 实际投递的本地日期
 * @param field - 本次增加的计数字段
 * @returns 是否成功持久化，失败不传播到播放链路
 */
export const recordPluginUsage = (
  pluginId: string,
  day: string,
  field: keyof PluginUsageCounts,
): boolean => {
  try {
    const db = getDb();
    const cutoff = retentionDay();
    const counts = { calls: 0, success: 0, failure: 0, [field]: 1 };
    db.transaction(() => {
      db.prepare(
        `
        INSERT INTO plugin_usage_total (plugin_id, calls, success, failure) VALUES (?, ?, ?, ?)
        ON CONFLICT(plugin_id) DO UPDATE SET
          calls = calls + excluded.calls, success = success + excluded.success,
          failure = failure + excluded.failure
      `,
      ).run(pluginId, counts.calls, counts.success, counts.failure);
      if (day >= cutoff) {
        db.prepare(
          `
          INSERT INTO plugin_usage_daily (plugin_id, day, calls, success, failure)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(plugin_id, day) DO UPDATE SET
            calls = calls + excluded.calls, success = success + excluded.success,
            failure = failure + excluded.failure
        `,
        ).run(pluginId, day, counts.calls, counts.success, counts.failure);
      }
      db.prepare("DELETE FROM plugin_usage_daily WHERE day < ?").run(cutoff);
    })();
    notifyChanged();
    return true;
  } catch (error) {
    pluginLog.warn("[plugin-usage] write failed", error);
    return false;
  }
};

/** 一次查询读取批量统计，不附带歌曲、URL 或凭证
 * @param pluginIds - 需要展示的插件标识
 * @returns 当前本地日期及聚合统计，失败时为 null
 */
export const pluginUsageSnapshot = (pluginIds: string[]): PluginUsageSnapshot | null => {
  try {
    const db = getDb();
    const day = pluginUsageDay();
    db.prepare("DELETE FROM plugin_usage_daily WHERE day < ?").run(retentionDay());
    const rows = db
      .prepare(
        `
      SELECT ids.value AS id,
        COALESCE(d.calls, 0) AS todayCalls, COALESCE(d.success, 0) AS todaySuccess,
        COALESCE(d.failure, 0) AS todayFailure,
        COALESCE(t.calls, 0) AS totalCalls, COALESCE(t.success, 0) AS totalSuccess,
        COALESCE(t.failure, 0) AS totalFailure
      FROM json_each(?) AS ids
      LEFT JOIN plugin_usage_total AS t ON t.plugin_id = ids.value
      LEFT JOIN plugin_usage_daily AS d ON d.plugin_id = ids.value AND d.day = ?
    `,
      )
      .all(JSON.stringify([...new Set(pluginIds)]), day) as {
      id: string;
      todayCalls: number;
      todaySuccess: number;
      todayFailure: number;
      totalCalls: number;
      totalSuccess: number;
      totalFailure: number;
    }[];
    return {
      day,
      entries: Object.fromEntries(
        rows.map((row) => [
          row.id,
          {
            today: { calls: row.todayCalls, success: row.todaySuccess, failure: row.todayFailure },
            total: { calls: row.totalCalls, success: row.totalSuccess, failure: row.totalFailure },
          },
        ]),
      ),
    };
  } catch (error) {
    pluginLog.warn("[plugin-usage] snapshot failed", error);
    return null;
  }
};
