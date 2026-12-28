/**
 * 云盘歌曲信息匹配纠正
 *
 * 仅对当前登录用户自己的云盘曲目生效：uid 先经主进程按登录态实测校验，
 * 不接受渲染端传入的任意 uid；走常规登录态加密
 *
 * params:
 * - uid  用户 id（必须与当前登录用户一致）
 * - sid  原云盘歌曲 id
 * - asid 目标匹配的歌曲 id（0 表示取消匹配）
 * 响应：`{ code, message? }`
 */

import { createOption } from "../core/option";
import type { NeteaseModule, RequestResponse } from "../core/types";

/**
 * 参数不合法时的统一 400 回包
 * @param message - 错误描述
 * @returns 结构化错误响应
 */
const badRequest = (message: string): RequestResponse => ({
  status: 400,
  body: { code: 400, message },
  cookie: [],
});

const cloudMatch: NeteaseModule = async (query, request) => {
  const uid = Number(query.uid);
  const sid = Number(query.sid);
  const asid = Number(query.asid);
  if (
    !Number.isInteger(uid) ||
    uid <= 0 ||
    !Number.isInteger(sid) ||
    sid <= 0 ||
    !Number.isInteger(asid) ||
    asid < 0
  ) {
    return badRequest("无效的云盘纠错参数");
  }
  // uid 必须是当前登录用户：按注入的登录态实时查账号信息比对，拒绝任意 uid
  const account = await request("/api/w/nuser/account/get", {}, createOption(query, "weapi"));
  const body = account.body as { profile?: { userId?: unknown } } | undefined;
  const currentUid = Number(body?.profile?.userId);
  if (!Number.isInteger(currentUid) || currentUid <= 0 || currentUid !== uid) {
    return {
      status: 403,
      body: { code: 403, message: "uid 与当前登录用户不一致" },
      cookie: [],
    };
  }
  const data = { uid, sid, asid };
  return request("/api/cloud/user/song/match", data, createOption(query, "weapi"));
};

export default cloudMatch;
