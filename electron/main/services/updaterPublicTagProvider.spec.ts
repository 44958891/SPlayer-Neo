import { describe, expect, it, vi } from "vitest";
import type { AppUpdater } from "electron-updater";
import { GitHubProvider } from "electron-updater/out/providers/GitHubProvider";
import {
  normalizeFeedXml,
  normalizePublicTag,
  PublicTagGitHubProvider,
  type PublicTagFeedOptions,
} from "./updaterPublicTagProvider";

const OWNER = "44958891";
const REPO = "SPlayer-Neo";
const HOST = `https://github.com`;

const feedXml = (tags: string[]): string =>
  [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="en-US">`,
    ...tags.map(
      (tag, index) => `  <entry>
    <id>tag:github.com,2008:RepositoryRelease/${1000 + index}</id>
    <updated>2026-12-0${(index % 9) + 1}T00:00:00Z</updated>
    <link type="text/html" rel="alternate" href="${HOST}/${OWNER}/${REPO}/releases/tag/${tag}"/>
    <title>SPlayer Neo ${tag}</title>
    <content type="text/html">notes ${tag}</content>
  </entry>`,
    ),
    `</feed>`,
  ].join("\n");

const channelYml = (version: string, fileName: string): string =>
  [
    `version: ${version}`,
    `path: ${fileName}`,
    `sha512: hash`,
    `releaseDate: '2026-12-01T00:00:00.000Z'`,
    `files:`,
    `  - url: ${fileName}`,
    `    sha512: hash`,
    `    size: 1024`,
  ].join("\n");

/** createRequestOptions 把 URL 展开为 protocol/hostname/path，这里重建以便断言 */
interface RequestOptions {
  protocol: string;
  hostname: string;
  path: string;
}
const requestUrl = (options: RequestOptions): string =>
  `${options.protocol}//${options.hostname}${options.path}`;

/**
 * 构造被测 provider：executor 仅以内存闭包应答，全程无网络；
 * updater 桩只提供底层 GitHubProvider 读取的字段
 */
const createProvider = (
  respond: (url: string) => Promise<string | null>,
  updaterOverrides: Record<string, unknown> = { allowPrerelease: true, channel: "beta" },
) => {
  const updater = {
    currentVersion: { raw: "1.3.0" },
    fullChangelog: false,
    ...updaterOverrides,
  } as unknown as AppUpdater;
  const executor = {
    request: vi.fn((options: RequestOptions) => respond(requestUrl(options))),
  };
  const runtimeOptions = {
    isUseMultipleRangeRequest: false,
    platform: "win32",
    executor,
  } as unknown as ConstructorParameters<typeof GitHubProvider>[2];
  const options = {
    provider: "custom",
    owner: OWNER,
    repo: REPO,
  } as unknown as PublicTagFeedOptions;
  const provider = new PublicTagGitHubProvider(options, updater, runtimeOptions);
  return { provider, executor };
};

describe("公开两段式标签 provider", () => {
  it("normalizePublicTag 仅折叠两段式公开标签", () => {
    expect(normalizePublicTag("v1.4-beta.2")).toBe("v1.4.0-beta.2");
    expect(normalizePublicTag("v1.4")).toBe("v1.4.0");
    expect(normalizePublicTag("1.4-beta.2")).toBe("v1.4.0-beta.2");
    expect(normalizePublicTag("v1.4.0-beta.2")).toBeNull();
    expect(normalizePublicTag("v1.2.1-beta.1")).toBeNull();
    expect(normalizePublicTag("internal1.4.0-beta.2")).toBeNull();
  });

  it("normalizeFeedXml 只改写公开标签链接并记录映射", () => {
    const { xml, actualTags } = normalizeFeedXml(
      feedXml(["internal1.4.0-beta.2", "v1.4-beta.2", "v1.4", "v1.3.0"]),
    );
    expect(xml).toContain("/releases/tag/v1.4.0-beta.2");
    expect(xml).toContain("/releases/tag/v1.4.0");
    expect(xml).toContain("/releases/tag/internal1.4.0-beta.2");
    expect(xml).toContain("/releases/tag/v1.3.0");
    expect(xml).not.toContain("/releases/tag/v1.4-beta.2");
    expect(actualTags.get("v1.4.0-beta.2")).toBe("v1.4-beta.2");
    expect(actualTags.get("v1.4.0")).toBe("v1.4");
  });

  it("beta 通道选中公开标签的归一化版本，清单与下载地址还原真实标签", async () => {
    const { provider, executor } = createProvider(async (url) => {
      if (url === `${HOST}/${OWNER}/${REPO}/releases.atom`) {
        return feedXml(["v1.4-beta.2", "v1.4-beta.1", "v1.3"]);
      }
      if (url === `${HOST}/${OWNER}/${REPO}/releases/download/v1.4-beta.2/beta.yml`) {
        return channelYml("1.4.0-beta.2", "SPlayerNeo-1.4.0-beta.2-x64.exe");
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const info = await provider.getLatestVersion();
    expect(info.tag).toBe("v1.4.0-beta.2");
    expect(info.version).toBe("1.4.0-beta.2");
    expect(requestUrl(executor.request.mock.calls[1]?.[0] as RequestOptions)).toBe(
      `${HOST}/${OWNER}/${REPO}/releases/download/v1.4-beta.2/beta.yml`,
    );
    const files = provider.resolveFiles(info);
    expect(files[0]?.url.pathname).toBe(
      `/${OWNER}/${REPO}/releases/download/v1.4-beta.2/SPlayerNeo-1.4.0-beta.2-x64.exe`,
    );
  });

  it("stable 通道真实查询 latest 保留 GitHub 指定，应答仅做标签归一化并还原地址", async () => {
    const { provider, executor } = createProvider(
      async (url) => {
        if (url.endsWith("/releases.atom")) {
          return feedXml(["v1.4-beta.2", "v1.4", "v1.3-beta.1"]);
        }
        if (url.endsWith("/releases/latest")) {
          return JSON.stringify({ tag_name: "v1.4" });
        }
        if (url === `${HOST}/${OWNER}/${REPO}/releases/download/v1.4/latest.yml`) {
          return channelYml("1.4.0", "SPlayerNeo-1.4.0-x64.exe");
        }
        throw new Error(`unexpected request: ${url}`);
      },
      { allowPrerelease: false, channel: "latest" },
    );
    const info = await provider.getLatestVersion();
    expect(info.tag).toBe("v1.4.0");
    expect(info.version).toBe("1.4.0");
    // latest 查询真实出网，GitHub Latest 语义不被 feed 顺序覆盖
    expect(requestUrl(executor.request.mock.calls[1]?.[0] as RequestOptions)).toBe(
      `${HOST}/${OWNER}/${REPO}/releases/latest`,
    );
    expect(requestUrl(executor.request.mock.calls[2]?.[0] as RequestOptions)).toBe(
      `${HOST}/${OWNER}/${REPO}/releases/download/v1.4/latest.yml`,
    );
    const files = provider.resolveFiles(info);
    expect(files[0]?.url.pathname).toBe(
      `/${OWNER}/${REPO}/releases/download/v1.4/SPlayerNeo-1.4.0-x64.exe`,
    );
  });

  it("Latest 手动钉选较旧正式版时遵循钉选，不被 feed 最新正式版覆盖", async () => {
    const { provider, executor } = createProvider(
      async (url) => {
        if (url.endsWith("/releases.atom")) {
          return feedXml(["v1.5-beta.1", "v1.4", "v1.3"]);
        }
        if (url.endsWith("/releases/latest")) {
          return JSON.stringify({ tag_name: "v1.3" });
        }
        if (url === `${HOST}/${OWNER}/${REPO}/releases/download/v1.3/latest.yml`) {
          return channelYml("1.3.0", "SPlayerNeo-1.3.0-x64.exe");
        }
        throw new Error(`unexpected request: ${url}`);
      },
      { allowPrerelease: false, channel: "latest" },
    );
    const info = await provider.getLatestVersion();
    expect(info.tag).toBe("v1.3.0");
    expect(info.releaseName).toBe("SPlayer Neo v1.3");
    expect(requestUrl(executor.request.mock.calls[2]?.[0] as RequestOptions)).toBe(
      `${HOST}/${OWNER}/${REPO}/releases/download/v1.3/latest.yml`,
    );
    expect(provider.resolveFiles(info)[0]?.url.pathname).toBe(
      `/${OWNER}/${REPO}/releases/download/v1.3/SPlayerNeo-1.3.0-x64.exe`,
    );
  });

  it("feed 中 internal 前缀标签被底层过滤，只选中公开两段式标签", async () => {
    const { provider } = createProvider(async (url) => {
      if (url.endsWith("/releases.atom")) {
        return feedXml(["internal1.4.0-beta.2", "v1.4-beta.2"]);
      }
      if (url.endsWith("/releases/download/v1.4-beta.2/beta.yml")) {
        return channelYml("1.4.0-beta.2", "SPlayerNeo-1.4.0-beta.2-x64.exe");
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const info = await provider.getLatestVersion();
    expect(info.tag).toBe("v1.4.0-beta.2");
    // releaseName 取自未改写的 feed 标题，保留真实公开标签
    expect(info.releaseName).toBe("SPlayer Neo v1.4-beta.2");
  });

  it("全三段式标签的 feed 不被改写，行为与原生 provider 一致", async () => {
    const { provider, executor } = createProvider(async (url) => {
      if (url.endsWith("/releases.atom")) {
        return feedXml(["v1.4.0-beta.2", "v1.3.0"]);
      }
      if (url.endsWith("/releases/download/v1.4.0-beta.2/beta.yml")) {
        return channelYml("1.4.0-beta.2", "SPlayerNeo-1.4.0-beta.2-x64.exe");
      }
      throw new Error(`unexpected request: ${url}`);
    });
    const info = await provider.getLatestVersion();
    expect(info.tag).toBe("v1.4.0-beta.2");
    expect(provider.resolveFiles(info)[0]?.url.pathname).toBe(
      `/${OWNER}/${REPO}/releases/download/v1.4.0-beta.2/SPlayerNeo-1.4.0-beta.2-x64.exe`,
    );
    expect(executor.request).toHaveBeenCalledTimes(2);
  });
});
