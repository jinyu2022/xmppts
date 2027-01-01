import { beforeEach, describe, expect, it } from "vitest";
import { JID } from "../lib/JID";

describe("JID 解析", () => {
  it("解析 local、domain 与 resource", () => {
    const jid = new JID("user@example.com/phone");

    expect(jid.local).toBe("user");
    expect(jid.domain).toBe("example.com");
    expect(jid.resource).toBe("phone");
    expect(jid.bare).toBe("user@example.com");
    expect(jid.full).toBe("user@example.com/phone");
    expect(jid.toString()).toBe("user@example.com/phone");
  });

  it("无 resource 时 full 与 toString 都返回 bare", () => {
    const jid = new JID("user@example.com");

    expect(jid.resource).toBeUndefined();
    expect(jid.full).toBe("user@example.com");
    expect(jid.toString()).toBe("user@example.com");
    expect(new JID(jid.full).equals(jid)).toBe(true);
  });

  it("resource 可包含 / 与 @", () => {
    const jid = new JID("user@example.com/a/b@c");

    expect(jid.resource).toBe("a/b@c");
    expect(jid.toString()).toBe("user@example.com/a/b@c");
  });

  it("解析域 JID（无 localpart）", () => {
    const jid = new JID("example.com");

    expect(jid.local).toBe("");
    expect(jid.domain).toBe("example.com");
    expect(jid.resource).toBeUndefined();
    expect(jid.bare).toBe("example.com");
    expect(jid.full).toBe("example.com");
    expect(jid.toString()).toBe("example.com");
  });

  it("解析域 JID 带 resource", () => {
    const jid = new JID("example.com/foobar");

    expect(jid.local).toBe("");
    expect(jid.domain).toBe("example.com");
    expect(jid.resource).toBe("foobar");
    expect(jid.full).toBe("example.com/foobar");
    expect(jid.toString()).toBe("example.com/foobar");
  });

  it("拒绝缺少 domain 或含空段的字符串", () => {
    expect(() => new JID("@example.com")).toThrow("无效的 JID 格式");
    expect(() => new JID("user@")).toThrow("无效的 JID 格式");
    expect(() => new JID("/foobar")).toThrow("无效的 JID 格式");
    expect(() => new JID("user@example.com/")).toThrow("无效的 JID 格式");
  });

  it("拒绝含多个 @ 的 local 部分", () => {
    expect(() => new JID("a@b@example.com")).toThrow("无效的 JID 格式");
  });
});

describe("JID.equals", () => {
  it("支持 JID 与字符串比较", () => {
    const jid = new JID("user@example.com/phone");

    expect(jid.equals("user@example.com/phone")).toBe(true);
    expect(jid.equals(new JID("user@example.com/phone"))).toBe(true);
    expect(jid.equals("user@example.com")).toBe(false);
    expect(jid.equals(new JID("user@example.com/tablet"))).toBe(false);
  });

  it("已知非 JID 对象静态推导为 false", () => {
    expect(new JID("user@example.com").equals({})).toBe(false);
  });

  it("字符串入参先规范化再比较（RFC 7622 / RFC 8265）", () => {
    const jid = new JID("User@Example.COM");

    expect(jid.equals("user@example.com")).toBe(true);
    expect(jid.equals("User@Example.COM")).toBe(true);
    expect(jid.equals("user@example.com.")).toBe(true);
    expect(jid.equals("user@example.com/phone")).toBe(false);
  });

  it("非法字符串返回 false，不抛错", () => {
    const jid = new JID("user@example.com");

    expect(jid.equals("not a jid")).toBe(false);
    expect(jid.equals("a@b@example.com")).toBe(false);
  });

  it("普通展示形式会先转义再比较", () => {
    const jid = new JID("space cadet@example.com");

    expect(jid.equals("space cadet@example.com")).toBe(true);
  });

  it("线上形式与展示形式有歧义时按线上形式解释", () => {
    const space = new JID(String.raw`foo\20bar@example.com`);
    const backslash = new JID(String.raw`foo\5c20bar@example.com`);
    const ambiguous = String.raw`foo\20bar@example.com`;

    // ambiguous 是 space 的线上形式，也是 backslash 的展示形式
    expect(space.toString()).toBe(ambiguous);
    expect(backslash.toString(true)).toBe(ambiguous);

    // 字符串按线上形式解析：只等于 space，不等于展示形式对应的 backslash
    expect(space.equals(ambiguous)).toBe(true);
    expect(backslash.equals(ambiguous)).toBe(false);
    expect(space.equals(backslash)).toBe(false);
  });
});

describe("JID 转义与大小写归一（XEP-0106 / RFC 7622）", () => {
  it("构造时转义 localpart，getLocal(true) / toString(true) 返回展示形式", () => {
    const jid = new JID("space cadet@example.com");

    expect(jid.local).toBe(String.raw`space\20cadet`);
    expect(jid.bare).toBe(String.raw`space\20cadet@example.com`);
    expect(jid.toString()).toBe(String.raw`space\20cadet@example.com`);
    expect(jid.getLocal(true)).toBe("space cadet");
    expect(jid.toString(true)).toBe("space cadet@example.com");
  });

  it("线上已转义的 JID 不再二次转义，展示时还原", () => {
    const jid = new JID(String.raw`d\27artagnan@example.com/table`);

    expect(jid.local).toBe(String.raw`d\27artagnan`);
    expect(jid.toString()).toBe(String.raw`d\27artagnan@example.com/table`);
    expect(jid.toString(true)).toBe("d'artagnan@example.com/table");
  });

  it("localpart（转义后）与 domain 小写归一，resource 保持原样", () => {
    const jid = new JID("Juliet@Capulet.LIT/balcony");

    expect(jid.local).toBe("juliet");
    expect(jid.domain).toBe("capulet.lit");
    expect(jid.resource).toBe("balcony");
    expect(jid.equals("juliet@capulet.lit/balcony")).toBe(true);
    expect(jid.equals(new JID("JULIET@capulet.lit/BALCONY"))).toBe(false);
  });

  it("域 JID 无 localpart，展示形式同样为空串", () => {
    const jid = new JID("Example.COM");

    expect(jid.local).toBe("");
    expect(jid.getLocal(true)).toBe("");
    expect(jid.toString()).toBe("example.com");
  });

  it("大小写不同的同一 JID 归一后 equals 相等", () => {
    expect(new JID("User@Example.COM").equals(new JID("user@example.com"))).toBe(true);
  });

  it("domainpart 末尾的标签分隔点被剥离（RFC 7622 §3.2）", () => {
    const jid = new JID("user@example.com.");

    expect(jid.domain).toBe("example.com");
    expect(jid.bare).toBe("user@example.com");
    expect(jid.equals(new JID("user@example.com"))).toBe(true);
    expect(new JID("user@example.com./tablet").toString()).toBe("user@example.com/tablet");
    expect(new JID("example.com.").toString()).toBe("example.com");
  });
});

describe("JID 的 Unicode NFC 归一（RFC 7622 + RFC 8265）", () => {
  /** `u\u0308` 与 `\u00FC` 是 ü 的分解/合成两种写法 */
  const DECOMPOSED = "u\u0308";
  const COMPOSED = "\u00FC";

  it("localpart 合成后再比较，分解与合成形式视为同一 JID", () => {
    const decomposed = new JID(`${DECOMPOSED}@example.com`);
    const composed = new JID(`${COMPOSED}@example.com`);

    expect(decomposed.local).toBe(COMPOSED);
    expect(decomposed.equals(composed)).toBe(true);
  });

  it("domainpart 同样归一（IDNA2008 的 Normalization Rule 也是 NFC）", () => {
    const jid = new JID("user@e\u0301xample.com");

    expect(jid.domain).toBe("\u00E9xample.com");
    expect(jid.toString()).toBe(`user@\u00E9xample.com`);
  });

  it("resourcepart 归一但保留大小写（OpaqueString 无 Case Mapping Rule）", () => {
    const jid = new JID("user@example.com/Re\u0301sume\u0301");

    expect(jid.resource).toBe("R\u00E9sum\u00E9");
    expect(jid.toString()).toBe("user@example.com/R\u00E9sum\u00E9");
  });
});

describe("JID.parse 缓存契约与容量上限", () => {
  type PartsShape = { local: string; domain: string; resource?: string };
  const cacheInternals = JID as unknown as {
    parseCache: Map<string, PartsShape>;
  };

  beforeEach(() => {
    cacheInternals.parseCache.clear();
  });

  it("缓存写入与命中均返回独立浅拷贝与独立实例，外部修改不污染缓存", () => {
    const key = "CacheOwner" + "@" + "example.com/Phone1";
    const expected = { local: "cacheowner", domain: "example.com", resource: "Phone1" };

    // 首次解析写入缓存
    const first = JID.parse(key);
    const master = cacheInternals.parseCache.get(key)!;
    expect(master).toStrictEqual(expected);
    expect(first).not.toBe(master);
    first.local = "mutated-1";
    first.resource = "mutated";

    // 缓存命中返回新浅拷贝
    const second = JID.parse(key);
    expect(second).toStrictEqual(expected);
    expect(second).not.toBe(master);
    expect(second).not.toBe(first);

    const a = new JID(key);
    const b = new JID(key);
    expect(a).not.toBe(b);
    expect(a.full).toBe("cacheowner@example.com/Phone1");
    expect(b.full).toBe(a.full);
    expect(cacheInternals.parseCache.get(key)).toBe(master);
    expect(master).toStrictEqual(expected);
  });

  it("浅拷贝保留 resource 自有属性键，淘汰后重新解析结果一致", () => {
    const key = "domain-only.example.org";
    const expected = { local: "", domain: key, resource: undefined };
    JID.parse(key);
    const cachedHit = JID.parse(key);
    expect(cachedHit).toStrictEqual(expected);
    expect(Object.keys(cachedHit)).toEqual(["local", "domain", "resource"]);

    // 灌入新键触发淘汰后重新走解析路径
    for (let i = 0; i < 4200; i++) {
      JID.parse(`refill-${i}@flush.example/res`);
    }
    expect(cacheInternals.parseCache.has(key)).toBe(false);
    const reparsed = JID.parse(key);
    expect(reparsed).toStrictEqual(expected);
    expect(Object.keys(reparsed)).toEqual(["local", "domain", "resource"]);
    expect(reparsed).not.toBe(cacheInternals.parseCache.get(key));
  });

  it("主缓存容量有界，满 4096 批量按序淘汰最旧 512 条", () => {
    for (let i = 0; i < 4096; i++) {
      JID.parse(`k${i}@evict.example/res`);
    }
    expect(cacheInternals.parseCache.size).toBe(4096);
    expect(cacheInternals.parseCache.has("k0@evict.example/res")).toBe(true);

    // 第 4097 个新键触发一次批量淘汰：移除 k0..k511，剩余 3584 条加新键共 3585 条
    JID.parse("k4096@evict.example/res");
    expect(cacheInternals.parseCache.size).toBe(3585);
    expect(cacheInternals.parseCache.has("k0@evict.example/res")).toBe(false);
    expect(cacheInternals.parseCache.has("k511@evict.example/res")).toBe(false);
    expect(cacheInternals.parseCache.has("k512@evict.example/res")).toBe(true);
    expect(cacheInternals.parseCache.has("k4096@evict.example/res")).toBe(true);

    // 被淘汰的键再次解析可重新入缓存，持续写入下容量始终不超上限
    expect(JID.parse("k0@evict.example/res")).toStrictEqual({ local: "k0", domain: "evict.example", resource: "res" });
    expect(cacheInternals.parseCache.has("k0@evict.example/res")).toBe(true);
    for (let i = 5000; i < 18000; i++) {
      JID.parse(`k${i}@evict.example/res`);
    }
    expect(cacheInternals.parseCache.size).toBeLessThanOrEqual(4096);
    expect(cacheInternals.parseCache.size).toBeGreaterThan(3000);
  });

  it("畸形输入抛错且不写入或改动缓存", () => {
    JID.parse("existing@example.com/res");
    const sizeBefore = cacheInternals.parseCache.size;
    for (const bad of ["bad@@example.com", "user@", ""]) {
      expect(() => JID.parse(bad)).toThrow("无效的 JID 格式");
      expect(() => new JID(bad)).toThrow("无效的 JID 格式");
      expect(cacheInternals.parseCache.has(bad)).toBe(false);
    }
    expect(cacheInternals.parseCache.size).toBe(sizeBefore);
  });
});
