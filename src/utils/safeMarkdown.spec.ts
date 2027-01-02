import { describe, expect, it } from "vitest";
import { renderSafeMarkdown } from "./safeMarkdown";

/** 任意真实标签上都不允许出现事件属性（转义后的可见文本不算） */
const expectNoEventHandlers = (html: string): void => {
  expect(html).not.toMatch(/<[a-z][^>]*\son[a-z]+\s*=/i);
};

describe("renderSafeMarkdown 远端公告安全渲染", () => {
  it("原始 HTML 被转义，脚本与事件属性不再构成标签", () => {
    const html = renderSafeMarkdown(
      "hello <script>alert(1)</script><img src=x onerror=alert(1)> <svg onload=alert(1)>",
    );
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<svg");
    expectNoEventHandlers(html);
    expect(html).toContain("&lt;script&gt;");
  });

  it("javascript:/data: 链接被退化为纯文本，仅保留链接文字", () => {
    const html = renderSafeMarkdown("[点我](javascript:alert(1)) [x](data:text/html,bad)");
    expect(html).not.toContain("<a ");
    expect(html).toContain("点我");
    expect(html).toContain("x");
  });

  it("http(s) 链接保留并附加 rel/target，锚内格式不丢失", () => {
    const html = renderSafeMarkdown("[**官网**](https://example.com/a?x=1&y=2)");
    expect(html).toContain('<a href="https://example.com/a?x=1&amp;y=2"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("<strong>官网</strong>");
  });

  it("危险图源被移除，https 图源保留", () => {
    const html = renderSafeMarkdown(
      "![bad](javascript:alert(1))\n\n![good](https://example.com/c.png)",
    );
    const imgs = html.match(/<img[^>]*>/g) ?? [];
    expect(imgs).toHaveLength(1);
    expect(imgs[0]).toContain('src="https://example.com/c.png"');
    expect(html).not.toContain("javascript:");
  });

  it("带 title 的链接注入引号无法逃逸属性", () => {
    const html = renderSafeMarkdown('[a](https://e.com "t" onmouseover=alert(1))');
    expectNoEventHandlers(html);
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((match) => match[1]);
    for (const href of hrefs) expect(href).toMatch(/^https?:\/\//i);
  });

  it("常规 Markdown 结构不受影响", () => {
    const html = renderSafeMarkdown("# 标题\n\n正文 **加粗** 与 `code`\n\n- 列表项");
    expect(html).toContain("<h1>标题</h1>");
    expect(html).toContain("<strong>加粗</strong>");
    expect(html).toContain("<code>code</code>");
    expect(html).toContain("<li>列表项</li>");
  });

  it("协议相对与空链接按危险处理", () => {
    const html = renderSafeMarkdown('[a](//evil.com) [b]("") [c](/local/path)');
    expect(html).not.toContain("<a ");
    expect(html).toContain("a");
    expect(html).toContain("c");
  });
});
