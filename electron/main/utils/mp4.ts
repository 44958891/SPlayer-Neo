/**
 * ISO BMFF（MP4）容器轨道探测
 *
 * 严格按 moov → trak → mdia → hdlr 链路解析：每个 trak 必须恰好一个 mdia、
 * 一个 hdlr；不支持的嵌套与未知容器不下钻。结构异常（截断、越界、多 moov、
 * trak 缺 hdlr）返回 null，调用方必须把 null 当作"无法确认"处理
 */

/** 探测结果 */
export interface Mp4ProbeResult {
  /** 全部 trak 的 hdlr handler_type（如 vide / soun） */
  handlers: string[];
  /** mdat 累计字节数，用于确认包含实际媒体数据而非仅有描述信息 */
  mediaBytes: number;
}

/** box 遍历数量上限，防畸形文件拖垮解析 */
const MAX_BOXES = 512;

/** 缓存文件名的成品格式（20 位十六进制 + .mp4），其余一律视为非法内容 */

interface BoxInfo {
  type: string;
  bodyStart: number;
  bodyEnd: number;
}

interface WalkState {
  count: number;
  moov: number;
  mediaBytes: number;
  handlers: string[];
}

/**
 * 读取 box 头的 4 字节类型码
 * @param data - 数据
 * @param offset - 类型码起始偏移
 * @returns 可打印 ASCII 类型码，非法字节返回 null
 */
const readType = (data: Uint8Array, offset: number): string | null => {
  let type = "";
  for (let i = 0; i < 4; i++) {
    const byte = data[offset + i];
    if (byte === undefined || byte < 0x20 || byte > 0x7e) return null;
    type += String.fromCharCode(byte);
  }
  return type;
};

/**
 * 读取大端 u32
 * @param data - 数据
 * @param offset - 起始偏移
 * @returns 数值
 */
const readU32 = (data: Uint8Array, offset: number): number =>
  ((data[offset] << 24) | (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3]) >>>
  0;

/**
 * 解析单个 box 头
 * @param data - 数据
 * @param offset - box 起始偏移
 * @param end - 所在层级结束偏移（不含）
 * @returns box 信息；头非法或越界返回 null
 */
const readBoxHeader = (data: Uint8Array, offset: number, end: number): BoxInfo | null => {
  if (offset + 8 > end) return null;
  let size = readU32(data, offset);
  let header = 8;
  if (size === 1) {
    if (offset + 16 > end) return null;
    let big = 0n;
    for (let i = 0; i < 8; i++) big = (big << 8n) | BigInt(data[offset + 8 + i]);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    size = Number(big);
    header = 16;
  } else if (size === 0) {
    // 到层级末尾，仅顶层合法
    if (end !== data.length) return null;
    size = end - offset;
  }
  if (size < header || offset + size > end) return null;
  const type = readType(data, offset + 4);
  if (!type) return null;
  return { type, bodyStart: offset + header, bodyEnd: offset + size };
};

/**
 * 遍历一个层级的全部子 box
 * @param data - 数据
 * @param start - 起始偏移
 * @param end - 结束偏移（不含）
 * @param state - 累计状态
 * @param visit - 单 box 访问回调，返回 false 表示结构非法
 * @returns 结构是否完整合法
 */
const walkLevel = (
  data: Uint8Array,
  start: number,
  end: number,
  state: WalkState,
  visit: (box: BoxInfo) => boolean,
): boolean => {
  let offset = start;
  while (offset < end) {
    if (++state.count > MAX_BOXES) return false;
    const box = readBoxHeader(data, offset, end);
    if (!box) return false;
    if (!visit(box)) return false;
    offset = box.bodyEnd;
  }
  return offset === end;
};

/**
 * 解析 mdia 层：必须恰好一个 hdlr，且其 handler_type 在 box 边界内
 * @param data - 数据
 * @param start - 起始偏移
 * @param end - 结束偏移（不含）
 * @param state - 累计状态
 * @returns 结构是否合法
 */
const walkMdia = (data: Uint8Array, start: number, end: number, state: WalkState): boolean => {
  let hdlrCount = 0;
  const ok = walkLevel(data, start, end, state, (box) => {
    if (box.type !== "hdlr") return true;
    if (++hdlrCount > 1) return false;
    // hdlr body：version+flags(4) + pre_defined(4) + handler_type(4)，越出本 box 即非法
    if (box.bodyStart + 12 > box.bodyEnd) return false;
    const handler = readType(data, box.bodyStart + 8);
    if (!handler) return false;
    state.handlers.push(handler);
    return true;
  });
  return ok && hdlrCount === 1;
};

/**
 * 解析 trak 层：必须恰好一个 mdia
 * @param data - 数据
 * @param start - 起始偏移
 * @param end - 结束偏移（不含）
 * @param state - 累计状态
 * @returns 结构是否合法
 */
const walkTrak = (data: Uint8Array, start: number, end: number, state: WalkState): boolean => {
  let mdiaCount = 0;
  const ok = walkLevel(data, start, end, state, (box) => {
    if (box.type !== "mdia") return true;
    if (++mdiaCount > 1) return false;
    return walkMdia(data, box.bodyStart, box.bodyEnd, state);
  });
  return ok && mdiaCount === 1;
};

/**
 * 解析 moov 层：至少一个 trak，trak 之外的非预期容器不下钻
 * @param data - 数据
 * @param start - 起始偏移
 * @param end - 结束偏移（不含）
 * @param state - 累计状态
 * @returns 结构是否合法
 */
const walkMoov = (data: Uint8Array, start: number, end: number, state: WalkState): boolean => {
  let trakCount = 0;
  const ok = walkLevel(data, start, end, state, (box) => {
    if (box.type !== "trak") return true;
    trakCount++;
    return walkTrak(data, box.bodyStart, box.bodyEnd, state);
  });
  return ok && trakCount > 0;
};

/**
 * 探测 MP4 容器的轨道类型
 * @param data - 完整文件字节
 * @returns 轨道信息；结构不合法时 null
 */
export const probeMp4Tracks = (data: Uint8Array): Mp4ProbeResult | null => {
  if (data.length < 8) return null;
  const state: WalkState = { count: 0, moov: 0, mediaBytes: 0, handlers: [] };
  const ok = walkLevel(data, 0, data.length, state, (box) => {
    if (box.type === "moov") {
      // 拼接出的多 moov 文件无法用单一轨道集合描述，直接判非法
      if (++state.moov > 1) return false;
      return walkMoov(data, box.bodyStart, box.bodyEnd, state);
    }
    if (box.type === "mdat") {
      state.mediaBytes += box.bodyEnd - box.bodyStart;
    }
    return true;
  });
  if (!ok || state.moov !== 1) return null;
  return { handlers: state.handlers, mediaBytes: state.mediaBytes };
};

/**
 * 判定探测结果是否为确认无声的纯视频
 * @param probe - 探测结果
 * @returns 至少一条视频轨、全部轨道均为 vide 且含实际媒体数据时 true
 */
export const isSilentVideoProbe = (probe: Mp4ProbeResult | null): probe is Mp4ProbeResult =>
  !!probe &&
  probe.handlers.length > 0 &&
  probe.handlers.every((h) => h === "vide") &&
  probe.mediaBytes > 0;
