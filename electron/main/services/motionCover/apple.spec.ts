// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const { recordMap, callNeteaseMock, cookiesMock, storeGetMock, dirHolder, fetchMock } = vi.hoisted(
  () => ({
    recordMap: new Map<string, string | null>(),
    callNeteaseMock: vi.fn(),
    cookiesMock: vi.fn(),
    storeGetMock: vi.fn(),
    dirHolder: { dir: "" },
    fetchMock: vi.fn(),
  }),
);

vi.mock("@main/apis/netease", () => ({
  callNetease: callNeteaseMock,
  getNeteaseCookies: cookiesMock,
}));

vi.mock("@main/database/motionCoverCache", () => ({
  getMotionCoverRecord: vi.fn((key: string) =>
    recordMap.has(key) ? (recordMap.get(key) as string | null) : undefined,
  ),
  setMotionCoverRecord: vi.fn((key: string, value: string | null) => {
    recordMap.set(key, value);
  }),
  clearMotionCoverCache: vi.fn(() => recordMap.clear()),
}));

vi.mock("@main/store", () => ({
  store: { get: storeGetMock },
}));

vi.mock("@main/utils/config", () => ({
  getMotionCoverCacheDir: () => dirHolder.dir,
}));

vi.mock("@main/utils/logger", () => ({
  motionCoverLog: { info: vi.fn(), warn: vi.fn() },
}));

vi.mock("@main/utils/protocol", () => ({
  toCacheUrl: (filePath: string) => `cache://motion-covers/${path.basename(filePath)}`,
}));

import {
  extractAppleAlbumEntry,
  identityMatch,
  matchAppleCandidate,
  normalizeIdentity,
  parseAppleSearchResults,
} from "./apple";
import { parseHlsMaster, parseHlsMedia } from "./hls";
import { resolveMotionCover } from "./index";
import { clipFileName } from "./cacheStore";
import type { Track } from "@shared/types/player";

const box = (type: string, body: Uint8Array): Uint8Array => {
  const buf = new Uint8Array(8 + body.length);
  new DataView(buf.buffer).setUint32(0, buf.length);
  for (let i = 0; i < 4; i++) buf[4 + i] = type.charCodeAt(i);
  buf.set(body, 8);
  return buf;
};
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
};
const ascii = (text: string): Uint8Array => Uint8Array.from(text, (ch) => ch.charCodeAt(0));
const u32 = (value: number): Uint8Array => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
};
const hdlrBox = (handler: string): Uint8Array =>
  box("hdlr", concat(u32(0), u32(0), ascii(handler)));
/** 合成无声 fMP4 初始化段：moov 内单 vide 轨 */
const silentVideo = (): Uint8Array =>
  concat(
    box("ftyp", concat(ascii("isom"), u32(0))),
    box("moov", box("trak", box("mdia", hdlrBox("vide")))),
    box("mdat", new Uint8Array(64)),
  );

/** 按实测页面结构合成的专辑条目（字段路径与真实 serialized-server-data 一致） */
const albumEntryJson = (videoUrl: string): unknown => ({
  data: [
    {
      data: {
        sections: [
          {
            items: [
              {
                id: "album-detail-header - 1739659134",
                title: "HIT ME HARD AND SOFT",
                subtitleLinks: [{ title: "Billie Eilish" }],
                videoArtwork: {
                  dictionary: {
                    motionDetailSquare: {
                      previewFrame: {
                        url: "https://is1-ssl.mzstatic.com/image/thumb/x.png",
                        width: 3840,
                        height: 3840,
                      },
                      video: videoUrl,
                    },
                  },
                },
              },
            ],
          },
        ],
      },
    },
  ],
});

const albumPageHtml = (videoUrl: string): string =>
  `<!doctype html><html><body><script type="application/json" id="serialized-server-data">${JSON.stringify(
    albumEntryJson(videoUrl),
  )}</script></body></html>`;

const shellHtml = "<html><body><title>Apple Music - 网页播放器</title></body></html>";

const track: Track = {
  id: "9001",
  source: "netease",
  title: "Lunch",
  artists: [{ id: "1", name: "Billie Eilish" }],
  album: { id: "401", name: "HIT ME HARD AND SOFT" },
} as unknown as Track;

const searchJson = JSON.stringify({
  results: [
    {
      wrapperType: "collection",
      collectionType: "Album",
      collectionId: 1739659134,
      collectionName: "HIT ME HARD AND SOFT",
      artistName: "Billie Eilish",
      collectionViewUrl: "https://music.apple.com/us/album/hit-me-hard-and-soft/1739659131?uo=4",
    },
  ],
});

const masterUrl =
  "https://mvod.itunes.apple.com/itunes-assets/HLSMusic112/v4/aa/bb/P528432001_default.m3u8";
const masterText = [
  "#EXTM3U",
  "#EXT-X-VERSION:6",
  '#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="hvc1.1.6.L120.90",RESOLUTION=1024x1024',
  "1000k/0x0video.m3u8",
  "",
].join("\n");
const variantUrl =
  "https://mvod.itunes.apple.com/itunes-assets/HLSMusic112/v4/aa/bb/1000k/0x0video.m3u8";
const mediaText = [
  "#EXTM3U",
  "#EXT-X-VERSION:6",
  "#EXT-X-TARGETDURATION:8",
  '#EXT-X-MAP:URI="init.mp4"',
  "#EXTINF:7.5,",
  "seg1.m4s",
  "#EXTINF:7.5,",
  "seg2.m4s",
  "#EXT-X-ENDLIST",
  "",
].join("\n");
const initUrl = "https://mvod.itunes.apple.com/itunes-assets/HLSMusic112/v4/aa/bb/1000k/init.mp4";
const segUrl = (n: number): string =>
  `https://mvod.itunes.apple.com/itunes-assets/HLSMusic112/v4/aa/bb/1000k/seg${n}.m4s`;

const textResponse = (text: string): Response =>
  new Response(text, { status: 200, headers: { "content-type": "application/vnd.apple.mpegurl" } });
const bytesResponse = (data: Uint8Array): Response =>
  new Response(data as unknown as BodyInit, { status: 200 });

/** Apple 链路的完整 fetch 桩：检索/地理重定向外壳/专辑页/播放列表/分段 */
const stubAppleChain = (master: string, media: string, init: Uint8Array): void => {
  fetchMock.mockImplementation((url: string | URL) => {
    const href = String(url);
    if (href.startsWith("https://itunes.apple.com/search")) {
      return Promise.resolve(textResponse(searchJson));
    }
    if (href === "https://music.apple.com/us/album/hit-me-hard-and-soft/1739659131") {
      // 地理重定向：美区路径 302 到 IP 所在店面根路径
      return Promise.resolve(new Response(null, { status: 302, headers: { location: "/cn" } }));
    }
    if (href === "https://music.apple.com/cn") {
      return Promise.resolve(textResponse(shellHtml));
    }
    if (href === "https://music.apple.com/cn/album/hit-me-hard-and-soft/1739659131") {
      return Promise.resolve(textResponse(albumPageHtml(masterUrl)));
    }
    if (href === masterUrl) return Promise.resolve(textResponse(master));
    if (href === variantUrl) return Promise.resolve(textResponse(media));
    if (href === initUrl) return Promise.resolve(bytesResponse(init));
    if (href === segUrl(1) || href === segUrl(2)) {
      return Promise.resolve(bytesResponse(box("mdat", new Uint8Array(64))));
    }
    return Promise.reject(new Error(`unexpected fetch: ${href}`));
  });
};

const enableApple = () => {
  storeGetMock.mockImplementation((key: string) =>
    key === "motionCover"
      ? { enabled: true, sourcePriority: ["apple"], cacheLimitMb: 512 }
      : undefined,
  );
};

describe("HLS 严格解析", () => {
  it("master 纯视频通过并选中最高带宽 variant", () => {
    const text = [
      "#EXTM3U",
      '#EXT-X-STREAM-INF:BANDWIDTH=500000,CODECS="avc1.640028"',
      "low.m3u8",
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="hvc1.1.6.L120.90"',
      "high.m3u8",
    ].join("\n");
    expect(parseHlsMaster(text)?.variantUri).toBe("high.m3u8");
  });

  it("master 含音频 rendition 拒绝", () => {
    const text = [
      "#EXTM3U",
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="en",DEFAULT=YES,URI="a1/playlist.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.640028",AUDIO="aud"',
      "v.m3u8",
    ].join("\n");
    expect(parseHlsMaster(text)).toBeNull();
  });

  it("master 含音频 codec 或无 CODECS 拒绝", () => {
    const withAudioCodec = [
      "#EXTM3U",
      '#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.640028,mp4a.40.2"',
      "v.m3u8",
    ].join("\n");
    expect(parseHlsMaster(withAudioCodec)).toBeNull();
    const withoutCodecs = ["#EXT-X-STREAM-INF:BANDWIDTH=1", "v.m3u8"].join("\n");
    expect(parseHlsMaster(withoutCodecs)).toBeNull();
  });

  it("media 缺初始化段、加密、byterange、非 VOD 均拒绝", () => {
    const base = [
      "#EXTM3U",
      "#EXT-X-TARGETDURATION:8",
      '#EXT-X-MAP:URI="init.mp4"',
      "#EXTINF:7.5,",
      "seg1.m4s",
      "#EXT-X-ENDLIST",
    ].join("\n");
    expect(parseHlsMedia(base)?.segmentUris).toEqual(["seg1.m4s"]);
    const noMap = base.replace('#EXT-X-MAP:URI="init.mp4"\n', "");
    expect(parseHlsMedia(noMap)).toBeNull();
    const encrypted = base.replace("#EXT-X-TARGETDURATION:8", '#EXT-X-KEY:METHOD=AES-128,URI="k"');
    expect(parseHlsMedia(encrypted)).toBeNull();
    const byterange = base.replace("#EXT-X-ENDLIST", "#EXT-X-BYTERANGE:1000@0\n#EXT-X-ENDLIST");
    expect(parseHlsMedia(byterange)).toBeNull();
    const live = base.replace("#EXT-X-ENDLIST", "");
    expect(parseHlsMedia(live)).toBeNull();
  });
});

describe("身份归一与候选匹配", () => {
  it("归一化去除空白标点且大小写不敏感", () => {
    expect(normalizeIdentity("HIT ME HARD AND SOFT")).toBe("hitmehardandsoft");
    expect(identityMatch("HIT ME HARD AND SOFT!", "hit me hard and soft")).toBe(true);
    // 店面本地化别名（含原文名）视为同一身份
    expect(identityMatch("Billie Eilish", "billie  eilish（比莉）")).toBe(true);
    // 不同歌手不匹配
    expect(identityMatch("Billie Eilish", "Taylor Swift")).toBe(false);
    expect(identityMatch("HIT ME HARD AND SOFT", "Future Nostalgia")).toBe(false);
  });

  it("候选歌手与专辑名均命中才通过", () => {
    expect(
      matchAppleCandidate(
        {
          collectionId: "1",
          collectionName: "HIT ME HARD AND SOFT",
          artistName: "Billie Eilish",
          albumPath: "/us/album/x/1",
        },
        track,
      ),
    ).toBe(true);
    expect(
      matchAppleCandidate(
        {
          collectionId: "1",
          collectionName: "HIT ME HARD AND SOFT",
          artistName: "Other Singer",
          albumPath: "/us/album/x/1",
        },
        track,
      ),
    ).toBe(false);
    expect(
      matchAppleCandidate(
        {
          collectionId: "1",
          collectionName: "Weird Album",
          artistName: "Billie Eilish",
          albumPath: "/us/album/x/1",
        },
        track,
      ),
    ).toBe(false);
  });

  it("检索响应解析出专辑候选并按 id 去重", () => {
    const candidates = parseAppleSearchResults(searchJson);
    expect(candidates).toHaveLength(1);
    expect(candidates[0]?.collectionId).toBe("1739659134");
    expect(candidates[0]?.albumPath).toBe("/us/album/hit-me-hard-and-soft/1739659131");
    expect(parseAppleSearchResults("not json")).toEqual([]);
  });

  it("专辑条目提取含动画封面地址与身份字段", () => {
    const entry = extractAppleAlbumEntry(albumPageHtml(masterUrl), "1739659134");
    expect(entry?.squareVideoUrl).toBe(masterUrl);
    expect(entry?.albumTitle).toBe("HIT ME HARD AND SOFT");
    expect(entry?.artistNames).toEqual(["Billie Eilish"]);
    expect(extractAppleAlbumEntry(shellHtml, "1739659134")).toBeNull();
  });
});

describe("Apple 来源端到端", () => {
  beforeEach(async () => {
    recordMap.clear();
    callNeteaseMock.mockReset();
    cookiesMock.mockReturnValue({});
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
    dirHolder.dir = await fs.mkdtemp(path.join(os.tmpdir(), "motion-cover-apple-"));
  });

  it("检索→专辑页→全量分段组装校验通过并落盘", async () => {
    enableApple();
    stubAppleChain(masterText, mediaText, silentVideo());

    const result = await resolveMotionCover(track, "w1|req1");
    expect(result).not.toBeNull();
    expect(result?.source).toBe("apple");
    expect(result?.cacheKey).toBe("apple|9001");
    expect(result?.url).toBe(`cache://motion-covers/${clipFileName(masterUrl)}`);
    expect(recordMap.get("apple|9001")).toBe(masterUrl);
    // 初始化段与全部分段都已下载
    const called = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(called).toContain(initUrl);
    expect(called).toContain(segUrl(1));
    expect(called).toContain(segUrl(2));
    const file = path.join(dirHolder.dir, clipFileName(masterUrl));
    await expect(fs.stat(file)).resolves.toBeTruthy();
  });

  it("master 含音频 rendition 时拒绝且不下载任何分段", async () => {
    enableApple();
    stubAppleChain(
      [
        "#EXTM3U",
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="a",URI="audio.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.640028",AUDIO="aud"',
        "v.m3u8",
      ].join("\n"),
      mediaText,
      silentVideo(),
    );
    const result = await resolveMotionCover(track, "w1|req1");
    expect(result).toBeNull();
    expect(recordMap.get("apple|9001")).toBeNull();
    const called = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(called).not.toContain(variantUrl);
    expect(called).not.toContain(initUrl);
  });

  it("检索身份不符时不访问专辑页并写负记录", async () => {
    enableApple();
    fetchMock.mockImplementation((url: string | URL) => {
      expect(String(url)).not.toContain("music.apple.com");
      return Promise.resolve(
        textResponse(
          JSON.stringify({
            results: [
              {
                collectionId: 999,
                collectionName: "Totally Other Album",
                artistName: "Other Singer",
                collectionViewUrl: "https://music.apple.com/us/album/other/999",
              },
            ],
          }),
        ),
      );
    });
    const result = await resolveMotionCover(track, "w1|req1");
    expect(result).toBeNull();
    expect(recordMap.get("apple|9001")).toBeNull();
  });

  it("专辑页无动画封面时写负记录", async () => {
    enableApple();
    fetchMock.mockImplementation((url: string | URL) => {
      const href = String(url);
      if (href.startsWith("https://itunes.apple.com/search")) {
        return Promise.resolve(textResponse(searchJson));
      }
      if (href === "https://music.apple.com/us/album/hit-me-hard-and-soft/1739659131") {
        return Promise.resolve(new Response(null, { status: 302, headers: { location: "/cn" } }));
      }
      if (href === "https://music.apple.com/cn") {
        return Promise.resolve(textResponse(shellHtml));
      }
      if (href === "https://music.apple.com/cn/album/hit-me-hard-and-soft/1739659131") {
        return Promise.resolve(textResponse(albumPageHtml("")));
      }
      return Promise.reject(new Error(`unexpected fetch: ${href}`));
    });
    const result = await resolveMotionCover(track, "w1|req1");
    expect(result).toBeNull();
    expect(recordMap.get("apple|9001")).toBeNull();
  });

  it("正面记录命中时直接复用已校验缓存文件，不发起任何网络请求", async () => {
    enableApple();
    const { writeClipAtomic } = await import("./cacheStore");
    await writeClipAtomic(dirHolder.dir, clipFileName(masterUrl), silentVideo());
    recordMap.set("apple|9001", masterUrl);

    const result = await resolveMotionCover(track, "w1|req1");
    expect(result?.url).toBe(`cache://motion-covers/${clipFileName(masterUrl)}`);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("无专辑名的曲目不发起检索也不写记录", async () => {
    enableApple();
    const result = await resolveMotionCover({ ...track, album: undefined } as Track, "w1|req1");
    expect(result).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(recordMap.has("apple|9001")).toBe(false);
  });
});
