import { arrayBufToBase64, generateSecureNonce, utf8ToBase64 } from "@/bytes";
import logger from "@/log";

const log = logger.getLogger("scram");

/** 各 SCRAM 机制使用的哈希算法与输出位长 */
const SCRAM_HASHES = {
  "SCRAM-SHA-1": { hash: "SHA-1", bits: 160 },
  "SCRAM-SHA-256": { hash: "SHA-256", bits: 256 },
} as const;

/** 支持的 SCRAM 机制类型 */
export type ScramMechanism = keyof typeof SCRAM_HASHES;

/** SCRAM 使用的哈希算法名称 */
type ScramHashName = (typeof SCRAM_HASHES)[ScramMechanism]["hash"];

/**
 * 对两个 ArrayBuffer 进行异或运算
 * @param x 第一个 ArrayBuffer
 * @param y 第二个 ArrayBuffer
 * @returns 异或运算结果的新 ArrayBuffer
 */
function xorArrayBuffers(x: ArrayBufferLike, y: ArrayBufferLike): ArrayBuffer {
  const xBytes = new Uint8Array(x);
  const yBytes = new Uint8Array(y);
  const result = new Uint8Array(x.byteLength);
  for (let i = 0; i < x.byteLength; i++) {
    result[i] = xBytes[i] ^ yBytes[i];
  }
  return result.buffer;
}

/** 将字符串按 UTF-8 编码为 ArrayBuffer */
function stringToArrayBuf(str: string): ArrayBuffer {
  return new TextEncoder().encode(str).buffer;
}

/** 将 Base64 字符串解码为 ArrayBuffer */
function base64ToArrayBuf(str: string): ArrayBuffer {
  return Uint8Array.from(atob(str), (c) => c.charCodeAt(0)).buffer;
}

/**
 * 计算客户端证明 (client proof)
 * @param authMessage 认证消息
 * @param clientKey 客户端密钥
 * @param hashName 哈希算法名称
 * @returns 客户端证明
 */
async function scramClientProof(
  authMessage: string,
  clientKey: ArrayBuffer,
  hashName: ScramHashName,
) {
  const storedKey = await crypto.subtle.digest(hashName, clientKey);
  const hmacKey = await crypto.subtle.importKey(
    "raw",
    storedKey,
    { name: "HMAC", hash: hashName },
    false,
    ["sign"],
  );
  // 计算客户端签名
  const clientSignature = await crypto.subtle.sign(
    "HMAC",
    hmacKey,
    stringToArrayBuf(authMessage),
  );
  return xorArrayBuffers(clientKey, clientSignature);
}

/**
 * 解析逗号分隔的 `k=v` 属性串（SCRAM 的 server-first-message、success 载荷等）。
 * e.g. "v=MEUCIQ...=,r=fyko+d2lbbFgONR..." → { v: "...", r: "..." }
 */
function parseScramAttributes(payload: string): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const part of payload.split(",")) {
    const separator = part.indexOf("=");
    // 跳过没有 '=' 或 key 为空的部分
    if (separator <= 0) continue;
    attributes[part.slice(0, separator)] = part.slice(separator + 1);
  }
  return attributes;
}

/**
 * 解析 SCRAM server-first-message（RFC 5802 §5.1）。
 *
 * @param serverFirstMessage 已 Base64 解码的 server-first-message
 * @returns nonce、盐值与迭代次数
 * @throws 缺少必要属性、迭代次数非法或超过上限、盐值 Base64 非法或出现强制扩展 `m=` 时
 */
function scramParseServerFirstMessage(serverFirstMessage: string): {
  nonce: string;
  salt: ArrayBuffer;
  iter: number;
} {
  const attributes = parseScramAttributes(serverFirstMessage);

  // 强制扩展 m= 要求客户端必须理解它，不认识就中止（RFC 5802 §5.1）
  if ("m" in attributes) {
    throw new Error("SCRAM 挑战包含不支持的强制扩展");
  }
  for (const key of Object.keys(attributes)) {
    if (key !== "r" && key !== "s" && key !== "i") {
      log.warn(`忽略未知的可选扩展: ${key}=${attributes[key]}`);
    }
  }

  const { r: nonce, s: saltText, i: iterText } = attributes;
  if (!nonce) throw new Error("SCRAM 挑战缺少 nonce");
  if (!saltText) throw new Error("SCRAM 挑战缺少盐值");
  if (iterText === undefined) throw new Error("SCRAM 挑战缺少迭代次数");
  // RFC 5802 §7：posit-number = %x31-39 *DIGIT，拒绝科学计数法、正号、前导零
  if (!/^[1-9]\d*$/.test(iterText)) {
    throw new Error("SCRAM 挑战的迭代次数非法");
  }
  const iter = Number(iterText);
  // 上限防恶意或误配服务端用超大值让 PBKDF2 长时间占用 CPU（RFC 5802 §9）；1e6 覆盖常见高迭代配置
  if (iter > 1_000_000) {
    throw new Error(`SCRAM 挑战的迭代次数 ${iter} 超过上限 1000000`);
  }
  // RFC 5802 未强制客户端设阈值，小于 4096 仅告警不拒绝
  if (iter < 4096) {
    log.warn(`迭代次数 ${iter} 小于常见最小值 4096，继续认证`);
  }

  let salt: ArrayBuffer;
  try {
    salt = base64ToArrayBuf(saltText);
  } catch {
    throw new Error("无法解析 SCRAM 挑战：盐值非法 Base64");
  }

  return { nonce, salt, iter };
}

/**
 * 给定字符串密码、哈希名称和位长度，派生客户端和服务器密钥。
 *
 * @param password 密码
 * @param salt 盐值
 * @param iter 迭代次数
 * @param hashName 哈希算法名称
 * @param hashBits 哈希算法位长度
 * @returns `clientKey` 与 `serverKey`（RFC 5802 §3 的 ClientKey / ServerKey）
 */
async function scramDeriveKeys(
  password: string,
  salt: ArrayBuffer,
  iter: number,
  hashName: ScramHashName,
  hashBits: number,
) {
  const saltedPasswordBits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: salt, iterations: iter, hash: { name: hashName } },
    await crypto.subtle.importKey(
      "raw",
      stringToArrayBuf(password),
      "PBKDF2",
      false,
      ["deriveBits"],
    ),
    hashBits,
  );
  const saltedPassword = await crypto.subtle.importKey(
    "raw",
    saltedPasswordBits,
    { name: "HMAC", hash: hashName },
    false,
    ["sign"],
  );

  return {
    clientKey: await crypto.subtle.sign(
      "HMAC",
      saltedPassword,
      stringToArrayBuf("Client Key"),
    ),
    serverKey: await crypto.subtle.sign(
      "HMAC",
      saltedPassword,
      stringToArrayBuf("Server Key"),
    ),
  };
}

/**
 * 计算服务器签名（ServerSignature）。
 * @param authMessage 认证消息
 * @param serverKey 服务器密钥
 * @param hashName 哈希算法名称
 */
async function scramServerSignature(
  authMessage: string,
  serverKey: ArrayBuffer,
  hashName: ScramHashName,
) {
  // 导入服务器密钥用于 HMAC 运算
  const importedServerKey = await crypto.subtle.importKey(
    "raw",
    serverKey,
    { name: "HMAC", hash: hashName },
    false,
    ["sign"],
  );

  // 使用 HMAC 计算服务器签名
  return crypto.subtle.sign(
    "HMAC",
    importedServerKey,
    stringToArrayBuf(authMessage),
  );
}

/**
 * 构造 SCRAM client-first-message（RFC 5802 §5.1）。
 *
 * @param username 认证用户名（库内转义后的 localpart）
 * @returns `clientFirstMessageBare` 不含 gs2-header，计算 AuthMessage 时需要；
 *   `payload` 为 Base64 编码的完整 client-first-message（含 gs2-header `n,,`）
 */
export function scramClientFirstMessage(username: string): {
  clientFirstMessageBare: string;
  payload: string;
} {
  // RFC 5802 §5.1：用户名中的 = 与 , 需转义，否则服务端按属性分隔符解析会截断
  const escapedUsername = username.replace(/=/g, "=3D").replace(/,/g, "=2C");
  const clientFirstMessageBare = `n=${escapedUsername},r=${generateSecureNonce()}`;
  // 完整 client-first-message 包含 gs2-header (n,,) + client-first-message-bare
  return {
    clientFirstMessageBare,
    payload: utf8ToBase64(`n,,${clientFirstMessageBare}`),
  };
}

/**
 * 根据服务器 challenge 计算 client-final-message 与服务器签名。
 *
 * @param password 明文密码
 * @param challenge Base64 编码的 server-first-message
 * @param clientFirstMessageBare 已发送的 client-first-message-bare
 * @param mechanism 协商的机制
 * @returns `clientResponse` 为 Base64 编码的 client-final-message，
 *   `serverSignature` 为本地推导的 ServerSignature，用于校验 success 中的 `v=`
 */
export async function scramResponse(
  password: string,
  challenge: string,
  clientFirstMessageBare: string,
  mechanism: ScramMechanism,
): Promise<{ clientResponse: string; serverSignature: string }> {
  // 机制来自 SASL_MECHANISMS 白名单，守卫仅防御 JS 调用方传入未知机制
  if (!Object.hasOwn(SCRAM_HASHES, mechanism)) {
    throw new Error(`不支持的 SCRAM 机制: ${mechanism}`);
  }
  const { hash: hashName, bits } = SCRAM_HASHES[mechanism];
  let serverFirstMessage: string;
  try {
    serverFirstMessage = atob(challenge);
  } catch {
    throw new Error("无法解析 SCRAM 挑战：非法 Base64");
  }
  const { nonce, salt, iter } = scramParseServerFirstMessage(serverFirstMessage);

  // RFC 5802 §5.1：客户端必须验证服务器 nonce 以客户端 nonce 开头，防中间人
  const clientNonce = parseScramAttributes(clientFirstMessageBare).r;
  if (!clientNonce) throw new Error("client-first-message 缺少客户端 nonce");
  if (!nonce.startsWith(clientNonce)) {
    throw new Error("服务器 nonce 未以客户端 nonce 开头");
  }

  const clientFinalMessageBare = `c=biws,r=${nonce}`;
  const authMessage = `${clientFirstMessageBare},${serverFirstMessage},${clientFinalMessageBare}`;
  const { clientKey, serverKey } = await scramDeriveKeys(
    password,
    salt,
    iter,
    hashName,
    bits,
  );
  const [clientProof, serverSignature] = await Promise.all([
    scramClientProof(authMessage, clientKey, hashName),
    scramServerSignature(authMessage, serverKey, hashName),
  ]);
  return {
    clientResponse: btoa(
      `${clientFinalMessageBare},p=${arrayBufToBase64(clientProof)}`,
    ),
    serverSignature: arrayBufToBase64(serverSignature),
  };
}

/**
 * 校验 SCRAM server-final-message 中的服务器签名（RFC 5802 §5.1）。
 *
 * @param successPayload success 节的文本载荷（Base64 编码的 server-final-message）
 * @param expectedSignature 本地推导的 ServerSignature
 * @throws 载荷为空、Base64 非法、缺少 `v=` 或签名不匹配时
 */
export function scramVerifyServerSignature(
  successPayload: string,
  expectedSignature: string,
): void {
  if (!successPayload) throw new Error("无法解析服务器签名：空 success 载荷");

  // server-final-message 是 Base64 编码的 "v=签名,r=nonce" 属性串
  let decoded: string;
  try {
    decoded = atob(successPayload);
  } catch {
    throw new Error("无法解析服务器签名：非法 Base64");
  }

  // 属性格式：v=base64signature,r=...,p=...
  const signature = parseScramAttributes(decoded).v;
  if (!signature) throw new Error("无法解析服务器签名：缺少 v=");
  // 验证服务器签名与本地计算结果一致，防止中间人篡改
  if (signature !== expectedSignature) {
    throw new Error("服务器签名不匹配");
  }
}
