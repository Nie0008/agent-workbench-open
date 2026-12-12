# Agent Workbench

Agent Workbench 是本机多 Agent 工作台：用桌面界面、命令或标准 MCP 派发任务，管理 Claude Code、Grok、DSH、ZCode、Codex 执行器，并保存任务历史与项目背景。主控可以是 Codex、Claude Code CLI、DSH 或其他支持 MCP／命令执行的客户端；主控和任务执行器分别选择。

当前维护的公开仓库是 [Nie0008/agent-workbench-open](https://github.com/Nie0008/agent-workbench-open)，使用 [MIT 许可证](LICENSE)。原 `agent-workbench` 仓库已停止作为发布目标。

## 安装与初始化

当前源码版本为 **0.5.0 候选版**。支持 macOS Apple Silicon、macOS Intel 和 Windows x64 的便携打包；安装包未签名、未公证。当前尚未发布 GitHub Release，以下在线安装命令在对应 Release 发布后才可使用。Linux 和 Windows ARM64 暂未提供安装包。

macOS：

```sh
curl -fsSL https://github.com/Nie0008/agent-workbench-open/releases/download/v0.5.0/install.sh -o /tmp/workbench-install.sh && sh /tmp/workbench-install.sh --version 0.5.0
```

Windows PowerShell：

```powershell
Invoke-WebRequest https://github.com/Nie0008/agent-workbench-open/releases/download/v0.5.0/install.ps1 -OutFile "$env:TEMP\workbench-install.ps1"; & "$env:TEMP\workbench-install.ps1" -Version 0.5.0
```

现在可从源码构建候选包，或使用自行核验的候选 ZIP 离线安装；ZIP 和同名 `.sha256` 文件须放在一起：

```sh
sh install.sh --archive /absolute/path/agent-workbench-0.5.0-darwin-arm64.zip
```

```powershell
.\install.ps1 -Archive C:\Downloads\agent-workbench-0.5.0-win32-x64.zip
```

安装器先校验 SHA-256，安装过程中保留旧应用和旧命令用于回滚；新命令自检通过后自动清理本次替换的旧版副本，失败则恢复旧版。项目、任务历史、模型配置和数据目录保留。目标应用正在运行时拒绝替换。它不安装 DSH 或其他 Agent。安装后扫描本机 Agent 和模型配置，询问是否导入；非交互安装仅显示发现项，不导入。macOS 首次打开未签名应用时，可按系统提示右键「打开」。

macOS 本机源码更新：先退出桌面客户端。若已安装独立调度版，等任务结束后运行 `workbench stop`，再双击仓库根目录的 [安装或更新.command](安装或更新.command)，也可运行 `npm run install:local`。入口会构建、校验并覆盖 `~/Applications/Agent Workbench.app`，自检成功后清理旧版；任务历史和模型配置继续使用默认数据目录 `~/Library/Application Support/Agent Workbench`。正式版仍在运行时会停止更新，不自动中断任务，也不会另开预览实例。预览数据会保留，不自动合并到正式版；使用自定义数据目录的实例请沿用对应的安装与启动方式。

```sh
workbench scan --json
workbench setup
workbench connect dsh
workbench connect claude-code
workbench connect codex
workbench status
```

`setup` 仅导入用户确认的模型元数据与来源引用，不改变现有默认项。`connect` 只为指定主控登记 MCP，并保留原配置备份。macOS 的命令位于 `~/.local/bin`，终端未找到时运行 `export PATH="$HOME/.local/bin:$PATH"`；Windows 安装器添加当前用户 PATH，重新打开终端后生效。

只需一个来源时，使用 `workbench setup --source '<providerId>' --yes`。Codex 的组合选择、权限审批和原生恢复见 [MCP 接入说明](docs/MCP接入说明.md#选择-codex-并恢复原任务)。

在「模型配置」中编辑 Codex 模型，可以选择「默认思考强度」。在「新建任务」中选好 Codex 和模型，再用「本次任务思考强度」覆盖这一次的档位。两个下拉框都按该模型实际支持的档位显示。模型默认选择「跟随本机 Codex 设置」时，沿用本机配置；已有任务续接时保留原档位。

## 用命令派发任务

已有模型配置可以继续使用。首次安装时，可用 `workbench setup` 导入本机已有来源，也可以在桌面的「模型配置」中添加模型。原有 `agent-workbench` 命令继续保留，安装包自带两种命令入口和运行时：

```sh
agent-workbench agents
agent-workbench run --project /absolute/project/path --prompt '分析这个项目并给出建议'
agent-workbench run --project /absolute/project/path --prompt-file /absolute/task.txt --write
agent-workbench result TASK_ID
```

`agents` 列出真正可用的 Agent／模型组合；`run` 使用已保存的默认组合，未保存时选择 Claude Code。默认只读，`--write` 才允许在项目内修改文件。可用 `--agent ID --provider ID --model ID` 指定组合，用 `--detach` 返回任务 ID；结果不明的重试保留并复用打印的 `requestId`。任务需要授权或遇到冲突时，在工作台中处理，再用 `result` 读取结果。

支持 MCP 的主控注册 `workbench mcp`；有命令执行能力的主控也可调用 `workbench call TOOL --args-file 参数.json`，参数与 MCP 工具一致。首次派发会自动启动独立的本机调度服务。可以直接在主控中派发、处理授权和读取结果，整个过程都可以关闭 Workbench 客户端。通用 [主控 Skill](skills/agent-workbench/SKILL.md) 和兼容 [派发 Skill](skills/agent-workbench-dispatch/SKILL.md) 随包提供。

## 模型与凭据

有两种配置方式：

- 在「模型配置」填写 HTTPS Anthropic Messages 兼容端点、模型 ID 和 API key。Workbench 使用系统安全存储加密凭据，数据库仅保存密文，界面不回显；安全存储不可用时拒绝保存。一般 API key 使用 `ANTHROPIC_API_KEY`，代理令牌使用 `ANTHROPIC_AUTH_TOKEN`。
- 使用本机已配置的 CC Switch、Claude Code 或 Grok 来源。扫描和 `setup` 只导入模型及来源引用，密钥留在原配置中，实际调用时读取。CC Switch 来源还可通过「复制到 Workbench」转为加密的本机副本，之后独立使用。

显式复制来源时保留原功能：复制其模型与 key；原来源若是默认来源，新任务默认组合改用 Workbench 本地副本。已有任务仍绑定原来源，可恢复的原生会话不会静默换源。停用外部来源前，应检查相关旧任务。Grok 登录仍由 Grok 管理；直接填写的自定义端点限 Anthropic Messages 兼容接口，Grok 自定义模型仍需项目支持的智谱适配路径。

新建任务时可保存每个 Agent 的默认模型。单次选择不改变默认；导入新来源也不覆盖已保存的默认配置。任务绑定创建时的模型与端点，配置改变后需明确重新绑定，已有原生会话切换模型应新建任务。凭据、本机数据库与客户端配置不随仓库或安装包分发。

## 授权与后台运行

Claude Code 执行器可读取本机全局 Skill；工作台只挂载 Skill 和原生会话目录，不加载全局 hooks、模型设置或 MCP。Skill 的文件操作与命令仍需通过任务授权。

创建任务时设置项目写入、额外只读目录、Bash 与网络权限。超出已授范围的请求进入待授权，旧任务不会因版本升级扩大权限。主控用 `workbench_wait_task_events` 等待结果或授权事件，读取完整请求后按用户已有授权响应；没有覆盖的操作由用户决定。每项请求有效期为 15 分钟；任一请求过期即停止所属任务并作废全部待授权。旧批准不能恢复任务，需要向原任务发送新消息。授权响应须携带匹配的任务 ID；来源记录用于追踪调用，不能证明是真人操作。

Claude Code 任务启用只读 Bash 时，项目内的简单 `ls` 目录查看会改写为固定系统程序并自动处理；复杂 shell、越界路径和其他执行器仍按具体授权处理。后台启动工作台不会因此打开已隐藏的窗口。

Claude Code 可通过 `isolatedChecks` 运行已明确授权的检查：指定本机 Docker 镜像完整 `sha256:` ID 和精确命令，工作台复制项目普通文件到临时目录，容器只读挂载该副本、使用有容量上限的临时内存盘、不联网、不传宿主环境变量。凭据名文件、隐藏文件、符号链接、`.git`、`node_modules` 和 `dist` 不进入副本；工具不拉取镜像。Windows 暂不支持此功能，调用时会返回检查未运行的错误；Windows 便携安装与其他命令仍可使用。其他 Agent 的构建／测试 Bash 仍逐条请求确认。详见 [MCP 工具说明](docs/MCP接入说明.md)。

点击「收起到菜单栏」、关闭或最小化窗口，会先保存未发送内容与查看位置，再关闭窗口并释放界面进程；请求进行中等待其完成，保存失败则保留窗口。后台任务、MCP、托盘及授权通知继续运行；重新打开后恢复输入并读取历史。后台与执行器仍占用内存。

选择菜单栏／托盘的「退出 Agent Workbench」或使用系统退出快捷键，只会退出桌面客户端。运行中的任务继续执行。重新打开看板可以查看同一任务和最新进度。桌面退出期间，主控仍可通过 MCP 查看和回应待授权请求。

用 `workbench status` 查询调度服务，`workbench start` 可提前启动。需要升级或停止后台时，先等任务完成，再运行 `workbench stop`。关机、用户注销或停止调度服务后，下一次使用时应检查任务状态。主控会话结束后需重新连接才能查看结果。

工作台默认连续 15 分钟没有输出或工具进展时停止任务；有效进展重置计时，等待用户授权时暂停。Grok 推理进度只用于更新计时，不保存推理正文。任务结束后仍需核对实际产物、文件差异与验收条件，Agent 报告不等于验收通过。

## 项目进展看板

打开「任务看板」后，默认进入「项目进展」。首页汇总已登记的 Workbench 项目和本机 Codex 发现的工作目录；点击项目可查看关联任务、项目资料与 Git 状态。「任务视图」保留原有按项目和状态分组的工作台任务。项目名称相同不会自动合并；目录不一致时，可在项目详情中将 Codex 目录关联到 Workbench 项目。

Workbench 任务来自当前工作台的数据；首页包括项目的全部已登记任务。原任务视图显示最近更新的 200 项和较早仍处于运行、等待授权或恢复状态的任务。Codex 通过本机 CLI 的 app-server 分页读取可访问的未归档及已归档历史，并标识已归档对话；独立服务不能证明其他服务中的实时运行状态，因此显示「实时状态不可用」及最后活动时间，不会将历史记录当作已完成。读取失败保留当前进程中上次的结果并提示；Codex 未安装或版本不兼容时，Workbench 项目仍可查看。

项目详情读取项目根目录的 `README.md`、`设计文档/开发实施计划.md`（如果存在）、最近关联的 Codex 主对话结果和 Workbench 任务摘要。任务候选按最近事件或更新排序；无法确定活动时间时显示未知。Git 默认只查本地；点击「刷新并核对远端」，或为项目启用包含 Git 来源的自动摘要后，会只读查询 `origin` 同名分支，失败保留上次结果及时间。部署状态不会由推送状态推断。

项目可选择研发、运营、内容或通用类型，使用内置阶段或编辑项目的阶段列表；可选择自动判断、手动固定和并行阶段。研发项目可创建多个版本、切换查看和设定关注版本；没有确定版本时保留项目级进展，版本之间的阶段和摘要独立。归档版本保留数据并可恢复，关闭摘要不会删除版本或阶段设置。旧项目级摘要保留，标为未结构化。

每个项目或版本可单独选择现有的 Anthropic Messages 兼容模型，先预览并勾选要发送的来源，再启用自动摘要。版本摘要必须明确选择属于该版本的资料；其余资料仍留在项目级。预览中列出项目类型、版本和阶段设置，这些自定义内容也只在勾选后发送。文档从前 8000 字中提取有限片段；Codex 对话和 Workbench 任务逐条选择，无法读取的来源会提示。摘要聚焦阶段、进展、下一步和待确认事项；AI 判断需结合依据核对，不能把代码推送当作部署或验收。

项目资料会发送至所选模型服务商。启用期间，已选的同一来源变化时会发送更新；版本、阶段设置或来源摘录规则变化后需要重新预览，来源缺失或模型失败时保留上次摘要并提示。来源片段和设置的发送范围发生变化时，应在预览中重新确认。简单的敏感字段隐藏不能保证识别所有私密内容，请核对并取消不应发送的来源；自动更新仅在工作台进程运行时进行，不保证退出期间持续更新。Workbench 任务来自当前连接的数据；Codex 历史对话不代表实时执行状态。

## 项目背景与经验

项目背景与采用后的经验可提供给后续任务；草稿须核对后采用。可在「项目背景与经验」中维护条目、来源和证据，或通过 MCP 工具创建交接草稿。草稿、停用、过期或被替代的条目不会自动提供给新任务。

公开版不包含固定模型的夜间自动整理，不会定时向模型发送任务历史。已有背景、经验及草稿保留在本机数据库中。

## 开发与打包

源码构建使用 Node.js 24。安装包自带 Electron／Node 运行时；DSH、Grok、ZCode 执行器使用本机已安装 CLI，DSH／Grok 还需要 Python 3。

```sh
npm ci
npm test
npm start
npm run build
npm run package:portable
npm run install:local  # macOS：覆盖更新正式版，先退出客户端并停止空闲服务
```

`npm run package` 兼容原打包入口，但现在只生成候选文件，不替换正式应用。每个平台必须在对应的原生环境打包；CI 提供三平台构建和包运行检查，发布须使用与版本一致、已进入主线的标签。源码安装可用 `npm link` 获得 `agent-workbench`，或使用 `npm run cli -- agents`；新命令可用 `npm run workbench -- --help`。

日常使用固定位置的正式版，后续交付默认覆盖更新。隔离预览仅用于必要的验收任务，结束后退出并核查残留，不把临时副本留作另一个日常安装。执行约定见 [AGENTS.md](AGENTS.md)。

## 文档与仓库范围

- [主控客户端接入](docs/CONTROLLERS.md)
- [外部 MCP 工具说明](docs/MCP接入说明.md)
- [任务调度与后台运行](docs/SCHEDULER-V1.md)
- [DSH 执行器接入](docs/DSH-ACP.md)

仓库保存源码、测试、构建脚本、许可证和产品使用文档。实施计划、内部设计草稿、详细验证记录及审计报告留在本机；依赖、安装包、本机数据库、会话与凭据不加入 Git。项目业务资料留在各自项目中。
