/**
 * 插件动作路由
 *
 * 把渲染端 / 主进程内部的 action 请求转发给共享 host 里的对应插件，并处理超时、取消。
 * 新增动作时，在 `shared/types/plugin.ts` 的 `PluginAction` / `ActionIO` 里登记，
 * 然后在这里补一个公共入口函数即可（callOn 是泛型）。
 */

import type {
  MenuClickReq,
  MenuClickRes,
  MusicLyricReq,
  MusicLyricRes,
  MusicCommentReq,
  MusicCommentRes,
  MusicPicReq,
  MusicPicRes,
  MusicSearchReq,
  MusicSearchRes,
  MusicUrlReq,
  MusicUrlRes,
  PluginAction,
  PluginInvokeMenuArgs,
  PluginResolveUrlArgs,
} from "@shared/types/plugin";
import {
  ACTION_TIMEOUTS,
  PluginErrorCodes,
  REQUEST_MAX_TIMEOUT,
} from "@shared/defaults/plugin-api";
import { findPlatformQuality } from "@shared/utils/platformQuality";
import { platformFromSourceKey } from "@shared/utils/qualityProvenance";
import { pluginRegistry, type PluginRuntime } from "./registry";
import { pluginHost } from "./host-process";
import { pluginLog } from "@main/utils/logger";
import { pluginUsageDay, recordPluginUsage } from "@main/database/pluginUsage";

let reqSeq = 0;
const nextRequestId = (): string => `r${Date.now().toString(36)}-${++reqSeq}`;

/** 在某个插件上调用一个动作，返回结果 */
const callOn = <T>(
  rt: PluginRuntime,
  action: PluginAction,
  params: unknown,
  timeoutMs: number,
): Promise<T> => {
  const id = rt.manifest.id;
  if (!pluginHost.isReady(id)) {
    return Promise.reject(
      Object.assign(new Error(`plugin ${id} not ready`), {
        code: PluginErrorCodes.NOT_READY,
      }),
    );
  }
  const requestId = nextRequestId();
  const day = pluginUsageDay();
  let counted = false;
  const result = new Promise<T>((resolve, reject) => {
    /** 统一释放在途请求，阻止迟到结果重新结算 */
    const cleanup = (): void => {
      clearTimeout(timer);
      rt.pending.delete(requestId);
    };
    const timer = setTimeout(() => {
      cleanup();
      pluginHost.sendCancel(id, requestId);
      reject(
        Object.assign(new Error(`plugin ${id} request timeout`), {
          code: PluginErrorCodes.REQUEST_TIMEOUT,
        }),
      );
    }, timeoutMs);
    rt.pending.set(requestId, {
      resolve: (value) => {
        cleanup();
        resolve(value as T);
      },
      reject: (error) => {
        cleanup();
        reject(error);
      },
      timer,
    });
    try {
      if (!pluginHost.sendCall(id, requestId, action, params)) {
        cleanup();
        reject(
          Object.assign(new Error(`plugin ${id} call not dispatched`), {
            code: PluginErrorCodes.NOT_READY,
          }),
        );
        return;
      }
    } catch (error) {
      cleanup();
      reject(error);
      return;
    }
    if (action === "musicUrl") counted = recordPluginUsage(id, day, "calls");
  });
  return result.then(
    (value) => {
      if (counted) {
        const url = (value as MusicUrlRes | undefined)?.url;
        const outcome = typeof url === "string" && url.trim() ? "success" : "failure";
        if (!recordPluginUsage(id, day, outcome)) {
          pluginLog.warn(
            "[plugin-usage] outcome not persisted; count remains unknown",
            id,
            day,
            outcome,
          );
        }
      }
      return value;
    },
    (error) => {
      if (counted && !recordPluginUsage(id, day, "failure")) {
        pluginLog.warn(
          "[plugin-usage] outcome not persisted; count remains unknown",
          id,
          day,
          "failure",
        );
      }
      throw error;
    },
  );
};

export const resolveUrl = async (args: PluginResolveUrlArgs): Promise<MusicUrlRes> => {
  const rt = pluginRegistry.getRuntime(args.pluginId);
  if (!rt) {
    throw Object.assign(new Error(`plugin ${args.pluginId} not found`), {
      code: PluginErrorCodes.NOT_FOUND,
    });
  }
  if (rt.status.state !== "ready") {
    throw Object.assign(new Error(`plugin ${args.pluginId} not ready`), {
      code: PluginErrorCodes.NOT_READY,
    });
  }
  // 不卡 inited 声明，调到 sandbox 让脚本自己判 source；handler 没注册时 sandbox 端回 ACTION_UNREGISTERED
  // qualitySelection 只转发目录里能对上当前来源平台的具体选择，防止跨平台标识误导脚本
  const sourcePlatform = platformFromSourceKey(args.source);
  const selection = args.qualitySelection
    ? findPlatformQuality(args.qualitySelection, sourcePlatform)
    : undefined;
  const params: MusicUrlReq = {
    source: args.source ?? "",
    quality: args.quality ?? "hq",
    ...(selection ? { qualitySelection: selection.id } : {}),
    musicInfo: args.musicInfo,
  };
  // 调用方可传更长超时（超时软失败后的重试）；上限 REQUEST_MAX_TIMEOUT 兜底
  const timeoutMs = Math.min(
    Math.max(args.timeoutMs ?? ACTION_TIMEOUTS.musicUrl, 1_000),
    REQUEST_MAX_TIMEOUT,
  );
  try {
    return await callOn<MusicUrlRes>(rt, "musicUrl", params, timeoutMs);
  } catch (err) {
    pluginLog.warn("resolveUrl rejected", args.pluginId, (err as Error)?.message);
    throw err;
  }
};

/**
 * 触发某插件的自定义菜单项
 * @param args 菜单项参数
 */
export const invokeMenu = async (args: PluginInvokeMenuArgs): Promise<MenuClickRes> => {
  const rt = pluginRegistry.getRuntime(args.pluginId);
  if (!rt) {
    throw Object.assign(new Error(`plugin ${args.pluginId} not found`), {
      code: PluginErrorCodes.NOT_FOUND,
    });
  }
  if (rt.status.state !== "ready") {
    throw Object.assign(new Error(`plugin ${args.pluginId} not ready`), {
      code: PluginErrorCodes.NOT_READY,
    });
  }
  const params: MenuClickReq = { menuId: args.menuId, track: args.track };
  return await callOn<MenuClickRes>(rt, "menuClick", params, ACTION_TIMEOUTS.menuClick);
};

/** 在某插件上搜某源候选（host 元数据匹配用） */
export const callMusicSearch = (rt: PluginRuntime, req: MusicSearchReq): Promise<MusicSearchRes> =>
  callOn<MusicSearchRes>(rt, "musicSearch", req, ACTION_TIMEOUTS.musicSearch);

/** 在某插件上取某条已匹配候选的歌词 */
export const callMusicLyric = (rt: PluginRuntime, req: MusicLyricReq): Promise<MusicLyricRes> =>
  callOn<MusicLyricRes>(rt, "musicLyric", req, ACTION_TIMEOUTS.musicLyric);

/** 在某插件上取某条已匹配候选的封面 */
export const callMusicPic = (rt: PluginRuntime, req: MusicPicReq): Promise<MusicPicRes> =>
  callOn<MusicPicRes>(rt, "musicPic", req, ACTION_TIMEOUTS.musicPic);

/** 在某插件上取某条已匹配候选的评论 */
export const callMusicComment = (
  rt: PluginRuntime,
  req: MusicCommentReq,
): Promise<MusicCommentRes> =>
  callOn<MusicCommentRes>(rt, "musicComment", req, ACTION_TIMEOUTS.musicComment);
