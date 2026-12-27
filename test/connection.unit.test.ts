import { afterEach, describe, expect, it, vi } from "vitest";
import { Connection } from "../lib/connection";
import { JID } from "../lib/JID";
import { XMPPElement } from "../lib/ltx/Element";
import { Parser } from "../lib/ltx/Parser";
import { Iq, Message } from "../lib/stanza";
import { ProtocolError } from "../lib/errors";
import logger from "../lib/log";
import { Pubsub } from "../lib/plugins/xep0060/pubsub";
import XEP0060 from "../lib/plugins/xep0060";
import { XEP0297 } from "../lib/plugins/XEP0297";
import XEP0402 from "../lib/plugins/xep0402";
import { Pipeline } from "../lib/transport/pipeline";
import { Status, type TransportSink, type TransportSocket } from "../lib/transport/typing";
import type { TransportPipelineEvents } from "../lib/transport/stream-connection";
import type { Options } from "../lib/types";
import { TCP_TEST_ENDPOINT } from "./helpers/mock-transport";

/**
 * Connection 单元测试：注入假传输层，不建立任何 socket。
 * 覆盖发送校验与拦截、接收路由与插件转换、会话事件时序、自动重连调度、插件依赖解析与重建。
 * 用例按行为分组，一个 it 内覆盖同组多条断言。
 */

/** 假传输层：只实现 Connection 访问的字段与通知接收者 */
class FakeTransport {
  status: TransportSocket["status"] = Status.BINDED;
  host = "localhost";
  port = "5222";
  jid: JID = new JID("test@example.com/resource");
  streamFeatures = new Set<string>();
  pipeline = new Pipeline<TransportPipelineEvents>();
  readonly sent: Array<string | XMPPElement> = [];
  readonly connect = vi.fn(async () => {});
  readonly reconnect = vi.fn(async () => {});
  readonly disconnect = vi.fn();

  constructor(readonly sink: TransportSink) {}

  send(data: string | XMPPElement): void {
    this.sent.push(data);
  }
}

/** 建立带假传输层的连接；`bind` 为 false 时保持会话未就绪 */
function setup(options: Options = {}, bind = true) {
  const connection = new Connection("test@example.com/resource", "test123", {
    ...TCP_TEST_ENDPOINT,
    ...options,
  });
  const transport = new FakeTransport(connection._createSink());
  connection.transport = transport;
  if (bind) transport.sink.onBound(true);
  return { connection, transport };
}

/** 只驱动插件装配（不创建传输层），返回装配后的插件顺序 */
async function assemble(connection: Connection): Promise<string[]> {
  const lifecycle = connection as unknown as {
    instantiatePlugins(): Promise<void>;
  };
  await lifecycle.instantiatePlugins();
  const { pluginInstances } = connection as unknown as {
    pluginInstances: Map<string, unknown>;
  };
  return [...pluginInstances.keys()];
}

/** 构造只记录装配顺序的最小插件 */
function trackingPlugin(name: string, deps: string[], order: string[]) {
  return class {
    static readonly dependencies = deps;
    constructor() {
      order.push(name);
    }
    init() {}
  } as never;
}

describe("Connection（单元测试，假传输层）", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("send：拒绝缺少必备属性的 stanza，其余自动补全 id/xmlns 并归一化 groupchat 的 to", () => {
    const { connection, transport } = setup();

    expect(() => connection.send("<message><body>hi</body></message>")).toThrow(
      "message stanza缺少to属性",
    );
    expect(() =>
      connection.send("<iq><query xmlns='jabber:iq:register'/></iq>"),
    ).toThrow("iq stanza缺少type属性");

    // 群聊消息：to 归一化为裸 JID（房间 JID 取自 XEP-0045 示例）
    connection.send(
      '<message to="coven@chat.shakespeare.lit/thirdwitch" type="groupchat"><body>hi</body></message>',
    );
    const message = transport.sent[0] as XMPPElement;
    expect(message.getAttribute("to")).toBe("coven@chat.shakespeare.lit");
  });

  it("send：按注册顺序执行发送拦截器，最终元素交给传输层", () => {
    const { connection, transport } = setup();
    connection.pipeline.use("send", (ctx, next) => {
      ctx.stanza.setAttribute("data-step", "1");
      return next();
    });
    connection.pipeline.use("send", (ctx, next) => {
      ctx.stanza.setAttribute("data-step", `${ctx.stanza.getAttribute("data-step")}2`);
      return next();
    });

    connection.send('<message to="a@example.com"><body>x</body></message>');
    expect((transport.sent[0] as XMPPElement).getAttribute("data-step")).toBe("12");
  });

  it("send：流层元素不校验、不注入 id，但仍走发送管线", () => {
    const { connection, transport } = setup();
    const interceptor = vi.fn();
    connection.pipeline.use("send", (ctx, next) => {
      interceptor(ctx.stanza);
      return next();
    });

    connection.send(`<a xmlns='urn:xmpp:sm:3' h='3'/>`);

    expect(interceptor).toHaveBeenCalledTimes(1);
    const ack = transport.sent[0] as XMPPElement;
    expect(ack.namespaceURI).toBe("urn:xmpp:sm:3");
    expect(ack.getAttribute("h")).toBe("3");
    expect(ack.getAttribute("id")).toBeNull();
  });

  it("send：未建立传输层时抛错，不静默丢弃", () => {
    const connection = new Connection("test@example.com/resource", "test123");
    expect(connection.transport).toBeNull();
    expect(() =>
      connection.send('<message to="a@example.com"><body>x</body></message>'),
    ).toThrow();
  });

  it("sendAsync：同 id 响应 resolve，超时与发送失败 reject", async () => {
    vi.useFakeTimers();
    const { connection, transport } = setup();

    const answered = connection.sendAsync(
      Parser.parse('<iq type="get" id="ping-1"><ping xmlns="urn:xmpp:ping"/></iq>'),
    );
    transport.sink.onStanza(Parser.parse('<iq type="result" id="ping-1"/>'));
    await expect(answered).resolves.toBeInstanceOf(XMPPElement);

    const timedOut = connection.sendAsync(
      Parser.parse('<iq type="get" id="ping-2"/>'),
      1000,
    );
    const rejection = expect(timedOut).rejects.toMatchObject({
      name: "TimeoutError",
    });
    await vi.advanceTimersByTimeAsync(1000);
    await rejection;

    transport.send = () => {
      throw new Error("连接已断开");
    };
    await expect(
      connection.sendAsync(Parser.parse('<iq type="get" id="ping-3"/>')),
    ).rejects.toThrow("连接已断开");
    expect(connection.listenerCount("iq")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sendAsync：断开时立即结束所有等待中的请求", async () => {
    vi.useFakeTimers();
    const { connection, transport } = setup();
    const request = connection.sendAsync(
      Parser.parse('<iq type="get" id="pending-1"/>'),
    );
    const rejection = expect(request).rejects.toThrow("连接已断开");

    // 真实传输层在通知 close 前已把状态置为 DISCONNECTED
    transport.status = Status.DISCONNECTED;
    transport.sink.onClose();

    await rejection;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sendAsync：同 id 请求未结束时不覆盖旧等待项，新请求立即拒绝", async () => {
    vi.useFakeTimers();
    const { connection, transport } = setup();

    const first = connection.sendAsync(
      Parser.parse('<iq type="get" id="dup-1"/>'),
    );
    const second = connection.sendAsync(
      Parser.parse('<iq type="get" id="dup-1"/>'),
    );
    let state: "pending" | "resolved" | "rejected" = "pending";
    second.then(
      () => (state = "resolved"),
      () => (state = "rejected"),
    );
    await Promise.resolve();

    // 覆盖等待项会让旧 Promise 永远等不到响应，新请求也不应发出
    expect(state).toBe("rejected");
    // 旧请求不受影响，仍能被同 id 响应兑现
    transport.sink.onStanza(Parser.parse('<iq type="result" id="dup-1"/>'));
    await expect(first).resolves.toBeInstanceOf(XMPPElement);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("send/sendAsync：初始化清空管线期间也拒绝发送，不残留等待资源", async () => {
    vi.useFakeTimers();
    const { connection, transport } = setup();
    transport.status = Status.DISCONNECTED;
    const failures: Array<Promise<void>> = [];
    connection.registerPlugin("InitSender", class {
      constructor(readonly connection: Connection) {}
      init() {
        expect(() => this.connection.send('<iq type="get"/>')).toThrow("连接已断开");
        expect(() => this.connection.send('<r xmlns="urn:xmpp:sm:3"/>')).toThrow("连接已断开");
        failures.push(expect(this.connection.sendAsync(Parser.parse('<iq type="get"/>')))
          .rejects.toThrow("连接已断开"));
      }
    });
    const lifecycle = connection as unknown as {
      instantiatePlugins(): Promise<void>;
      initPlugins(): void;
    };
    await lifecycle.instantiatePlugins();
    lifecycle.initPlugins();
    await Promise.all(failures);
    expect(failures).toHaveLength(1);
    expect(transport.sent).toHaveLength(0);
    expect(connection.listenerCount("iq")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("send：协商期间拒绝业务 stanza，流层元素仍可发送；绑定后恢复业务发送", async () => {
    vi.useFakeTimers();
    const { connection, transport } = setup({}, false);
    transport.status = Status.AUTHENTICATED;
    for (const stanza of ['<message to="a@example.com"/>', '<iq type="get"/>', '<presence/>']) {
      expect(() => connection.send(stanza)).toThrow("会话尚未就绪");
    }
    await expect(connection.sendAsync(Parser.parse('<iq type="get"/>')))
      .rejects.toThrow("会话尚未就绪");
    expect(connection.listenerCount("iq")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    connection.send('<enable xmlns="urn:xmpp:sm:3"/>');
    expect(transport.sent).toHaveLength(1);
    transport.status = Status.BINDED;
    transport.sink.onBound(true);
    connection.send('<presence/>');
    expect(transport.sent).toHaveLength(2);
  });

  it("sendAsync：未建立传输层时返回 rejected Promise", async () => {
    vi.useFakeTimers();
    const connection = new Connection("test@example.com/resource", "test123");
    await expect(connection.sendAsync(Parser.parse('<iq type="get"/>')))
      .rejects.toThrow("连接已断开");
    expect(connection.listenerCount("iq")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("接收路由：先过接收拦截器，再按 tagName 分发并执行 stanza 插件转换", () => {
    const { connection, transport } = setup();
    const order: string[] = [];
    connection.pipeline.use("receive", (ctx, next) => {
      order.push(ctx.stanza.tagName);
      return next();
    });
    connection.registerStanzaPlugin("urn:test:caps", () => ({ caps: { node: "n1" } }));

    const messages: Message[] = [];
    const presence: string[] = [];
    const others: string[] = [];
    connection.on("message", (message) => messages.push(message));
    connection.on("presence", (stanza) => presence.push(stanza.tagName));
    connection.on("others", (stanza) => others.push(stanza.tagName));

    transport.sink.onStanza(
      Parser.parse(
        '<message from="romeo@montague.lit/orchard" to="juliet@capulet.lit"><x xmlns="urn:test:caps"/></message>',
      ),
    );
    transport.sink.onStanza(Parser.parse('<presence from="romeo@montague.lit/orchard"><show>away</show></presence>'));
    transport.sink.onStanza(Parser.parse('<r xmlns="urn:xmpp:sm:3"/>'));

    expect(order).toEqual(["message", "presence", "r"]);
    expect(messages).toHaveLength(1);
    expect(messages[0].to).toBeInstanceOf(JID);
    // x 元素被 stanza 插件处理成对象挂在实例上
    expect(messages[0].caps).toEqual({ node: "n1" });
    expect(presence).toEqual(["presence"]);
    expect(others).toEqual(["r"]);
  });

  it("接收路由：同一命名空间多个元素的数组结果按顺序拼接", () => {
    const { connection, transport } = setup();
    connection.registerStanzaPlugin("urn:test:item", (el) => ({
      items: [el.getAttribute("id")],
    }));
    const messages: Message[] = [];
    connection.on("message", (message) => messages.push(message));

    transport.sink.onStanza(
      Parser.parse(
        `<message to="juliet@capulet.lit">
           <item xmlns="urn:test:item" id="1"/>
           <item xmlns="urn:test:item" id="2"/>
         </message>`,
      ),
    );

    const items = (messages[0] as Message & { items?: string[] }).items;
    expect(items).toEqual(["1", "2"]);
  });

  it("接收路由：无转换器的子元素一律不留在实例上", () => {
    const { connection, transport } = setup();
    const messages: Message[] = [];
    connection.on("message", (message) => messages.push(message));

    transport.sink.onStanza(
      Parser.parse(
        `<message xmlns="jabber:client" from="romeo@montague.lit/orchard" to="juliet@capulet.lit">
          <x xmlns="vcard-temp:x:update"><photo/></x>
          <thread>t1</thread>
        </message>`,
      ),
    );

    expect(messages).toHaveLength(1);
    // 没有转换器的扩展元素不挂在实例上
    expect(messages[0].x).toBeUndefined();
    // thread 由 Message.parseMessage 解析为字段
    expect(messages[0].thread).toBe("t1");
  });

  it("接收：单个扩展解析抛错不影响报文派发，其余扩展照常解析", () => {
    const { connection, transport } = setup();
    const disconnect = vi.spyOn(connection, "disconnect");
    connection.registerStanzaPlugin("urn:test:bad", () => {
      throw new Error("扩展解析失败");
    });
    connection.registerStanzaPlugin("urn:test:caps", () => ({ caps: { node: "n1" } }));
    const messages: Message[] = [];
    const errors: Error[] = [];
    connection.on("error", (error) => errors.push(error));
    connection.on("message", (message) => messages.push(message));

    expect(() =>
      transport.sink.onStanza(
        Parser.parse(
          '<message from="romeo@montague.lit/orchard" to="juliet@capulet.lit">' +
            '<x xmlns="urn:test:bad"/><x xmlns="urn:test:caps"/></message>',
        ),
      ),
    ).not.toThrow();

    // 报文本体照常派发，解析失败的扩展留在原始 XML 中，其余扩展正常转换
    expect(errors).toHaveLength(0);
    expect(messages).toHaveLength(1);
    expect(messages[0].xml.getElementsByTagName("x")).toHaveLength(2);
    expect((messages[0] as Message & { caps?: unknown }).caps).toEqual({ node: "n1" });
    expect(disconnect).not.toHaveBeenCalled();
    expect(connection.transport).toBe(transport);
    expect(connection.isSessionActive).toBe(true);
  });

  it("接收：嵌套扩展解析抛错时保留元素字段，同层其他字段照常合并", () => {
    const { connection, transport } = setup();
    connection.registerStanzaPlugin("urn:test:bad", () => {
      throw new Error("嵌套扩展解析失败");
    });
    connection.registerStanzaPlugin("urn:test:outer", (el) => ({
      outer: {
        node: el.getAttribute("node"),
        child: el.firstElementChild,
      },
    }));
    const messages: Message[] = [];
    connection.on("message", (message) => messages.push(message));

    transport.sink.onStanza(
      Parser.parse(
        '<message from="a@example.com" to="juliet@capulet.lit">' +
          '<outer xmlns="urn:test:outer" node="n1"><child xmlns="urn:test:bad"/></outer>' +
          "</message>",
      ),
    );

    const outer = (messages[0] as Message & {
      outer?: { node?: string | null; child?: XMPPElement | null };
    }).outer;
    expect(outer?.node).toBe("n1");
    // 解析失败的元素没有被删除，调用方仍能读到原始 XML
    expect(outer?.child).toBeInstanceOf(XMPPElement);
  });

  it("接收：中间件抛错同样只上报 error", () => {
    const { connection, transport } = setup();
    connection.pipeline.use("receive", () => {
      throw new Error("中间件失败");
    });
    const errors: Error[] = [];
    connection.on("error", (error) => errors.push(error));

    transport.sink.onStanza(
      Parser.parse('<message from="a@example.com" to="juliet@capulet.lit"><body>x</body></message>'),
    );

    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe("中间件失败");
    expect(connection.isSessionActive).toBe(true);
  });

  it("接收路由：stanza 插件返回值里的同命名空间元素不再二次解析（event 分支与 xep0402 extensions）", () => {
    const { connection, transport } = setup();
    connection.registerStanzaPlugin(Pubsub.NS.EVENT, Pubsub.parseEventEl);
    connection.registerStanzaPlugin(XEP0402.NS, XEP0402.parseConferenceEl);
    connection.registerEventPlugin("bookmark:update", {
      tagName: "message",
      matcher: (message) =>
        message.event?.node === XEP0402.NS &&
        message.event?.items?.some((item) => item.conference != null) === true,
    });
    const messages: Message[] = [];
    const updates: Message[] = [];
    connection.on("message", (message) => {
      messages.push(message);
    });
    connection.on("bookmark:update", (message) => {
      updates.push(message);
    });

    // XEP-0060 §8.4.2 Example 160：delete 分支带 <redirect/>，二次解析会丢掉该字段
    transport.sink.onStanza(
      Parser.parse(
        `<message from="pubsub.shakespeare.lit" to="juliet@capulet.lit">
          <event xmlns="http://jabber.org/protocol/pubsub#event">
            <delete node="princely_musings">
              <redirect uri="xmpp:hamlet@denmark.lit?;node=blog"/>
            </delete>
          </event>
        </message>`,
      ),
    );
    expect(messages).toHaveLength(1);
    expect(messages[0].event?.type).toBe("delete");
    expect(messages[0].event?.redirect).toBe("xmpp:hamlet@denmark.lit?;node=blog");

    // XEP-0402 §3.2 通知：conference 的 <extensions/> 与 conference 同命名空间，
    // 二次解析会命中 parseConferenceEl 的校验收而抛错（真实传输路径上会断开连接）
    const bookmarkMessage = `<message type="headline" from="juliet@capulet.lit" to="juliet@capulet.lit/balcony">
      <event xmlns="http://jabber.org/protocol/pubsub#event">
        <items node="urn:xmpp:bookmarks:1">
          <item id="orchard@conference.shakespeare.lit">
            <conference xmlns="urn:xmpp:bookmarks:1" name="The Orchard" autojoin="1">
              <nick>JC</nick>
              <extensions>
                <state xmlns="http://myclient.example/bookmark/state" minimized="true"/>
              </extensions>
            </conference>
          </item>
          <item id="garden@conference.shakespeare.lit">
            <conference xmlns="urn:xmpp:bookmarks:1" name="The Garden">
              <nick>JC</nick>
            </conference>
          </item>
        </items>
      </event>
    </message>`;
    expect(() => transport.sink.onStanza(Parser.parse(bookmarkMessage))).not.toThrow();
    expect(updates).toHaveLength(1);
    const items = updates[0].event?.type === "items" ? updates[0].event.items : undefined;
    // 数组里的每一项都要走转换，而不是只有首项
    expect(items?.map((item) => item.conference?.name)).toEqual([
      "The Orchard",
      "The Garden",
    ]);
    expect(
      items?.[0]?.conference?.extensions?.map((el) => el.localName),
    ).toEqual(["state"]);
  });

  it("type=error 的节：<error/> 转为结构化对象，thread 正常解析", () => {
    const { connection, transport } = setup();
    const messages: Message[] = [];
    const iqs: Iq[] = [];
    connection.on("message", (message) => messages.push(message));
    connection.on("iq", (iq) => iqs.push(iq));

    transport.sink.onStanza(
      Parser.parse(
        `<message xmlns="jabber:client" from="pubsub.shakespeare.lit" to="juliet@capulet.lit" type="error">
          <thread>t1</thread>
          <error type="cancel">
            <item-not-found xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/>
            <text xmlns="urn:ietf:params:xml:ns:xmpp-stanzas">节点不存在</text>
            <unsupported xmlns="http://jabber.org/protocol/pubsub#errors" feature="retrieve-items"/>
          </error>
        </message>`,
      ),
    );

    expect(messages[0].type).toBe("error");
    // 条件取 stanza 命名空间，pubsub#errors 的 <unsupported/> 按 tagName 原样保留
    expect(messages[0].error).toMatchObject({
      type: "cancel",
      condition: "item-not-found",
      text: "节点不存在",
    });
    expect(messages[0].error!.unsupported).toBeInstanceOf(XMPPElement);
    // thread 已解析为字段，不受 error 解析影响
    expect(messages[0].thread).toBe("t1");

    transport.sink.onStanza(
      Parser.parse(
        `<iq xmlns="jabber:client" from="pubsub.shakespeare.lit" to="juliet@capulet.lit" type="error" id="i1">
          <error type="modify"><bad-request xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/></error>
        </iq>`,
      ),
    );
    expect(iqs[0].error).toMatchObject({ type: "modify", condition: "bad-request" });
  });

  it("注册 XEP0060 后：pubsub#errors 附加条件在 <error/> 上解析为对象（§11.1 Example 19）", () => {
    const { connection, transport } = setup();
    const iqs: Iq[] = [];
    connection.on("iq", (iq) => iqs.push(iq));
    new XEP0060(connection).init();

    transport.sink.onStanza(
      Parser.parse(
        `<iq xmlns="jabber:client" from="pubsub.shakespeare.lit" type="error" id="i2">
          <error type="cancel">
            <feature-not-implemented xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/>
            <unsupported xmlns="http://jabber.org/protocol/pubsub#errors" feature="retrieve-subscriptions"/>
          </error>
        </iq>`,
      ),
    );

    expect(iqs[0].error).toMatchObject({
      type: "cancel",
      condition: "feature-not-implemented",
      pubsub: { condition: "unsupported", feature: "retrieve-subscriptions" },
    });
  });

  it("error 解析不影响转发节：forwarded 内的 <message/> 保持原元素", () => {
    const { connection, transport } = setup();
    connection.registerStanzaPlugin(XEP0297.NS, XEP0297.parseForwardedEl);
    const messages: Message[] = [];
    connection.on("message", (message) => messages.push(message));

    transport.sink.onStanza(
      Parser.parse(
        `<message from="juliet@capulet.lit" to="romeo@montague.lit">
          <forwarded xmlns="urn:xmpp:forward:0">
            <delay xmlns="urn:xmpp:delay" stamp="2024-01-01T00:00:00Z"/>
            <message xmlns="jabber:client" type="error" from="a@b" to="c@d"/>
          </forwarded>
        </message>`,
      ),
    );

    /** forwarded 的键随内层 stanza 类型变化，取 message 键断言其未被改写 */
    const forwarded = messages[0].forwarded as unknown as Record<string, unknown>;
    expect(forwarded.message).toBeInstanceOf(XMPPElement);
    expect((forwarded.message as XMPPElement).tagName).toBe("message");
  });

  it("会话事件：onBound→session:start 并采纳服务端 JID、close→session:end 并清理监听", () => {
    const { connection, transport } = setup({}, false);
    const events: string[] = [];
    connection.on("session:start", () => events.push("session:start"));
    connection.on("session:end", () => events.push("session:end"));

    transport.jid = new JID("juliet@capulet.lit/from-server");
    transport.sink.onBound(true);
    expect(connection.jid.toString()).toBe("juliet@capulet.lit/from-server");

    transport.status = Status.DISCONNECTED;
    transport.sink.onClose();

    expect(events).toEqual(["session:start", "session:end"]);
    // 真断开后 finishSession 清空全部监听器
    expect(connection.listenerCount("session:start")).toBe(0);
  });

  it("onBound(true) 先调插件 onSessionBound 再派发事件，流恢复跳过钩子", async () => {
    const { connection, transport } = setup({}, false);
    const events: string[] = [];
    class ProbePlugin {
      static readonly dependencies = [] as const;
      init() {}
      /** 记录钩子被调用时的会话状态，验证钩子内可直接发 stanza */
      onSessionBound() {
        events.push(`plugin:active=${connection.isSessionActive}`);
      }
    }
    connection.registerPlugin("Probe", ProbePlugin as never);
    await (connection as unknown as {
      instantiatePlugins(): Promise<void>;
    }).instantiatePlugins();

    connection.on("session:start", () => events.push("session:start"));
    connection.on("reconnected", () => events.push("reconnected"));

    // 首次绑定走 session:start
    transport.sink.onBound(true);
    expect(events).toEqual(["plugin:active=true", "session:start"]);

    // 新会话：钩子先于事件，插件在钩子里已能发送
    transport.sink.onBound(true);
    // 流恢复：会话延续，不调钩子，但仍派发 reconnected
    transport.sink.onBound(false);
    expect(events).toEqual([
      "plugin:active=true",
      "session:start",
      "plugin:active=true",
      "reconnected",
      "reconnected",
    ]);
  });

  it("onBound(true) 抛错的插件不影响其余插件与生命周期事件", async () => {
    const { connection, transport } = setup({}, false);
    const calls: string[] = [];
    class BadPlugin {
      static readonly dependencies = [] as const;
      init() {}
      onSessionBound() {
        throw new Error("重建失败");
      }
    }
    class GoodPlugin {
      static readonly dependencies = [] as const;
      init() {}
      onSessionBound() {
        calls.push("good");
      }
    }
    connection.registerPlugin("Bad", BadPlugin as never);
    connection.registerPlugin("Good", GoodPlugin as never);
    await (connection as unknown as {
      instantiatePlugins(): Promise<void>;
    }).instantiatePlugins();
    connection.on("session:start", () => calls.push("session:start"));

    expect(() => transport.sink.onBound(true)).not.toThrow();
    expect(calls).toEqual(["good", "session:start"]);
    expect(connection.isSessionActive).toBe(true);
  });

  it("断开后传输层的迟到 onBound 不恢复会话，也不调用插件钩子", async () => {
    const { connection, transport } = setup({}, false);
    const hook = vi.fn();
    class ProbePlugin {
      static readonly dependencies = [] as const;
      init() {}
      onSessionBound = hook;
    }
    connection.registerPlugin("Probe", ProbePlugin as never);
    await (connection as unknown as {
      instantiatePlugins(): Promise<void>;
    }).instantiatePlugins();
    const events: string[] = [];
    connection.on("session:start", () => events.push("session:start"));

    connection.transport = null;
    transport.sink.onBound(true);

    expect(hook).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(connection.isSessionActive).toBe(false);
  });

  it("会话钩子按依赖拓扑排序调用，依赖先于依赖方", async () => {
    const { connection, transport } = setup({}, false);
    const order: string[] = [];
    class DepPlugin {
      static readonly dependencies = [] as const;
      init() {
        order.push("dep:init");
      }
      onSessionBound() {
        order.push("dep:hook");
      }
    }
    class UserPlugin {
      static readonly dependencies = ["Dep"] as const;
      init() {
        order.push("user:init");
      }
      onSessionBound() {
        order.push("user:hook");
      }
    }
    // 依赖方先注册，依赖后注册：排序后依赖仍排在前面
    connection.registerPlugin("User", UserPlugin as never);
    connection.registerPlugin("Dep", DepPlugin as never);

    const lifecycle = connection as unknown as {
      instantiatePlugins(): Promise<void>;
      initPlugins(): void;
    };
    await lifecycle.instantiatePlugins();
    lifecycle.initPlugins();
    transport.sink.onBound(true);

    expect(order).toEqual(["dep:init", "user:init", "dep:hook", "user:hook"]);
  });

  it("插件依赖成环时不会卡死，两个插件都完成装配", async () => {
    const connection = new Connection("test@example.com/resource", "test123");
    const order: string[] = [];
    class A {
      static readonly dependencies = ["B"] as const;
      constructor() {
        order.push("A");
      }
      init() {}
    }
    class B {
      static readonly dependencies = ["A"] as const;
      constructor() {
        order.push("B");
      }
      init() {}
    }
    connection.registerPlugin("A", A as never);
    connection.registerPlugin("B", B as never);

    const names = await assemble(connection);

    // 环上两条依赖无法同时满足，但两个插件都会装配且各只装配一次
    expect(names.sort()).toEqual(["A", "B"]);
    expect(order.sort()).toEqual(["A", "B"]);
  });

  it("多级依赖链倒序注册时按依赖顺序装配", async () => {
    const connection = new Connection("test@example.com/resource", "test123");
    const order: string[] = [];
    connection.registerPlugin("C", trackingPlugin("C", ["B"], order));
    connection.registerPlugin("B", trackingPlugin("B", ["A"], order));
    connection.registerPlugin("A", trackingPlugin("A", [], order));

    await assemble(connection);

    expect(order).toEqual(["A", "B", "C"]);
  });

  it("钻石依赖的共享节点只装配一次且排在最前", async () => {
    const connection = new Connection("test@example.com/resource", "test123");
    const order: string[] = [];
    connection.registerPlugin("A", trackingPlugin("A", ["B", "C"], order));
    connection.registerPlugin("B", trackingPlugin("B", ["D"], order));
    connection.registerPlugin("C", trackingPlugin("C", ["D"], order));
    connection.registerPlugin("D", trackingPlugin("D", [], order));

    await assemble(connection);

    expect(order).toEqual(["D", "B", "C", "A"]);
  });

  it("自动补注册的内置依赖排在依赖方之前", async () => {
    const connection = new Connection("test@example.com/resource", "test123");
    connection.registerPlugin("XEP0410");

    const names = await assemble(connection);

    // 0045/0199 依赖 0030，0410 依赖 0045/0199
    expect(names).toEqual(["XEP0030", "XEP0045", "XEP0199", "XEP0410"]);
  });

  it("自动补注册的未显式注册内置依赖各 warn 一次，显式注册的不 warn", async () => {
    const warn = vi
      .spyOn(logger.getLogger("connection"), "warn")
      .mockImplementation(() => {});
    const countWarnFor = (pluginName: string) =>
      warn.mock.calls.filter(
        ([msg]) =>
          typeof msg === "string" && msg.includes(`${pluginName} 插件`),
      ).length;

    // XEP0410 未显式注册的 0045/0199 会被补注册，0030 被 0045/0199 共同依赖也只提示一次
    const autoConn = new Connection("test@example.com/resource", "test123");
    autoConn.registerPlugin("XEP0410");
    await assemble(autoConn);

    expect(countWarnFor("XEP0030")).toBe(1);
    expect(countWarnFor("XEP0045")).toBe(1);
    expect(countWarnFor("XEP0199")).toBe(1);
    expect(countWarnFor("XEP0410")).toBe(0);

    // 显式 registerPlugin 过的依赖不再提示
    warn.mockClear();
    const explicitConn = new Connection("test@example.com/resource", "test123");
    explicitConn.registerPlugin("XEP0410");
    explicitConn.registerPlugin("XEP0045");
    await assemble(explicitConn);

    expect(countWarnFor("XEP0045")).toBe(0);
    expect(countWarnFor("XEP0199")).toBe(1);
    expect(countWarnFor("XEP0030")).toBe(1);
  });

  it("session:end 派发前先降级会话状态：监听器内不可再发送业务 stanza", () => {
    const { connection, transport } = setup();
    let activeDuringEnd: boolean | undefined;

    connection.on("session:end", () => {
      activeDuringEnd = connection.isSessionActive;
      expect(() =>
        connection.send('<message to="a@example.com"><body>x</body></message>'),
      ).toThrow("会话尚未就绪");
    });

    connection.disconnect();

    expect(activeDuringEnd).toBe(false);
    expect(transport.disconnect).toHaveBeenCalledTimes(1);
  });

  it("session:beforeclose 在 session:end 之前同步派发，此时会话与传输层仍可用", () => {
    const { connection, transport } = setup();
    const events: string[] = [];

    connection.on("session:beforeclose", () => {
      events.push("beforeclose");
      // 会话仍可用、transport 未释放：可写出最后的流层元素
      expect(connection.isSessionActive).toBe(true);
      connection.send(`<a xmlns='urn:xmpp:sm:3' h='1'/>`);
    });
    connection.on("session:end", () => events.push("session:end"));

    connection.disconnect();

    expect(events).toEqual(["beforeclose", "session:end"]);
    // 同步写出：disconnect() 返回时已到达传输层
    expect(transport.sent).toHaveLength(1);
    expect(transport.disconnect).toHaveBeenCalledTimes(1);
  });

  it("非主动断开不派发 session:beforeclose", () => {
    const { connection, transport } = setup({ reconnect: false });
    const events: string[] = [];
    connection.on("session:beforeclose", () => events.push("beforeclose"));
    connection.on("session:end", () => events.push("session:end"));

    transport.status = Status.DISCONNECTED;
    transport.sink.onClose();

    expect(events).toEqual(["session:end"]);
  });

  it("自动重连：断线只发一次 connection:lost，重连成功后 reconnected 且不再发 session:start", async () => {
    vi.useFakeTimers();
    const { connection, transport } = setup(
      { reconnect: true, reconnectInterval: 10 },
      false,
    );
    const events: string[] = [];
    connection.on("session:start", () => events.push("session:start"));
    connection.on("connection:lost", () => events.push("connection:lost"));
    connection.on("beforereconnect", () => events.push("beforereconnect"));
    connection.on("reconnected", () => events.push("reconnected"));

    transport.sink.onBound(true);
    transport.status = Status.DISCONNECTED;
    transport.sink.onClose();
    expect(events).toEqual(["session:start", "connection:lost"]);

    await vi.advanceTimersByTimeAsync(10);
    expect(transport.reconnect).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["session:start", "connection:lost", "beforereconnect"]);

    transport.sink.onBound(true);
    expect(events).toEqual([
      "session:start",
      "connection:lost",
      "beforereconnect",
      "reconnected",
    ]);
  });

  it("首连未建立会话即关闭：上报 error 并按网络断开重连，不发 session:end", async () => {
    vi.useFakeTimers();
    const { connection, transport } = setup(
      { reconnect: true, reconnectInterval: 10 },
      false,
    );
    const events: string[] = [];
    connection.on("session:end", () => events.push("session:end"));
    connection.on("connection:lost", () => events.push("connection:lost"));
    connection.on("error", (error) => events.push(`error:${error.message}`));

    transport.status = Status.DISCONNECTED;
    transport.sink.onError(new Error("连接被拒绝"));
    transport.sink.onClose();

    // 从未建立会话：不发 session:end / connection:lost
    expect(events).toEqual(["error:连接被拒绝"]);
    expect(connection.isSessionActive).toBe(false);

    await vi.advanceTimersByTimeAsync(10);
    expect(transport.reconnect).toHaveBeenCalledTimes(1);
  });

  it("首连协商超时：上报 TimeoutError 并按网络断开重连，重连成功后发 session:start", async () => {
    vi.useFakeTimers();
    const { connection, transport } = setup(
      { reconnect: true, reconnectInterval: 10 },
      false,
    );
    const events: string[] = [];
    connection.on("session:start", () => events.push("session:start"));
    connection.on("connection:lost", () => events.push("connection:lost"));
    connection.on("beforereconnect", () => events.push("beforereconnect"));
    connection.on("error", (error) => events.push(`error:${error.name}`));

    // 传输层协商看门狗：retryable 的协议错误，随后关闭连接
    transport.status = Status.DISCONNECTED;
    transport.sink.onError(
      new ProtocolError({
        scope: "stream",
        message: "协商超时: 30 秒内未收到服务器数据",
        retryable: true,
      }),
    );
    transport.sink.onClose();

    // 未建立会话：不区分“超时”与网络断开，直接按可重试错误处理
    expect(events).toEqual(["error:ProtocolError"]);
    expect(connection.isSessionActive).toBe(false);

    await vi.advanceTimersByTimeAsync(10);
    expect(transport.reconnect).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["error:ProtocolError", "beforereconnect"]);

    transport.sink.onBound(true);
    expect(events).toEqual([
      "error:ProtocolError",
      "beforereconnect",
      "session:start",
    ]);
  });

  it("首连在绑定前关闭且无传输错误：不发 session:end，按网络断开重连", async () => {
    vi.useFakeTimers();
    const { connection, transport } = setup(
      { reconnect: true, reconnectInterval: 10 },
      false,
    );
    const events: string[] = [];
    connection.on("error", (error) => events.push(error.message));
    connection.on("session:end", () => events.push("session:end"));
    connection.on("connection:lost", () => events.push("connection:lost"));

    transport.status = Status.DISCONNECTED;
    transport.sink.onClose();

    expect(events).toEqual([]);

    await vi.advanceTimersByTimeAsync(10);
    expect(transport.reconnect).toHaveBeenCalledTimes(1);
    expect(events).toEqual([]);
  });

  it("首连失败后重连成功：仍发 session:start，不发 reconnected", async () => {
    vi.useFakeTimers();
    const { connection, transport } = setup(
      { reconnect: true, reconnectInterval: 10 },
      false,
    );
    const events: string[] = [];
    connection.on("session:start", () => events.push("session:start"));
    connection.on("reconnected", () => events.push("reconnected"));
    connection.on("connection:lost", () => events.push("connection:lost"));

    transport.status = Status.DISCONNECTED;
    transport.sink.onClose();
    await vi.advanceTimersByTimeAsync(10);
    expect(transport.reconnect).toHaveBeenCalledTimes(1);

    // 首次绑定成功：从未发过 session:start，重连成功也应发它
    transport.sink.onBound(true);
    expect(events).toEqual(["session:start"]);
  });

  it("已建立会话遇到 system-shutdown：不终结会话，按网络断开重连", async () => {
    vi.useFakeTimers();
    const { connection, transport } = setup({
      reconnect: true,
      reconnectInterval: 10,
    });
    const events: string[] = [];
    connection.on("error", () => events.push("error"));
    connection.on("session:end", () => events.push("session:end"));
    connection.on("connection:lost", () => events.push("connection:lost"));

    transport.status = Status.DISCONNECTED;
    transport.sink.onError(
      new ProtocolError({
        scope: "stream",
        message: "流错误: system-shutdown",
        condition: "system-shutdown",
        retryable: true,
      }),
    );
    transport.sink.onClose();

    // 可重试：不发 session:end，按网络断开处理
    expect(events).toEqual(["error", "connection:lost"]);

    await vi.advanceTimersByTimeAsync(10);
    expect(transport.reconnect).toHaveBeenCalledTimes(1);
  });

  it("已建立会话遇到不可重试错误：上报 error、结束会话且不再重连", () => {
    const { connection, transport } = setup({ reconnect: true });
    const events: string[] = [];
    connection.on("error", (error) => events.push(`error:${error.message}`));
    connection.on("session:end", () => events.push("session:end"));

    transport.status = Status.DISCONNECTED;
    transport.sink.onError(
      new ProtocolError({
        scope: "sasl",
        message: "认证失败: not-authorized",
        condition: "not-authorized",
      }),
    );
    transport.sink.onClose();

    expect(events).toEqual(["error:认证失败: not-authorized", "session:end"]);
    expect(transport.reconnect).not.toHaveBeenCalled();
  });

  it("connect：浏览器非安全上下文直接拒绝，避免 crypto API 未定义", async () => {
    vi.stubGlobal("isSecureContext", false);
    const connection = new Connection("user@example.com/resource", "pass");

    await expect(connection.connect()).rejects.toThrow("安全上下文");
  });

  it("connect：建连同步失败后重试不重复初始化插件，用户监听器保留", async () => {
    const connection = new Connection("user@example.com/resource", "pass", {
      ...TCP_TEST_ENDPOINT,
      protocol: "mock",
    });
    let attempt = 0;
    connection.registerTransport("mock", ({ sink }) => {
      attempt++;
      const transport = new FakeTransport(sink);
      // 首次模拟 openTransport 同步失败：connect() reject，传输层状态复位
      if (attempt === 1) {
        transport.status = Status.DISCONNECTED;
        transport.connect.mockRejectedValueOnce(new Error("建连失败"));
      }
      return transport;
    });

    let constructed = 0;
    let initialized = 0;
    connection.registerPlugin(
      "TestPlugin",
      class {
        static readonly dependencies = [] as string[];
        constructor() {
          constructed++;
        }
        init() {
          initialized++;
          // 插件在 init 中注册的监听器：重试时不能重复
          connection.on("message", () => {});
        }
      } as never,
    );
    const userHandler = vi.fn();
    connection.on("message", userHandler);

    await expect(connection.connect()).rejects.toThrow("建连失败");
    expect(constructed).toBe(1);
    expect(initialized).toBe(1);

    await connection.connect();
    expect(constructed).toBe(1);
    expect(initialized).toBe(1);
    // 用户监听器与插件监听器各一条，没有叠加
    expect(connection.listenerCount("message")).toBe(2);
  });

  it("connect：首次失败且 transport 已复位时手动重试复用同一实例并保留传输管线中间件", async () => {
    const connection = new Connection("user@example.com/resource", "pass", {
      ...TCP_TEST_ENDPOINT,
      protocol: "mock",
    });
    let created = 0;
    connection.registerTransport("mock", ({ sink }) => {
      created++;
      const transport = new FakeTransport(sink);
      transport.status = Status.DISCONNECTED;
      transport.connect
        .mockRejectedValueOnce(new Error("首次建连失败"))
        .mockResolvedValueOnce(undefined);
      return transport;
    });

    const middleware = vi.fn();
    connection.registerPlugin(
      "TransportMiddlewarePlugin",
      class {
        static readonly dependencies = [] as string[];
        init() {
          connection.transport!.pipeline.use("stream:features:mechanisms", (_ctx, next) => {
            middleware();
            return next();
          });
        }
      } as never,
    );

    await expect(connection.connect()).rejects.toThrow("首次建连失败");
    const retained = connection.transport!;
    expect(retained.status).toBe(Status.DISCONNECTED);

    await connection.connect();

    expect(created).toBe(1);
    expect(connection.transport).toBe(retained);
    await retained.pipeline.run("stream:features:mechanisms", {
      stanza: Parser.parse("<features/>"),
    });
    expect(middleware).toHaveBeenCalledTimes(1);
  });

  it("connect：transport 失败且状态未复位时统一收尾，手动重试在新实例上重新执行插件 init", async () => {
    const connection = new Connection("user@example.com/resource", "pass", {
      ...TCP_TEST_ENDPOINT,
      protocol: "mock",
    });
    let created = 0;
    connection.registerTransport("mock", ({ sink }) => {
      created++;
      const attempt = created;
      const transport = new FakeTransport(sink);
      transport.status = Status.DISCONNECTED;
      if (attempt === 1) {
        transport.connect.mockImplementationOnce(() => {
          // 自定义传输失败时未自行把状态复位为 DISCONNECTED
          transport.status = Status.ERROR;
          return Promise.reject(new Error("自定义建连失败"));
        });
      }
      return transport;
    });

    const middleware = vi.fn();
    connection.registerPlugin(
      "TransportMiddlewarePlugin",
      class {
        static readonly dependencies = [] as string[];
        init() {
          connection.transport!.pipeline.use("stream:features:mechanisms", (_ctx, next) => {
            middleware();
            return next();
          });
        }
      } as never,
    );

    const onError = vi.fn();
    connection.on("error", onError);
    await expect(connection.connect()).rejects.toThrow("自定义建连失败");

    // error 在清理监听器前已派发；异常状态的 transport 已被完整收尾清空
    expect(onError).toHaveBeenCalledTimes(1);
    expect(connection.transport).toBeNull();

    await connection.connect();

    expect(created).toBe(2);
    const nextTransport = connection.transport!;
    await nextTransport.pipeline.run("stream:features:mechanisms", {
      stanza: Parser.parse("<features/>"),
    });
    // 新实例重新执行了 init()，且中间件未重复叠加
    expect(middleware).toHaveBeenCalledTimes(1);
  });

  it("registerPlugin：插件初始化后拒绝注册，disconnect() 后可重新注册", async () => {
    const connection = new Connection("user@example.com/resource", "pass", {
      ...TCP_TEST_ENDPOINT,
      protocol: "mock",
    });
    connection.registerTransport("mock", ({ sink }) => new FakeTransport(sink));
    connection.registerPlugin(
      "TestPlugin",
      class {
        static readonly dependencies = [] as string[];
        init() {}
      } as never,
    );

    await connection.connect();
    expect(() =>
      connection.registerPlugin(
        "LatePlugin",
        class {
          static readonly dependencies = [] as string[];
          init() {}
        } as never,
      ),
    ).toThrow("插件已初始化");

    // 断开后注册禁制解除，下一次 connect() 会连同新插件一起重建
    connection.disconnect();
    expect(() =>
      connection.registerPlugin(
        "LatePlugin",
        class {
          static readonly dependencies = [] as string[];
          init() {}
        } as never,
      ),
    ).not.toThrow();
  });

  it("connect：单个插件 init() 抛错不阻断建连，其余插件照常初始化", async () => {
    const connection = new Connection("user@example.com/resource", "pass", {
      ...TCP_TEST_ENDPOINT,
      protocol: "mock",
    });
    connection.registerTransport("mock", ({ sink }) => new FakeTransport(sink));
    const initialized: string[] = [];
    connection.registerPlugin(
      "BadPlugin",
      class {
        static readonly dependencies = [] as string[];
        init() {
          throw new Error("init 失败");
        }
      } as never,
    );
    connection.registerPlugin(
      "GoodPlugin",
      class {
        static readonly dependencies = [] as string[];
        init() {
          initialized.push("GoodPlugin");
        }
      } as never,
    );
    const onError = vi.fn();
    connection.on("error", onError);

    await connection.connect();
    expect(initialized).toEqual(["GoodPlugin"]);
    // 插件初始化失败只记日志，不升级为连接错误
    expect(onError).not.toHaveBeenCalled();
  });

  it("connect：插件实例化失败经 error 事件上报并拒绝本次连接", async () => {
    const connection = new Connection("user@example.com/resource", "pass", {
      ...TCP_TEST_ENDPOINT,
      protocol: "mock",
    });
    connection.registerTransport("mock", ({ sink }) => new FakeTransport(sink));
    connection.registerPlugin(
      "BrokenPlugin",
      class {
        static readonly dependencies = [] as string[];
        constructor() {
          throw new Error("构造失败");
        }
        init() {}
      } as never,
    );
    const onError = vi.fn();
    connection.on("error", onError);

    await expect(connection.connect()).rejects.toThrow("构造失败");
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
