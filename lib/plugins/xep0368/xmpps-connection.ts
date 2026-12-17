import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { XMPPConnection } from "@/transport/tcp";
import {
  Status,
  type TransportEndpoint,
  type TransportSink,
} from "@/transport/typing";
import type { JID } from "@/JID";

/**
 * XMPP over direct TLS (XEP-0368 §3)。
 *
 * 建连即完成 TLS（端点由 `_xmpps-client._tcp` SRV 发现提供），跳过 STARTTLS；
 * 流协商、SASL 与资源绑定全部复用 {@link XMPPConnection}。
 */
export class XMPPSConnection extends XMPPConnection {
  /** @param endpoint 由 `_xmpps-client._tcp` SRV 发现的直连 TLS 端点 */
  constructor(
    jid: JID,
    password: string,
    sink: TransportSink,
    endpoint: TransportEndpoint,
  ) {
    super(jid, password, sink, true, endpoint);
  }

  /** TLS 握手完成后才能发送流头 */
  protected override readonly readyEvent = "secureConnect" as const;

  /** 直连 TLS 握手即完成：流打开后直接进入 TLS_ESTABLISHED，跳过 STARTTLS 决策 */
  protected override openStream(): void {
    super.openStream();
    this.status = Status.TLS_ESTABLISHED;
  }

  /** 创建直连 TLS socket：SNI 用于虚拟主机，ALPN 标识 XMPP 客户端 */
  protected override createSocket(): TLSSocket {
    return tlsConnect({
      host: this.host,
      port: Number.parseInt(this.port),
      servername: this.domain,
      ALPNProtocols: ["xmpp-client"],
    });
  }
}

export default XMPPSConnection;
