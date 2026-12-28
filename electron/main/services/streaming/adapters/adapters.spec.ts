import { beforeEach, describe, expect, it, vi } from "vitest";
import { subsonicAdapter } from "./subsonic";
import { jellyfinAdapter } from "./jellyfin";
import type { StreamingRuntimeConfig } from "@shared/types/streaming";
import type { Track } from "@shared/types/player";
import { StreamingRequestError } from "../errors";

const config: StreamingRuntimeConfig = {
  id: "server",
  name: "测试服务器",
  type: "jellyfin",
  url: "https://server/prefix",
  username: "user",
  password: "password",
  hasPassword: true,
  userId: "user-id",
  accessToken: "token",
};
const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockReset();
});

/**
 * 生成协议测试响应
 * @param body - JSON 响应内容
 * @returns HTTP 成功响应
 */
const response = (body: unknown): Response => new Response(JSON.stringify(body), { status: 200 });

describe("流媒体协议契约", () => {
  it("旧 Subsonic 目录遍历保留无专辑歌曲并去除重复目录", async () => {
    fetchMock.mockImplementation(async (source: string) => {
      const url = new URL(source);
      let body: object = {};
      if (url.pathname.endsWith("getMusicFolders"))
        body = { musicFolders: { musicFolder: [{ id: 1 }] } };
      if (url.pathname.endsWith("getIndexes"))
        body = {
          indexes: {
            index: [{ artist: [{ id: "dir" }] }],
            child: [
              { id: "root-song", title: "散曲" },
              { id: "dir", isDir: true },
            ],
          },
        };
      if (url.pathname.endsWith("getMusicDirectory"))
        body = {
          directory: {
            child: [
              { id: "dir", isDir: true },
              { id: "root-song", title: "散曲" },
              { id: "nested-song", title: "目录歌曲" },
            ],
          },
        };
      return response({ "subsonic-response": { status: "ok", ...body } });
    });
    const songs: Track[] = [];
    for await (const page of subsonicAdapter.scanSongs!({ ...config, type: "subsonic" }))
      songs.push(...page);
    expect(songs.map((song) => song.originalId)).toEqual(["root-song", "nested-song"]);
    expect(
      fetchMock.mock.calls.filter(([url]) => String(url).includes("getMusicDirectory")),
    ).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("search3"))).toBe(false);
  });

  it("Jellyfin 使用现代鉴权，Emby 保留其协议参数", async () => {
    const jelly = new URL(await jellyfinAdapter.getStreamUrl(config, "song", "play"));
    const emby = new URL(
      await jellyfinAdapter.getStreamUrl({ ...config, type: "emby" }, "song", "play"),
    );
    expect(jelly.searchParams.get("ApiKey")).toBe("token");
    expect(jelly.searchParams.has("api_key")).toBe(false);
    expect(emby.searchParams.get("api_key")).toBe("token");
    expect(emby.pathname).toBe("/prefix/Audio/song/stream");
    expect(jelly.searchParams.get("PlaySessionId")).toBe("play");
  });

  it("Jellyfin 映射收藏、专辑封面和空 ArtistItems 的文本歌手", async () => {
    fetchMock.mockResolvedValue(
      response({
        Items: [
          {
            Id: "song",
            Name: "歌曲",
            Artists: ["组合 A / B"],
            ArtistItems: [],
            AlbumId: "album",
            Album: "专辑",
            AlbumPrimaryImageTag: "tag",
            UserData: { IsFavorite: true },
          },
        ],
      }),
    );
    const [track] = await jellyfinAdapter.listSongs(config);
    expect(track.favorite).toBe(true);
    expect(track.artists).toEqual([{ name: "组合 A / B" }]);
    expect(track.cover).toContain("coverId=album");
    expect(track.cover).toContain("tag=tag");
    expect(track.album?.serverId).toBe("server");
    expect(String(fetchMock.mock.calls[0][0])).toContain("/Items?UserId=user-id");
  });

  it("Jellyfin 映射碟号、音轨号、年份与流派", async () => {
    fetchMock.mockResolvedValue(
      response({
        Items: [
          {
            Id: "song",
            Name: "歌曲",
            AlbumId: "album",
            Album: "专辑",
            AlbumArtist: "专辑歌手",
            IndexNumber: 3,
            ParentIndexNumber: 2,
            ProductionYear: 2023,
            Genres: ["Pop", " Rock "],
          },
          {
            Id: "song2",
            Name: "脏数据",
            IndexNumber: 0,
            ParentIndexNumber: -1,
            ProductionYear: 0,
            Genres: [],
          },
        ],
      }),
    );
    const tracks = await jellyfinAdapter.listSongs(config);
    expect(tracks[0].disc).toBe(2);
    expect(tracks[0].track).toBe(3);
    expect(tracks[0].year).toBe(2023);
    expect(tracks[0].genre).toBe("Pop / Rock");
    expect(tracks[0].album?.artist).toBe("专辑歌手");
    expect(tracks[0].album?.year).toBe(2023);
    // 非正数与空列表不得编造字段
    expect(tracks[1].disc).toBeUndefined();
    expect(tracks[1].track).toBeUndefined();
    expect(tracks[1].year).toBeUndefined();
    expect(tracks[1].genre).toBeUndefined();
  });

  it("Subsonic 映射碟号、音轨号、年份与流派（含 OpenSubsonic genres 回退）", async () => {
    fetchMock.mockResolvedValue(
      response({
        "subsonic-response": {
          status: "ok",
          album: {
            id: "album",
            song: [
              {
                id: "s1",
                title: "歌曲",
                album: "专辑",
                albumId: "album",
                albumArtist: "专辑歌手",
                track: 4,
                discNumber: 1,
                year: 1998,
                genre: " Jazz ",
              },
              {
                id: "s2",
                title: "扩展流派",
                genres: [{ name: "Ambient" }, { name: "  " }],
                track: 0,
                discNumber: 0,
                year: 0,
              },
            ],
          },
        },
      }),
    );
    const tracks = await subsonicAdapter.getAlbumSongs({ ...config, type: "subsonic" }, "album");
    expect(tracks[0].disc).toBe(1);
    expect(tracks[0].track).toBe(4);
    expect(tracks[0].year).toBe(1998);
    expect(tracks[0].genre).toBe("Jazz");
    expect(tracks[0].album?.artist).toBe("专辑歌手");
    expect(tracks[0].album?.year).toBe(1998);
    expect(tracks[1].disc).toBeUndefined();
    expect(tracks[1].track).toBeUndefined();
    expect(tracks[1].year).toBeUndefined();
    expect(tracks[1].genre).toBe("Ambient");
  });

  it("收藏更新使用服务器返回的状态，不乐观假定成功", async () => {
    fetchMock.mockResolvedValue(response({ IsFavorite: false }));
    expect(await jellyfinAdapter.setFavorite(config, "song", true)).toBe(false);
    expect(fetchMock.mock.calls[0][0]).toContain("/UserFavoriteItems/song?");
    expect(fetchMock.mock.calls[0][1].method).toBe("POST");
  });

  it("Subsonic 保留非同步文本并应用结构化歌词偏移", async () => {
    fetchMock.mockResolvedValueOnce(
      response({
        "subsonic-response": {
          status: "ok",
          lyricsList: {
            structuredLyrics: [
              { synced: false, line: [{ value: "文本" }] },
              { synced: true, offset: 500, line: [{ start: 1000, value: "歌词" }] },
            ],
          },
        },
      }),
    );
    expect(await subsonicAdapter.getLyrics({ ...config, type: "navidrome" }, "song")).toBe(
      "[00:00.500]歌词",
    );
    fetchMock.mockResolvedValueOnce(
      response({
        "subsonic-response": {
          status: "ok",
          lyricsList: { structuredLyrics: [{ synced: false, line: [{ value: "纯文本" }] }] },
        },
      }),
    );
    expect(await subsonicAdapter.getLyrics(config, "song")).toBe("纯文本");
  });

  it("歌词鉴权失败不能降级成无歌词", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(jellyfinAdapter.getLyrics(config, "song")).rejects.toBeInstanceOf(
      StreamingRequestError,
    );
    fetchMock.mockResolvedValueOnce(
      response({
        "subsonic-response": { status: "failed", error: { code: 40, message: "wrong password" } },
      }),
    );
    await expect(
      subsonicAdapter.getLyrics(config, "song", { title: "歌曲" }),
    ).rejects.toMatchObject({ code: 40 });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("Emby 从字幕媒体流读取 LRC，时间单位转换为毫秒", async () => {
    fetchMock.mockResolvedValueOnce(
      response({
        Id: "song",
        MediaSources: [{ Id: "source" }],
        MediaStreams: [{ Type: "Subtitle", Codec: "lrc", Index: 2 }],
      }),
    );
    fetchMock.mockResolvedValueOnce(
      response({ TrackEvents: [{ StartPositionTicks: 12340000, Text: "歌词" }] }),
    );
    expect(await jellyfinAdapter.getLyrics({ ...config, type: "emby" }, "song")).toBe(
      "[00:01.234]歌词",
    );
    expect(fetchMock.mock.calls[1][0]).toContain("Items/song/source/Subtitles/2/Stream.js");
  });

  it("服务器播放上报使用对应媒体源和 ticks", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    await jellyfinAdapter.reportPlayback(config, {
      event: "progress",
      reason: "Pause",
      trackId: "song",
      sessionId: "play",
      mediaSourceId: "source",
      positionMs: 1234,
      paused: true,
      startedAt: 1,
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toMatchObject({
      PositionTicks: 12340000,
      MediaSourceId: "source",
      PlaySessionId: "play",
      IsPaused: true,
      EventName: "Pause",
    });
  });

  it("Subsonic 正式打卡与正在播放使用不同 submission", async () => {
    fetchMock.mockImplementation(async () => response({ "subsonic-response": { status: "ok" } }));
    const report = {
      trackId: "song",
      sessionId: "play",
      positionMs: 10000,
      paused: false,
      startedAt: 123456,
    };
    await subsonicAdapter.reportPlayback(config, { ...report, event: "start" });
    await subsonicAdapter.reportPlayback(config, { ...report, event: "scrobble" });
    expect(new URL(fetchMock.mock.calls[0][0]).searchParams.get("submission")).toBe("false");
    expect(new URL(fetchMock.mock.calls[1][0]).searchParams.get("submission")).toBe("true");
    expect(new URL(fetchMock.mock.calls[1][0]).searchParams.get("time")).toBe("123456");
  });
});
