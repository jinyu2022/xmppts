import { describe, expect, it } from "vitest";
import {
  arrayBufToBase64,
  generateSecureNonce,
  utf8ToBase64,
} from "../lib/bytes";

describe("bytes 工具函数", () => {
  it("arrayBufToBase64 编码字节数组", () => {
    expect(arrayBufToBase64(new Uint8Array([1, 2, 3]).buffer)).toBe("AQID");
    expect(arrayBufToBase64(new Uint8Array([]).buffer)).toBe("");
  });

  it("utf8ToBase64 编码非 ASCII 文本", () => {
    const text = "päss";
    const binary = atob(utf8ToBase64(text));
    const bytes = Uint8Array.from(binary, (character) =>
      character.charCodeAt(0),
    );
    expect(new TextDecoder().decode(bytes)).toBe(text);
  });

  it("generateSecureNonce 生成指定长度的随机 base64", () => {
    expect(atob(generateSecureNonce()).length).toBe(16);
    expect(atob(generateSecureNonce(32)).length).toBe(32);
    expect(generateSecureNonce(16)).not.toBe(generateSecureNonce(16));
  });
});
