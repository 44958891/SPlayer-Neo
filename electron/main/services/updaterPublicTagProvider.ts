import type { AppUpdater, ResolvedUpdateFileInfo, UpdateInfo } from "electron-updater";
import type { CancellationToken } from "electron-updater";
import type { OutgoingHttpHeaders, RequestOptions } from "node:http";
import { GitHubProvider } from "electron-updater/out/providers/GitHubProvider.js";
import { internalAppVersion } from "@shared/utils/appVersion";

/** GitHubProvider 原始构造参数（GithubOptions 与 ProviderRuntimeOptions 未从入口导出） */
type GithubProviderOptions = ConstructorParameters<typeof GitHubProvider>[0];
type GithubProviderRuntimeOptions = ConstructorParameters<typeof GitHubProvider>[2];

/**
 * setFeedURL custom provider 传入的配置。字段放宽为 string/unknown，
 * 与 CustomPublishOptions（updateProvider 为 any 构造签名）双向结构兼容，
 * owner/repo 经其透传给 GitHubProvider
 */
export interface PublicTagFeedOptions {
  provider: string;
  updateProvider?: unknown;
  owner?: string | null;
  repo?: string | null;
  [key: string]: unknown;
}

/** 两段式公开标签：major.minor 可带预发布段，不含修订号 */
const PUBLIC_TAG_PATTERN = /^v?\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/** 仅改写两段式公开标签的 feed 链接；三段 SemVer 与 internal 前缀标签保持原样 */
const TAG_HREF_PATTERN = /(\/tag\/)(v?\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?![\w.+-])/g;

/**
 * 将公开两段式标签折叠为三段 SemVer 标签，供底层解析比较
 * @param tag - 公开发布标签，如 v1.4-beta.2
 * @returns 归一化标签，如 v1.4.0-beta.2；非两段式标签返回 null
 */
export const normalizePublicTag = (tag: string): string | null =>
  PUBLIC_TAG_PATTERN.test(tag) ? `v${internalAppVersion(tag.replace(/^v/, ""))}` : null;

interface NormalizedFeed {
  xml: string;
  /** 归一化标签 → 真实公开标签 */
  actualTags: Map<string, string>;
}

/**
 * 重写 releases.atom 内容：仅把两段式公开标签替换为三段 SemVer，
 * 底层 semver.valid 校验通过；真实标签留在映射表供后续请求还原
 * @param feedXml - 原始 atom feed
 * @returns 改写后的 XML 与标签映射
 */
export const normalizeFeedXml = (feedXml: string): NormalizedFeed => {
  const actualTags = new Map<string, string>();
  const xml = feedXml.replace(TAG_HREF_PATTERN, (match, prefix: string, tag: string) => {
    const normalized = normalizePublicTag(tag);
    if (normalized == null || normalized === tag) return match;
    if (!actualTags.has(normalized)) actualTags.set(normalized, tag);
    return `${prefix}${normalized}`;
  });
  return { xml, actualTags };
};

/**
 * 兼容公开两段式 GitHub 标签（v1.4-beta.2）的更新 provider。
 * 底层 GitHubProvider 用 semver.valid 过滤标签，两段式标签必被跳过；
 * 此类只在 atom feed 内把标签归一化为三段 SemVer 参与解析，
 * 所有清单与安装包请求、下载地址都还原成真实公开标签。
 */
export class PublicTagGitHubProvider extends GitHubProvider {
  private actualTags = new Map<string, string>();

  constructor(
    options: PublicTagFeedOptions,
    updater: AppUpdater,
    runtimeOptions: GithubProviderRuntimeOptions,
  ) {
    super(options as unknown as GithubProviderOptions, updater, runtimeOptions);
  }

  private get feedPath(): string {
    return `/${this.options.owner}/${this.options.repo}/releases`;
  }

  /**
   * 拦截更新解析请求：atom feed 归一化标签，正式版 latest 查询保留
   * GitHub Latest 指定并仅归一化应答内容。其余请求交给底层
   * （清单地址经 createRequestOptions 统一还原真实标签）
   */
  protected override async httpRequest(
    url: URL,
    headers?: OutgoingHttpHeaders | null,
    cancellationToken?: CancellationToken,
  ): Promise<string | null> {
    if (url.pathname === `${this.feedPath}.atom`) {
      return this.requestNormalizedFeed(url, headers, cancellationToken);
    }
    if (url.pathname === `${this.feedPath}/latest`) {
      return this.requestNormalizedLatest(url, headers, cancellationToken);
    }
    return super.httpRequest(url, headers, cancellationToken);
  }

  /**
   * 底层 fetchData 取清单时不走 httpRequest，而是
   * executor.request(this.createRequestOptions(channelFileUrl))，
   * 因此在请求选项层还原真实公开标签，覆盖清单与下载全部请求
   */
  protected override createRequestOptions(
    url: URL,
    headers?: OutgoingHttpHeaders | null,
  ): RequestOptions {
    return super.createRequestOptions(this.restoreActualTag(url), headers);
  }

  /** 拉取并归一化 atom feed，同时缓存标签映射 */
  private async requestNormalizedFeed(
    url: URL,
    headers: OutgoingHttpHeaders | null | undefined,
    cancellationToken: CancellationToken | undefined,
  ): Promise<string | null> {
    const feedXml = await super.httpRequest(url, headers, cancellationToken);
    if (feedXml == null) return feedXml;
    const normalized = normalizeFeedXml(feedXml);
    this.actualTags = normalized.actualTags;
    return normalized.xml;
  }

  /**
   * latest 查询真实出网（GitHub Latest 可手动钉选为较旧发布，不能按 feed 顺序推断），
   * 仅把应答中的真实标签归一化为三段 SemVer 供底层匹配 feed 条目，并记录映射
   */
  private async requestNormalizedLatest(
    url: URL,
    headers: OutgoingHttpHeaders | null | undefined,
    cancellationToken: CancellationToken | undefined,
  ): Promise<string | null> {
    const rawData = await super.httpRequest(url, headers, cancellationToken);
    if (rawData == null) return rawData;
    try {
      const releaseInfo = JSON.parse(rawData) as { tag_name?: unknown };
      const tag = releaseInfo.tag_name;
      if (typeof tag !== "string") return rawData;
      const normalized = normalizePublicTag(tag) ?? tag;
      if (normalized !== tag) this.actualTags.set(normalized, tag);
      return JSON.stringify({ ...releaseInfo, tag_name: normalized });
    } catch {
      // 非法 JSON 交由底层自行抛错
      return rawData;
    }
  }

  /** 清单地址若携带归一化标签，替换为真实公开标签；其余请求原样返回 */
  private restoreActualTag(url: URL): URL {
    const prefix = `${this.feedPath}/download/`;
    if (!url.pathname.startsWith(prefix)) return url;
    const rest = url.pathname.slice(prefix.length);
    const end = rest.indexOf("/");
    const tag = end === -1 ? rest : rest.slice(0, end);
    const actual = this.actualTags.get(tag);
    if (!actual) return url;
    return new URL(
      `${url.origin}${prefix}${actual}${rest.slice(tag.length)}${url.search}${url.hash}`,
    );
  }

  /** 安装包与 blockmap 下载地址必须使用真实公开标签 */
  override resolveFiles(updateInfo: UpdateInfo & { tag: string }): Array<ResolvedUpdateFileInfo> {
    const tag = this.actualTags.get(updateInfo.tag) ?? updateInfo.tag;
    return super.resolveFiles({ ...updateInfo, tag });
  }
}
