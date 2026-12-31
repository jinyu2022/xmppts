import { Emitter } from "./emitter";
import { XMPPElement } from "./ltx/Element.js";
import { Parser } from "./ltx/Parser";
import { JID } from "./JID";
import logger from "./log";
import { pluginLoaders } from "./plugins/index";
import type {
  Plugin,
  PluginFactory,
  PluginOptions,
  PluginOptionsOf,
} from "./plugins/types";
import { Message, Iq, Presence, StanzaBase } from "./stanza";
import { Status, type TransportSink, type TransportSocket } from "./transport/typing";
import { SyncPipeline } from "./transport/pipeline";
import { defaultTransports, type TransportFactory } from "./transport/index";
import { ProtocolError } from "./errors";
import type { Protocol, Options } from "./types";
const log = logger.getLogger("connection");

/** stanza 标签 → 实例类型 */
interface StanzaTypeMap {
  message: Message;
  iq: Iq;
  presence: Presence;
  others: StanzaBase;
}

/** 插件名 → 插件实例类型，用于把插件实例合并到 {@link Connection} */
type PluginRegistry = {
  [K in keyof typeof pluginLoaders]?: InstanceType<
    Awaited<ReturnType<(typeof pluginLoaders)[K]>>
  >;
};

/**
 * 判断元素是否为三大节，并把类型收窄为 {@link StanzaTypeMap} 的键。
 * 其余元素属流层（如 `<stream:error>`、SASL 元素）。
 */
function isStanzaTag(tagName: string): tagName is keyof StanzaTypeMap {
  return tagName === "message" || tagName === "iq" || tagName === "presence";
}

// 定义所有可能的事件参数类型
export interface SocketEventMap {
  message: Message;
  iq: Iq;
  presence: Presence;
  others: StanzaBase;
  /** 每次 connect() 后的首次绑定成功 */
  "session:start": void;
  /**
   * 主动关闭流之前（`disconnect()` 内、`session:end` 之前），同步派发。
   *
   * 此时会话与发送管线仍可用，监听器可写出最后的流层元素（如 XEP-0198 的 `<a/>`）。
   * 必须同步完成写出：派发返回后立即执行 `finishSession()`，`transport` 随即被置空。
   * 自动重连、对端关闭等非主动路径不触发。
   */
  "session:beforeclose": void;
  /**
   * 会话正式结束：连接关闭且不再重连（主动断开、对端关闭、协商失败或重连耗尽）；
   * 自动重连期间不发。派发前 `isSessionActive` 已降为 `false`，监听器内不能继续发送业务 stanza。
   */
  "session:end": void;
  /**
   * 连接错误（网络失败、认证失败、协议错误等），以及单条报文的处理异常；
   * 报文级异常只丢弃该报文，连接保持可用。会话可能尚未建立。
   */
  error: Error;
  /** 进入自动重连：已建立会话的物理连接断开且仍会重试；同一次断线只发一次 */
  "connection:lost": void;
  /** 每次自动重连尝试前同步发出（transport.reconnect() 调用前，每次重试都会触发） */
  beforereconnect: void;
  /** 自动重连成功（会话此前已建立，不再发 session:start） */
  reconnected: void;
}

/**
 * 指定标签可注册的事件名：载荷类型是该标签 stanza 类型子类型的事件。
 *
 * 插件事件（`Message & { ... }` 这类扩展量）因此能注册到对应标签；
 * 生命周期事件（载荷 void）与自定义载荷事件（如 muc:stale）不兼容，被排除。
 */
type EventNameFor<T extends keyof StanzaTypeMap> = {
  [E in keyof SocketEventMap]-?: NonNullable<
    SocketEventMap[E]
  > extends StanzaTypeMap[T]
  ? E
  : never;
}[keyof SocketEventMap];

/**
 * 事件插件注册项：三个字段互相约束。
 *
 * `tagName` 决定 `matcher` 收到的 stanza 类型与可选的事件名范围，
 * `eventName` 的载荷须兼容该标签的 stanza 类型。
 */
interface EventPluginMap<T extends keyof StanzaTypeMap> {
  /** 标签名，决定 matcher 参数类型与事件名范围 */
  tagName: T;
  /** 事件名，载荷须是 {@link StanzaTypeMap}[T] 的子类型 */
  eventName: EventNameFor<T>;
  /** 匹配器，返回 true 则派发 eventName */
  matcher: (stanza: StanzaTypeMap[T]) => boolean;
}

/** 事件插件表元素：注册时的约束由 EventPluginMap 保证，表内统一存储 */
interface EventPluginEntry {
  /** 事件名 */
  eventName: EventNameFor<keyof StanzaTypeMap>;
  /**
   * 匹配器。声明为方法签名，参数因此可双变：注册时可存入参数更窄的匹配器
   * （如 `(stanza: Message) => boolean`）；派发时按运行时标签只会传入对应实例。
   */
  matcher(stanza: StanzaTypeMap[keyof StanzaTypeMap]): boolean;
}

// 插件实例以属性形式合并到连接实例上
// eslint-disable-next-line @typescript-eslint/no-empty-object-type, @typescript-eslint/no-unsafe-declaration-merging
export interface Connection extends PluginRegistry { }
// 声明合并
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class Connection extends Emitter<SocketEventMap> {
  jid: JID;
  password: string;
  /** 连接协议，按此值从 `transports` 注册表选择传输实现 */
  protocol: Protocol = "xmpp";
  /** 连接主机；未指定时由传输自行发现（TCP 查 SRV） */
  host?: string;
  /** 连接的端口；未指定时用传输默认端口 */
  port?: number;
  /** 连接的路径（WebSocket） */
  path?: string;
  /** 是否启用tls，在本地调试的时候您可能不需要，默认为true */
  tls = true;

  /** 是否自动重连 */
  private autoReconnect = false;
  /** 重连间隔 */
  private reconnectInterval = 1000;
  /** 最大重连间隔，默认30000ms */
  private reconnectMaxInterval = 30000;
  /** 最大连续重连次数 */
  private reconnectMaxAttempts = 3;
  /** 当前连续失败的重连次数，绑定成功后清零 */
  private reconnectAttempts = 0;
  /** 重连定时器 */
  private reconnectTimer?: ReturnType<typeof setTimeout>;

  /**
   * 当前的连接实例
   * @warrning 你要知道你自己在做什么
   */
  transport: TransportSocket | null = null;

  /**
   * 协议到传输工厂的映射。
   * 默认包含内置的 xmpp/ws/http，可通过 {@link registerTransport} 追加或覆盖。
   */
  readonly transports: Record<string, TransportFactory> = {
    ...defaultTransports,
  };

  /**
   * 会话状态三态：
   * - `undefined`：本次连接从未绑定成功（首连中、首连失败或已终结）
   * - `true`：会话可用（资源绑定成功至流关闭/断线之间）
   * - `false`：曾绑定成功、当前不可用（自动重连中，或 session:end 派发期间）
   */
  private sessionActive?: boolean;

  /** {@link sessionActive} 的只读视图，供插件判断是否需要继续后台任务 */
  get isSessionActive(): boolean {
    return this.sessionActive === true;
  }

  /** 插件是否已实例化并执行过 init()；由 initPlugins() 置位，finishSession() 清理后复位，下次 connect() 重建 */
  private pluginsReady = false;

  /** 插件注册项，键是插件名；断开后保留，再次 connect() 按此重新装配 */
  private readonly pluginRegistrations = new Map<
    string,
    {
      func?: PluginFactory;
      loader?: () => Promise<PluginFactory>;
      options?: unknown;
    }
  >();

  /** 本次装配的插件实例，键是插件名，按依赖拓扑序插入；init()/onSessionBound() 按此顺序调用 */
  private readonly pluginInstances = new Map<string, Plugin>();

  /** stanza处理插件，键是NS，值是函数 */
  private readonly stanzaPlugins = new Map<
    string,
    (stanza: XMPPElement) => Record<string, unknown>
  >();

  private readonly eventPlugins: Record<keyof StanzaTypeMap, EventPluginEntry[]> =
    {
      message: [],
      iq: [],
      presence: [],
      others: [],
    };

  /** 发送/接收管线：stanza 在共享数据上就地传递，处理器不调 next 即短路；插件直接 use 注册 */
  readonly pipeline = new SyncPipeline<{
    send: { stanza: XMPPElement; };
    receive: { stanza: XMPPElement; };
  }>();

  /** 等待响应的请求，键为 stanza id */
  private readonly pendingRequests = new Map<
    string,
    {
      /** 兑现响应；调用即结束等待（停计时器、删表项） */
      resolve: (stanza: XMPPElement) => void;
      /** 以错误结束等待；断开时批量调用 */
      reject: (error: Error) => void;
    }
  >();

  /**
   * 创建一个连接
   * @param jid 完整的账号，例如：user@domain.com
   * @param password 密码
   * @param options 自定义配置，一般不需要配置，包括：
   *    - host 为连接主机，未指定时由传输发现
   *    - protocol 为连接协议，内置 xmpp/ws，自定义协议可用 registerTransport 注册
   *    - tls 为是否启用tls，在本地调试的时候您可能不需要，默认为true
   */
  constructor(jid: string, password: string, options?: Options) {
    super();
    this.jid = new JID(jid);
    this.password = password;

    this.protocol = options?.protocol ?? this.protocol;
    this.host = options?.host ?? this.host;
    if (!this.host) log.debug("未指定service，将尝试从域名获取");
    this.port = options?.port ?? this.port;
    if (!this.port) log.debug("未指定port，将使用默认端口");
    this.path = options?.path ?? this.path;
    this.tls = options?.tls ?? this.tls;
    this.autoReconnect = options?.reconnect ?? this.autoReconnect;
    this.reconnectInterval = options?.reconnectInterval ?? this.reconnectInterval;
    this.reconnectMaxInterval =
      options?.reconnectMaxInterval ?? this.reconnectMaxInterval;
    this.reconnectMaxAttempts =
      options?.reconnectMaxAttempts ?? this.reconnectMaxAttempts;

    // 写出是发送管线的终端：拦截器在 next() 返回后即可确认 stanza 已交给传输层
    this.pipeline.terminal("send", this.write);
  }

  /**
   * 发送管线终端：写出最终 stanza；未连接即抛错。
   *
   * 必须是终端而不是普通中间件：拦截器与流恢复依赖 `next()` 返回后即可确认
   * stanza 已写出；终端不被 `pipeline.clear()` 清除，无需随插件重建。
   */
  private readonly write = (ctx: { stanza: XMPPElement; }) => {
    if (!this.transport) {
      throw new Error("连接已断开");
    }
    this.transport.send(ctx.stanza);
  };

  /**
   * 注册自定义插件
   * @param name 插件名称
   * @param func 插件构造函数
   * @param options 传给插件构造函数的配置，省略时插件使用自身默认值
   */
  registerPlugin<C extends PluginFactory>(
    name: string,
    func: C,
    options?: PluginOptionsOf<C>,
  ): void;
  /**
   * 注册内置插件
   * @param name 内置插件名称
   * @param options 传给插件构造函数的配置，省略时插件使用自身默认值
   */
  registerPlugin<K extends keyof typeof pluginLoaders>(
    name: K,
    options?: PluginOptions<K>,
  ): void;

  registerPlugin(
    name: string,
    funcOrOptions?: PluginFactory | object,
    options?: unknown,
  ): void {
    // 插件已初始化后再注册不会生效：新插件不会被实例化，旧插件也不会重新 init
    if (this.pluginsReady) {
      throw new Error("插件已初始化，需先 disconnect() 再注册插件");
    }
    // 第二参数可能是自定义构造函数，也可能是内置插件的配置
    if (typeof funcOrOptions === "function") {
      this.pluginRegistrations.set(name, {
        func: funcOrOptions as PluginFactory,
        options,
      });
      return;
    }
    const loader = pluginLoaders[name as keyof typeof pluginLoaders];
    if (!loader) throw new Error(`未找到插件 ${name}`);
    this.pluginRegistrations.set(name, { loader, options: funcOrOptions });
  }

  /**
   * 递归注册插件自身及其全部依赖，依赖只会是内置插件
   * @param name 要注册的插件名
   * @param visited 已处理的插件名，避免重复遍历与依赖环
   * @param parent 依赖方插件名，用于错误提示与自动补注册提示
   * @throws 插件或其依赖不在内置插件表中
   */
  private async checkAndRegisterDep(
    name: string,
    visited = new Set<string>(),
    parent?: string,
  ): Promise<void> {
    if (visited.has(name)) return;
    visited.add(name);
    const reg = this.pluginRegistrations.get(name);
    const loader =
      reg?.loader ?? pluginLoaders[name as keyof typeof pluginLoaders];
    // 已注册的自定义插件没有 loader，但它缓存的构造函数同样可用
    let func: PluginFactory | undefined = reg?.func;
    if (!func) {
      if (!loader) {
        throw new Error(
          parent ? `${parent} 依赖的插件 ${name} 不存在` : `未找到插件 ${name}`,
        );
      }
      // 未显式注册的依赖首次补入注册表时提示一次（入口 visited 已挡住共享依赖的重复分支；root 必在注册表中故 parent 必有值）
      if (!reg && parent) {
        log.warn(`${parent} 需要 ${name} 插件，现在自动注册`);
      }
      func = await loader();
      // 缓存构造函数到注册项，下次重连无需重新加载
      this.pluginRegistrations.set(name, { ...reg, loader, func });
    }
    const deps = func.dependencies ?? [];
    // 同层依赖并行递归；下一层须等本层构造函数 resolve 后才能展开
    await Promise.all(
      deps.map((dep) => this.checkAndRegisterDep(dep, visited, name)),
    );
  }

  /** 调用插件 init()：此时 transport 已创建，可注册管线与事件处理器；单个插件失败只记日志，不阻断装配 */
  private initPlugins() {
    this.runPluginHook("init");
    this.pluginsReady = true;
  }

  /**
   * 按拓扑顺序调用每个插件的生命周期钩子；单个插件失败只记日志，不阻断其余插件。
   * @param hook 钩子名，对应 {@link Plugin} 上的方法
   */
  private runPluginHook(hook: "init" | "onSessionBound") {
    for (const [name, plugin] of this.pluginInstances) {
      try {
        plugin[hook]?.();
      } catch (error) {
        log.error(`插件 ${name} 的 ${hook} 执行失败:`, error);
      }
    }
  }

  /**
   * 注册stanza处理插件
   *
   * handler 负责解析自己命名空间下的内容：把本 NS 的元素解析到不能再解析为止，
   * 返回纯数据；属于其他命名空间的子元素原样放进返回值，由框架递归交给对应的
   * handler（如 carbons → forwarded → delay 的链式解析）。返回值里若保留了本 NS
   * 的元素，它会被再次交给同一个 handler。
   * @param NS 命名空间
   * @param handler 处理函数，返回合并到 stanza 实例上的字段
   */
  registerStanzaPlugin(
    NS: string,
    handler: (stanza: XMPPElement) => Record<string, unknown>,
  ) {
    this.stanzaPlugins.set(NS, handler);
  }

  /**
   * 注册事件插件
   *
   * 事件载荷必须与标签对应的 stanza 类型兼容（`Message & { ... }` 这类扩展也算），
   * 因此生命周期事件、自定义载荷事件无法注册到 stanza 标签上。
   * @param eventName 事件名称
   * @param option 选项
   * @param option.tagName 标签名，决定 matcher 参数与可注册的事件范围
   * @param option.matcher 匹配器，返回true则触发事件
   */
  registerEventPlugin<T extends keyof StanzaTypeMap>(
    eventName: EventNameFor<T>,
    option: Omit<EventPluginMap<T>, "eventName">,
  ) {
    const { tagName, matcher } = option;
    // 表内按所有标签宽化存储：T 是联合的子集，EventNameFor<T> 必然包含于
    // EventNameFor<keyof StanzaTypeMap>，属安全的向上转型
    this.eventPlugins[tagName].push({
      eventName: eventName as EventNameFor<keyof StanzaTypeMap>,
      matcher,
    });
  }

  async connect() {
    // 浏览器端 crypto.subtle / randomUUID 仅在安全上下文可用，提前给出明确错误
    if (typeof isSecureContext !== "undefined" && !isSecureContext) {
      throw new Error(
        "浏览器端需要安全上下文（HTTPS 或 localhost）才能使用加密 API",
      );
    }
    // 已在连接或已连接：拒绝重复调用，避免新旧两个 socket 并存
    if (this.transport && this.transport.status !== Status.DISCONNECTED) {
      throw new Error("连接已在进行中，请先 disconnect() 再连接");
    }
    // 手动连接：取消等待中的自动重连，避免其定时器与本次连接竞争
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    // 复位重连计数，本次连接从零开始
    this.reconnectAttempts = 0;
    // 新连接从「未绑定」开始：首次绑定发 session:start 而非 reconnected
    this.sessionActive = undefined;
    // 插件注册随首次连接建立；连接失败重试不重复初始化，finishSession() 复位后才重建
    try {
      if (!this.pluginsReady) {
        // 清掉上一次插件注册的中间件，避免重复调用时叠加（终端由管线自身保留）
        this.pipeline.clear();
        // 插件实例化先于传输创建：构造函数可注册传输或补全连接配置
        await this.instantiatePlugins();
      }
      // 传输表在插件实例化之后查找：插件构造函数可注册或覆盖传输实现
      // 上次失败保留了 transport 且插件已 init 时复用同一实例：传输管线中间件挂在该实例上，重跑 init() 或换实例都会丢/重
      let transport = this.transport;
      if (!transport || !this.pluginsReady) {
        const create = this.transports[this.protocol];
        if (!create) {
          throw new Error(
            `未知的协议: ${this.protocol}（可用：${Object.keys(this.transports).join("、")}）`,
          );
        }
        transport = await create({
          jid: this.jid,
          password: this.password,
          tls: this.tls,
          host: this.host,
          port: this.port,
          path: this.path,
          sink: this._createSink(),
        });
        this.transport = transport;
      }
      if (!this.pluginsReady) this.initPlugins();
      await transport.connect();
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      // 先派发 error 再清理：finishSession 会移除全部监听器，后置派发外部收不到
      this.emit("error", failure);
      // transport 已复位为 DISCONNECTED 时留给下次手动 connect() 复用；其他异常状态交由 finishSession 统一收尾，避免残留 pluginsReady 导致下次新建实例却跳过 init()
      if (this.transport && this.transport.status !== Status.DISCONNECTED) {
        this.finishSession();
      }
      throw failure;
    }
  }

  /**
   * 实例化插件：依赖解析 → `new Plugin(connection)`。
   * 此时 transport 尚未创建，构造函数可注册传输或补全连接配置，
   * 但不得访问传输层管线（在 {@link initPlugins} 中完成）。
   */
  private async instantiatePlugins() {
    // 顶层共享 visited：公共依赖子树只展开一次，避免多个根节点重复递归
    const visited = new Set<string>();
    await Promise.all(
      Array.from(this.pluginRegistrations.keys(), (name) =>
        this.checkAndRegisterDep(name, visited),
      ),
    );
    // 按依赖拓扑排序：依赖先于依赖者，让实例化、init() 与 onSessionBound() 都按依赖顺序执行；
    // 无依赖关系的插件保持注册顺序
    const ordered: string[] = [];
    /** 在 DFS 栈上：命中说明依赖成环 */
    const visiting = new Set<string>();
    /** 已排入 ordered，避免重复 */
    const placed = new Set<string>();
    // 深度优先后序：先排依赖再排自身；环上无法满足全部依赖，在原处打破并告警
    const visit = (name: string) => {
      if (placed.has(name)) return;
      if (visiting.has(name)) {
        log.warn(`插件依赖存在循环：${name}`);
        return;
      }
      visiting.add(name);
      const deps = this.pluginRegistrations.get(name)?.func?.dependencies ?? [];
      for (const dep of deps) visit(dep);
      visiting.delete(name);
      placed.add(name);
      ordered.push(name);
    };
    for (const name of this.pluginRegistrations.keys()) visit(name);
    // 按拓扑序实例化并登记：实例表供钩子遍历，Object.assign 仅提供 this[name] 的属性访问
    this.pluginInstances.clear();
    for (const name of ordered) {
      const { func, options } = this.pluginRegistrations.get(name)!;
      // options 的类型已在 registerPlugin 处按具体构造函数校验；
      // PluginFactory 的构造签名不关心第二参数，这里按运行期实际传参调用
      const create = func as unknown as new (
        connection: Connection,
        options?: unknown,
      ) => Plugin;
      const plugin = new create(this, options);
      this.pluginInstances.set(name, plugin);
      Object.assign(this, { [name]: plugin });
    }
  }

  /**
   * 注册一种传输实现，供该连接实例使用。
   *
   * 同名协议覆盖已有实现。插件也会在构造函数中调用本方法（如 XEP0368 覆盖 `xmpp`），
   * 而插件实例化发生在 {@link connect} 内部、晚于用户调用本方法的时机，因此**同名协议的
   * 插件注册会覆盖用户注册**；要保留自定义实现，请勿注册会覆盖该协议的插件，或改用其他协议名。
   * @param protocol 协议名（URL scheme），与 {@link protocol} 取值对应
   * @param create 传输工厂，见 {@link TransportFactory}
   */
  registerTransport(protocol: string, create: TransportFactory): void {
    this.transports[protocol] = create;
  }

  /**
   * 创建传输层通知接收者，随传输实例一并传入工厂。
   *
   * 传输实例由本连接创建并一对一持有，通知同步按调用顺序处理；
   * 会话状态在派发对应公开事件前先行更新（监听器内读到的是新状态）。
   * @private 仅供内部使用（测试用它给假传输层注入 sink）
   */
  _createSink(): TransportSink {
    return {
      onBound: (bound) => this.handleBound(bound),
      onStanza: (stanza) => this.onMessage(stanza),
      onError: (error) => this.handleError(error),
      onClose: () => this.handleClose(),
    };
  }

  /**
   * 会话绑定完成：更新 JID 与会话状态，触发插件重建并派发生命周期事件。
   * @param bound 本次流是否真正完成资源绑定；`false` 表示插件延续了原会话
   */
  private handleBound(bound: boolean) {
    // 断开后传输层的迟到回调：此时已无会话可维护
    if (!this.transport) return;
    // RFC 6120 §4.3.6 / §7.7.1：以服务器返回的 bound JID 为准
    const boundJid = this.transport.jid;
    if (boundJid && boundJid.full !== this.jid.full) this.jid = boundJid;
    // 绑定成功即视为连接可用，重置连续失败计数
    this.reconnectAttempts = 0;
    // 先置位再派发，保证监听器与插件回调内读到新状态（可在回调里直接发 stanza）
    const isFirstSession = this.sessionActive === undefined;
    this.sessionActive = true;
    // 真正完成绑定（非流恢复）即新会话：先让插件重建自身状态，再由生命周期事件统一初始化
    if (bound) {
      this.runPluginHook("onSessionBound");
    }
    if (isFirstSession) {
      this.emit("session:start");
    } else {
      this.emit("reconnected");
    }
  }

  /** 传输层错误（连接/协商/认证失败、超时等）上报；不可重试的协议错误直接终结会话 */
  private handleError(error: Error) {
    log.error("连接错误:", error);
    this.emit("error", error);
    // 传输层用 retryable 标记可重试的临时错误（超时、system-shutdown 等），
    // 其余协议错误重试无意义，直接终结会话
    if (error instanceof ProtocolError && !error.retryable) {
      this.finishSession();
    }
  }

  /** 套接字关闭：网络类断开按配置自动重连；协商失败已在 handleError 中终结 */
  private handleClose() {
    // 已终结（finishSession 置空 transport）或陈旧 close（新连接已开始）：不再处理
    if (!this.transport || this.transport.status !== Status.DISCONNECTED)
      return;
    log.info("连接已关闭");
    // 连续失败计数：绑定成功即清零，用尽后彻底退出
    const canReconnect =
      this.autoReconnect &&
      this.reconnectAttempts < this.reconnectMaxAttempts;
    // 套接字关闭：会话必然不可用（自动重连成功后会重新置位）
    if (this.sessionActive === true) {
      this.sessionActive = false;
      // 仅在已建立会话的首次断线时通知；后续重试失败会反复触发 onClose
      if (canReconnect) this.emit("connection:lost");
    }
    if (canReconnect) {
      this.scheduleReconnect();
      return;
    }
    this.finishSession();
  }

  /**
   * 断开连接，清除监听器与插件运行时状态
   * @experimental 你在 connection 上注册的事件监听会被清除，重新 connect() 前需自行重新 on()；
   * 插件不必重新 registerPlugin，connect() 会用保留的插件列表自动重建
   */
  disconnect() {
    // 清理待执行的重连，避免陈旧定时器抢先
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    const transport = this.transport;
    // 未连接或已断开：无需等待事件，直接通知并清理
    if (!transport || transport.status === Status.DISCONNECTED) {
      this.finishSession();
      return;
    }
    // 主动关闭：先同步派发 beforeclose，让插件在会话与发送管线仍可用时写出最后的流层元素
    this.emit("session:beforeclose");
    // 先终结会话（transport 置空，后续 close 不再调度重连），再关闭流
    this.finishSession();
    transport.disconnect();
  }

  /**
   * 终结本次会话：先降级会话状态并派发 session:end，再清理监听器、管线与插件运行时状态。
   *
   * 错误由 onError 直接上报，本方法不再携带错误；
   * 会话从未建立时没有配对的 session:start，不发 session:end。
   * 先置 `false` 再派发：监听器内 `isSessionActive` 必须读到「会话已结束」，
   * `send()` 也会按会话不可用拒绝业务 stanza；清理完成后归为 `undefined`。
   * 刻意保留 pluginRegistrations：再次 connect() 时按注册表重建插件实例，无需重新 registerPlugin。
   */
  private finishSession() {
    // 从未绑定成功就没有配对的 session:start，不发 session:end
    if (this.sessionActive !== undefined) {
      this.sessionActive = false;
      this.emit("session:end");
    }
    // 清理待执行的重连定时器，避免残留
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.reconnectAttempts = 0;
    // 终结：回到「从未绑定」，并释放传输引用（close 回调据此判断已终结）
    this.sessionActive = undefined;
    this.transport = null;
    // 断开后不会再收到响应，结束所有等待中的请求
    for (const pending of this.pendingRequests.values()) {
      pending.reject(new Error("连接已断开"));
    }
    this.pendingRequests.clear();
    // 清除所有监听器（含应用层与插件注册的）
    this.removeAllListeners();
    // 清空插件注册的中间件（终端由管线自身保留），避免重建插件时重复注册
    this.pipeline.clear();
    for (const plugins of Object.values(this.eventPlugins)) {
      plugins.length = 0;
    }
    this.stanzaPlugins.clear();
    this.pluginInstances.clear();
    // 装配状态已复位，下次 connect() 重建插件
    this.pluginsReady = false;
  }

  /**
   * 按指数退避调度一次重连。复用传输层，
   * 保留同一 socket 实例（管线处理器与会话状态如 XEP-0198 的 previd 不丢失）。
   * 已有调度、未启用自动重连或超过最大次数时不重复调度。
   * 开启重连时应当实现无感重连，不能让上层会话意识到链接已经断开和重新连接
   */
  private scheduleReconnect() {
    // 存在定时器认为已经调度过了
    if (this.reconnectTimer || !this.autoReconnect) return;
    if (this.reconnectAttempts >= this.reconnectMaxAttempts) {
      log.warn("已达到最大重连次数，停止重连");
      // reconnect() 建立 socket 前就抛错时其 rollback 会移除 close 监听，close 不再触发，需在此补终结
      this.finishSession();
      return;
    }

    const delay = Math.min(
      this.reconnectInterval * 2 ** this.reconnectAttempts,
      this.reconnectMaxInterval,
    );
    this.reconnectAttempts++;
    log.info(`准备在 ${delay}ms 后重连`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      // 已被新连接替换或状态不允许（正在连接中）时放弃本次重连
      if (this.transport?.status !== Status.DISCONNECTED) return;
      this.emit("beforereconnect");
      this.transport.reconnect().catch((error: unknown) => {
        log.error("重连失败:", error);
        this.scheduleReconnect();
      });
    }, delay);
    // 句柄须先落字段再 unref：浏览器 setTimeout 返回数字无 unref，链式调用会求值成 undefined
    this.reconnectTimer.unref?.();
  }

  private onMessage(stanza: XMPPElement) {
    log.debug("receive", () => stanza.toXMLString());

    try {
      // 拦截器（就地传递，处理器不调 next 即短路）
      stanza = this.pipeline.run("receive", { stanza }).stanza;

      const tagName = isStanzaTag(stanza.tagName) ? stanza.tagName : "others";
      // 先兑现等待中的请求；命中后仍继续派发，普通监听器仍能看到该 stanza
      const requestId = stanza.getAttribute("id");
      if (requestId) {
        // rfc规定了需要保证id不重复，因此仅看id就行
        // 用户自己构造错了id那是用户的事情
        const pending = this.pendingRequests.get(requestId);
        if (pending) {
          this.pendingRequests.delete(requestId);
          pending.resolve(stanza);
        }
      }
      const stanzaInstance = this.stanzaInstanceFactory(stanza, tagName);
      // 发出节事件
      for (const eventPlugin of this.eventPlugins[tagName]) {
        if (eventPlugin.matcher(stanzaInstance)) {
          this.emit(eventPlugin.eventName, stanzaInstance);
        }
      }
      this.emit(tagName, stanzaInstance);
    } catch (error) {
      // 单条报文的处理失败不能升级为协议失败：记录并上报 error，连接继续接收后续报文
      log.error("处理 stanza 失败:", error, () => stanza.toXMLString());
      this.emit("error", error instanceof Error ? error : new Error(String(error)));
    }
  }

  /**
   * 构造 stanza 实例，转换扩展元素并派发事件插件。
   *
   * 事件插件表按标签分组，注册时已保证每项的事件名与标签对应，
   * 故此处按运行时 `tagName` 取组即可。
   * @param stanza 原始元素
   * @param tagName 由 {@link isStanzaTag} 判定的标签分组
   */
  private stanzaInstanceFactory(
    stanza: XMPPElement,
    tagName: keyof StanzaTypeMap,
  ) {
    let stanzaInstance: StanzaTypeMap[keyof StanzaTypeMap];

    if (tagName === "message") {
      stanzaInstance = this.transformExtensions(new Message(stanza, this));
    } else if (tagName === "iq") {
      stanzaInstance = this.transformExtensions(new Iq(stanza, this));
    } else if (tagName === "presence") {
      stanzaInstance = this.transformExtensions(new Presence(stanza, this));
    } else {
      stanzaInstance = this.transformExtensions(new StanzaBase(stanza, this));
    }

    return stanzaInstance;
  }

  /**
   * 把 stanza 的直接子元素与构造期字段里的元素交给对应命名空间的转换器，结果合并到实例上；
   * 无转换器的元素原样保留。单个转换器抛错时只保留该元素的原始 XML，继续处理其余元素。
   * 会直接修改原实例
   * @param instance stanza 实例
   * @returns 返回 instance
   */
  private transformExtensions<T extends StanzaBase>(instance: T): T {
    // 未注册任何 stanza 转换器时不会修改实例，直接返回
    if (this.stanzaPlugins.size === 0) return instance;
    /** 已访问对象，防止转换结果中的循环引用或 handler 返回输入元素本身导致无限递归 */
    const visited = new Set<unknown>();
    // 构造阶段产出的字段（如 error 的附加条件元素）按同一规则转换
    this.transformObject(instance, visited);
    // 逐个直接子元素按命名空间派发；同一命名空间出现多个元素时 handler 会被调用多次，
    // 数组字段按调用顺序拼接，其余字段整体覆盖
    for (const child of instance.xml.children) {
      const transformed = this.transformElement(child, visited);
      if (!transformed) continue;
      this.mergeTransformed(instance, transformed);
    }
    return instance;
  }

  /**
   * 把单个元素交给其命名空间的转换器，并递归转换返回值中嵌套的元素。
   * 无对应转换器、已转换过或转换失败时返回 undefined（失败时记日志并保留原始元素）。
   * @param element 待转换元素
   * @param visited 已访问对象集合，防止循环引用与重复转换
   */
  private transformElement(
    element: XMPPElement,
    visited: Set<unknown>,
  ): Record<string, unknown> | undefined {
    // 同一元素已经转换过（如同时出现在 handler 返回值与直接子元素中）：不再重复处理
    if (visited.has(element)) return undefined;
    const handler = this.stanzaPlugins.get(element.namespaceURI ?? "");
    // 没有对应转换器时保留元素本身，由使用者自行处理
    if (!handler) return undefined;
    visited.add(element);
    let transformed: Record<string, unknown>;
    try {
      transformed = handler(element);
    } catch (error) {
      // 单个扩展解析失败不能连累同一报文的其他扩展与监听器；原始 XML 仍保留
      log.warn(
        "扩展解析失败，保留原始元素:",
        error,
        () => element.toXMLString(),
      );
      return undefined;
    }
    // handler 只解析自己命名空间的元素，返回值中保留的其他命名空间元素在这里接续转换
    this.transformObject(transformed, visited);
    return transformed;
  }

  /**
   * 递归转换普通对象字段中的元素：转换成功的字段替换为 handler 返回的数据，其余保留原样。
   * 数组只递归其中的普通对象（如 PEP 事件的 items 项），数组内的 XMPPElement 保留原始 XML
   * （没有可合并的字段位置，且如 XEP-0402 的 extensions 需要原始元素用于重新发布）。
   * @param obj 普通对象（stanza 实例或 handler 返回对象）
   * @param visited 已访问对象集合
   */
  private transformObject(obj: Record<string, unknown>, visited: Set<unknown>) {
    if (!obj || typeof obj !== "object" || visited.has(obj)) return;
    visited.add(obj);
    for (const key of Object.keys(obj)) {
      const value = obj[key];
      if (value instanceof XMPPElement) {
        const transformed = this.transformElement(value, visited);
        // 解析失败或没有转换器的元素留在原字段，调用方仍能拿到原始 XML
        if (!transformed) continue;
        // 先删掉元素字段，再合并转换结果
        delete obj[key];
        this.mergeTransformed(obj, transformed);
      } else if (Array.isArray(value)) {
        // 数组自身没有可写回的字段位置，只递归其中的普通对象（如 PEP 事件的 items 项）
        for (const item of value) {
          if (item && Object.getPrototypeOf(item) === Object.prototype) {
            this.transformObject(item as Record<string, unknown>, visited);
          }
        }
      } else if (value && Object.getPrototypeOf(value) === Object.prototype) {
        // 嵌套的普通对象继续下钻，如 forwarded 内的转发内容容器
        this.transformObject(value as Record<string, unknown>, visited);
      }
    }
  }

  /**
   * 把 handler 的转换结果合并到目标对象
   *
   * 同一命名空间下的多个元素会各自触发一次 handler，因此数组按顺序拼接，
   * 其余字段仍整体覆盖。返回数组的 handler 只应放入当前元素的数据，
   * 不能返回整组结果，否则会被重复累加。
   * @param target 合并目标：stanza 实例或 handler 返回的普通对象
   * @param transformed handler 返回的字段
   */
  private mergeTransformed(target: object, transformed: Record<string, unknown>) {
    for (const [key, value] of Object.entries(transformed)) {
      const existing = Reflect.get(target, key) as unknown;
      // 只追加自己写入过的数组：原型 getter 返回的数组可能是共享的
      if (
        Object.hasOwn(target, key) &&
        Array.isArray(existing) &&
        Array.isArray(value)
      ) {
        existing.push(...value as unknown[]);
      } else if (!Reflect.set(target, key, value)) {
        // 写入被拒：字段与只读属性或 getter 同名，需要插件换字段名
        log.error(
          "转换结果写入失败，可能被 getter 或只读属性拦截，请检查插件实现",
          transformed,
        );
      }
    }
  }

  /**
   * 发送一个元素
   * @param stanza 传入字符串时会先解析成元素
   *
   * message/iq/presence 走属性校验、id 注入与发送拦截器；
   * 其余元素属流层，不加工不校验，但仍走发送管线，插件可介入
   * @throws 未连接或已断开；业务 stanza 在会话未就绪时也抛出 Error
   */
  send(stanza: XMPPElement | string) {
    // 未连接或已断开时在入口拦下：链尾终端只负责写出，不判断会话可用性
    if (!this.transport || this.transport.status === Status.DISCONNECTED) {
      throw new Error("连接已断开");
    }
    if (typeof stanza === "string") {
      stanza = Parser.parse(stanza);
    }
    if (isStanzaTag(stanza.tagName)) {
      if (!this.isSessionActive) {
        throw new Error("会话尚未就绪");
      }
      // 一个拥有特定接收者的节必须拥有一个'to'属性；
      // 从客户端发往服务器、由服务器直接处理的节（如 presence）不能有 'to'
      if (stanza.tagName === "message" && !stanza.getAttribute("to")) {
        throw new Error(`message stanza缺少to属性：${stanza.toXMLString()}`);
      }
      // 如果节是groupchat，那么必须使用bare JID作为to属性
      if (
        stanza.tagName === "message" &&
        stanza.getAttribute("type") === "groupchat"
      ) {
        const to = stanza.getAttribute("to");
        if (to?.includes("/")) {
          log.warn(
            "groupchat类型的message stanza的to属性应该是bare JID，正在自动转换",
          );
          stanza.setAttribute("to", new JID(to).bare);
        }
      }
      if (stanza.tagName === "iq" && !stanza.getAttribute("type")) {
        throw new Error(`iq stanza缺少type属性：${stanza.toXMLString()}`);
      }
      if (!stanza.getAttribute("id")) {
        stanza.setAttribute("id", crypto.randomUUID());
      }
      if (!stanza.namespaceURI) {
        stanza.setAttribute("xmlns", StanzaBase.NS);
      }
    }
    /** 终端会再次检查传输是否仍在，防止拦截器执行期间被置空 {@link write} */
    this.pipeline.run("send", { stanza });
  }

  /**
   * 发送一个stanza，返回一个Promise对象
   * @param stanza 要发送的stanza
   * @param timeout 超时时间，默认30秒
   * @returns 同 id 的响应；会话未就绪、同 id 请求已在进行中、发送失败或超时均 reject
   * @throws 超时时抛出 name 为 "TimeoutError" 的 DOMException
   */
  sendAsync(stanza: XMPPElement, timeout = 30000) {
    // 未带 id 时补一个，响应按 id 匹配到本次等待
    if (!stanza.getAttribute("id")) {
      stanza.setAttribute("id", crypto.randomUUID());
    }
    const id = stanza.getAttribute("id")!;
    // 同 id 请求未结束时拒绝新请求：覆盖等待项会让旧 Promise 永远等不到响应
    if (this.pendingRequests.has(id)) {
      return Promise.reject(new Error(`请求 id 已在使用: ${id}`));
    }
    return new Promise<XMPPElement>((resolve, reject) => {
      /** 结束等待：停计时器、删表项，再 settle */
      const finish = (action: () => void) => {
        clearTimeout(timer);
        this.pendingRequests.delete(id);
        action();
      };
      const timer = setTimeout(
        () =>
          finish(() =>
            reject(new DOMException("发送stanza超时", "TimeoutError")),
          ),
        timeout,
      );
      timer.unref?.();
      this.pendingRequests.set(id, {
        resolve: (response) => finish(() => resolve(response)),
        reject: (error) => finish(() => reject(error)),
      });
      try {
        this.send(stanza);
      } catch (err) {
        finish(() =>
          reject(err instanceof Error ? err : new Error(String(err))),
        );
      }
    });
  }
}

export default Connection;
