import { XEP0106 } from "@/plugins/xep0106";

type JIDParts = { local: string; domain: string; resource?: string };

/**
 * jid = [ localpart "@" ] domainpart [ "/" resourcepart ]
 * resourcepart = 1*1023(opaquebyte)
 */
export class JID {
  /** 解析部件缓存：FIFO 上限 4096 条，满员按写入顺序批量淘汰最旧 512 条（命中只读，不做 TTL 过期） */
  private static readonly parseCache = new Map<string, JIDParts>();

  /** 线上（转义）形式的 localpart，域 JID（无 localpart）时为空串 */
  readonly local: string;
  readonly domain: string;
  readonly resource?: string;
  readonly full: string;
  readonly bare: string;

  constructor(jid: string) {
    const { local, domain, resource } = JID.parseParts(jid);

    this.local = local;
    this.domain = domain;
    this.resource = resource;
    /** local 缺省（域 JID）时为空串，bare 退化为纯域名 */
    this.bare = this.local ? `${this.local}@${this.domain}` : this.domain;
    this.full = this.resource ? `${this.bare}/${this.resource}` : this.bare;
  }

  /**
   * 取 localpart
   * @param unescape 为 `true` 时返回展示形式（XEP-0106 §3.3 反转义）
   */
  getLocal(unescape = false): string {
    return unescape ? XEP0106.unescapeLocal(this.local) : this.local;
  }

  /**
   * 解析 JID 并完成规范化：返回的部件已做大小写折叠、NFC 归一与 XEP-0106 转义，
   * 可直接用于比较与线上传输。每次调用均返回独立的浅拷贝对象，修改返回值不影响缓存。
   */
  static parse(jid: string): JIDParts {
    return { ...JID.parseParts(jid) };
  }

  /**
   * 读取解析部件（命中缓存时直接返回缓存内部对象，供构造器与浅拷贝调用，调用方不得修改）。
   */
  private static parseParts(jid: string): JIDParts {
    const cached = JID.parseCache.get(jid);
    if (cached !== undefined) return cached;

    // RFC 7622 §3.1：[ localpart "@" ] domainpart [ "/" resourcepart ]，localpart 可省略
    const jidRegex = /^(?:([^@/]+)@)?([^/@\s]+)(?:\/(.+))?$/;
    const match = jidRegex.exec(jid);
    if (!match) {
      throw new Error(`无效的 JID 格式: ${jid}`);
    }
    /** 无 localpart 的域 JID 时为空串 */
    const local = match[1] ?? "";
    const domain = match[2];
    const resource = match[3];

    const parsed = {
      // XEP-0106 §4.1 第 4/5 条：发送与比较都使用转义形式
      // RFC 8265 §3.3.3 规定的顺序：Case Mapping → NFC
      local: (XEP0106.detect(local) ? XEP0106.escapeLocal(local) : local)
        .toLowerCase()
        .normalize("NFC"),
      // RFC 7622 §3.2：domainpart 末尾的标签分隔点（"."）须在任何其他规范化步骤之前剥离
      domain: (domain.endsWith(".") ? domain.slice(0, -1) : domain)
        .toLowerCase()
        .normalize("NFC"),
      // resourcepart 按 OpaqueString 处理：归一但保留大小写
      resource: resource?.normalize("NFC"),
    };

    // 解析成功后才写缓存，非法 JID 抛错不触碰缓存
    if (JID.parseCache.size >= 4096) {
      let evictCount = 512;
      for (const key of JID.parseCache.keys()) {
        JID.parseCache.delete(key);
        if (--evictCount === 0) break;
      }
    }
    JID.parseCache.set(jid, parsed);
    return parsed;
  }

  /**
   * 判断是否为同一jid地址
   *
   * 忽略 resource 比较账号请用 `bare`。
   */
  equals(other: JID | string): boolean;
  equals(other: object): false;
  // 谓词承诺：true ⇒ other 为 JID 或 string，两个分支均成立
  equals(other: unknown): other is JID | string;
  equals(other: unknown): boolean {
    if (typeof other === "string") {
      // 先把字符串解析成规范 JID：大小写、domain 末尾点和 XEP-0106 转义
      // 都在这一步完成；解析失败说明不是合法 JID，直接判为不相等。
      try {
        other = new JID(other);
      } catch {
        return false;
      }
    }
    // 比较转义后的线上形式
    // （XEP-0106 §4.1 第 5 条、§7）。三部分规则见 RFC 7622
    // §3.2.3（domain）、§3.3（local）、§3.4（resource）。
    return other instanceof JID && this.toString() === other.toString();
  }

  /**
   * 同 full
   * @param unescape 为 `true` 时 localpart 以展示形式（反转义后）输出
   */
  toString(unescape = false): string {
    if (unescape && this.local) {
      const local = this.getLocal(unescape);
      const bare = local ? `${local}@${this.domain}` : this.domain;
      return this.resource ? `${bare}/${this.resource}` : bare;
    }else {
      return this.full;
    }
  }

}
