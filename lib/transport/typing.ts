import type { XMPPElement } from "@/ltx";
import type { Pipeline } from "./pipeline";
import type { TransportPipelineEvents } from "./stream-connection";
import type { JID } from "@/JID";
/**
 * 传输端点：连接层按用户配置与发现结果传入，由具体传输解释。
 * 各项缺省时由传输自行决定（TCP 查 SRV、WS 报错）。
 */
export interface TransportEndpoint {
    /** 目标主机 */
    host?: string;
    /** 目标端口 */
    port?: number;
    /** 目标路径（WebSocket） */
    path?: string;
}

/**
 * 传输层向上层的通知接口。
 *
 * 传输实例由 Connection 创建并一对一持有，通知是单向的「结果汇报」：
 * 协商决策仍由 {@link TransportPipelineEvents} 描述的管线驱动，不在此接口内。
 */
export interface TransportSink {
    /**
     * 会话绑定完成。
     * @param bound 本次流是否真正完成了资源绑定；`false` 表示插件延续了原会话
     *   （如 XEP-0198 流恢复），本次流没有发生新的绑定
     */
    onBound(bound: boolean): void;
    /** 协商完成后的业务 stanza */
    onStanza(stanza: XMPPElement): void;
    /** 底层连接关闭；WS 携带关闭事件，TCP 未定义 */
    onClose(closeEvent?: CloseEvent): void;
    /** 协商或传输错误；业务报文的处理异常也由此上报（属报文级、可恢复） */
    onError(error: Error): void;
}

/**
 * TCP / WebSocket 传输层共用接口。
 * 高层 Connection 通过 {@link TransportSink} 接收协商完成与 stanza，不关心底层 framing 差异。
 */
export interface TransportSocket {
    jid: JID;
    status: (typeof Status)[keyof typeof Status];
    host: string;
    port: string;
    pipeline: Pipeline<TransportPipelineEvents>;
    /** 服务器宣告的流特性命名空间（只读视图，外部不得增删） */
    streamFeatures: ReadonlySet<string>;
    /** 建立连接；端点与通知接收者已在创建传输实例时通过工厂上下文传入 */
    connect(): Promise<void>;
    /** 复用同一实例（保留管线与会话状态）重新建立底层连接 */
    reconnect(): Promise<void>;
    send(data: string | XMPPElement): void;
    disconnect(): void;
}

/** XMPP连接状态常量 */
export const Status = {
    /** 客户端未连接 */
    DISCONNECTED: 0,
    /** 正在连接到服务器 */
    CONNECTING: 1,
    /** 已成功连接到服务器 */
    CONNECTED: 2,
    /** 正在建立xmpp流 */
    STREAM_START: 3,
    /** xmpp流建立成功 */
    STREAM_ESTABLISHED: 4,
    /** 正在进行 STARTTLS 协商（RFC 6120 §5） */
    STARTTLS: 5,
    /** TLS 已升级/直连建立，等待认证前流特性 */
    TLS_ESTABLISHED: 6,
    /** 正在进行身份验证 */
    AUTHENTICATING: 7,
    /** 身份验证成功 */
    AUTHENTICATED: 8,
    /** 正在进行资源绑定 */
    BINDING: 9,
    /** 资源绑定成功 */
    BINDED: 10,
    /** 身份验证失败 */
    AUTHFAIL: 11,
    /** 会话已开始 */
    SESSIONSTART: 12,
    /** 正在重新连接 */
    RECONNECTING: 13,
    /** 正在断开连接 */
    DISCONNECTING: 40,
    /** 发生错误 */
    ERROR: 41,
    /** 操作超时 */
    TIMEOUT: 42,
    /** 会话结束 */
    SESSIONEND: 43,
} as const;