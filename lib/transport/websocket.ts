import { Status } from "./typing";
import type { TransportEndpoint, TransportSink } from "./typing";
import {
  StreamConnection,
  isStreamFeatures,
  type SendContext,
} from "./stream-connection";
import { Parser, escapeXML, type XMPPElement } from "@/ltx";
import { JID } from "@/JID";
import { ProtocolError } from "@/errors";
import logger from "@/log";
// 传输层按需调用该静态方法解析端点；该模块不反向依赖传输层
import XEP0156 from "@/plugins/xep0156";

const log = logger.getLogger("WS");
const FRAMING_NS = "urn:ietf:params:xml:ns:xmpp-framing";

type BrowserWebSocket = typeof globalThis.WebSocket;
type WebSocketInstance = InstanceType<BrowserWebSocket>;

/**
 * XMPP over WebSocket (RFC 7395)
 *
 * 与 TCP（RFC 6120）的差异全部集中在本类：
 * - 流开启/关闭使用 framing：`<open/>` / `<close xmlns="...xmpp-framing"/>`
 * - 无 STARTTLS；TLS 由 wss:// 提供
 * - 每条 WebSocket 消息是一个完整 XML 文档（不是连续流）
 * - 必须使用 "xmpp" 子协议
 *
 * SASL/绑定/会话恢复流程由 {@link StreamConnection} 基类复用。
 */
export class WSConnection extends StreamConnection {
  private ws: WebSocketInstance | null = null;
  /** 端点配置；重连时复用 */
  private endpoint: TransportEndpoint;
  private readonly tls: boolean;
  host = "";
  port = "";

  constructor(
    jid: JID,
    password: string,
    sink: TransportSink,
    tls = true,
    endpoint?: TransportEndpoint,
  ) {
    super(jid, password, sink);
    this.tls = tls;
    this.endpoint = endpoint ?? {};
    // WebSocket 没有 STARTTLS：首个流特性直接进入 SASL 决策
    this.pipeline.use(
      "stream:features:starttls",
      this.onFeaturesStartTls.bind(this),
    );
  }

  /** 建立 WebSocket 连接（RFC 7395 §3）：按端点配置拼接地址，重连时复用 */
  protected async openTransport(_reconnect: boolean): Promise<void> {
    const isOpening = () =>
      this.status === Status.CONNECTING || this.status === Status.RECONNECTING;
    // 端点不完整时按 XEP-0156 从 host-meta 发现；重连沿用已解析的端点
    if (!this.endpoint.host || this.endpoint.port == null) {
      this.endpoint = await XEP0156.resolveEndpoint(this.jid.domain);
      // 等待期间已主动断开：不再创建底层连接
      if (!isOpening()) return;
    }
    const endpoint = this.endpoint;

    const scheme = this.tls ? "wss" : "ws";
    // 缺省端口由最终 scheme 决定（host-meta 只报告显式端口）；写回端点供重连复用
    const port = endpoint.port ?? (this.tls ? 443 : 80);
    this.endpoint = { ...endpoint, port };
    const path = endpoint.path ? `/${endpoint.path.replace(/^\/+/, "")}` : "";
    const targetUrl = `${scheme}://${endpoint.host}:${port}${path}`;
    // 端点不完整时已由 resolveEndpoint 补齐，且 URL 解析保证 host 非空
    this.host = endpoint.host!;
    this.port = String(port);

    const WSCtor = await this.resolveWebSocket();
    if (!isOpening()) return;
    // 并发解析续体已被另一条连接抢先创建：不再覆盖 this.ws
    if (this.ws) return;
    log.debug("connecting", targetUrl);
    const ws = new WSCtor(targetUrl, "xmpp");
    this.ws = ws;
    // 回调绑定到具体实例：已被替换/清理的旧连接事件不影响当前会话
    ws.onopen = () => this.onOpen(ws);
    ws.onclose = (ev) => this.onClose(ws, ev);
    ws.onmessage = (ev) => this.onMessage(ws, ev);
    ws.onerror = () => this.onError(ws);
    // 建连超时：30 秒未进入 OPEN 则放弃本次握手
    this.startConnectTimer((error) => {
      if (this.ws !== ws) return;
      this.handleFailure(error);
    });
  }

  private async resolveWebSocket(): Promise<BrowserWebSocket> {
    if (typeof globalThis.WebSocket !== "undefined") {
      return globalThis.WebSocket;
    }
    // Node.js optional dependency (`ws`)；非字面量说明符可避免 noImplicitAny 下的 TS7016
    const wsSpecifier: string = "ws";
    const mod = (await import(wsSpecifier)) as { default?: BrowserWebSocket } &
      BrowserWebSocket;
    return mod.default ?? mod;
  }

  /** 解绑回调；保留空 error 监听，避免 Node ws 中止握手时因无 error 监听而抛错 */
  private detachSocket(ws: WebSocketInstance): void {
    ws.onopen = null;
    ws.onclose = null;
    ws.onmessage = null;
    ws.onerror = () => {};
  }

  /** 解绑并尽力关闭一条底层连接 */
  private discardSocket(ws: WebSocketInstance): void {
    this.detachSocket(ws);
    try {
      if (ws.readyState === 0 /* CONNECTING */ || ws.readyState === 1 /* OPEN */) {
        ws.close();
      }
    } catch {
      // 部分实现在 CONNECTING 阶段 close() 会抛错；引用已解绑，交由运行时回收
    }
  }

  private onOpen(ws: WebSocketInstance): void {
    if (this.ws !== ws) return;
    this.clearConnectTimer();
    // 建连已被取消或已完成：迟到的 open 不再发送 framing <open/>
    if (
      this.status !== Status.CONNECTING &&
      this.status !== Status.RECONNECTING
    ) {
      return;
    }
    log.debug("open");
    try {
      this.openStream();
    } catch (error) {
      this.handleFailure(error);
    }
  }

  private onClose(ws: WebSocketInstance, ev: CloseEvent): void {
    if (this.ws !== ws) return;
    this.ws = null;
    this.clearConnectTimer();
    this.detachSocket(ws);
    log.debug("ws close", ev.code, ev.reason);
    this.onTransportClosed(ev);
  }

  private onMessage(ws: WebSocketInstance, ev: MessageEvent): void {
    if (this.ws !== ws) return;
    // RFC 7395 §3.2：data frame 必须是 text 类型，合规对端只会发 string
    const data = ev.data as string;
    log.debug("recv", data);
    this.feed(data);
  }

  private onError(ws: WebSocketInstance): void {
    if (this.ws !== ws) return;
    const err = new Error("WebSocket error");
    log.error("error", err);
    this.sink.onError(err);
  }

  /** 解析收到的完整 XML 文档；framing 节点先行处理（RFC 7395 §3） */
  protected feed(data: string): void {
    let stanza: XMPPElement;
    // RFC 7395: each WebSocket message is one complete XML document.
    try {
      stanza = Parser.parse(data);
    } catch (error) {
      // RFC 7395 §3.3.3 要求每帧可独立解析：解析失败即流级错误，不能继续复用这条流。
      // 断开后是否重连由 onClose 的重连策略决定（帧损坏可能只是传输抖动）。
      const failure = error instanceof Error ? error : new Error(String(error));
      log.error("帧解析失败:", failure, data);
      this.handleFailure(
        new ProtocolError({
          scope: "stream",
          message: `WebSocket 帧解析失败: ${failure.message}`,
          cause: failure,
          retryable: true,
        }),
      );
      return;
    }
    if (stanza.localName === "open" && stanza.namespaceURI === FRAMING_NS) {
      log.info("framing open received");
      return;
    }
    if (stanza.localName === "close" && stanza.namespaceURI === FRAMING_NS) {
      log.info("server closed framing stream");
      // 对端已关闭流，无需回发流关闭标签
      this.endStream(false);
      return;
    }
    void this.handleStanza(stanza);
  }

  /** WebSocket 没有 STARTTLS：首个流特性直接进入 SASL 决策 */
  private async onFeaturesStartTls(
    ctx: SendContext,
    next: () => Promise<void>,
  ): Promise<void> {
    if (!isStreamFeatures(ctx.stanza)) {
      // 首次流特性之后只可能是 features；其他节交给 handleFailure 统一收尾
      throw new Error(`SASL 阶段收到非流特性节: ${ctx.stanza.tagName}`);
    }
    return this.onFeaturesMechanisms(ctx, next);
  }

  /** RFC 7395 stream open */
  protected sendStreamOpen(): void {
    this.writeRaw(
      `<open to="${escapeXML(this.domain)}" version="1.0" xmlns="${FRAMING_NS}"/>`,
    );
  }

  /** RFC 7395 stream close */
  protected sendStreamClose(): void {
    this.writeRaw(`<close xmlns="${FRAMING_NS}"/>`);
  }

  protected writeRaw(data: string): void {
    if (!this.ws) {
      throw new Error("not connected");
    }
    if (this.ws.readyState !== 1 /* OPEN */) {
      throw new Error("websocket not open");
    }
    log.debug("send", data);
    this.ws.send(data);
  }

  protected closeTransport(): void {
    this.clearConnectTimer();
    const ws = this.ws;
    if (!ws) {
      // 无底层连接（如端点发现期间已断开）：直接收尾，避免状态停在 SESSIONEND
      this.onTransportClosed();
      return;
    }
    if (ws.readyState === 1 /* OPEN */) {
      // 正常关闭：保留 onclose 以把 CloseEvent 传给上层；回调按实例校验，迟到事件不会重复收尾
      try {
        ws.close();
        return;
      } catch (error) {
        log.warn("关闭 WebSocket 失败", error);
      }
    }
    // CONNECTING / CLOSING / CLOSED：不保证再触发 onclose，摘除处理器并直接收尾
    this.ws = null;
    this.discardSocket(ws);
    log.debug("disconnected");
    this.onTransportClosed();
  }
}

export default WSConnection;
