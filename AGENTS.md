# xmppts — XMPP 即时通讯库

基于 TypeScript 的 XMPP 协议库，面向现代浏览器与 Node.js（Node >= 20，`tsconfig` 为 `strict`）。扩展协议以插件形式实现，遵循 [XMPP Specifications](https://xmpp.org/extensions/) 文档。采用 MPL 2.0 开源许可。

## 快速命令

| 命令 | 用途 |
|------|------|
| `npm run build` | `tsc --noEmit && tsdown && node scripts/check-dts-augmentation.mjs`（类型检查 + 打包 + d.ts 校验）|
| `npm run ts-check` | `tsc --noEmit`（仅类型检查）|
| `npx vitest run <path>` | 运行指定测试（改完优先用）；全量测试用 `npx vitest run`，`npm test` 是 watch 模式 |
| `npm run dev` | `tsdown --watch`（构建监听，非开发服务器）|
| `npm run check:dts` | 校验 `dist/**/*.d.ts` 无 `declare module "@/..."`（需先构建）|
| `npx eslint .` | ESLint（无 npm script）|

构建产物位于 `dist/`；[tsdown.config.ts](tsdown.config.ts) 用 `unbundle` 保持源码目录结构（等价 Rollup `preserveModules`），`.d.ts` 与源码同构。

## 项目结构

```text
.
├── index.ts                   # 包入口（仅 Client）
├── lib/
│   ├── main.ts                # 内部入口（Client / XEP0077）
│   ├── connection.ts          # 会话层 Connection（插件/stanza 路由/事件）
│   ├── client.ts              # Client（继承 Connection，含便捷方法）
│   ├── stanza.ts              # Iq / Message / Presence
│   ├── JID.ts / errors.ts / emitter.ts  # 其余根文件
│   ├── transport/             # 传输协议层
│   ├── auth/                  # SASL/SCRAM
│   ├── ltx/                   # XML 解析引擎（追求性能，DOM风格api）
│   └── plugins/               # rfc6121 + XEP 插件
├── test/                      # 按模块组织
└── scripts/                   # 构建校验脚本（check-dts-augmentation.mjs）
```

逐文件说明见 [lib/README.md](lib/README.md)。

## 架构要点

- **插件**：接口见 [plugins/types.ts](lib/plugins/types.ts)。`registerPlugin()` 注册，`connect()` 按 `static dependencies` 递归补齐；`connection.XEP0030!` 强类型访问其他插件。挂接手段三种：
  - `registerStanzaPlugin(ns, handler)`：NS → 数据
  - `registerEventPlugin(name, { tagName, matcher })`：内容匹配事件
  - `connection.pipeline.use("send"|"receive", fn)`：拦截
- **生命周期与状态机**：初始化 → 依赖解析/实例化 → 创建传输 → 流协商（STARTTLS → SASL → 绑定）→ 活跃会话 → 清理；状态常量与转换以 [lib/transport/typing.ts](lib/transport/typing.ts) 为准。流程与事件点见 [lib/LIFECYCLE.md](lib/LIFECYCLE.md)、[lib/transport/README.md](lib/transport/README.md)。

## 依赖边界

- **插件之间**：默认互不干扰，不读写其他插件内部状态，也不为其他插件写特例；只有规范本身定义的关联才允许依赖（如 XEP-0045→XEP-0030、XEP-0425→XEP-0424），通过 `connection.XEPxxxx` 公开接口或共享静态工具交互，保持单向、最小化。
- **核心层**：`Connection`、`StreamConnection`、传输层等不依赖具体插件，也不为插件服务；不加插件专用字段、分支或回调。插件只通过通用机制接入（`registerStanzaPlugin`、`registerEventPlugin`、`pipeline`、`static dependencies`、`TransportSink`）；传输层不感知插件。

## 协议实现约定

默认对端合规：规范声明必然存在的元素/属性直接信任，用非空断言向类型系统交代，无需写兜底逻辑。

- 仅规范明确要求接收方校验时才校验并报错（如 RFC 6121 §2.1.6 roster push 来源、RFC 6120 §8.2.3 IQ `type`）。
- 规范只要求「忽略」的（如 RFC 6120 §11.4）直接忽略，不报错、不专门写分支。
- 假设连接服务器是 Openfire、ejabberd 等成熟服务器，不以「服务端可能不守规范」为设计前提。确实存在不符合规范的情况时，与用户讨论或反馈给服务器开发者，不在库里写针对性补丁。

## 代码风格

- 文件/目录 kebab-case；类与类型 PascalCase；插件类 `XEP<编号>`；方法 camelCase；事件 kebab-case 带冒号（`session:start`）；静态常量 UPPER_SNAKE。
- 路径别名 `@` → `lib/`（[tsdown.config.ts](tsdown.config.ts) 的 `alias` + tsconfig paths），只重写 import/export 说明符；module augmentation 用相对路径。
- 遵循 KISS 原则，避免过度抽象，确保职责明确，代码简单易读。
- 新增插件须同步登记 [pluginLoaders](lib/plugins/index.ts)。

## 测试

Vitest（配置见 [vitest.config.ts](vitest.config.ts)）。用例尽量取自 RFC/XEP 示例，以 [mock-transport.ts](test/helpers/mock-transport.ts) 模拟服务端。模块通常拆成两个文件：单元测试（注入假对象，无 socket）与 mock 集成测试。异步等待用 `new Promise<void>(resolve => connection.once("event", resolve))`，必要时用 `vi.waitFor`。改动后优先只运行受影响目录的测试。

## 边界

- 不改 `dist/` 等构建产物；需要验证构建产物时重新运行 `npm run build`。
- 只改与任务直接相关的代码，不顺手改无关代码、注释或格式。
- 大范围重构、新增依赖、删除文件或目录前先确认。
- 不提交凭据/密钥；不执行 `git push --force` 等破坏性操作。

## 贡献

- 提交信息遵循 Conventional Commits（如 `fix(xep0045): ...`）。提交前至少通过 `npm run ts-check`、相关测试和 `npx eslint .`。
- 代码、注释、文档和提交信息必须清晰易懂，若项目所有者无法清晰理解该 PR 的意图（特别是使用 AI 黑话、AI 味用词的难以理解的表述，项目所有者极其厌恶它），项目所有者会直接拒绝合并。最好让用户自己理解代码亲自撰写提交说明。
