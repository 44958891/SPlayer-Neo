// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock("electron", () => ({ net: { fetch: fetchMock } }));

import { fetchBytes } from "./fetchBytes";

/** PNG 文件头 */
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** JPEG 文件头 */
const JPEG = [0xff, 0xd8, 0xff, 0xe0];

/**
 * 构造模拟响应
 * @param body - 响应体
 * @param type - content-type
 * @returns Response 形态对象
 */
const mockResponse = (body: Uint8Array | string, type?: string): Response => {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  const headers = new Headers(type ? { "content-type": type } : {});
  return new Response(bytes as BodyInit, { headers });
};

beforeEach(() => {
  fetchMock.mockReset();
});

describe("fetchBytes requireImage 校验", () => {
  it("text/html / application/json 类型直接拒绝", async () => {
    fetchMock.mockResolvedValue(mockResponse("<html>ok</html>", "text/html"));
    await expect(fetchBytes("https://x/y", { requireImage: true })).resolves.toBeNull();

    fetchMock.mockResolvedValue(mockResponse("{}", "application/json"));
    await expect(fetchBytes("https://x/y", { requireImage: true })).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("缺失 content-type 的图片字节按魔数放行", async () => {
    fetchMock.mockResolvedValue(mockResponse(new Uint8Array(PNG)));
    const buf = await fetchBytes("https://x/y", { requireImage: true });
    expect(buf).toBeInstanceOf(Buffer);
    expect(buf?.length).toBe(PNG.length);
  });

  it("缺失 content-type 的非图片字节按魔数拒绝", async () => {
    fetchMock.mockResolvedValue(mockResponse('{"secret":"intranet"}'));
    await expect(fetchBytes("https://x/y", { requireImage: true })).resolves.toBeNull();
  });

  it("octet-stream 的 JPEG 放行，octet-stream 的文本拒绝", async () => {
    fetchMock.mockResolvedValue(mockResponse(new Uint8Array(JPEG), "application/octet-stream"));
    await expect(fetchBytes("https://x/y", { requireImage: true })).resolves.toBeInstanceOf(Buffer);

    fetchMock.mockResolvedValue(mockResponse("plain text", "application/octet-stream"));
    await expect(fetchBytes("https://x/y", { requireImage: true })).resolves.toBeNull();
  });

  it("声明 image/* 时不做魔数校验，行为与原先一致", async () => {
    fetchMock.mockResolvedValue(mockResponse("svg-bytes", "image/svg+xml"));
    await expect(fetchBytes("https://x/y", { requireImage: true })).resolves.toBeInstanceOf(Buffer);
  });

  it("常见图片魔数均可识别", async () => {
    const cases: number[][] = [
      PNG,
      JPEG,
      [0x47, 0x49, 0x46, 0x38, 0x39, 0x61], // GIF89a
      [0x42, 0x4d, 0x00, 0x00], // BMP
      [0x00, 0x00, 0x01, 0x00, 0x01, 0x00], // ICO
      [0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50], // WEBP
      [0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66], // AVIF ftyp
    ];
    for (const bytes of cases) {
      fetchMock.mockResolvedValueOnce(mockResponse(new Uint8Array(bytes)));
      await expect(fetchBytes("https://x/y", { requireImage: true })).resolves.toBeInstanceOf(
        Buffer,
      );
    }
  });

  it("魔数在第二个分块出现时同样放行", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([0x89]));
        controller.enqueue(new Uint8Array([0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        controller.close();
      },
    });
    fetchMock.mockResolvedValue(new Response(stream as BodyInit));
    await expect(fetchBytes("https://x/y", { requireImage: true })).resolves.toBeInstanceOf(Buffer);
  });

  it("不开启 requireImage 时行为不受影响", async () => {
    fetchMock.mockResolvedValue(mockResponse('{"any":"thing"}', "application/json"));
    const buf = await fetchBytes("https://x/y");
    expect(buf).toBeInstanceOf(Buffer);
  });

  it("超 MAX_BYTES 的响应提前断开", async () => {
    const big = new Uint8Array(5 * 1024 * 1024 + 1).fill(0x41);
    fetchMock.mockResolvedValue(mockResponse(big, "text/html"));
    await expect(fetchBytes("https://x/y", { requireImage: true })).resolves.toBeNull();
  });
});
