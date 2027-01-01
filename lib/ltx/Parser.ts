import { Emitter } from "../emitter";
import { XMPPElement } from "./Element.js";
import { LtxParser } from "./LtxParser.js";


interface ParserEvents {
  /** 当解析到完整的 Element 树时触发 */
  tree: [tree: XMPPElement];
  /** 当解析过程中发生错误时触发 */
  error: [error: Error];
  /** 流开始标记（收到对端的 <stream:stream ...>）：载荷为流头元素，可读 from/id/version */
  streamStart: [header: XMPPElement];
  /** 流结束标记（</stream:stream>）：对端关闭流，负责触发本端关闭 */
  streamEnd: [];
}

/**
 * 基于 LtxParser 的 XML 解析器，构建 XMPPElement 树。
 * emit 事件：
 * - 'tree': 解析完成时触发，传递根 Element。
 * - 'error': 解析错误时触发，传递 Error 对象。
 * - 'streamStart': 收到对端流头（<stream:stream ...>）时触发，传递流头元素。
 * - 'streamEnd': 解析到流结束标记（</stream:stream>）时触发，对端关闭流的信号。

 */
export class Parser extends Emitter<ParserEvents> {
  public tree: XMPPElement | null = null;
  public error: Error | null = null;
  // 构造函数中即通过 _setupParser 完成初始化，后续使用无需再做空值断言
  private parser!: LtxParser;
  private currentElement: XMPPElement | null = null;
  /** 流头元素：不进树，仅作为顶层元素的 xmlns 解析上下文 */
  private streamRoot: XMPPElement | null = null;

  constructor() {
    super();
    this._setupParser();
  }

  /**
   * 初始化底层解析器并设置所有事件监听器。
   */
  private _setupParser(): void {
    // 创建底层解析器实例
    this.parser = new LtxParser();

    // startElement: 当遇到开始标签时创建一个新的 Element 实例
    this.parser.on("startElement", (name: string, attrs: Readonly<Record<string, string>>) => {
      // 熔断：LtxParser 在一次 write 内同步连续触发回调，write() 入口的 error 检查拦不住本次块内已开始的后续回调
      if (this.error) return;
      // 创建节点：直接接管 LtxParser 产出的属性表，省去逐键拷贝
      const child = XMPPElement._createElementAdoptingAttrs(name, attrs);
      // 【XMPP流式处理】流头不进树：后续 Stanza 因此各自成为顶层元素，闭合时触发 'tree'。
      // 但必须保留它作为顶层元素的 xmlns 解析上下文，否则继承自流头的命名空间解析不出来。
      if (!this.currentElement && name === "stream:stream") {
        this.streamRoot = child;
        this.emit("streamStart", child);
        return;
      }
      // 如果当前没有根节点，则 child 成为根；否则将 child 连接为当前节点的子节点
      this.currentElement = this.currentElement ? this.currentElement.appendChild(child) : child;
    });

    // endElement: 当遇到结束标签时按层级回退；根节点闭合时发出 tree
    this.parser.on("endElement", (name: string) => {
      // 熔断：标签错配已置位 error 时，忽略当前块内剩余的结束标签，不再回退节点或闭合根节点派发 tree
      if (this.error) return;
      if (!this.currentElement) {
        // 【XMPP流式处理】闭合的流头（</stream:stream>）是流结束标记：
        // 上报 streamEnd 供连接层完成关闭，不能静默吞掉（流尾负责关闭）
        if (name === "stream:stream") {
          this.emit("streamEnd");
          return;
        }
        this.error = new Error(`Unexpected end tag: ${name}`);
        this.emit("error", this.error);
        return;
      }

      // 自闭合标签由 LtxParser 紧接 startElement 发出同名 endElement，同样走此处正常回退；走到这里名字不同即为错配
      if (name !== this.currentElement.tagName) {
        this.error = new Error(`Mismatched end tag: expected ${this.currentElement.tagName}, got ${name}`);
        this.emit("error", this.error);
        return;
      }

      // 如果有父节点，回退到父节点；否则说明该节点是根节点
      if (this.currentElement.parentNode) {
        this.currentElement = this.currentElement.parentNode;
      } else {
        // 根节点完全闭合，保存为最终树并清空当前节点
        this.tree = this.currentElement;
        // 流头只作为命名空间上下文，不建立 parentNode（顶层元素本身也不进流头的 childNodes）
        this.currentElement._setNamespaceScope(this.streamRoot);
        this.emit("tree", this.tree);
        this.currentElement = null;
      }
    });

    // text: 文本事件将内容追加到当前元素
    this.parser.on("text", (str: string) => {
      // 熔断：出错后不再向当前节点追加本次块内剩余的文本
      if (this.error) return;
      if (this.currentElement) {
        this.currentElement.append(str);
      }
    });
  }

  /**
   * 重置解析器状态，以便可以解析新的 XML 文档。
   */
  public reset(): void {
    this.tree = null;
    this.error = null;
    this.currentElement = null;
    // 流重启后会有新的流头，旧的命名空间上下文必须丢弃
    this.streamRoot = null;
    // 移除旧解析器的所有监听器，并创建一个新的 LtxParser 实例
    this.parser.removeAllListeners();
    this._setupParser();
  }

  /**
   * write: 向底层解析器写入数据（流式解析）。
   */
  public write(data: string | Uint8Array): void {
    if (this.error) return;
    this.parser.write(data);
  }

  /**
   * end: 结束输入并校验完整性。根节点闭合时已由 endElement 发出 tree，此处不重复派发。
   */
  public end(data?: string | Uint8Array): void {
    if (this.error) return;

    this.parser.end(data);

    if (!this.error) {
      // 根节点闭合时已由 endElement 发出 tree；此处只检查未闭合内容或完全无根节点
      if (this.currentElement || !this.tree) {
        this.error = new Error("Incomplete document");
        this.emit("error", this.error);
      }
    }
  }

  /**
   * 同步解析 XML 字符串或 Uint8Array。
   * @param data 待解析的 XML 字符串或 Uint8Array（兼容 Node Buffer）。
   * @returns 解析后的 Element 树。
   */
  public static parse(data: string | Uint8Array): XMPPElement {
    const p = new Parser();
    // 两者只在下面的回调里赋值，初始化器用于消除「使用前未赋值」检查
    let result: XMPPElement | null = null;
    let error: Error | null = null;

    p.on("tree", (tree: XMPPElement) => {
      result = tree;
    });
    p.on("error", (e: Error) => {
      error = e;
    });

    p.write(data);
    p.end();

    if (error != null) {
      // TS 把 error 收窄成 null（闭包内赋值不可见），此处断言回声明的 Error 类型
      throw error as Error;
    } else if (result) {
      return result;
    } else {
      // 理论上 end() 应该在没有 tree 时抛出 "Incomplete document" 错误，
      // 但为了安全起见，此处也抛出错误。
      throw new Error("Parsing failed to produce a document tree.");
    }
  }
}
