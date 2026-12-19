import { utf8ToBase64 } from "@/bytes";
import {
  scramClientFirstMessage,
  scramResponse,
  scramVerifyServerSignature,
  type ScramMechanism,
} from "./scram";

/**
 * SASL 机制优先级：靠前的优先选择。
 * SCRAM-SHA-256 优于 SCRAM-SHA-1（哈希更强），SCRAM 均优于 PLAIN（PLAIN 会以可还原的明文口令传输）。
 */
const SASL_MECHANISMS = ["SCRAM-SHA-256", "SCRAM-SHA-1", "PLAIN"] as const;

/** 支持的 SASL 认证机制类型 */
type SaslMechanism = (typeof SASL_MECHANISMS)[number];

/** SASL 状态机中间数据（仅认证期间使用） */
type SaslState =
  /** PLAIN 一次性认证，无中间状态 */
  | { mechanism: "PLAIN" }
  | {
      mechanism: ScramMechanism;
      /** SCRAM 首条消息（不含 gs2-header），计算 client-final 时需要 */
      clientFirstMessageBare: string;
      /** 本地推导的服务端签名（ServerSignature），用于校验 success 中的 v= */
      serverSignature?: string;
    };

/** 已解析的服务器 SASL 事件（RFC 6120 §6.4） */
export type SaslEvent =
  /** payload 为 Base64 编码的 SASL 数据 */
  | { type: "challenge"; payload: string }
  /** SCRAM 下 payload 为 "v=..." 形式的服务器签名 */
  | { type: "success"; payload: string }
  /** condition 为失败条件名，如 not-authorized */
  | { type: "failure"; condition: string };

/** SASL 步骤处理结果 */
type SaslResult =
  /** 需发送 Base64 载荷后等待服务器下一节 */
  | { type: "send"; payload: string }
  /** 认证完成 */
  | { type: "success" }
  /** 服务器返回认证失败，携带失败条件名 */
  | { type: "failure"; condition: string };

/**
 * TCP 与 WebSocket 共用的 SASL 客户端计算器。
 *
 * 纯计算无网络副作用：根据服务器宣告的机制名列表选择最优认证机制，
 * 计算并返回机制名与 Base64 载荷；XML 包装与解析由传输层负责。
 * `username` 使用库内约定的 XEP-0106 转义后 localpart（见 lib/README.md）。
 */
export class SaslClient {
  /** 当前认证会话；未 start 时为空 */
  private state?: SaslState;

  constructor(private readonly username: string) {}

  /**
   * 启动 SASL 认证：选择机制并生成初始认证响应。
   *
   * - PLAIN：直接发送用户名+密码的 Base64 编码。
   * - SCRAM-SHA-1 / SCRAM-SHA-256：发送 client-first-message（含 gs2-header）。
   *
   * @param mechanisms - 服务器宣告的机制名列表。
   * @param password - 明文密码，仅本调用期间使用，不驻留实例。
   * @returns 机制名与 Base64 编码的初始载荷，由传输层包装为 `<auth/>`。
   */
  start(
    mechanisms: readonly string[],
    password: string,
  ): { mechanism: SaslMechanism; payload: string } {
    // 按优先级取第一个服务器宣告的机制
    const mechanism = SASL_MECHANISMS.find((candidate) =>
      mechanisms.includes(candidate),
    );
    if (!mechanism) throw new Error("不受支持的认证机制");

    if (mechanism === "PLAIN") {
      // PLAIN 格式：\0username\0password
      const plain = `\0${this.username}\0${password}`;
      this.state = { mechanism };
      return { mechanism, payload: utf8ToBase64(plain) };
    }

    // SCRAM: 由 scram 模块构造 client-first-message
    const { clientFirstMessageBare, payload } =
      scramClientFirstMessage(this.username);
    this.state = { mechanism, clientFirstMessageBare };
    return { mechanism, payload };
  }

  /**
   * 处理服务器已解析的 SASL 事件。
   *
   * - PLAIN：一次性认证，只需判断 success/failure。
   * - SCRAM-SHA-1 / SCRAM-SHA-256：多轮交互，收到 challenge 后计算响应。
   *
   * @param event - 由传输层从服务器 SASL 节解析出的协议事件。
   * @param password - 明文密码，仅本调用期间使用，不驻留实例。
   * @returns 下一步行动：send（需回复的 Base64 载荷）/ success / failure（携带失败条件）。
   * @throws {Error} 尚未 start()、收到与当前机制不符的节，或 SCRAM 数据不合法时。
   */
  async process(event: SaslEvent, password: string): Promise<SaslResult> {
    // 生命周期守卫：必须先 start() 选定机制
    const state = this.state;
    if (!state) {
      throw new Error("SaslClient 尚未 start，无法处理 SASL 事件");
    }

    // failure 与当前机制无关，任何阶段收到都立即终止认证
    if (event.type === "failure") {
      return { type: "failure", condition: event.condition };
    }

    // PLAIN 只有一轮交互（RFC 6120 §6.4.2）：服务器不应再发 challenge
    if (state.mechanism === "PLAIN") {
      if (event.type !== "success") {
        throw new Error(`PLAIN 认证收到意外的 ${event.type} 节`);
      }
      return { type: "success" };
    }

    // SCRAM: 处理服务器的 challenge
    if (event.type === "challenge") {
      // SCRAM 只有一轮 server-first-message，已发 response 后再收 challenge 属协议错误
      if (state.serverSignature) {
        throw new Error("SCRAM 协议错误：重复收到 challenge");
      }
      // challenge 载荷是 Base64 编码的 server-first-message
      if (!event.payload) throw new Error("空的 SCRAM challenge");

      // 计算 client-final-message + 缓存服务器签名用于最终验证
      const { clientResponse, serverSignature } = await scramResponse(
        password,
        event.payload,
        state.clientFirstMessageBare,
        state.mechanism,
      );
      state.serverSignature = serverSignature;
      return { type: "send", payload: clientResponse };
    }

    // SCRAM: success 必须校验服务器签名后才算认证成功
    // 本地签名只在处理过 challenge 后才有（RFC 5802 §5.1），缺失说明服务器跳过了 challenge
    if (!state.serverSignature) {
      throw new Error("SCRAM 协议错误：未收到 challenge 就收到 success");
    }
    scramVerifyServerSignature(event.payload, state.serverSignature);
    return { type: "success" };
  }
}
