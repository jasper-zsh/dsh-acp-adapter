# ACP Agent 差异与贡献边界

[English](agent-compatibility.en.md)

普通 ACP Agent 无须新增 runtime、专用 client 或实现类。在设置里手动添加命令与参数，走同一个 ACP 握手、能力探测、会话生命周期、工具审批和活动投影即可。目录元数据只是安装与展示信息；新增目录条目不应自动获得专有行为。

## 新增差异的最小步骤

1. 先用通用路径复现，记录实际 `initialize.agentInfo`、能力广告与造成差异的请求/通知。确认这是标准协议不能表达的行为。
2. 在 `src/agents/<agent>.ts` 添加窄函数或不可变参数。一个文件足够时不建目录；存在独立协议解析器时再用目录组织。新增一个 Agent 不需要复制连接、会话或审批实现，也不要求声明一个空模块。
3. 跨 Agent 共用的发现和连接选项由 `src/agents/compatibility.ts` 组合。工具桥直接读取各 Agent 解析出的工具身份，例如 CodeBuddy 的 `DeferExecuteTool` 目标。是否仍可执行由工具桥结合当前会话和目录判断。
4. 增加正例和身份不匹配的负例，并在真实消费路径加一条回归。模板规则的测试不能代替连接/生命周期测试。

CodeBuddy 的握手名称是 `codebuddy-code`。部分版本省略 `agentInfo`，此时适配器可以识别直接启动的 `codebuddy --acp` 或 `codebuddy-code --acp`。如果配置声明了 `runtime: codebuddy`，也可以识别目录中通过 `npx` 启动的 `@tencent-ai/codebuddy-code`。识别后，适配器会读取各模型的思考档位。

CodeBuddy 确认取消后，下一条消息会重新加载原会话。这适用于声明了 `runtime: codebuddy` 的配置和可识别的直接启动命令。手动配置的命令如果在握手时报告为其他 Agent，则沿用该 Agent 的取消行为。取消和持久化由共享的会话运行时负责。

`src/agents/` 中也有其他可参考的实现。按握手身份探测可参考 Qwen，探测参数可参考 Devin 和 Codex，通知扩展可参考 Claude，覆盖可执行文件路径可参考 Antigravity。

## 四种身份不能混用

| 事实                               | 用途                           | 不应推导                 |
| ---------------------------------- | ------------------------------ | ------------------------ |
| profile id / `acp-<id>`            | 用户配置、路由、会话绑定       | CLI 品牌或权限           |
| 显式 runtime                       | 启动前必须确定的已支持兼容行为 | catalog 文案或命令字符串 |
| 握手 Agent identity + capabilities | 当前连接的协议差异与可用操作   | 已登录、持续在线、授权   |
| catalog id                         | 目录展示和创建预设             | 已保存配置的 runtime     |

只有原先已支持的 Devin/Codex/Claude profile id 保留历史 runtime 回退；新 Agent 应显式绑定需要的行为。只涉及标准能力的 Agent 永远保持 generic。身份匹配必须精确，禁止通过命令子串或显示标题赋予权限。

## 不移动的共享 owner

可选 AI 审批的后端位于 `src/host/approval-review/`。Devin 管理自己的进程池，OpenCode 管理独立文本生成进程。两者复用相同的判断与隔离接口，共享审批流程在审计写入成功后使用原请求提供的单次允许或拒绝选项。

进程所有权、超时取消、会话连续性、fork/recovery、pending settlement、DSH 工具目录代次、审批目标和持久化边界继续由现有 runtime/host/persistence owner 管理。Agent 模块不能直接注册 DSH 工具、改变审批策略、提交存储、重写历史绑定或持有 Host 服务。

Qwen 的主动轮次和心跳由协议层管理，Devin 和 Claude 的委派解析由领域层管理。迁移这些行为时，应一起迁移事件的生产者和消费者，并保留取消、停用、迟到通知和跨会话负例。

## 已移除的 Kimi 支持

目录不再显示 Kimi。旧 `runtime: kimi` 和无 runtime 的旧 `id: kimi` 仅作为停用标记读取：配置及历史保留，相关路由不注册、不探测、不启动，也不自动降为 generic；设置页说明支持已移除。其他 Agent 的配置继续可用，用户可显式删除旧配置。

官方 Registry 快照原样保留，在目录合成时过滤退休条目。持久化 launch fingerprint 保留原有 `KIMI_CODE_HOME` 序列化槽及顺序，避免改变所有已有 Agent 的身份 hash；它不提供访问权限或启动环境覆盖。历史兼容只读，不放宽 binding 比较，也不迁写用户历史。

## Devin 版本要求

本分支支持 Devin CLI `3000.14.30821` 起的版本，CI 固定该版本检查会话工具桥。使用旧版时，请先升级到[最新稳定版](https://docs.devin.ai/cli/changelog/stable)，用 `devin --version` 确认。工具桥经标准 ACP 会话级 `mcpServers` 传入。HTTP 回环地址沿用现有代理排除项，只追加 `127.0.0.1`。

此前安装留下的用户 MCP 配置和启动器不会被自动删除。新版会话直接提供自己的工具桥；通用 stdio 传输仍为不支持 HTTP 的 Agent 保留。Devin 默认由用户审批。本地官方 CLI 可使用插件详情的 [AI 审批](permission-policy.md#ai-审批)。

工具目录较长时，Devin 会将完整内容保存到临时文件，再用自身的读取或搜索工具查看所需定义。这是正常的目录发现流程；DSH 任务操作仍使用当前会话的 MCP 工具，原生权限规则保持不变。

## Antigravity 原生延迟加载与隔离配置目录

Antigravity 会话始终通过持久化隔离目录（`<DSH_HOME>/dsh-acp/agy-homes/<sessionId>`）接收本会话的本地 MCP 桥：桥写入该目录的 `config/mcp_config.json`，进程以 `--gemini-dir` 启动。这是唯一投递方式，没有回退：经 ACP `mcpServers` 注入时 `agy` 会强制全量声明并静默丢弃超出预算的工具，因此缺少 sidecar、无法分配目录或命令不支持 `--gemini-dir` 时会话直接拒绝启动（`ACP_ANTIGRAVITY_CONFIG_MCP_REQUIRED`）。配置里已有的 `--gemini-dir` / `ANTIGRAVITY_GEMINI_DIR` 会被隔离目录取代而不是共用，因为会话桥需要写进 `agy` 读取的那个目录。

隔离目录在启动前会同步用户 `~/.gemini` 的 skills、规则、hooks、settings、`installation_id` 以及文件模式下的 OAuth token 副本（严格原子复制、绝不软链，桌面端仍直接复用系统 Keychain 登录态），且不修改真实的 `~/.gemini`。进程退出时清理 `config/mcp_config.json` 中的临时桥接条目。升级前已在 `~/.gemini` 建立绑定的存量旧会话继续沿用原有默认目录，以保持恢复兼容。

工具桥通过 `antigravityDeferredInput` 严格校验 `call_mcp_tool` 的 `ServerName`、`ToolName`、`Arguments` 和附加 `_meta`：仅当目标匹配当前会话桥接名且无冲突时才赋予身份、参与权限吊销并展开展示；指向用户其他 MCP 服务器的 `call_mcp_tool` 保持外部原生处理，畸形或冲突包装不回退到已记忆的展示标题。

桥的服务器名在启动前确定：用户 `~/.gemini/config/mcp_config.json` 中没有名为 `dsh` 的服务器时使用短名 `dsh`（声明名为 `mcp_dsh_<tool>`，原生工具名可用满 64 字符）；用户已占用 `dsh` 时按长度从短到长取第一个未被占用的短名（`ds`、`d0`…`d9`、`da`…`dz`、单字符），仅在该文件无法解析或短名全部被占用时改用 `dsh_<6 位 hex>`。名称同时用于 HTTP 服务器和写入的配置，二者不会不一致。`agy` 要求声明名 `mcp_<server>_<tool>` 不超过 64 字符并整条丢弃超长工具；超出预算的工具改以确定性别名 `dsh_x_<哈希>` 列出，描述开头标注原始工具名，调用、权限校验与展示均映射回原始名。该预算只在服务器名已固定时生效，其他 Agent 保持原生工具名。
