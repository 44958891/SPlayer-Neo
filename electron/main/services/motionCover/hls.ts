/**
 * HLS 播放列表严格解析（动态封面专用）
 *
 * master 播放列表存在任何音频 rendition（EXT-X-MEDIA TYPE=AUDIO 或 variant 携带
 * AUDIO 分组）即拒绝；视频编码白名单外的任何 codec 均视为无法确认无声；
 * media playlist 仅接受未加密、无 byterange、带 EXT-X-MAP 的 VOD 纯视频清单，
 * 结构存疑一律返回 null，由调用方按"无法确认无声"回退静态封面
 */

/** 选中 variant 的 master 解析结果 */
export interface HlsMasterResult {
  /** 选中（最高带宽）的 variant 播放列表地址，可能为相对路径 */
  variantUri: string;
}

/** media playlist 解析结果 */
export interface HlsMediaResult {
  /** 初始化段地址（fMP4 EXT-X-MAP），可能为相对路径 */
  initUri: string;
  /** 按顺序排列的分段地址，可能为相对路径 */
  segmentUris: string[];
}

/** 行数上限，防超长输入拖垮解析 */
const MAX_LINES = 2000;

/** 允许的视频 codec 前缀，其余（mp4a/ac-3/ec-3/opus/flac 等）一律视为含音轨 */
const VIDEO_CODEC_PATTERN = /^(avc1|avc3|hvc1|hevc|vp9|vp09|av01)/i;

/**
 * 解析一行 HLS 属性串为键值表（#EXT-X-XXX:KEY=VALUE,KEY="V,V"）
 * @param line - 属性行（含标签前缀）
 * @returns 属性表；结构异常时 null
 */
const parseAttributes = (line: string): Map<string, string> | null => {
  const colon = line.indexOf(":");
  if (colon < 0) return null;
  const attrs = new Map<string, string>();
  let key = "";
  let value = "";
  let inKey = true;
  let inQuotes = false;
  const flush = (): boolean => {
    if (!key) return false;
    attrs.set(key.trim().toUpperCase(), inQuotes ? value : value.trim());
    return true;
  };
  for (let i = colon + 1; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') inQuotes = false;
      else value += ch;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === "=" && inKey) {
      inKey = false;
    } else if (ch === "," && !inKey) {
      if (!flush()) return null;
      key = "";
      value = "";
      inKey = true;
    } else {
      if (inKey) key += ch;
      else value += ch;
    }
  }
  if (!flush()) return null;
  return attrs;
};

/**
 * 解析 master 播放列表：拒绝音频 rendition 与非纯视频 codec，选中最高带宽 variant
 * @param text - master 播放列表文本
 * @returns 解析结果；存在音频轨、编码不可确认或无合规 variant 时 null
 */
export const parseHlsMaster = (text: string): HlsMasterResult | null => {
  const lines = text.split(/\r?\n/);
  if (lines.length > MAX_LINES) return null;
  let index = 0;
  while (index < lines.length && !lines[index].trim()) index++;
  if (lines[index]?.trim() !== "#EXTM3U") return null;
  let pending: Map<string, string> | null = null;
  let best: { uri: string; bandwidth: number } | null = null;
  for (; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = parseAttributes(line);
      if (!attrs) return null;
      // 任何音频 rendition 都说明该 HLS 含音轨
      if (attrs.get("TYPE")?.toUpperCase() === "AUDIO") return null;
      continue;
    }
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      if (pending) return null;
      pending = parseAttributes(line);
      if (!pending) return null;
      continue;
    }
    if (line.startsWith("#")) continue;
    if (!pending) continue;
    const codecs = pending.get("CODECS");
    if (!codecs || pending.has("AUDIO")) return null;
    for (const codec of codecs.split(",")) {
      if (!VIDEO_CODEC_PATTERN.test(codec.trim())) return null;
    }
    const bandwidth = Number(pending.get("BANDWIDTH") ?? 0) || 0;
    if (!best || bandwidth > best.bandwidth) best = { uri: line, bandwidth };
    pending = null;
  }
  return best ? { variantUri: best.uri } : null;
};

/**
 * 解析 media playlist：仅接受未加密、无 byterange、带 EXT-X-MAP 的 VOD 清单
 * @param text - media playlist 文本
 * @returns 解析结果；加密、byterange、无初始化段、非 VOD 或无分段时 null
 */
export const parseHlsMedia = (text: string): HlsMediaResult | null => {
  const lines = text.split(/\r?\n/);
  if (lines.length > MAX_LINES) return null;
  let index = 0;
  while (index < lines.length && !lines[index].trim()) index++;
  if (lines[index]?.trim() !== "#EXTM3U") return null;
  let initUri: string | null = null;
  let pendingExtInf = false;
  let ended = false;
  const segmentUris: string[] = [];
  for (; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      // master 不会作为 media playlist 解析，混入即视为结构不可确认
      if (line.startsWith("#EXT-X-STREAM-INF")) return null;
      if (line.startsWith("#EXT-X-KEY:") || line.startsWith("#EXT-X-SESSION-KEY:")) {
        const attrs = parseAttributes(line);
        if (!attrs) return null;
        // 缺省 METHOD 按 NONE 处理，显式非 NONE 一律视为受保护内容
        if (attrs.has("METHOD") && attrs.get("METHOD")?.toUpperCase() !== "NONE") return null;
        continue;
      }
      if (line.startsWith("#EXT-X-MAP:")) {
        if (initUri || ended) return null;
        const attrs = parseAttributes(line);
        const uri = attrs?.get("URI");
        if (!uri) return null;
        initUri = uri;
        continue;
      }
      if (line.startsWith("#EXT-X-BYTERANGE") || line.startsWith("#EXT-X-I-FRAMES-ONLY")) {
        return null;
      }
      if (line.startsWith("#EXT-X-ENDLIST")) {
        ended = true;
        continue;
      }
      if (line.startsWith("#EXTINF:")) {
        pendingExtInf = true;
        continue;
      }
      continue;
    }
    // 分段 URI 必须紧跟 EXTINF，维护 EXTINF 与分段一一对应
    if (!pendingExtInf) return null;
    pendingExtInf = false;
    segmentUris.push(line);
  }
  return ended && initUri && segmentUris.length > 0 ? { initUri, segmentUris } : null;
};
