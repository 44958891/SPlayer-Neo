import fs from "node:fs/promises";
import path from "node:path";
import { getDb } from "@main/database";

/** 返回曲库已登记的实体音频路径，禁止前端指定任意文件
 * @param input - 前端传入路径
 * @returns 数据库中的规范路径
 */
export const requireLibraryAudioPath = async (input: unknown): Promise<string> => {
  if (typeof input !== "string" || !path.isAbsolute(input)) throw new Error("无效曲目路径");
  const collation = process.platform === "win32" ? "COLLATE NOCASE" : "COLLATE BINARY";
  const row = getDb()
    .prepare(
      `SELECT path FROM tracks WHERE path = ? ${collation}
    UNION SELECT cue_audio_path AS path FROM tracks WHERE cue_audio_path = ? ${collation} LIMIT 1`,
    )
    .get(input, input) as { path: string } | undefined;
  if (!row) throw new Error("路径未登记在本地曲库");
  try {
    const actual = await fs.realpath(row.path);
    if (!path.isAbsolute(actual)) throw new Error("无效曲目路径");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return row.path;
};

const coverSelections = new Map<number, Set<string>>();

/** 登记由当前窗口文件对话框选择的封面，限制缓存规模
 * @param senderId - 渲染窗口标识
 * @param filePath - 已选封面路径
 */
export const authorizeCoverSelection = (senderId: number, filePath: string): void => {
  const paths = coverSelections.get(senderId) ?? new Set<string>();
  paths.delete(filePath);
  paths.add(filePath);
  if (paths.size > 16) paths.delete(paths.values().next().value!);
  coverSelections.delete(senderId);
  coverSelections.set(senderId, paths);
  if (coverSelections.size > 16) coverSelections.delete(coverSelections.keys().next().value!);
};

/** 校验本次窗口选中的本地封面并读取，拒绝任意路径或超限文件
 * @param senderId - 渲染窗口标识
 * @param filePath - 封面路径
 * @returns 图片字节
 */
export const readAuthorizedCover = async (senderId: number, filePath: string): Promise<Buffer> => {
  if (!coverSelections.get(senderId)?.has(filePath)) throw new Error("封面未通过文件选择器授权");
  if (!/\.(?:jpe?g|png)$/i.test(filePath)) throw new Error("不支持的封面类型");
  const handle = await fs.open(filePath, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 5 * 1024 * 1024) throw new Error("封面文件超限或无效");
    const bytes = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const data = bytes.subarray(0, bytesRead);
    const jpeg = data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
    const png =
      data.length >= 8 &&
      data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    if (!jpeg && !png) throw new Error("封面内容不是支持的图片");
    return data;
  } finally {
    await handle.close();
  }
};
