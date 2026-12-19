/** 通用字节编码与随机数工具（与具体协议无关）。 */

/**
 * 将字节缓冲区编码为 Base64。
 * 逐字节拼成二进制字符串再 btoa，避免 apply 展开大数组触发参数上限。
 */
export function arrayBufToBase64(buf: ArrayBufferLike): string {
  let binary = "";
  for (const byte of new Uint8Array(buf)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** 将 UTF-8 字符串编码为 Base64。 */
export function utf8ToBase64(text: string): string {
  return arrayBufToBase64(new TextEncoder().encode(text).buffer);
}

/**
 * 生成指定字节长度的随机数，并编码为 Base64 字符串。
 *
 * @param length 随机字节数，默认为 16
 */
export function generateSecureNonce(length = 16): string {
  const array = new Uint8Array(length);
  return arrayBufToBase64(crypto.getRandomValues(array).buffer);
}
