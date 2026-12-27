import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WSConnection } from "../../lib/transport/websocket";
import { JID } from "../../lib/JID";
import { ProtocolError } from "../../lib/errors";
import { Status } from "../../lib/transport/typing";
import {
  AUTH_FEATURES,
  BIND_FEATURES,
  SASL_SUCCESS,
  createSinkEvents,
} from "../helpers/mock-transport";

/**
 * WSConnection 单元测试：以假 WebSocket 类替换 globalThis.WebSocket，不建立真实连接。
 * 覆盖 RFC 7395 framing、SASL/BIND 协商、stanza 转发、关闭与错误路径。
 */

/** 假的浏览器 WebSocket：由测试驱动 open/message/close 事件 */
class FakeWebSocket {
  static readonly instances: FakeWebSocket[] = [];

  static last(): FakeWebSocket {
    const ws = FakeWebSocket.instances.at(-1);
    if (!ws) throw new Error("尚未创建 WebSocket");
    return ws;
  }

  readyState = 0;
  readonly sent: string[] = [];
  onopen?: () => void;
  onclose?: (ev: CloseEvent) => void;
  onmessage?: (ev: MessageEvent) => void;
  onerror?: () => void;

  constructor(
    readonly url: string,
    readonly protocol: string,
  ) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("readyState not OPEN");
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1000, reason: "bye" } as CloseEvent);
  }

  // ---- 测试驱动 ----
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  message(data: string): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  fail(): void {
    this.onerror?.();
  }
}

const RealWebSocket = globalThis.WebSocket;

/** host-meta 响应：公布 WebSocket 端点（XEP-0156 Example 1） */
const WS_XRD = `<?xml version='1.0' encoding='utf-8'?>
  <XRD xmlns='http://docs.oasis-open.org/ns/xri/xrd-1.0'>
    <Link rel="urn:xmpp:alt-connections:websocket"
          href="wss://web.example.com:443/ws" />
  </XRD>`;

function stubFetch(text: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      () =>
        ({
          ok: true,
          status: 200,
          text: () => Promise.resolve(text),
        }) as unknown as Response,
    ),
  );
}

/** 建立连接并触发 open（返回假 ws 与通知事件供后续驱动） */
async function connectOpen() {
  const { sink, events } = createSinkEvents();
  // WebSocket 端点取自 XEP-0156 Example 1
  const connection = new WSConnection(
    new JID("juliet@capulet.lit/balcony"),
    "secret",
    sink,
    true,
    { host: "web.example.com", port: 443, path: "/ws" },
  );
  await connection.connect();
  const ws = FakeWebSocket.last();
  ws.open();
  return { connection, ws, events };
}

/** 完成 open → PLAIN 认证 → 第二轮流特性 */
async function authenticate(ws: FakeWebSocket) {
  ws.message(AUTH_FEATURES);
  await vi.waitFor(() => expect(ws.sent.some((x) => x.includes("<auth"))).toBe(true));
  ws.message(SASL_SUCCESS);
  await vi.waitFor(() =>
    expect(ws.sent.filter((x) => x.startsWith("<open"))).toHaveLength(2),
  );
}

describe("WSConnection", () => {
  beforeEach(() => {
    FakeWebSocket.instances.length = 0;
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    (globalThis as { WebSocket?: unknown }).WebSocket = RealWebSocket;
  });

  it("端点不完整时按 XEP-0156 发现并建连", async () => {
    stubFetch(WS_XRD);
    const connection = new WSConnection(
      new JID("juliet@capulet.lit/balcony"),
      "secret",
      createSinkEvents().sink,
    );
    await connection.connect();

    expect(FakeWebSocket.last().url).toBe("wss://web.example.com/ws");
  });

  it("非默认端口写入连接 URL", async () => {
    stubFetch(`<XRD xmlns='http://docs.oasis-open.org/ns/xri/xrd-1.0'>
        <Link rel="urn:xmpp:alt-connections:websocket"
              href="wss://web.example.com:5280/ws" />
      </XRD>`);
    const connection = new WSConnection(
      new JID("juliet@capulet.lit/balcony"),
      "secret",
      createSinkEvents().sink,
    );
    await connection.connect();

    expect(FakeWebSocket.last().url).toBe("wss://web.example.com:5280/ws");
  });

  it("无 STARTTLS 时依次经过 starttls 与 mechanisms 管线各一次后再发出 <auth>", async () => {
    const { connection, ws } = await connectOpen();
    const calls: string[] = [];
    connection.pipeline
      .use("stream:features:starttls", async (_ctx, next) => {
        calls.push("starttls:before");
        await next();
        calls.push("starttls:after");
      })
      .use("stream:features:mechanisms", async (_ctx, next) => {
        calls.push("mechanisms:before");
        await next();
        // 内层插件在 next() 返回时核心尚未 send（核心在最外层 await next() 后才写出）
        calls.push(
          ws.sent.some((x) => x.includes("<auth"))
            ? "auth:already-sent"
            : "auth:not-yet-sent",
        );
      });

    ws.message(AUTH_FEATURES);
    await vi.waitFor(() =>
      expect(ws.sent.some((x) => x.includes("<auth"))).toBe(true),
    );

    expect(calls).toEqual([
      "starttls:before",
      "starttls:after",
      "mechanisms:before",
      "auth:not-yet-sent",
    ]);
    expect(ws.sent.filter((x) => x.includes("<auth"))).toHaveLength(1);
    expect(connection.status).toBe(Status.AUTHENTICATING);
  });

  it("reconnect 沿用当前 host/port，保留原 path 与 scheme", async () => {
    const connection = new WSConnection(
      new JID("juliet@capulet.lit/balcony"),
      "secret",
      createSinkEvents().sink,
      true,
      { host: "web.example.com", port: 443, path: "/ws" },
    );
    await connection.connect();
    const first = FakeWebSocket.last();
    expect(first.url).toBe("wss://web.example.com/ws");
    first.open();

    // host/port 与初始配置端点不同时，重连沿用当前值
    connection.host = "alt.example.com";
    connection.port = "8443";
    first.close();
    expect(connection.status).toBe(Status.DISCONNECTED);

    await connection.reconnect();
    const second = FakeWebSocket.last();
    expect(second).not.toBe(first);
    expect(second.url).toBe("wss://alt.example.com:8443/ws");
    second.close();

    // 非重连的 connect() 重新从配置端点取地址，不沿用当前改写的 host/port
    connection.host = "ignored.example.com";
    await connection.connect();
    expect(FakeWebSocket.last().url).toBe("wss://web.example.com/ws");
    connection.disconnect();
  });

  it("重连目标省略端口时沿用当前 port，默认端口省略且 IPv6 host 补方括号", async () => {
    const connection = new WSConnection(
      new JID("juliet@capulet.lit/balcony"),
      "secret",
      createSinkEvents().sink,
      true,
      { host: "web.example.com", port: 8443, path: "/ws" },
    );
    await connection.connect();
    expect(FakeWebSocket.last().url).toBe("wss://web.example.com:8443/ws");

    // 只改 host 未改 port：沿用当前 8443
    connection.host = "alt.example.com";
    FakeWebSocket.last().close();
    await connection.reconnect();
    expect(FakeWebSocket.last().url).toBe("wss://alt.example.com:8443/ws");

    // 目标端口等于 wss 默认端口 443：URL 中省略
    connection.port = "443";
    FakeWebSocket.last().close();
    await connection.reconnect();
    expect(FakeWebSocket.last().url).toBe("wss://alt.example.com/ws");

    // IPv6 host（不带方括号）拼 URL 时补回方括号，实例 host 字段保持不带括号
    connection.host = "2001:db8::1";
    connection.port = "5223";
    FakeWebSocket.last().close();
    await connection.reconnect();
    expect(FakeWebSocket.last().url).toBe("wss://[2001:db8::1]:5223/ws");
    expect(connection.host).toBe("2001:db8::1");
    connection.disconnect();
  });

  it("未公布 websocket 端点时 connect 抛错", async () => {
    stubFetch(`<XRD xmlns='http://docs.oasis-open.org/ns/xri/xrd-1.0'/>`);
    const connection = new WSConnection(
      new JID("juliet@capulet.lit/balcony"),
      "secret",
      createSinkEvents().sink,
    );

    await expect(connection.connect()).rejects.toThrow(
      "未找到 websocket 连接方法",
    );
  });

  it("构造时无 resource 自动生成", () => {
    const connection = new WSConnection(
      new JID("juliet@capulet.lit"),
      "secret",
      createSinkEvents().sink,
    );
    expect(connection.jid.resource).toBeTruthy();
  });

  it("connect 以 xmpp 子协议建连，open 后发送 framing <open/> 并进入协商起点", async () => {
    const { connection, ws } = await connectOpen();

    expect(ws.url).toBe("wss://web.example.com/ws");
    expect(ws.protocol).toBe("xmpp");
    expect(connection.status).toBe(Status.STREAM_START);
    expect(ws.sent[0]).toMatch(/^<open to="capulet\.lit"/);
    expect(ws.sent[0]).toContain('xmlns="urn:ietf:params:xml:ns:xmpp-framing"');
  });

  it("收到流特性后发起 PLAIN 认证，success 后重启流", async () => {
    const { connection, ws } = await connectOpen();

    ws.message(AUTH_FEATURES);
    await vi.waitFor(() => expect(ws.sent.some((x) => x.includes("<auth"))).toBe(true));
    expect(connection.status).toBe(Status.AUTHENTICATING);

    ws.message(SASL_SUCCESS);
    await vi.waitFor(() =>
      expect(ws.sent.filter((x) => x.startsWith("<open"))).toHaveLength(2),
    );
    expect(connection.status).toBe(Status.AUTHENTICATED);
  });

  it("认证后收到 bind 特性发送绑定请求，按 id 匹配结果并采用服务端 JID", async () => {
    const { connection, ws, events } = await connectOpen();
    await authenticate(ws);

    const binded = new Promise<void>((resolve) => events.once("binded", resolve));
    ws.message(BIND_FEATURES);
    await vi.waitFor(() => expect(ws.sent.some((x) => x.includes("<iq"))).toBe(true));
    expect(connection.status).toBe(Status.BINDING);

    const bind = ws.sent.find((x) => x.includes("<iq"))!;
    const id = /id="([^"]+)"/.exec(bind)?.[1];
    ws.message(
      `<iq xmlns="jabber:client" id="${id}" type="result">
        <bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"><jid>juliet@capulet.lit/server-res</jid></bind>
      </iq>`,
    );
    await binded;

    expect(connection.status).toBe(Status.BINDED);
    expect(connection.jid.full).toBe("juliet@capulet.lit/server-res");
  });

  it("绑定完成后普通 stanza 转发到 stanza 通知", async () => {
    const { connection, ws, events } = await connectOpen();
    await authenticate(ws);
    ws.message(BIND_FEATURES);
    await vi.waitFor(() => expect(ws.sent.some((x) => x.includes("<iq"))).toBe(true));
    const id = /id="([^"]+)"/.exec(ws.sent.find((x) => x.includes("<iq"))!)![1];
    ws.message(
      `<iq xmlns="jabber:client" id="${id}" type="result">
        <bind xmlns="urn:ietf:params:xml:ns:xmpp-bind"><jid>juliet@capulet.lit/res</jid></bind>
      </iq>`,
    );
    await vi.waitFor(() => expect(connection.status).toBe(Status.BINDED));

    const received = new Promise<string>((resolve) =>
      events.once("stanza", (stanza: { tagName: string }) => resolve(stanza.tagName)),
    );
    ws.message(`<message xmlns="jabber:client" from="romeo@montague.lit/orchard"><body>hi</body></message>`);
    await expect(received).resolves.toBe("message");
  });

  it("服务端关闭 framing 流后忽略 close 后续帧，关闭通知只发一次", async () => {
    const { connection, ws, events: transportEvents } = await connectOpen();
    const events: string[] = [];
    transportEvents.on("close", () => events.push("close"));
    transportEvents.on("stanza", () => events.push("stanza"));

    ws.message(`<close xmlns="urn:ietf:params:xml:ns:xmpp-framing"/>`);
    await vi.waitFor(() => expect(events).toContain("close"));
    expect(connection.status).toBe(Status.DISCONNECTED);
    expect(events).toEqual(["close"]);
  });

  it("disconnect 发送 framing <close/> 并关闭连接", async () => {
    const { connection, ws, events: transportEvents } = await connectOpen();
    const events: string[] = [];
    transportEvents.on("close", () => events.push("close"));

    connection.disconnect();

    expect(ws.sent.at(-1)).toContain('xmlns="urn:ietf:params:xml:ns:xmpp-framing"');
    expect(ws.sent.at(-1)).toContain("<close");
    expect(events).toEqual(["close"]);
    expect(connection.status).toBe(Status.DISCONNECTED);
  });

  it("send 在未连接与非 OPEN 状态下抛错", async () => {
    const connection = new WSConnection(
      new JID("test@example.com"),
      "secret",
      createSinkEvents().sink,
      true,
      { host: "example.com", port: 443, path: "/xmpp" },
    );
    await connection.connect();
    expect(() => connection.send("<a/>")).toThrow("websocket not open");

    FakeWebSocket.last().open();
    expect(() => connection.send(`<a xmlns="urn:x"/>`)).not.toThrow();
    expect(FakeWebSocket.last().sent.at(-1)).toBe(`<a xmlns="urn:x"/>`);
  });

  it("onerror 触发 error 通知；非法帧按流级错误上报并断开", async () => {
    const { connection, ws, events } = await connectOpen();
    const errors: Error[] = [];
    events.on("error", (e: Error) => errors.push(e));

    ws.fail();
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0].message).toBe("WebSocket error");

    const closed = new Promise<void>((resolve) => events.once("close", resolve));
    ws.message("<a></b>");
    await vi.waitFor(() => expect(errors).toHaveLength(2));
    expect(errors[1]).toBeInstanceOf(ProtocolError);
    expect((errors[1] as ProtocolError).scope).toBe("stream");
    expect(errors[1].message).toContain("WebSocket 帧解析失败");

    await closed;
    expect(connection.status).toBe(Status.DISCONNECTED);
  });

  it("认证 failure 置为 AUTHFAIL 并触发 error 与断开", async () => {
    const { connection, ws, events: transportEvents } = await connectOpen();
    await vi.waitFor(() => expect(ws.sent.length).toBe(1));

    const errored = new Promise<Error>((resolve) =>
      transportEvents.once("error", (e: Error) => resolve(e)),
    );
    const ended = new Promise<void>((resolve) =>
      transportEvents.once("close", resolve),
    );
    ws.message(AUTH_FEATURES);
    await vi.waitFor(() => expect(ws.sent.some((x) => x.includes("<auth"))).toBe(true));
    ws.message(
      `<failure xmlns="urn:ietf:params:xml:ns:xmpp-sasl"><not-authorized/></failure>`,
    );

    await expect(errored).resolves.toBeInstanceOf(Error);
    await ended;
    expect(connection.status).toBe(Status.DISCONNECTED);
  });

  it("open 帧的 to 属性做 XML 转义", async () => {
    const connection = new WSConnection(
      new JID("user@ex&ample.com"),
      "secret",
      createSinkEvents().sink,
      true,
      { host: "web.example.com", port: 443, path: "/ws" },
    );
    await connection.connect();
    FakeWebSocket.last().open();

    expect(FakeWebSocket.last().sent[0]).toBe(
      '<open to="ex&amp;ample.com" version="1.0" xmlns="urn:ietf:params:xml:ns:xmpp-framing"/>',
    );
  });

  it("CONNECTING 阶段 disconnect 直接完成收尾，迟到的 open 不再启动协商", async () => {
    const { sink, events } = createSinkEvents();
    const connection = new WSConnection(
      new JID("juliet@capulet.lit/balcony"),
      "secret",
      sink,
      true,
      { host: "web.example.com", port: 443, path: "/ws" },
    );
    let closeCount = 0;
    events.on("close", () => closeCount++);
    await connection.connect();
    const ws = FakeWebSocket.last();

    connection.disconnect();
    expect(connection.status).toBe(Status.DISCONNECTED);
    expect(closeCount).toBe(1);
    expect(ws.readyState).toBe(3);

    // 握手迟到的 open 与重复 disconnect 均不再产生协商流量/关闭通知
    ws.open();
    expect(ws.sent).toHaveLength(0);
    connection.disconnect();
    expect(closeCount).toBe(1);
  });

  it("已进入断开阶段时迟到的 open 不再发送 framing <open/>", async () => {
    const connection = new WSConnection(
      new JID("juliet@capulet.lit/balcony"),
      "secret",
      createSinkEvents().sink,
      true,
      { host: "web.example.com", port: 443, path: "/ws" },
    );
    await connection.connect();
    const ws = FakeWebSocket.last();
    connection.status = Status.DISCONNECTING;

    expect(() => ws.open()).not.toThrow();
    expect(ws.sent).toHaveLength(0);
  });

  it("建连解析期间断开并立即重连只创建一条 WebSocket", async () => {
    const connection = new WSConnection(
      new JID("juliet@capulet.lit/balcony"),
      "secret",
      createSinkEvents().sink,
      true,
      { host: "web.example.com", port: 443, path: "/ws" },
    );

    const first = connection.connect();
    connection.disconnect();
    const second = connection.connect();
    await Promise.all([first, second]);

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(connection.status).toBe(Status.CONNECTING);
    connection.disconnect();
    expect(connection.status).toBe(Status.DISCONNECTED);
  });

  it("WebSocket 建连 30 秒未建立时报告错误并完成断开收尾", async () => {
    vi.useFakeTimers();
    try {
      const { sink, events } = createSinkEvents();
      const connection = new WSConnection(
        new JID("juliet@capulet.lit/balcony"),
        "secret",
        sink,
        true,
        { host: "web.example.com", port: 443, path: "/ws" },
      );
      const errors: Error[] = [];
      let closeCount = 0;
      events.on("error", (error: Error) => errors.push(error));
      events.on("close", () => closeCount++);
      await connection.connect();
      const ws = FakeWebSocket.last();

      vi.advanceTimersByTime(30_000);

      expect(errors).toHaveLength(1);
      expect(errors[0]).toBeInstanceOf(ProtocolError);
      expect(errors[0].message).toContain("连接超时");
      expect((errors[0] as ProtocolError).retryable).toBe(true);
      expect(closeCount).toBe(1);
      expect(connection.status).toBe(Status.DISCONNECTED);
      expect(ws.readyState).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("open 回调内抛错走统一失败收尾，不逃出事件回调", async () => {
    const { sink, events } = createSinkEvents();
    const connection = new WSConnection(
      new JID("juliet@capulet.lit/balcony"),
      "secret",
      sink,
      true,
      { host: "web.example.com", port: 443, path: "/ws" },
    );
    const errors: Error[] = [];
    let closeCount = 0;
    events.on("error", (error: Error) => errors.push(error));
    events.on("close", () => closeCount++);
    await connection.connect();
    const ws = FakeWebSocket.last();
    vi.spyOn(ws, "send").mockImplementation(() => {
      throw new Error("send boom");
    });

    expect(() => ws.open()).not.toThrow();
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain("send boom");
    expect(closeCount).toBe(1);
    expect(connection.status).toBe(Status.DISCONNECTED);
  });
});
