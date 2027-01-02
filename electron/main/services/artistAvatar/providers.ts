/**
 * 官方平台歌手头像 provider（beta3 四源编排）
 *
 * 平台链路：网易 → QQ → 酷狗 → 酷我；收藏 known 平台ID优先直取；
 * 否则按本地代表歌曲/专辑逐候选核对，不盲取搜索第一名，歧义时 resolved 缺省并标记 ambiguous，
 * 由调用方保留旧图/专辑兜底。身份仅按 (platform, id) 复用，别名只参与排序不合并身份；
 * 头像 URL 仅官方 CDN，下载与缓存由调用方负责。
 *
 * 诊断：单源失败抛带 source/operation 归属的 ArtistAvatarNetworkError；
 * 多源合并失败时聚合错误保留每个失败源的具体消息；真实空结果永不视为网络错误。
 */

import type {
  ArtistAvatarCandidate,
  ArtistAvatarPlatform,
  ArtistAvatarProviderResult,
  ArtistAvatarSearchRequest,
  KnownArtistIdentity,
} from "@shared/types/artistAvatar";
import { normalize } from "@shared/utils/candidateMatch";

import {
  ArtistAvatarNetworkError,
  asNumber,
  nameTier,
  type CandidateBox,
  type EvidenceInput,
  type MappedCandidate,
  type VerifiedBox,
  MISS,
} from "./match";
import {
  ncMapRow,
  ncSearchOnce,
  resolveKnownNc,
  verifyNc,
  type NeteaseArtistRow,
  type NeteaseResponse,
} from "./neteaseSource";
import {
  qqMapRow,
  qqSearchOnce,
  resolveKnownQq,
  verifyQq,
  type QqArtistRow,
  type QqResponse,
} from "./qqmusicSource";
import {
  kugouMapRow,
  kugouSearchOnce,
  resolveKnownKugou,
  verifyKugou,
  type KugouArtistRow,
} from "./kugouSource";
import {
  kuwoMapRow,
  kuwoSearchOnce,
  resolveKnownKuwo,
  verifyKuwo,
  type KuwoArtistRow,
} from "./kuwoSource";

export { ArtistAvatarNetworkError } from "./match";
export type { NeteaseResponse } from "./neteaseSource";
export type { QqResponse } from "./qqmusicSource";

/** 每平台最多深查几个候选 */
const VERIFY_BUDGET = 3;
/** 默认候选返回上限 */
const DEFAULT_CANDIDATE_LIMIT = 10;

/** 平台输出排序优先级：网易 → QQ → 酷狗 → 酷我 */
const PLATFORM_ORDER: Record<ArtistAvatarPlatform, number> = {
  netease: 0,
  qqmusic: 1,
  kugou: 2,
  kuwo: 3,
};

/** 网易/QQ/酷狗/酷我 模块调用的注入边界，测试传桩不触网；酷狗/酷我缺省时自动跳过该源 */
export interface ArtistAvatarApis {
  /** 对齐 callNetease(name, params) */
  netease: (name: string, params: Record<string, unknown>) => Promise<NeteaseResponse>;
  /** 对齐 callQQMusic(name, params) */
  qq: (name: string, params: Record<string, unknown>) => Promise<QqResponse>;
  /** 对齐 callKugou(name, params)，缺省不启用酷狗源 */
  kugou?: (name: string, params: Record<string, unknown>) => Promise<unknown>;
  /** 对齐 callKuwo(name, params)，缺省不启用酷我源 */
  kuwo?: (name: string, params: Record<string, unknown>) => Promise<unknown>;
}

/** provider 能力集合 */
export interface ArtistAvatarProviders {
  searchArtistAvatarCandidates: (
    request: ArtistAvatarSearchRequestEx,
  ) => Promise<ArtistAvatarProviderResult>;
  resolvePreferredAvatar: (
    known: KnownArtistIdentity,
    hint?: ArtistAvatarKnownHint,
  ) => Promise<ArtistAvatarCandidate | null>;
}

/** 候选来源模式：auto 按源优先级依次兜底；both 所有源并列，UI 可跨源手选 */
export type ArtistAvatarSourceMode = "auto" | "both";

/** 搜索请求扩展：shared 类型补 sourceMode 字段前由 provider 层先行兼容 */
export type ArtistAvatarSearchRequestEx = ArtistAvatarSearchRequest & {
  /** 候选来源模式，缺省 auto；both 时各源都搜（深查仍每平台最多 3） */
  sourceMode?: ArtistAvatarSourceMode;
};

/** known 直取的名字提示（酷我凭 id 无法直链，需按名字回查搜索行） */
export interface ArtistAvatarKnownHint {
  name?: string;
  aliases?: string[];
}

/** 单平台 source：搜索、行映射、深查核对与 known 直取的统一描述（行类型在各 source 闭包内收窄） */
interface PlatformSource {
  platform: ArtistAvatarPlatform;
  search: (keyword: string) => Promise<unknown[]>;
  map: (row: unknown) => MappedCandidate;
  verify: (box: CandidateBox, evidence: EvidenceInput) => Promise<VerifiedBox>;
  resolveKnown: (
    known: KnownArtistIdentity,
    hint?: ArtistAvatarKnownHint,
  ) => Promise<ArtistAvatarCandidate | null>;
}

/** 按注入边界组装启用平台（数组顺序即 auto 兜底顺序与输出优先级） */
const buildSources = (apis: ArtistAvatarApis): PlatformSource[] => {
  const sources: PlatformSource[] = [
    {
      platform: "netease",
      search: ncSearchOnce(apis.netease),
      // search 与 map 闭包同源配对，行类型在各自 source 内确定
      map: (row) => ncMapRow(row as NeteaseArtistRow),
      verify: verifyNc(apis.netease),
      resolveKnown: (known) => resolveKnownNc(apis.netease, known),
    },
    {
      platform: "qqmusic",
      search: qqSearchOnce(apis.qq),
      map: (row) => qqMapRow(row as QqArtistRow),
      verify: verifyQq(apis.qq),
      resolveKnown: (known) => resolveKnownQq(apis.qq, known),
    },
  ];
  const kugouApi = apis.kugou;
  if (kugouApi) {
    sources.push({
      platform: "kugou",
      search: kugouSearchOnce(kugouApi),
      map: (row) => kugouMapRow(row as KugouArtistRow),
      verify: verifyKugou(kugouApi),
      resolveKnown: (known) => resolveKnownKugou(kugouApi, known),
    });
  }
  const kuwoApi = apis.kuwo;
  if (kuwoApi) {
    sources.push({
      platform: "kuwo",
      search: kuwoSearchOnce(kuwoApi),
      map: (row) => kuwoMapRow(row as KuwoArtistRow),
      verify: verifyKuwo(kuwoApi),
      resolveKnown: (known, hint) => resolveKnownKuwo(kuwoApi, known, hint),
    });
  }
  return sources;
};

/**
 * 创建头像 provider
 * @param apis - 各平台模块调用实现，测试注入桩；kugou/kuwo 缺省时对应源不启用
 * @returns 含搜索候选与 known 直取两组能力
 */
export const createArtistAvatarProviders = (apis: ArtistAvatarApis): ArtistAvatarProviders => {
  const sources = buildSources(apis);

  /**
   * 关键词搜索 + 首个别名兜底一次，候选按 (platform, id) 去重
   * @returns 候选及其内部评分字段
   */
  const searchCandidates = async (
    request: ArtistAvatarSearchRequest,
    once: (keyword: string) => Promise<unknown[]>,
    map: (row: unknown) => MappedCandidate,
  ): Promise<CandidateBox[]> => {
    const queryNames = [request.name, ...(request.aliases ?? [])].map(normalize).filter(Boolean);
    const seen = new Set<string>();
    const collect = (rows: unknown[]): CandidateBox[] => {
      const out: CandidateBox[] = [];
      for (const row of rows) {
        const mapped = map(row);
        if (seen.has(mapped.candidate.id)) continue;
        seen.add(mapped.candidate.id);
        out.push({ ...mapped, tier: nameTier(queryNames, mapped.candidate) });
      }
      return out;
    };
    const primary = collect(await once(request.name));
    if (primary.length) return primary;
    const firstAlias = (request.aliases ?? []).map(normalize).filter(Boolean)[0];
    return firstAlias ? collect(await once(firstAlias)) : [];
  };

  /**
   * 深查预算内的候选顺序：名字层级优先，同层按平台专辑规模抑制数据噪声
   * @returns 参与深查的候选
   */
  const verifyOrder = (boxes: CandidateBox[]): CandidateBox[] =>
    [...boxes]
      .filter((box) => box.tier > 0)
      .sort(
        (a, b) =>
          b.tier - a.tier ||
          b.albumCount - a.albumCount ||
          a.candidate.id.localeCompare(b.candidate.id),
      )
      .slice(0, VERIFY_BUDGET);

  /**
   * 单平台裁胜者：自动匹配必须有作品证据，取已核对候选中最高名字层级的唯一者；
   * 同层并列或无头像均视为不可解析
   * @returns 胜者或 undefined
   */
  const pickWinner = (
    verified: VerifiedBox[],
    evidence: EvidenceInput,
  ): VerifiedBox | undefined => {
    if (!evidence.hasEvidence) return undefined;
    const pool = verified.filter((box) => box.confirmed);
    if (!pool.length) return undefined;
    const maxTier = Math.max(...pool.map((box) => box.tier));
    const top = pool.filter((box) => box.tier === maxTier);
    if (top.length !== 1) return undefined;
    return top[0].candidate.avatar ? top[0] : undefined;
  };

  /** 输出排序：已核对 → 佐证数 → 命中数 → 名字层级 → 平台优先级 → 专辑规模 */
  const sortBoxes = (boxes: VerifiedBox[]): VerifiedBox[] =>
    [...boxes].sort(
      (a, b) =>
        Number(b.confirmed) - Number(a.confirmed) ||
        b.solid - a.solid ||
        b.hits - a.hits ||
        b.tier - a.tier ||
        PLATFORM_ORDER[a.candidate.platform] - PLATFORM_ORDER[b.candidate.platform] ||
        b.albumCount - a.albumCount,
    );

  /** 单平台尝试结果；failed 表示该平台因传输/业务问题未得出可用结论（区别于真实无候选） */
  interface PlatformAttempt {
    verified: VerifiedBox[];
    winner?: VerifiedBox;
    failed: boolean;
    /** 失败诊断：首个或全部深查失败的具体原因（含候选 id），用于聚合错误输出 */
    diagnostic?: string;
  }

  /**
   * 单平台完整链路：搜索 → 排除ID → 预算内深查 → 裁胜者
   * 搜索失败或深查全部传输失败记 failed；无名字命中候选是真实无匹配，不算失败；
   * 与胜者同层或更高层的竞争者核对失败时唯一性不可下结论，同样记 failed
   */
  const resolvePlatform = async (
    request: ArtistAvatarSearchRequest,
    evidence: EvidenceInput,
    source: PlatformSource,
  ): Promise<PlatformAttempt> => {
    let boxes: CandidateBox[];
    try {
      const excluded = request.excludeIds ?? [];
      boxes = (await searchCandidates(request, source.search, source.map)).filter(
        (box) => !excluded.includes(box.candidate.id),
      );
    } catch (err) {
      if (!(err instanceof ArtistAvatarNetworkError)) throw err;
      return { verified: [], failed: true, diagnostic: err.message };
    }
    if (!boxes.length) return { verified: [], failed: false };
    if (!evidence.hasEvidence) {
      const verified = boxes.map((box) => ({ ...box, ...MISS }));
      return { verified, winner: pickWinner(verified, evidence), failed: false };
    }
    const attempted = verifyOrder(boxes);
    if (!attempted.length) {
      const verified = boxes.map((box) => ({ ...box, ...MISS }));
      return { verified, winner: pickWinner(verified, evidence), failed: false };
    }
    const settled = await Promise.allSettled(attempted.map((box) => source.verify(box, evidence)));
    const checked = new Map<string, VerifiedBox>();
    const failedIds = new Set<string>();
    const failures: string[] = [];
    settled.forEach((outcome, index) => {
      const box = attempted[index];
      if (outcome.status === "fulfilled") {
        checked.set(box.candidate.id, outcome.value);
      } else {
        failedIds.add(box.candidate.id);
        const reason =
          outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
        failures.push(`${box.candidate.id}: ${reason}`);
      }
    });
    // 全部核对失败视为平台不可用；部分失败时未核对候选保留为未确认态
    if (!checked.size) return { verified: [], failed: true, diagnostic: failures.join("; ") };
    const verified = boxes.map((box) => checked.get(box.candidate.id) ?? { ...box, ...MISS });
    const winner = pickWinner(verified, evidence);
    if (winner && failedIds.size) {
      const rivalUnchecked = boxes.some(
        (box) => failedIds.has(box.candidate.id) && box.tier >= winner.tier,
      );
      // 该竞争者核对成功后可能与胜者并列甚至反超，唯一胜者结论不可靠
      if (rivalUnchecked) return { verified, failed: true, diagnostic: failures.join("; ") };
    }
    return { verified, winner, failed: false };
  };

  const searchArtistAvatarCandidates = async (
    request: ArtistAvatarSearchRequestEx,
  ): Promise<ArtistAvatarProviderResult> => {
    const tracks = (request.representativeTracks ?? []).filter((track) => normalize(track.name));
    const albums = (request.representativeAlbums ?? [])
      .map((name) => normalize(name))
      .filter(Boolean);
    const evidence: EvidenceInput = {
      tracks,
      albums,
      hasEvidence: tracks.length > 0 || albums.length > 0,
    };
    const queryNames = [request.name, ...(request.aliases ?? [])].map(normalize).filter(Boolean);
    if (!queryNames.length) return { candidates: [], ambiguous: true };

    // 按源优先级依次兜底；both 模式所有已启用源都搜，供 UI 跨源手选
    let winner: VerifiedBox | undefined;
    let verified: VerifiedBox[] = [];
    let anyFailed = false;
    const diagnostics: string[] = [];
    const wantAll = request.sourceMode === "both";
    for (const source of sources) {
      const attempt = await resolvePlatform(request, evidence, source);
      if (attempt.failed && attempt.diagnostic)
        diagnostics.push(`${source.platform} ${attempt.diagnostic}`);
      winner = winner ?? attempt.winner;
      verified = [...verified, ...attempt.verified];
      anyFailed = anyFailed || attempt.failed;
      if (winner && !wantAll) break;
    }

    // 无胜者且任一平台不可用：无法区分「无图」与「没查成」，交由调用方短退避重试；
    // 聚合错误保留每个失败源的具体诊断
    if (!winner && anyFailed)
      throw new ArtistAvatarNetworkError(
        diagnostics.length
          ? `artist avatar sources unavailable [${diagnostics.join(" | ")}]`
          : "artist avatar sources unavailable",
      );

    const limit = Math.max(1, asNumber(request.limit) ?? DEFAULT_CANDIDATE_LIMIT);
    const sorted = sortBoxes(verified);
    // 手动选择先保留各源最佳候选，避免同名结果挤满有限展示名额
    const selected: VerifiedBox[] = [];
    if (wantAll) {
      for (const source of sources) {
        const best = sorted.find((box) => box.candidate.platform === source.platform);
        if (best) selected.push(best);
      }
    }
    for (const box of sorted) {
      if (!selected.includes(box)) selected.push(box);
    }
    const candidates = sortBoxes(selected.slice(0, limit)).map((box) => box.candidate);
    const resolved = winner?.candidate;
    return resolved ? { candidates, resolved, ambiguous: false } : { candidates, ambiguous: true };
  };

  /**
   * 收藏 known 平台ID直取头像：网易读详情、QQ 按官方直链构造、酷狗读详情、酷我按名字回查
   * 传输/业务失败抛带源归属的 ArtistAvatarNetworkError；身份不存在返回 null
   */
  const resolvePreferredAvatar = async (
    known: KnownArtistIdentity,
    hint?: ArtistAvatarKnownHint,
  ): Promise<ArtistAvatarCandidate | null> => {
    const source = sources.find((candidate) => candidate.platform === known.platform);
    if (!source) return null;
    return source.resolveKnown(known, hint);
  };

  return { searchArtistAvatarCandidates, resolvePreferredAvatar };
};

/** 主进程默认 provider 单例，首次调用才动态加载真实 adapter，模块加载不引入 electron */
let sharedProviders: ArtistAvatarProviders | null = null;

/** 默认 provider（绑定 callNetease / callQQMusic / callKugou / callKuwo） */
export const getArtistAvatarProviders = (): ArtistAvatarProviders => {
  if (!sharedProviders) {
    const apis: ArtistAvatarApis = {
      netease: (name, params) =>
        import("@main/apis/netease").then((m) => m.callNetease(name, params)),
      qq: (name, params) => import("@main/apis/qqmusic").then((m) => m.callQQMusic(name, params)),
      kugou: (name, params) => import("@main/apis/kugou").then((m) => m.callKugou(name, params)),
      kuwo: (name, params) => import("@main/apis/kuwo").then((m) => m.callKuwo(name, params)),
    };
    sharedProviders = createArtistAvatarProviders(apis);
  }
  return sharedProviders;
};

/**
 * 按代表歌曲/专辑搜索并核对官方平台头像候选
 * @param request - 歌手名、本地别名与代表曲目/专辑；sourceMode both 时所有源并列
 * @returns 候选列表；歧义时 resolved 缺省且 ambiguous 为 true
 */
export const searchArtistAvatarCandidates = (
  request: ArtistAvatarSearchRequestEx,
): Promise<ArtistAvatarProviderResult> =>
  getArtistAvatarProviders().searchArtistAvatarCandidates(request);

/**
 * 收藏 known 平台ID直取头像，仅同 (platform, id) 复用
 * @param known - 平台与平台歌手 ID
 * @param hint - 名字提示（酷我回查需要；其余源忽略）
 * @returns 候选，不可解析返回 null
 */
export const resolvePreferredAvatar = (
  known: KnownArtistIdentity,
  hint?: ArtistAvatarKnownHint,
): Promise<ArtistAvatarCandidate | null> =>
  getArtistAvatarProviders().resolvePreferredAvatar(known, hint);
