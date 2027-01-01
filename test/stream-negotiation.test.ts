import { describe, expect, expectTypeOf, it } from "vitest";
import { Parser, XMPPElement } from "../lib/ltx";
import {
  BIND_NS,
  SASL_NS,
  STREAM_NS,
  buildBindRequest,
  buildSaslXml,
  collectStreamFeatures,
  isStreamError,
  isStreamFeatures,
  parseBindResult,
  parseSaslEvent,
} from "../lib/transport/stream-connection";
import type { StreamConnection } from "../lib/transport/stream-connection";
import type { TransportSocket } from "../lib/transport/typing";
import { SaslClient } from "../lib/auth/sasl";

function parse(xml: string): XMPPElement {
  return Parser.parse(xml);
}

describe("流协商辅助函数", () => {
  it("streamFeatures 在 StreamConnection 与 TransportSocket 上均为 ReadonlySet", () => {
    expectTypeOf<StreamConnection["streamFeatures"]>().toEqualTypeOf<ReadonlySet<string>>();
    expectTypeOf<TransportSocket["streamFeatures"]>().toEqualTypeOf<ReadonlySet<string>>();
  });
  it("识别 stream features 与 stream error", () => {
    const features = parse(
      `<stream:features xmlns:stream="${STREAM_NS}"><bind xmlns="${BIND_NS}"/></stream:features>`,
    );
    const error = parse(
      `<stream:error xmlns:stream="${STREAM_NS}">
        <policy-violation xmlns="urn:ietf:params:xml:ns:xmpp-streams"/>
      </stream:error>`,
    );

    expect(isStreamFeatures(features)).toBe(true);
    expect(isStreamError(error)).toBe(true);
  });

  it("收集宣告的 feature 命名空间", () => {
    const features = parse(
      `<stream:features xmlns:stream="${STREAM_NS}">
        <bind xmlns="${BIND_NS}"/>
        <sm xmlns="urn:xmpp:sm:3"/>
      </stream:features>`,
    );

    expect(collectStreamFeatures(features)).toEqual(
      new Set([BIND_NS, "urn:xmpp:sm:3"]),
    );
  });

  it("构造 SASL auth/response 元素", () => {
    const auth = parse(buildSaslXml("auth", "AQID", { mechanism: "PLAIN" }));
    expect(auth.localName).toBe("auth");
    expect(auth.namespaceURI).toBe(SASL_NS);
    expect(auth.getAttribute("mechanism")).toBe("PLAIN");
    expect(auth.textContent).toBe("AQID");

    const response = parse(buildSaslXml("response", "AQID"));
    expect(response.localName).toBe("response");
    expect(response.namespaceURI).toBe(SASL_NS);
    expect(response.getAttribute("mechanism")).toBeNull();
  });

  it("解析 SASL 事件", () => {
    const failure = parse(
      `<failure xmlns="${SASL_NS}"><not-authorized/><text>nope</text></failure>`,
    );

    expect(parseSaslEvent(failure)).toEqual({
      type: "failure",
      condition: "not-authorized",
    });
    expect(parseSaslEvent(parse(`<success xmlns="${SASL_NS}"/>`))).toEqual({
      type: "success",
      payload: "",
    });
    // 非 SASL 命名空间的节由调用方放行
    expect(parseSaslEvent(parse("<message/>"))).toBeUndefined();
  });
});

describe("SaslClient", () => {
  it("优先选择 SCRAM-SHA-256", () => {
    const client = new SaslClient("juliet");
    const { mechanism } = client.start(
      ["PLAIN", "SCRAM-SHA-1", "SCRAM-SHA-256"],
      "pass",
    );
    expect(mechanism).toBe("SCRAM-SHA-256");
  });

  it("优先选择 SCRAM-SHA-1", () => {
    const client = new SaslClient("juliet");
    const { mechanism } = client.start(["PLAIN", "SCRAM-SHA-1"], "pass");
    expect(mechanism).toBe("SCRAM-SHA-1");
  });

  it("拒绝不受支持的 SASL 机制", () => {
    const client = new SaslClient("juliet");
    expect(() => client.start(["EXTERNAL"], "pass")).toThrow(
      "不受支持的认证机制",
    );
  });

  it("构造 UTF-8 的 PLAIN 认证请求", () => {
    const client = new SaslClient("用户");
    const { mechanism, payload } = client.start(["PLAIN"], "密码");
    const decoded = new TextDecoder().decode(
      Uint8Array.from(atob(payload), (character) => character.charCodeAt(0)),
    );

    expect(mechanism).toBe("PLAIN");
    expect(decoded).toBe("\0用户\0密码");
  });

  it("接受 PLAIN 成功", async () => {
    const client = new SaslClient("juliet");
    client.start(["PLAIN"], "pass");

    await expect(
      client.process({ type: "success", payload: "" }, "pass"),
    ).resolves.toEqual({ type: "success" });
  });

  it("暴露 PLAIN failure 条件", async () => {
    const client = new SaslClient("juliet");
    client.start(["PLAIN"], "pass");

    await expect(
      client.process({ type: "failure", condition: "not-authorized" }, "pass"),
    ).resolves.toEqual({ type: "failure", condition: "not-authorized" });
  });

  it("SCRAM 未收到 challenge 就收到 success 时抛错", async () => {
    const client = new SaslClient("juliet");
    client.start(["SCRAM-SHA-1"], "pass");

    await expect(
      client.process({ type: "success", payload: "" }, "pass"),
    ).rejects.toThrow("未收到 challenge 就收到 success");
  });

  it("SCRAM 收到空 challenge 时抛错", async () => {
    const client = new SaslClient("juliet");
    client.start(["SCRAM-SHA-1"], "pass");

    await expect(
      client.process({ type: "challenge", payload: "" }, "pass"),
    ).rejects.toThrow("空的 SCRAM challenge");
  });

  /** 从 client-first 载荷提取客户端 nonce，构造合法的 server-first challenge */
  function buildChallenge(payload: string): string {
    const clientNonce = /r=([^,]+)$/.exec(atob(payload))?.[1];
    if (!clientNonce) throw new Error("未能解析客户端 nonce");
    return btoa(`r=${clientNonce}server,s=${btoa("salt")},i=4096`);
  }

  it("SCRAM 服务器签名不匹配时抛错", async () => {
    const client = new SaslClient("juliet");
    const { payload } = client.start(["SCRAM-SHA-1"], "pass");
    const challenge = buildChallenge(payload);

    await expect(
      client.process({ type: "challenge", payload: challenge }, "pass"),
    ).resolves.toMatchObject({ type: "send" });
    await expect(
      client.process({ type: "success", payload: btoa("v=wrong") }, "pass"),
    ).rejects.toThrow("服务器签名不匹配");
  });

  it("SCRAM 重复收到 challenge 时抛错", async () => {
    const client = new SaslClient("juliet");
    const { payload } = client.start(["SCRAM-SHA-1"], "pass");
    const challenge = buildChallenge(payload);

    await client.process({ type: "challenge", payload: challenge }, "pass");
    await expect(
      client.process({ type: "challenge", payload: challenge }, "pass"),
    ).rejects.toThrow("重复收到 challenge");
  });
});

describe("资源绑定辅助函数", () => {
  it("构造带唯一 id 且已转义的 bind 请求", () => {
    const request = buildBindRequest("bad</resource><x/>");
    const iq = parse(request.data);

    expect(iq.getAttribute("id")).toBe(request.id);
    expect(request.id.startsWith("bind-")).toBe(true);
    expect(iq.getAttribute("type")).toBe("set");
    expect(request.data).toContain("&lt;");
    expect(request.data).not.toMatch(/<\/resource><x\/>/);
    expect(iq.getElementsByTagName("bind")[0]?.namespaceURI).toBe(BIND_NS);
  });

  it("接受服务端改写的资源", () => {
    const response = parse(
      `<iq type="result" id="bind-x">
        <bind xmlns="${BIND_NS}">
          <jid>juliet@capulet.lit/server-rewritten</jid>
        </bind>
      </iq>`,
    );

    expect(parseBindResult(response).toString()).toBe(
      "juliet@capulet.lit/server-rewritten",
    );
  });

  it("暴露 bind IQ 错误", () => {
    const response = parse(
      `<iq type="error" id="bind-x">
        <error type="cancel">
          <conflict xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/>
        </error>
      </iq>`,
    );

    expect(() => parseBindResult(response)).toThrow(
      "资源绑定失败: conflict",
    );
  });

  it("采用服务器规范化或映射的 bare JID", () => {
    const response = parse(
      `<iq type="result" id="bind-x">
        <bind xmlns="${BIND_NS}"><jid>canonical@capulet.lit/phone</jid></bind>
      </iq>`,
    );

    expect(parseBindResult(response).toString()).toBe(
      "canonical@capulet.lit/phone",
    );
  });

  it("拒绝缺少或非法 jid", () => {
    const missing = parse(
      `<iq type="result" id="bind-x"><bind xmlns="${BIND_NS}"/></iq>`,
    );
    const invalid = parse(
      `<iq type="result" id="bind-x">
        <bind xmlns="${BIND_NS}"><jid>bad jid</jid></bind>
      </iq>`,
    );

    expect(() => parseBindResult(missing)).toThrow("缺少 jid");
    expect(() => parseBindResult(invalid)).toThrow("非法 jid");
  });
});
