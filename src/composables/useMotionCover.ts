import type { MotionCoverApi, MotionCoverSourceId } from "@shared/types/motionCover";
import { useMediaStore } from "@/stores/media";
import { useStatusStore } from "@/stores/status";
import { useSettingsStore } from "@/stores/settings";

/** 已声明支持的动态封面来源（静态实现 + 无声 fixture 验证）；未声明来源不进入 UI 选项 */
export const AVAILABLE_MOTION_COVER_SOURCES: readonly MotionCoverSourceId[] = ["netease", "apple"];

/** preload motionCover 桥接；preload 声明落地前此处为唯一前端适配点 */
const bridge = (): MotionCoverApi | null =>
  (window.api as unknown as { motionCover?: MotionCoverApi } | undefined)?.motionCover ?? null;

let seq = 0;

/**
 * 生成请求标识；切歌/隐藏后以同标识 cancel 可中止旧请求
 * @returns 请求标识字符串
 */
const nextRequestId = (): string => `motion-cover-${++seq}`;

/**
 * 播放页无声动态封面：仅在真实大播放器可见且设置开启时按曲请求，
 * 视频静音纯视觉，跟随播放暂停，隐藏/失效即刻同步释放；
 * 切歌/隐藏/设置变化/unmount 均取消旧请求并以 epoch 防晚到覆盖；
 * 结果 URL 与当前一致则保留视频不重建，不同则交叉切换；不做前端地址缓存
 * @returns motionSrc 视频地址、motionReady 首帧就绪、事件回调
 */
export const useMotionCover = () => {
  const media = useMediaStore();
  const status = useStatusStore();
  const settings = useSettingsStore();

  const motionSrc = shallowRef<string | null>(null);
  const motionReady = ref(false);
  // 由函数 ref 与 loadeddata 事件 currentTarget 双路注册，不依赖 template ref 魔法字符串
  const videoRef = shallowRef<HTMLVideoElement | null>(null);
  const visibility = useDocumentVisibility();
  let epoch = 0;
  /** 进行中请求的标识，被接替或完成后清空 */
  let currentRequestId: string | null = null;
  /** 视频加载失败后是否已重试过，限制重取只发生一次避免 error 循环 */
  let errorRetried = false;

  /** 加载中的歌曲使用队列当前项兜底，与静态封面展示一致 */
  const displayTrack = computed(() => media.track ?? status.currentTrack);

  /** 完整曲目身份：跨平台同 id 曲目不会串用 */
  const identity = computed(() => {
    const track = displayTrack.value;
    return track ? `${track.source}:${track.id}:${track.album?.id ?? ""}` : null;
  });

  /** 动态封面请求条件：设置开启、大播放器展开、页面可见、曲目就绪 */
  const motionActive = computed(
    () =>
      settings.system.motionCover?.enabled === true &&
      status.isPlayerExpanded &&
      visibility.value === "visible" &&
      !status.trackLoading &&
      !!displayTrack.value,
  );

  /**
   * 取消进行中的请求；结果尚未到达即被接替时同样走此路径
   */
  const cancelCurrent = (): void => {
    if (!currentRequestId) return;
    const id = currentRequestId;
    currentRequestId = null;
    void bridge()
      ?.cancel(id)
      .catch(() => {});
  };

  /**
   * 视频离场后立即释放解码器与缓冲，不等 GC、不等过渡动画
   * @param el - 离场的视频元素，元素未挂载时为 null
   */
  const releaseVideo = (el?: Element | null): void => {
    const video = el as HTMLVideoElement | null | undefined;
    if (!video) return;
    video.pause();
    video.removeAttribute("src");
    video.load();
  };

  /**
   * 清空当前动态封面、同步释放视频、取消在途请求并递增 epoch 使晚到结果失效
   */
  const resetMotion = (): void => {
    epoch++;
    cancelCurrent();
    releaseVideo(videoRef.value);
    motionSrc.value = null;
    motionReady.value = false;
  };

  /**
   * 按当前状态请求当前曲目的动态封面；动态封面按曲返回，
   * 请求后若 URL 与现有一致则保留原视频，避免同资源重建闪烁
   */
  const requestMotion = async (): Promise<void> => {
    cancelCurrent();
    const reqEpoch = ++epoch;
    const track = displayTrack.value;
    if (!motionActive.value || !track) {
      resetMotion();
      return;
    }
    const requestId = nextRequestId();
    currentRequestId = requestId;
    const result = await bridge()
      ?.resolve(toRaw(track), requestId)
      .catch(() => null);
    if (currentRequestId === requestId) currentRequestId = null;
    // epoch 守卫：被接替或已重置的晚到结果直接丢弃
    if (reqEpoch !== epoch) return;
    // 当前请求未命中：必须清掉上一首残留视频与 ready，回退静态
    if (!result?.url) {
      resetMotion();
      return;
    }
    if (motionSrc.value !== result.url) {
      motionReady.value = false;
      motionSrc.value = result.url;
    }
    // URL 相同：保留现有元素与 ready 不动，避免同资源重建闪烁
  };

  watch(
    [motionActive, identity, () => settings.system.motionCover?.sourcePriority],
    () => {
      errorRetried = false;
      void requestMotion();
    },
    { immediate: true },
  );

  // 跟随播放暂停；视频静音纯视觉，不参与音频
  watch([videoRef, () => status.isPlaying], ([video, playing]) => {
    if (!video) return;
    if (playing) playCurrent(video);
    else video.pause();
  });

  /**
   * 尝试播放并观察拒绝结果：仅当失败者仍是当前元素才回退静态，
   * 旧元素换源导致的 AbortError 属正常竞态不回退
   * @param video - 目标视频元素
   */
  const playCurrent = (video: HTMLVideoElement): void => {
    video.play().catch((err: unknown) => {
      if (import.meta.env.DEV) {
        console.warn(
          "[motion-cover] play rejected:",
          err instanceof Error ? `${err.name}: ${err.message}` : err,
          "visibility:",
          visibility.value,
        );
      }
      if (videoRef.value === video) failCurrent();
    });
  };

  /**
   * 函数 ref：显式注册真实视频元素，卸载时置空
   * @param el - 模板回调传入的元素
   */
  const setVideoRef = (el: unknown): void => {
    videoRef.value = (el as HTMLVideoElement | null) ?? null;
  };

  /**
   * 首帧就绪：以事件 currentTarget 为权威元素来源注册，
   * 置可见标记，并在音乐播放中时补一次手动播放，
   * 覆盖换源后 watch 依赖未变化导致的自动播放缺失
   * @param event - loadeddata 事件
   */
  const onVideoReady = (event?: Event): void => {
    const video = (event?.currentTarget ?? videoRef.value) as HTMLVideoElement | null;
    if (video) videoRef.value = video;
    motionReady.value = true;
    if (videoRef.value && status.isPlaying) playCurrent(videoRef.value);
  };

  /**
   * 视频加载失败或播放被拒：立即释放并回退静态（首帧不冒充动态封面），
   * 仍处于可见开启状态时允许重取一次，之后停止避免反复失败
   */
  const failCurrent = (): void => {
    resetMotion();
    if (!errorRetried && motionActive.value) {
      errorRetried = true;
      void requestMotion();
    }
  };

  const onVideoError = (): void => {
    failCurrent();
  };

  // DEV 诊断：页面可见性变化明示，便于排查隐藏触发的暂停/回退
  if (import.meta.env.DEV) {
    watch(visibility, (state) => console.info("[motion-cover] visibility:", state));
  }

  onBeforeUnmount(() => {
    resetMotion();
    releaseVideo(videoRef.value);
  });

  return {
    motionSrc,
    motionReady,
    setVideoRef,
    onVideoReady,
    onVideoError,
    releaseVideo,
  };
};
