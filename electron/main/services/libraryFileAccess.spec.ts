// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ db: null as DatabaseSync | null }));
vi.mock("@main/database", () => ({ getDb: () => state.db }));
import {
  authorizeCoverSelection,
  readAuthorizedCover,
  requireLibraryAudioPath,
} from "./libraryFileAccess";
let dir = "";
beforeEach(async () => {
  state.db = new DatabaseSync(":memory:");
  state.db.exec("CREATE TABLE tracks (path TEXT, cue_audio_path TEXT)");
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "splayer-file-access-"));
});
afterEach(async () => {
  state.db?.close();
  await fs.rm(dir, { recursive: true, force: true });
});
describe("曲库文件权限边界", () => {
  it("拒绝存在但未登记的路径，登记文件和 CUE 音频允许", async () => {
    const file = path.join(dir, "test.flac");
    await fs.writeFile(file, "local fixture");
    await expect(requireLibraryAudioPath(file)).rejects.toThrow("未登记");
    state.db!.prepare("INSERT INTO tracks VALUES (?,?)").run("cue://fixture", file);
    expect(await requireLibraryAudioPath(file)).toBe(file);
    await expect(requireLibraryAudioPath("../outside.flac")).rejects.toThrow("无效");
  });
  it("封面必须由相同窗口授权且为有界图片文件", async () => {
    const file = path.join(dir, "cover.jpg");
    await fs.writeFile(file, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    await expect(readAuthorizedCover(900, file)).rejects.toThrow("授权");
    authorizeCoverSelection(900, file);
    expect((await readAuthorizedCover(900, file)).length).toBe(4);
    await expect(readAuthorizedCover(901, file)).rejects.toThrow("授权");
    await fs.truncate(file, 5 * 1024 * 1024 + 1);
    await expect(readAuthorizedCover(900, file)).rejects.toThrow("超限");
  });
});
