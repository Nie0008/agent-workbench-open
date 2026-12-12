# 外部 MCP 接入说明（stdio）

Agent Workbench 提供一个 **stdio MCP 服务器入口**，外部客户端（如 Codex CLI、其他支持 MCP 的 Agent）可以调用与工作台界面**完全相同**的任务服务（同一 SQLite、同一会话、同一子任务调度）。MCP 创建/修改的任务会实时出现在工作台界面上。

安装包用户优先按 [通用主控接入](CONTROLLERS.md) 使用 `workbench connect` 和 `workbench mcp`，入口会按需启动后台服务。下文的原始入口配置适用于自行配置的客户端，使用默认数据目录时也会按需启动调度服务。

## 架构

```
外部客户端 (Codex 等)
   │  stdin/stdout（MCP JSON-RPC 2.0）
   ▼
已安装应用的 dist/main/mcp/entry.js  ← 无状态转发
   │  HTTP POST 127.0.0.1:<port>（Bearer 随机令牌，令牌文件 0600）
   ▼
独立调度进程（回环控制服务 → TaskService → SQLite / Agent 子进程）
```

桌面看板和主控连接同一个调度服务。关闭桌面客户端或断开主控连接后，执行器继续运行。

## 启动

在 MCP 客户端中登记 `workbench mcp`，也可以使用下面的 Node 入口。默认连接本机数据目录，macOS 为 `~/Library/Application Support/Agent Workbench/`。服务启动后会写入权限为 0600 的 `control.json`。

### Codex 桌面客户端接入（config.toml）

编辑 `~/.codex/config.toml`（手动添加以下片段）：

```toml
[mcp_servers.agent-workbench]
command = "/absolute/path/to/node"
args = ["/absolute/path/to/Agent Workbench.app/Contents/Resources/app/dist/main/mcp/entry.js"]
```

- `command` 用 node 绝对路径（版本 ≥22.16）。
- 入口文件随已安装应用提供；升级应用后，MCP 入口与运行中的后端保持同版。本机 `$agent` Skill 的 `call.py` 也使用该入口。
- 首次调用时，默认入口会启动后台服务。可用 `workbench status` 查询。
- 显式指定其他 `--control /path/to/control.json` 时，入口仅连接这个服务。先在对应数据目录运行 `WORKBENCH_DATA_DIR=/path/to workbench start`。

### 错误处理

| 现象 | 处理方法 |
| --- | --- |
| 指定的控制文件缺失或连接失败 | 核对数据目录，启动对应的调度服务后重试 |
| 控制通道超时 | 查询服务与任务状态，创建或续发重试时复用原请求 ID |
| 建任务后无事件 | 确认 projectId 正确（先 `workbench_list_projects`） |


## 工具列表

| 工具 | 说明 |
| --- | --- |
| `workbench_list_agent_options` | 列出真正接入的 Agent 与可用的 `agentId`/`providerId`/`model` 组合；仅返回元数据，不返回凭据。先查此项再派发。 |
| `workbench_list_projects` | 列出项目 |
| `workbench_list_tasks` | 列出任务（可按项目过滤） |
| `workbench_create_task` | 新建主任务并发送首条提示词；`fileWrite` 默认 `false`，`clientRequestId` 用于建任务幂等。`readRoots` 可指定已获授权的项目外只读目录。可传 `isolatedChecks: {image,commands}` 授权 Claude Code 用本地 Docker 镜像 ID 执行精确构建/测试命令。 |
| `workbench_send_message` | 用原 `taskId` 继续对话；结果不明的重试复用 `clientMsgId`。 |
| `workbench_get_task` | 查询任务详情（状态/模型/摘要） |
| `workbench_get_task_events` | 读取事件流（文本增量、工具调用、文件变更、授权请求等） |
| `workbench_read_task_result` | 读取结果（状态/摘要/变更文件/用量） |
| `workbench_cancel_task` | 取消任务（父任务会级联停止运行中的子任务） |
| `workbench_merge_task` | 将子任务 worktree 改动合并回主树（先查冲突，不覆盖未提交改动） |
| `workbench_list_project_memories` | 列出指定项目的经验条目，可按状态和类型筛选。 |
| `workbench_search_project_memories` | 在指定项目内搜索中英文关键词，返回命中词和词法分数；不是语义正确率。 |
| `workbench_get_project_memory_entry` / `workbench_get_project_memory_history` | 读取本项目条目或其历史版本；跨项目 ID 会拒绝。 |
| `workbench_create_project_memory_draft` | 创建草稿；关联来源、任务、证据和有效期，可传 `requestId` 防重复。新条目默认草稿。 |
| `workbench_update_project_memory_entry` | 按 `expectedVersion` 修改条目，版本冲突时拒绝覆盖。 |
| `workbench_set_project_memory_status` | 按版本采用或停用；只有已采用且未过期条目会自动检索注入。 |
| `workbench_replace_project_memory_entry` | 原子创建已采用的新条目并替代旧条目，保留版本及替代链接。 |
| `workbench_create_task_handoff_draft` | 从任务最后一条成功结果事件生成“Agent 报告，待核对”草稿；失败/取消结果不生成。 |
| `workbench_get_task_memory_used` | 查看任务首次输入实际使用的条目 ID、版本、来源及正文快照。 |

桌面端可从顶部「项目背景」管理已确认背景和项目经验。已确认背景继续优先；经验只作为显式参考，不覆盖本次要求或权限。交接结果始终是待核对草稿，不会自动采用。只有明确采用且未过期的经验会用于后续新任务；已经开始的任务保留当时的背景快照，续接不会重复注入。

`isolatedChecks.image` 必须是 `docker image inspect --format '{{.Id}}' <镜像>` 返回的完整本地 `sha256:` ID；`commands` 是 1–10 条单行精确命令。它们作为任务授权快照和幂等指纹保存。Claude Code 任务使用内置 `mcp__workbench__run_isolated_check` 执行；普通 Bash、ZCode 构建/测试和现有任务不会因此获得新权限。Windows 暂不支持隔离检查：新建任务传入此范围会被拒绝，已有任务调用该工具也会返回检查未运行的错误。范围外命令会产生待授权，用户可从桌面任务卡片或 `workbench_list_permissions`/`workbench_respond_permission` 处理。通知用户不等于自动唤醒已结束的 Codex 对话；跨 Agent 自动交接仍需外部编排。

`readRoots` 是创建任务时传入的最多 20 个具体、现存的绝对目录。只有用户已授权读取这些目录时才传入；工作台保存目录的真实路径，仅用于 `Read/Glob/Grep/LS` 的目标核验。目录内的链接不能把授权扩大到其他位置，批量读取中任何目标越界都会请求确认。它不允许项目外写入，也不授予自由形式 Bash 或关闭沙箱的权限。旧任务缺省为空，不因升级自动扩大权限；相同创建请求仍须复用原 `clientRequestId`。

Claude Code 在任务启用只读 Bash 时，项目内简单字面 `ls` 目录列表会改写为固定系统程序和已核验的项目路径后执行。复合 shell、目录外目标、绕过沙箱及暂不支持改写的其他执行器继续使用原授权处理；主控可以依据用户已有授权处理具体请求。

派发方需要持续跟进时，可由已获委派授权的子代理使用 `workbench_wait_task_events` 接收关键事件；普通输出和 20 秒等待超时不代表失败。收到授权事件后，先用 `workbench_list_permissions` 核对完整操作，再按已有用户授权逐项响应，随后等待真实结果。跟进代理只处理交接的 taskId，结束时回报产物、错误及剩余待办。该方式依赖当前 Agent 会话继续运行，不能承诺跨会话常驻或唤醒已结束对话。

待授权结果中的 `expiresAt` 是失效时间。每项请求有效期为 15 分钟，任一请求过期即停止任务并作废其全部待授权；电脑休眠导致计时器延迟时，响应入口仍会拒绝过期请求。继续时向原 `taskId` 发送新消息，旧 `permissionId` 不能恢复任务。

授权响应必须携带匹配的 `taskId`。处理结果的 `permission_resolved` 事件包含 `audit`，记录请求时间、失效时间、输入指纹和调用来源。能关联到任务的过期、跨任务或重复响应会记录为 `permission_response_rejected`。客户端名称和点击信息属于上报信息，`actorIdentity=unverified` 表示没有核验真人身份；来源记录不等于新增授权。

## 模型选择

Workbench 的「模型配置」集中保存模型 ID、凭据来源和可用 Agent。多个模型可引用同一 CC Switch 供应商；Grok Build 还可使用本机 Grok Super 登录或 Grok 配置。新建任务窗口可将组合保存为对应 Agent 的默认模型；此后仅传 `agentId` 即使用该默认。一次性指定 `providerId/model` 不改默认。同一任务续接使用原绑定；切换模型需新建任务。来源或端点不匹配时不会自动改派。实际可用组合以 `workbench_list_agent_options` 的当前返回为准。

### 选择 Codex 并恢复原任务

先调用 `workbench_list_agent_options`。如果 Codex 原生配置只出现在 `sources`，从该条记录复制完整的 `providerId`，在 Workbench 所在机器执行 `workbench setup --source '<providerId>' --yes`，然后重新查询。此命令只导入指定来源的模型引用。已有组合可直接使用。

从同一行 `combinations` 取得 `agentId`、`providerId` 和 `model` 传给 `workbench_create_task`，对应的 `profileId` 可在 `profiles` 核对。Codex 适配器使用本机 Codex CLI 登录的 OpenAI 原生模型，通过 CLI 的模型列表筛选。登录失效或模型未列出时，请检查本机 `codex login status` 后刷新组合。自定义端点和 Anthropic Messages 来源尚未接入此执行器。

要为单次 Codex 任务指定思考强度，从该组合的 `reasoningLevels` 选一个值，例如在 `workbench_create_task` 传入 `"reasoningLevel": "high"`。省略时使用 Workbench 模型配置的默认档位，模型配置留空时继承本机 Codex 设置。任务详情和进度中的 `reasoningLevel` 记录本任务选用的配置，`effectiveReasoningLevel` 记录 Codex 原生线程回执确认的档位。收到回执前实际档位为空。后续更改模型默认值只影响新任务，原任务恢复时沿用已绑定的档位。

Codex 的工作台 Read、Write 和 Bash 工具逐次经过任务权限检查。Read 支持已授权的 `readRoots`，Write 仅在 `fileWrite: true` 时自动写入项目。需要审批时，用 `workbench_list_permissions` 核对操作和目标，再用 `workbench_respond_permission` 逐项响应。Bash 命令在 Codex 沙箱中执行。原生联网搜索只在任务明确启用网络权限时开放。

通过 `workbench_get_task` 和 `workbench_get_progress` 核对任务的 `providerId/model`。事件中的原生线程回执记录 Codex 返回的模型和供应商。下一轮使用同一个 `taskId` 调用 `workbench_send_message`。运行时已回收或工作台重启后，适配器按原生线程 ID 调用 `thread/resume`。主任务一轮结束后显示 `idle`，最终输出在 `result` 事件中。

## 安全说明

- 控制通道仅绑定 `127.0.0.1`，令牌随机生成，文件权限 0600。
- MCP 入口进程不接触任何凭据；凭据仍只由工作台主进程定向读取并注入 Agent 子进程环境。
