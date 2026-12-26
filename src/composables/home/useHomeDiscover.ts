import type { MaybeRefOrGetter, Ref, ShallowRef } from "vue";
import type { CoverItem } from "@/types/artist";
import type { Platform } from "@shared/types/platform";
import { useUserStore } from "@/stores/user";
import { fetchRadarPlaylists, fetchArtists } from "@/apis/recommend/netease";
import { fetchDiscoveryPlaylists, type DiscoveryPlaylist } from "@/apis/recommend/discovery";
import {
  DISCOVERY_GENRE_OPTIONS,
  normalizeDiscoveryGenre,
  type DiscoveryGenre,
} from "@/utils/discoveryGenre";

/** 各区块缓存有效期 */
const CACHE_TTL = 30 * 60 * 1000;
/** 发现区零新内容后的重试冷却，期内不再发请求 */
const RETRY_COOLDOWN = 60 * 1000;

/** 雷达 / 歌手的模块缓存 */
interface OthersCache {
  /** 缓存写入时间 */
  at: number;
  /** 缓存归属的用户 uid，未登录为 null，换号视为失效 */
  uid: number | null;
  radar: CoverItem[];
  artists: CoverItem[];
}

/** 其余区块模块缓存，仅保留当前一份，跨页面 / 重新挂载复用 */
let othersCache: OthersCache | null = null;
/** 其余区块在途请求，同 uid 同代次的重复调用合流，防 onMounted 与切号 watch 并发 */
let othersInflight: { uid: number | null; gen: number; promise: Promise<void> } | null = null;

/** 账号代次：uid 每次变化自增，A→B→A 回切后旧代次的迟到响应按代次失效 */
let uidGeneration = 0;

/** 单风格发现区缓存桶：列表、时间戳与请求状态均按风格隔离 */
interface GenreBucket {
  /** 该风格当前列表，跨挂载 / 跨实例复用 */
  items: ShallowRef<DiscoveryPlaylist[]>;
  /** 缓存写入时间，0 表示尚无有效缓存 */
  at: number;
  /** 最近一次零新内容时间，冷却期内不再重试 */
  failedAt: number;
  /** 最近一次成功结果的不可用平台，切风格时随桶恢复，完全失败时清空 */
  unavailable: Ref<Platform[]>;
  /** 该风格失败提示（i18n key），产出新内容后清空，由 Home 映射显示 */
  error: Ref<string | null>;
  /** 该风格请求进行中 */
  loading: Ref<boolean>;
  /** 该风格在途单飞请求，ensure / refresh 合流共享同一结果 */
  inflight: Promise<boolean> | null;
  /** 在途请求是否由 force 发起；普通请求在途时 force 改为排队，不被在途吞掉 */
  inflightForce: boolean;
  /** 排队中的 force：等普通在途结束后立即强制重拉，期间后续 force / ensure 汇入 */
  queuedForce: Promise<boolean> | null;
}

/** 创建空白缓存桶 */
const createBucket = (): GenreBucket => ({
  items: shallowRef<DiscoveryPlaylist[]>([]),
  at: 0,
  failedAt: 0,
  unavailable: ref<Platform[]>([]),
  error: ref<string | null>(null),
  loading: ref(false),
  inflight: null,
  inflightForce: false,
  queuedForce: null,
});

/** 九个风格的固定缓存桶表：与 DiscoveryGenre 联合一一对应，跨实例共享且互不串扰 */
const buckets = Object.fromEntries(
  DISCOVERY_GENRE_OPTIONS.map(({ genre }): [DiscoveryGenre, GenreBucket] => [
    genre,
    createBucket(),
  ]),
) as Record<DiscoveryGenre, GenreBucket>;

/** 包裹拉取：失败记日志并回退空数组，单区块失败不影响整体 */
const safe = (label: string, task: Promise<CoverItem[]>): Promise<CoverItem[]> =>
  task.catch((error) => {
    console.warn(`[home] ${label} failed:`, error);
    return [];
  });

/**
 * 单风格发现区统一执行器：ensure 与 refresh 共用的单飞入口
 *
 * 请求发起即绑定风格 g（previous 取该风格自身旧列表，服务只以同风格旧项去重补齐），
 * 响应只写该风格缓存桶：切换风格的瞬间展示经实例 computed 立即指向新风格，
 * 在途的前风格响应不污染当前风格。freshCount > 0 视为成功（含部分平台失败）并
 * 刷新该风格缓存；零新内容不伪成功：保留该风格旧列表、不写新鲜 TTL、进入该风格
 * 重试冷却，平台全失败时提示 loadFailed / refreshFailed，无失败但无新内容时提示
 * unchanged / empty。TTL 与冷却按风格独立判定，各风格互不阻塞
 *
 * @param g - 目标风格，缓存读写 / 冷却 / 在途合流均按此风格隔离
 * @param force - true 跳过该风格缓存命中与失败冷却强制拉取
 * @returns 是否产出新内容（缓存命中为 true）
 */
const runDiscovery = (g: DiscoveryGenre, force: boolean): Promise<boolean> => {
  const bucket = buckets[g];
  // 已有排队中的 force：普通与 force 调用都汇入它（force 的强制重拉覆盖普通诉求）
  if (bucket.queuedForce) return bucket.queuedForce;
  if (bucket.inflight) {
    // 普通调用与任意在途合流（单飞）
    if (!force) return bucket.inflight;
    // 在途本身就是 force：同风格 refresh 去重
    if (bucket.inflightForce) return bucket.inflight;
    // 普通 ensure 在途：force 不被吞——排队单飞，等普通结束后立即强制重拉
    const prior = bucket.inflight;
    const tracked: Promise<boolean> = prior
      .catch(() => false)
      .then(() => {
        // 先清排队标记再重入，避免 runDiscovery 自引用排队 promise 造成死锁
        if (bucket.queuedForce === tracked) bucket.queuedForce = null;
        return runDiscovery(g, true);
      })
      .finally(() => {
        if (bucket.queuedForce === tracked) bucket.queuedForce = null;
      });
    bucket.queuedForce = tracked;
    return tracked;
  }
  const cached =
    bucket.at > 0 && bucket.items.value.length > 0 && Date.now() - bucket.at < CACHE_TTL;
  const cooling = bucket.failedAt > 0 && Date.now() - bucket.failedAt < RETRY_COOLDOWN;
  if (!force && (cached || cooling)) return Promise.resolve(cached);
  // previous 取该风格自身旧项：失败 / 不足时服务只以同风格旧数据保底，不跨风格补齐
  const previous = bucket.items.value;
  const hadItems = previous.length > 0;
  bucket.loading.value = true;
  const request = (async (): Promise<boolean> => {
    try {
      const result = await fetchDiscoveryPlaylists({ genre: g, previous });
      if (result.freshCount === 0) {
        bucket.failedAt = Date.now();
        bucket.unavailable.value = [];
        bucket.error.value =
          result.failedPlatforms.length > 0
            ? hadItems
              ? "home.discovery.refreshFailed"
              : "home.discovery.loadFailed"
            : hadItems
              ? "home.discovery.unchanged"
              : "home.discovery.empty";
        if (result.failedPlatforms.length > 0) {
          console.warn(`[home] discovery(${g}) failed on platforms:`, result.failedPlatforms);
        }
        return false;
      }
      bucket.items.value = result.items;
      bucket.at = Date.now();
      bucket.failedAt = 0;
      bucket.unavailable.value = result.failedPlatforms;
      bucket.error.value = null;
      return true;
    } catch (error) {
      bucket.failedAt = Date.now();
      bucket.unavailable.value = [];
      bucket.error.value = hadItems ? "home.discovery.refreshFailed" : "home.discovery.loadFailed";
      console.warn(
        `[home] discovery(${g}) request failed:`,
        error instanceof Error ? error.message : error,
      );
      return false;
    }
  })();
  const task: Promise<boolean> = request.finally(() => {
    bucket.loading.value = false;
    if (bucket.inflight === task) {
      bucket.inflight = null;
      bucket.inflightForce = false;
    }
  });
  bucket.inflight = task;
  bucket.inflightForce = force;
  return task;
};

/**
 * 首页推荐内容
 *
 * 「发现歌单」公开内容不依赖账号，按风格隔离缓存：九个风格各持独立桶
 * （列表 / TTL / 冷却 / 在途 / 排队 force），跨账号复用；实例经 computed
 * 指向当前风格桶，切风格立即切换展示并发起该风格的 ensure，不同实例
 * 不同风格互不串扰。「雷达 / 歌手」按用户 uid 隔离，30 分钟内重新挂载
 * 直接复用，登录态变化只重拉账号区块
 *
 * @param genre - 发现歌单目标风格，支持 ref / getter，非法持久值容错回退 all
 */
export const useHomeDiscover = (genre: MaybeRefOrGetter<DiscoveryGenre> = "all") => {
  const { t } = useI18n();
  const user = useUserStore();

  // —— 发现区（按风格隔离）——
  /** 容错后的当前风格：非法持久值回退 all，保证桶查找恒有效 */
  const currentGenre = computed<DiscoveryGenre>(() => normalizeDiscoveryGenre(toValue(genre)));
  /** 当前风格的缓存桶：每实例独立 computed，避免全局 active 导致不同实例串扰 */
  const currentBucket = computed<GenreBucket>(() => buckets[currentGenre.value]);

  /** 发现区当前风格列表（缓存即风格桶，跨挂载 / 跨实例复用） */
  const recommendPlaylists = computed(() => currentBucket.value.items.value);
  /** 发现区当前风格请求进行中 */
  const playlistsLoading = computed(() => currentBucket.value.loading.value);
  /** 发现区当前风格失败提示（i18n key） */
  const playlistsError = computed(() => currentBucket.value.error.value);
  /** 当前风格最近一次成功结果的不可用平台，完全失败时清空（由错误提示表达） */
  const unavailablePlatforms = computed(() => currentBucket.value.unavailable.value);

  // —— 雷达 / 歌手（保持原账号隔离逻辑）——
  /** 雷达歌单 */
  const radarPlaylists = shallowRef<CoverItem[]>([]);
  /** 歌手推荐 */
  const artists = shallowRef<CoverItem[]>([]);

  /** 推荐歌单标题 */
  const recommendTitle = computed(() => t("home.discovery.title"));
  /** 推荐歌单副标题 */
  const recommendSubtitle = computed(() => t("home.discovery.subtitle"));

  // 卸载后停止 watch 并不再回写雷达等实例状态；发现区为模块级共享缓存，照常更新
  let disposed = false;
  onScopeDispose(() => {
    disposed = true;
  });

  /** 当前登录用户 uid，未登录为 null */
  const currentUid = (): number | null => user.profile?.userId ?? null;

  /** 用缓存填充雷达 / 歌手 */
  const applyOthers = (data: OthersCache): void => {
    radarPlaylists.value = data.radar;
    artists.value = data.artists;
  };

  /**
   * 拉取雷达 / 歌手：30 分钟内重挂复用，雷达仅在登录后拉取且按 uid 隔离；
   * 同 uid 同代次的在途请求合流，避免 onMounted 与切号 watch 并发重复拉取
   * @param uid - 发起时的用户 uid，响应返回时 uid 或代次已变化则整体丢弃不写缓存
   */
  const loadOthers = (uid: number | null): Promise<void> => {
    const gen = uidGeneration;
    if (othersInflight && othersInflight.uid === uid && othersInflight.gen === gen) {
      return othersInflight.promise;
    }
    const task = (async (): Promise<void> => {
      if (othersCache && othersCache.uid === uid && Date.now() - othersCache.at < CACHE_TTL) {
        applyOthers(othersCache);
        return;
      }
      const [radar, artistList] = await Promise.all([
        uid !== null
          ? safe("radar playlists", fetchRadarPlaylists())
          : Promise.resolve<CoverItem[]>([]),
        safe("artists", fetchArtists()),
      ]);
      // 账号已切换或组件已卸载的迟到响应不写缓存不应用，由当前代次的拉取覆盖
      if (currentUid() !== uid || gen !== uidGeneration || disposed) return;
      othersCache = { at: Date.now(), uid, radar, artists: artistList };
      applyOthers(othersCache);
    })();
    othersInflight = { uid, gen, promise: task };
    // task 不会 reject（safe 包裹），完成后仅清理仍归属本次的在途记录
    void task.then(() => {
      if (othersInflight?.promise === task) othersInflight = null;
    });
    return task;
  };

  /**
   * 确保发现区当前风格有内容：命中缓存或冷却期内直接复用，否则发起拉取
   * @returns 是否产出新内容（缓存命中为 true）
   */
  const ensurePlaylists = (): Promise<boolean> => runDiscovery(currentGenre.value, false);

  /**
   * 仅强制刷新发现区当前风格：不被普通在途吞（排队等普通结束后强制重拉），
   * 产出新内容时替换该风格列表，零新内容保留旧列表并置错误状态
   * @returns 是否产出新内容
   */
  const refreshPlaylists = (): Promise<boolean> => runDiscovery(currentGenre.value, true);

  /**
   * 拉取全部首页区块：发现区走当前风格 ensure 单飞，其余区块按缓存复用
   * @returns 无返回值，失败经 playlistsError / 各区块空列表表达
   */
  const load = async (): Promise<void> => {
    await Promise.all([ensurePlaylists(), loadOthers(currentUid())]);
  };

  // 风格切换：展示经 currentBucket 已立即指向新风格缓存（或空列表），此处补一次
  // ensure（新风格有缓存 / 冷却中则不发网络）；watch 挂在实例 scope 上随卸载清理，
  // 非 immediate，根 load 与本 watch 不会重复发网络（在途请求经单飞合流兜底）
  watch(currentGenre, () => {
    void ensurePlaylists();
  });

  // 账号变化：立即清雷达避免等待期残留上一账号卡片，代次自增使旧响应失效，随后重拉
  watch(currentUid, () => {
    uidGeneration += 1;
    radarPlaylists.value = [];
    void load();
  });

  return {
    recommendPlaylists,
    recommendTitle,
    recommendSubtitle,
    radarPlaylists,
    artists,
    load,
    ensurePlaylists,
    refreshPlaylists,
    playlistsLoading,
    playlistsError,
    unavailablePlatforms,
  };
};
