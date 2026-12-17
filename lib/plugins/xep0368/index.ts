import { resolveSrv, type EndpointInfo } from "@/dns";
import { defaultTransports } from "@/transport";
import logger from "@/log";
import type { Plugin } from "../types";
import type { Connection } from "../../connection";

const log = logger.getLogger("XEP0368");

/**
 * XEP-0368：SRV records for XMPP over TLS
 * @see https://xmpp.org/extensions/xep-0368.html
 * @version 1.1.0 (2019-08-20)
 */
class XEP0368 implements Plugin {
  /** 直连 TLS 服务的 SRV 记录名 */
  static readonly SRV_SERVICE = "_xmpps-client._tcp";
  /** 回退服务：RFC 6120 §3.2.1 常规 SRV 记录 */
  static readonly FALLBACK_SERVICE = "_xmpp-client._tcp";
  constructor(connection: Connection) {
    // 构造函数先于传输创建：覆盖默认 xmpp 传输，在工厂中决定直连 TLS 或明文 TCP
    connection.registerTransport("xmpp", async (context) => {
      // 端点必须 host + port 完整；不完整时视为未指定，交给 SRV 发现
      if (context.tls && !(context.host && context.port != null)) {
        const [discovered] = await XEP0368.resolveDirectTLS(context.jid.domain);
        if (discovered) {
          const { default: XMPPSConnection } = await import(
            "./xmpps-connection"
          );
          log.debug(
            `使用直连 TLS 端点: ${discovered.host}:${discovered.port}`,
          );
          return new XMPPSConnection(
            context.jid,
            context.password,
            context.sink,
            discovered,
          );
        }
      }
      // 未命中直连 TLS：交回默认 xmpp 工厂，环境守卫与回退由其统一处理
      return defaultTransports.xmpp(context);
    });
  }

  /** 发现与传输选择在构造函数与传输工厂中完成，运行期无需额外初始化 */
  init() {}

  /**
   * 查询直连 TLS SRV 记录（XEP-0368 §4.1）
   * 无直连 TLS 记录时由连接层继续执行普通 TCP/TLS 流程
   * 意外的断链可能是服务器 IP 相关问题，因此不缓存结果
   * @param domain 要解析的域名
   * @returns 按优先级排序的直连 TLS 端点列表
   */
  static resolveDirectTLS(domain: string): Promise<EndpointInfo[]> {
    return resolveSrv(`${XEP0368.SRV_SERVICE}.${domain}`);
  }
}

export default XEP0368;
