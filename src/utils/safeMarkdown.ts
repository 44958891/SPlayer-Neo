import { marked } from "marked";

/** 仅放行绝对 http(s) 链接，拒绝 javascript:/data:/协议相对等危险目标 */
const SAFE_URL_PATTERN = /^https?:\/\//i;

/**
 * 转义文本中的 HTML 特殊字符，使远端公告内的原始 HTML 失去结构与事件能力
 * @param raw - 原始文本
 * @returns 转义后的文本
 */
const escapeHtml = (raw: string): string =>
  raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/**
 * 清理转换结果中的 <a>：仅保留 http(s) 链接并补充 rel/target，其余退化为纯文本
 *
 * 输入已整体转义，属性值内不可能出现原始引号，按属性正则提取是可靠的
 * @param html - Markdown 转换得到的 HTML
 * @returns 链接已按协议白名单清理的 HTML
 */
const sanitizeAnchors = (html: string): string =>
  html.replace(/<a\s[^>]*?href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_match, href, text) =>
    SAFE_URL_PATTERN.test(href)
      ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>`
      : text,
  );

/**
 * 清理转换结果中的 <img>：仅保留 http(s) 图源，其余整段移除
 * @param html - Markdown 转换得到的 HTML
 * @returns 图片已按协议白名单清理的 HTML
 */
const sanitizeImages = (html: string): string =>
  html.replace(/<img\s[^>]*?src="([^"]*)"[^>]*>/gi, (match, src) =>
    SAFE_URL_PATTERN.test(src) ? match : "",
  );

/**
 * 将远端 Markdown 公告渲染为安全 HTML
 *
 * 先严格转义全部原始 HTML（脚本、事件属性、SVG 失效），再经 Markdown 转换，
 * 最后仅放行 http(s) 的链接与图片，供 v-html 展示
 * @param raw - 远端 Markdown 文本
 * @returns 仅含安全标签与 http(s) 资源的 HTML
 */
export const renderSafeMarkdown = (raw: string): string => {
  const html = marked.parse(escapeHtml(raw), { async: false }) as string;
  return sanitizeImages(sanitizeAnchors(html));
};
