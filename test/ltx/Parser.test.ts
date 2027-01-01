import { describe, it, expect, vi } from 'vitest';
import { Parser } from '../../lib/ltx/Parser.js';
import { XMPPElement } from '../../lib/ltx/Element.js';
import { XMPPConnection } from '../../lib/transport/tcp.js';
import { JID } from '../../lib/JID.js';

describe('Parser (Integration with LtxParser)', () => {
  it('应该正确解析一个简单的自闭合元素', () => {
    return new Promise<void>((resolve) => {
      const xml = '<message type="chat"/>';
      const parser = new Parser();

      parser.on('tree', (tree: XMPPElement) => {
        expect(tree).toBeInstanceOf(XMPPElement);
        expect(tree.tagName).toBe('message');
        expect(tree.getAttribute('type')).toBe('chat');
        expect(tree.childNodes).toHaveLength(0);
        resolve();
      });

      parser.write(xml);
      parser.end();
    });
  });

  it('应该正确处理 XML 实体转义', () => {
    return new Promise<void>((resolve) => {
      const xml = '<data>&lt;tag&gt; &amp; &quot;text&quot; &#39;more&#39;</data>';
      const parser = new Parser();

      parser.on('tree', (tree: XMPPElement) => {
        expect(tree.tagName).toBe('data');
        expect(tree.textContent).toBe('<tag> & "text" \'more\'');
        resolve();
      });

      parser.write(xml);
      parser.end();
    });
  });

  it('解析与序列化往返保留特殊属性名', () => {
    const xml = '<data __proto__="prototype&amp;value" constructor="ctor" toString="text" hasOwnProperty="own"><child __proto__="child"/></data>';
    const tree = Parser.parse(xml);

    for (const parsed of [tree, Parser.parse(tree.toXMLString())]) {
      expect(parsed.getAttribute('__proto__')).toBe('prototype&value');
      expect(parsed.getAttribute('constructor')).toBe('ctor');
      expect(parsed.getAttribute('toString')).toBe('text');
      expect(parsed.getAttribute('hasOwnProperty')).toBe('own');
      expect(parsed.getElementsByTagName('child')[0].getAttribute('__proto__')).toBe('child');
    }
  });

  it.each([
    '<data>&#65junk;</data>',
    '<data value="&#x41junk;"/>',
  ])('拒绝非法数字引用而不返回错误数据：%s', (xml) => {
    expect(() => Parser.parse(xml)).toThrow('Illegal XML entity');
  });

  it('应该正确处理 CDATA 块', () => {
    return new Promise<void>((resolve, reject) => {
      const xml = '<data><![CDATA[<raw> & "data" ]]></data>';
      const parser = new Parser();

      parser.on('tree', (tree: XMPPElement) => {
        expect(tree.tagName).toBe('data');
        expect(tree.textContent).toBe('<raw> & "data" ');
        resolve();
      });

      parser.on('error', reject);

      parser.write(xml);
      parser.end();
    });
  });

  it('应该在文档不完整时触发 "Incomplete document" 错误', () => {
    return new Promise<void>((resolve) => {
      const xml = '<root><child>';
      const parser = new Parser();

      parser.on('error', (e: Error) => {
        expect(e.message).toBe('Incomplete document');
        resolve();
      });

      parser.write(xml);
      parser.end();
    });
  });

  it('应该在结束标签不匹配时触发 Mismatched end tag 错误', () => {
    return new Promise<void>((resolve) => {
      const xml = '<root></wrong>';
      const parser = new Parser();

      parser.on('error', (e: Error) => {
        expect(e.message).toContain('Mismatched end tag: expected root, got wrong');
        resolve();
      });

      parser.write(xml);
      parser.end();
    });
  });

  it('标签错配报错后不再发出 tree，TCP 也不误投递 stanza', () => {
    // RFC 6121 §5.2.2 聊天消息 + XEP-0203 delay，将 </body> 改为错配闭合标签
    const chatMsg =
      '<message xmlns="jabber:client" from="juliet@example.com/balcony" id="aab1a" to="romeo@example.net" type="chat" xml:lang="en">' +
      '<body>Wherefore art thou, Romeo?</body>' +
      '<delay xmlns="urn:xmpp:delay" from="capulet.com" stamp="2002-09-10T23:08:25Z">Offline Storage</delay>' +
      '</message>';
    const broken = chatMsg.replace('</body>', '</wrong>');
    const p = new Parser();
    const events: string[] = [];
    p.on('error', () => events.push('error'));
    p.on('tree', () => events.push('tree'));
    p.write(broken);
    p.end();
    expect(events).toEqual(['error']);
    expect(() => Parser.parse(broken)).toThrow('Mismatched end tag');

    const received: string[] = [];
    const errors: string[] = [];
    const sink = {
      onBound() {},
      onStanza(s: { tagName: string }) { received.push(s.tagName); },
      onError(e: Error) { errors.push(e.message); },
      onClose() {},
    };
    const conn = new XMPPConnection(
      new JID('juliet@example.com/balcony'), 'pw', sink, false,
      { host: '127.0.0.1', port: 5222 },
    );
    (conn as unknown as { parser: { write(s: string): void } }).parser.write(broken);
    expect(errors.length).toBeGreaterThan(0);
    expect(received).toEqual([]);
  });

  it('end() 不重复派发 tree，未闭合尾部抛 Incomplete document', () => {
    // RFC 6121 §5.2.2 聊天消息与 RFC 6121 §2.1.3 roster 结果
    const chatMsg =
      '<message xmlns="jabber:client" from="juliet@example.com/balcony" id="aab1a" to="romeo@example.net" type="chat" xml:lang="en">' +
      '<body>Wherefore art thou, Romeo?</body>' +
      '<delay xmlns="urn:xmpp:delay" from="capulet.com" stamp="2002-09-10T23:08:25Z">Offline Storage</delay>' +
      '</message>';
    const roster =
      '<iq xmlns="jabber:client" id="bv1bs71f" type="result">' +
      '<query xmlns="jabber:iq:roster"><item jid="mercutio@example.org" subscription="both"/></query></iq>';

    const p = new Parser();
    let trees = 0;
    p.on('tree', () => trees++);
    p.write(chatMsg);
    p.end();
    expect(trees).toBe(1);

    expect(Parser.parse(chatMsg).getAttribute('id')).toBe('aab1a');
    // 去掉 </message> 的 chatMsg 属未闭合流输入
    expect(() => Parser.parse(chatMsg.replace('</message>', ''))).toThrow('Incomplete document');
    expect(() => Parser.parse(`${roster}${chatMsg.replace('</message>', '')}`)).toThrow('Incomplete document');
  });

  it('支持 Uint8Array 输入，跨 write/end 的多字节字符可正确解码', () => {
    const encoder = new TextEncoder();
    const bytes = encoder.encode('<message><body>中文</body></message>');
    // 切在「中」的第 1 个字节之后，迫使首字节跨 write 与 end(data)
    const cut = encoder.encode('<message><body>').length + 1;

    const parser = new Parser();
    parser.write(bytes.subarray(0, cut));
    parser.end(bytes.subarray(cut));

    expect(parser.tree?.getElementsByTagName('body')[0]?.textContent).toBe('中文');
    expect(Parser.parse(bytes).textContent).toBe('中文');
  });

  it('应该正确解析<?xml ...?> 声明', () => {
    return new Promise<void>((resolve) => {
      const xml = "<?xml version='1.0'?><stream:stream xml:lang='en' id='4178f07f-81ab-4e6f-9d60-21f6af6b797a' xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams' from='jabber.fr' version='1.0'><stream:features><authentication xmlns='urn:xmpp:sasl:2'><mechanism>SCRAM-SHA-1-PLUS</mechanism><mechanism>PLAIN</mechanism><mechanism>SCRAM-SHA-1</mechanism><mechanism>OAUTHBEARER</mechanism><inline><bind xmlns='urn:xmpp:bind:0'><inline><feature var='urn:xmpp:carbons:2'/><feature var='urn:xmpp:csi:0'/><feature var='urn:xmpp:sm:3'/></inline></bind><sm xmlns='urn:xmpp:sm:3'/></inline></authentication><register xmlns='http://jabber.org/features/iq-register'/><mechanisms xmlns='urn:ietf:params:xml:ns:xmpp-sasl'><mechanism>SCRAM-SHA-1-PLUS</mechanism><mechanism>PLAIN</mechanism><mechanism>SCRAM-SHA-1</mechanism><mechanism>OAUTHBEARER</mechanism></mechanisms><sasl-channel-binding xmlns='urn:xmpp:sasl-cb:0'><channel-binding type='tls-exporter'/></sasl-channel-binding><register xmlns='urn:xmpp:invite'/><register xmlns='urn:xmpp:ibr-token:0'/><limits xmlns='urn:xmpp:stream-limits:0'><max-bytes>262144</max-bytes><idle-seconds>840</idle-seconds></limits></stream:features>";
      const parser = new Parser();

      parser.on('tree', (tree: XMPPElement) => {
        // console.log(tree);
        expect(tree.tagName).toBe('stream:features');
        resolve();
      });

      parser.write(xml);
      // parser.end();
    });
  });


  it('注释中的 > 不应提前结束忽略态', () => {
    return new Promise<void>((resolve, reject) => {
      const parser = new Parser();

      parser.on('tree', (tree: XMPPElement) => {
        expect(tree.tagName).toBe('data');
        expect(tree.textContent).toBe('x');
        resolve();
      });
      parser.on('error', reject);

      parser.write('<!-- a > b --><data>x</data>');
      parser.end();
    });
  });

  it('<! 前缀跨 chunk 应等待到齐后正确识别注释', () => {
    return new Promise<void>((resolve, reject) => {
      const parser = new Parser();

      parser.on('tree', (tree: XMPPElement) => {
        expect(tree.tagName).toBe('data');
        resolve();
      });
      parser.on('error', reject);

      parser.write('<!');
      parser.write('-- comment --><data/>');
      parser.end();
    });
  });

  it('应该能正确解析challenge', () => {
    return new Promise<void>((resolve) => {
      const xml = "<?xml version='1.0'?><stream:stream xml:lang='en' id='fbd8c9fd-440e-463e-b7d6-8197076ba506' xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams' from='jabber.fr' version='1.0'><stream:features><authentication xmlns='urn:xmpp:sasl:2'><mechanism>SCRAM-SHA-1-PLUS</mechanism><mechanism>PLAIN</mechanism><mechanism>SCRAM-SHA-1</mechanism><mechanism>OAUTHBEARER</mechanism><inline><bind xmlns='urn:xmpp:bind:0'><inline><feature var='urn:xmpp:carbons:2'/><feature var='urn:xmpp:csi:0'/><feature var='urn:xmpp:sm:3'/></inline></bind><sm xmlns='urn:xmpp:sm:3'/></inline></authentication><register xmlns='http://jabber.org/features/iq-register'/><mechanisms xmlns='urn:ietf:params:xml:ns:xmpp-sasl'><mechanism>SCRAM-SHA-1-PLUS</mechanism><mechanism>PLAIN</mechanism><mechanism>SCRAM-SHA-1</mechanism><mechanism>OAUTHBEARER</mechanism></mechanisms><sasl-channel-binding xmlns='urn:xmpp:sasl-cb:0'><channel-binding type='tls-exporter'/></sasl-channel-binding><register xmlns='urn:xmpp:invite'/><register xmlns='urn:xmpp:ibr-token:0'/><limits xmlns='urn:xmpp:stream-limits:0'><max-bytes>262144</max-bytes><idle-seconds>840</idle-seconds></limits></stream:features><challenge xmlns='urn:ietf:params:xml:ns:xmpp-sasl'>cj1sdll0LzRvaVZFYWozZVJUd3JSd3B3PT1hYjJjNjMzZS03OTY5LTQ1NWMtOGRiMS1kNzA3YmRlZjQwMzcscz1ZV0psTVRoaE9XWXRPVEUwWmkwME4yRTJMV0l5TkdFdE1qQXdPRE0xWkRCalpUbGssaT0xMDAwMA==</challenge>";
      const parser = new Parser();
      let step = 0;
      parser.on('tree', (tree: XMPPElement) => {
        if (step === 0) {
          // 第一次触发的是 stream:features
          expect(tree.tagName).toBe('stream:features');
          step++;
          return;
        }
        expect(tree.tagName).toBe('challenge');
        expect(tree.getAttribute('xmlns')).toBe('urn:ietf:params:xml:ns:xmpp-sasl');
        resolve();
      });

      parser.write(xml);
      // parser.end();
    });
  });

  it('顶层 stanza 的 parentNode 为 null，命名空间仍继承自流头', () => {
    const parser = new Parser();
    const trees: XMPPElement[] = [];
    const headers: XMPPElement[] = [];
    parser.on('streamStart', (header) => headers.push(header));
    parser.on('tree', (tree) => trees.push(tree));

    parser.write(
      "<stream:stream xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams'>" +
        '<message><body>hi</body></message></stream:stream>'
    );

    const tree = trees[0]!;
    const streamRoot = headers[0]!;
    expect(tree.parentNode).toBeNull();
    expect(tree.parentElement).toBeNull();
    expect(tree.namespaceURI).toBe('jabber:client');
    expect(tree.getElementsByTagName('body')[0].namespaceURI).toBe('jabber:client');
    expect(tree.matches('stream|stream > message')).toBe(false);
    expect(streamRoot.childNodes).toHaveLength(0);
    expect(() => streamRoot.removeChild(tree)).toThrowError();
  });

  it('解析得到的顶层 stanza 可挂到其他节点', () => {
    const parser = new Parser();
    let stanza: XMPPElement | null = null;
    parser.on('tree', (tree) => {
      stanza = tree;
    });

    parser.write(
      "<stream:stream xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams'><message/></stream:stream>"
    );

    const wrapper = XMPPElement.createElement('wrapper');
    expect(() => wrapper.appendChild(stanza!)).not.toThrow();
    expect(stanza!.parentNode).toBe(wrapper);
  });

  it('顶层 <stream:error> 应能解析出 stream 命名空间', () => {
    const parser = new Parser();
    const trees: XMPPElement[] = [];
    parser.on('tree', (tree) => trees.push(tree));

    parser.write(
      "<stream:stream xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams'>" +
        "<stream:error><host-unknown xmlns='urn:ietf:params:xml:ns:xmpp-streams'/></stream:error>"
    );

    expect(trees[0]?.namespaceURI).toBe('http://etherx.jabber.org/streams');
    expect(
      trees[0]?.getElementsByTagNameNS('urn:ietf:params:xml:ns:xmpp-streams', 'host-unknown')[0]
        ?.localName
    ).toBe('host-unknown');
  });

  it('流头之后 </stream:stream> 仍应触发 streamEnd', () => {
    const parser = new Parser();
    const onStreamEnd = vi.fn();
    parser.on('streamEnd', onStreamEnd);

    parser.write(
      "<stream:stream xmlns:stream='http://etherx.jabber.org/streams'><message/></stream:stream>"
    );

    expect(onStreamEnd).toHaveBeenCalledTimes(1);
  });
});