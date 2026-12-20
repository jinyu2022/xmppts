import { describe, expect, it } from "vitest";
import {
  scramClientFirstMessage,
  scramResponse,
  scramVerifyServerSignature,
  type ScramMechanism,
} from "../../lib/auth/scram";

/**
 * auth/scram.ts 单元测试：SCRAM 工具函数。
 * 全链路用 RFC 5802 §5（SCRAM-SHA-1）与 RFC 7677 §3（SCRAM-SHA-256）的官方示例向量验证。
 */

// RFC 5802 §5 示例
const CLIENT_FIRST_MESSAGE_BARE = "n=user,r=fyko+d2lbbFgONRv9qkxdawL";
const SERVER_FIRST_MESSAGE =
  "r=fyko+d2lbbFgONRv9qkxdawL3rfcNHYJY1ZVvWVs7j,s=QSXCR+Q6sek8bf92,i=4096";
const CLIENT_FINAL_MESSAGE_BARE =
  "c=biws,r=fyko+d2lbbFgONRv9qkxdawL3rfcNHYJY1ZVvWVs7j";
const EXPECTED_CLIENT_PROOF = "v0X8v3Bz2T0CJGbJQyF0X+HI4Ts=";
const EXPECTED_SERVER_SIGNATURE = "rmF9pqV8S7suAoZWja4dJRkFsKQ=";

// RFC 7677 §3 示例
const SHA256_CLIENT_FIRST_BARE = "n=user,r=rOprNGfwEbeRWgbNEkqO";
const SHA256_SERVER_FIRST =
  "r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096";
const SHA256_CLIENT_FINAL_BARE =
  "c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0";
const SHA256_EXPECTED_CLIENT_PROOF =
  "dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=";
const SHA256_EXPECTED_SERVER_SIGNATURE =
  "6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=";

describe("scramClientFirstMessage", () => {
  it("转义用户名并拼接 gs2-header 与 nonce", () => {
    const { clientFirstMessageBare, payload } = scramClientFirstMessage(
      "a=b,c",
    );
    const decoded = new TextDecoder().decode(
      Uint8Array.from(atob(payload), (character) => character.charCodeAt(0)),
    );

    expect(decoded).toBe(`n,,${clientFirstMessageBare}`);
    expect(clientFirstMessageBare).toMatch(/^n=a=3Db=2Cc,r=[A-Za-z0-9+/=]+$/);
  });
});

describe("scramVerifyServerSignature", () => {
  it("签名匹配时通过，额外属性被忽略", () => {
    expect(() =>
      scramVerifyServerSignature(btoa("v=abc123,x=1"), "abc123"),
    ).not.toThrow();
  });

  it("签名不匹配时抛错", () => {
    expect(() => scramVerifyServerSignature(btoa("v=abc123"), "other")).toThrow(
      "服务器签名不匹配",
    );
  });

  it("载荷为空、Base64 非法或缺少 v= 时抛错", () => {
    expect(() => scramVerifyServerSignature("", "abc")).toThrow(
      "空 success 载荷",
    );
    expect(() => scramVerifyServerSignature("!!!", "abc")).toThrow(
      "非法 Base64",
    );
    expect(() => scramVerifyServerSignature(btoa("r=nonce"), "abc")).toThrow(
      "缺少 v=",
    );
  });
});

describe("scramResponse（RFC 5802 / RFC 7677 向量）", () => {
  it("复现 RFC 5802 §5 示例的客户端证明与服务器签名", async () => {
    const result = await scramResponse(
      "pencil",
      btoa(SERVER_FIRST_MESSAGE),
      CLIENT_FIRST_MESSAGE_BARE,
      "SCRAM-SHA-1",
    );

    expect(atob(result.clientResponse)).toBe(
      `${CLIENT_FINAL_MESSAGE_BARE},p=${EXPECTED_CLIENT_PROOF}`,
    );
    expect(result.serverSignature).toBe(EXPECTED_SERVER_SIGNATURE);
  });

  it("复现 RFC 7677 §3 示例的客户端证明与服务器签名", async () => {
    const result = await scramResponse(
      "pencil",
      btoa(SHA256_SERVER_FIRST),
      SHA256_CLIENT_FIRST_BARE,
      "SCRAM-SHA-256",
    );

    expect(atob(result.clientResponse)).toBe(
      `${SHA256_CLIENT_FINAL_BARE},p=${SHA256_EXPECTED_CLIENT_PROOF}`,
    );
    expect(result.serverSignature).toBe(SHA256_EXPECTED_SERVER_SIGNATURE);
  });

  it("服务器 nonce 不以客户端 nonce 开头时拒绝", async () => {
    await expect(
      scramResponse(
        "pencil",
        btoa("r=other-nonce,s=QSXCR+Q6sek8bf92,i=4096"),
        CLIENT_FIRST_MESSAGE_BARE,
        "SCRAM-SHA-1",
      ),
    ).rejects.toThrow("服务器 nonce 未以客户端 nonce 开头");
  });

  it("未知机制抛错", async () => {
    await expect(
      scramResponse(
        "pencil",
        btoa(SERVER_FIRST_MESSAGE),
        CLIENT_FIRST_MESSAGE_BARE,
        "SCRAM-SHA-512" as unknown as ScramMechanism,
      ),
    ).rejects.toThrow("不支持的 SCRAM 机制");
  });

  it("client-first-message 缺少 r= 时抛错", async () => {
    await expect(
      scramResponse(
        "pencil",
        btoa(SERVER_FIRST_MESSAGE),
        "n=user",
        "SCRAM-SHA-1",
      ),
    ).rejects.toThrow("缺少客户端 nonce");
  });

  it("challenge 或盐值不是合法 Base64 时抛错", async () => {
    await expect(
      scramResponse(
        "pencil",
        "!!!",
        CLIENT_FIRST_MESSAGE_BARE,
        "SCRAM-SHA-1",
      ),
    ).rejects.toThrow("无法解析 SCRAM 挑战：非法 Base64");
    await expect(
      scramResponse(
        "pencil",
        btoa("r=abc,s=!!!,i=4096"),
        CLIENT_FIRST_MESSAGE_BARE,
        "SCRAM-SHA-1",
      ),
    ).rejects.toThrow("无法解析 SCRAM 挑战：盐值非法 Base64");
  });
});

describe("scramResponse challenge 解析", () => {
  const SALT_B64 = btoa("pencil-salt");
  const SERVER_NONCE = "fyko+d2lbbFgONRv9qkxdawL-server";
  const valid = `r=${SERVER_NONCE},s=${SALT_B64},i=4096`;
  const respond = (challenge: string) =>
    scramResponse(
      "pencil",
      btoa(challenge),
      CLIENT_FIRST_MESSAGE_BARE,
      "SCRAM-SHA-1",
    );

  it("缺少 nonce、盐值或迭代次数时抛错", async () => {
    await expect(respond(`s=${SALT_B64},i=4096`)).rejects.toThrow("缺少 nonce");
    await expect(respond(`r=${SERVER_NONCE},i=4096`)).rejects.toThrow(
      "缺少盐值",
    );
    await expect(respond(`r=${SERVER_NONCE},s=${SALT_B64}`)).rejects.toThrow(
      "缺少迭代次数",
    );
  });

  it("迭代次数不是 ABNF 正整数时抛错", async () => {
    for (const bad of [
      "4096abc",
      "0x10",
      "1e3",
      " 4096",
      "+4096",
      "04096",
      "4096.0",
      "0",
      "-1",
      "",
    ]) {
      await expect(
        respond(`r=${SERVER_NONCE},s=${SALT_B64},i=${bad}`),
      ).rejects.toThrow("迭代次数非法");
    }
  });

  it("迭代次数超过上限时抛错，等于上限时仍可继续认证", async () => {
    for (const bad of ["1000001", "100000000", "9".repeat(400)]) {
      await expect(
        respond(`r=${SERVER_NONCE},s=${SALT_B64},i=${bad}`),
      ).rejects.toThrow("超过上限");
    }
    await expect(
      respond(`r=${SERVER_NONCE},s=${SALT_B64},i=1000000`),
    ).resolves.toBeDefined();
  });

  it("遇到强制扩展 m= 抛错，未知可选扩展被忽略", async () => {
    await expect(respond(`${valid},m=mandatory`)).rejects.toThrow(
      "不支持的强制扩展",
    );
    await expect(respond(`${valid},x=optional`)).resolves.toBeDefined();
  });

  it("迭代次数低于 4096 仍可继续认证", async () => {
    await expect(
      respond(`r=${SERVER_NONCE},s=${SALT_B64},i=1024`),
    ).resolves.toBeDefined();
  });
});
