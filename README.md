# Multi-Agent Studio · 多模型主从指挥台

一个**零外部依赖**的 Node.js (`>= 20`) + Web UI 多模型协作编排工具。让一个**主 AI（总指挥）**负责需求拆解、派单调度与审核验收，并将具体执行任务并行交给多个**子 AI（执行者）**完成，同时在可视化界面中直观追踪每一轮对话、推理过程、执行动作与 Token 分担比例。

---

## 核心亮点

- **主从多轮协作引擎**：主模型根据子角色擅长领域自动拆分任务、并行派单、回收汇报、按需追问或打回复核，最后汇总输出 Markdown 结果。
- **双调度模式**：
  - **👑 主 AI 自动指挥**：在网页里向主 AI 下达目标，自动拆解派发并汇总。
  - **⚡ 直接调度子 AI**：无需经过主 AI，直接多选任意子 AI 并行执行（卡片支持一键「📋 复制汇报」贴回主 AI 对话）。
- **主 / 子模型实时热切换**：左侧边栏可直接切换任意角色的供应商与模型，支持一键 **「设为主模型」** 互换主从角色、快捷 **「⚡ 派单」**，也可随时增删、停用子角色或自定义系统提示词。
- **最新主流模型预设 + 一键拉取最新模型列表**：
  - 内置 2026 主流模型预设（Gemini 4 / 3.8、OpenAI GPT-6、Anthropic Claude 5 原生 API、DeepSeek V4、OpenRouter / Ollama 等）。
  - 设置弹窗每个供应商支持 **「🔄 拉取最新模型」** 实时同步账号可用模型，并提供 **「✨ 补齐默认预设」** 无损合并新预设（不覆盖已有 Key 和自定义模型）。
- **可视化拓扑与详情显微镜**：
  - 顶部实时拓扑条高亮活跃节点（`你 ➔ 主 AI ➔ 子 AI 编队`）
  - SSE 流式时间线实时呈现每轮思考、派单与子任务卡片（刷新网页不会中断后端任务）
  - 右侧四页签详情抽屉（**指令 / 推理与对话 / 执行动作 / 用量**）
- **Token 分担统计**：顶栏实时对比主模型与子模型的 Token 消耗及分担占比，方便用轻量级子模型降低主模型成本。
- **工作区执行与审批控制**：
  - 默认纯协作模式（禁止调用本地工具，防止误操作或空转报错）。
  - 开启 **工作区模式** 后可指定根目录（`list_dir` / `read_file` / `write_file` / `edit_file` / `run_command`），子 AI 工具调用步数上限达 **100 步**；默认勾选 **「写/命令需审批」**，取消勾选后可在沙盒目录内免确认全自动执行。
  - 支持本地 CLI 子模型在只读/完整工作区模式下直接启用原生文件与命令工具，并将每一次 `Read` / `Glob` / `Grep` / `Edit` / `Write` / `Bash` / `PowerShell` 动作实时流式回传到右侧 **「执行动作」** 页签。
- **零 npm 依赖**：仅使用 Node.js 内置模块与原生 `fetch` / `node:test`，开箱即用。

---

## 协作流程

```mermaid
flowchart LR
    User["你（下达目标）"] --> Main["主模型（网页内主 AI 或 Antigravity MCP）"]
    Main -->|"拆解并并行派单"| Sub1["子模型 A（如代码实现）"]
    Main -->|"拆解并并行派单"| Sub2["子模型 B（如方案分析）"]
    Main -->|"拆解并并行派单"| Sub3["子模型 C（如质检审查）"]
    Sub1 -->|"汇报与执行动作"| Main
    Sub2 -->|"汇报与执行动作"| Main
    Sub3 -->|"汇报与执行动作"| Main
    Main -->|"核验 / 汇总"| Final["最终 Markdown 答复"]
```

---

## 支持的模型接入方式

| 供应商 | 协议类型 | 默认预设示例 |
| --- | --- | --- |
| **Google Gemini API** | 原生 `streamGenerateContent` SSE | `gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen`, `gemini-helium`, `gemini-3.8-flash` |
| **OpenAI 官方 API** | OpenAI 兼容 | `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-luna` |
| **Anthropic Claude API** | 原生 `/v1/messages` SSE（含思考链） | `claude-opus-5-6`, `claude-sonnet-5-6`, `claude-fable-5-2`, `claude-haiku-5-5` |
| **DeepSeek 官方 API** | OpenAI 兼容（含推理链） | `deepseek-v4-pro`, `deepseek-flash`, `deepseek-v4.1-flash` |
| **自定义中转站 / OpenRouter / Ollama** | OpenAI 兼容（支持 Ollama `/api/tags` 回退） | `google/gemini-4-neon`, `openai/gpt-6.3-astra`, `anthropic/claude-opus-5-6`, `deepseek/deepseek-flash` 等 |
| **本地 CLI 适配器** | 复用本机已登录的兼容 CLI 通道 | 支持 `--help` 动态拉取可用模型与原生工具动作流 |
| **演示模拟模式（Mock）** | 内置模拟 | 无需 Key 体验完整多轮指挥与 Token 统计 |

---

## 使用 Gemini 的两种方式

### 方式一：Google Gemini API（在网页内直接与 Gemini 对话）

适合想直接在浏览器 `http://127.0.0.1:3890` 里用 Gemini 当总指挥或子 AI 的场景（**100% 合规**，按官方 API Token 计费）：

1. 前往 **Google AI Studio** 或 **Google Cloud** 获取官方 `GEMINI_API_KEY`。
2. 启动服务后打开 `http://127.0.0.1:3890`，点击右上角 **「⚙ API 与模型设置」**。
3. 在 **Google Gemini API** 卡片中填入 API Key 并保存（Key 仅存于本机 `data/config.json`）。
4. 点击该卡片右上角 **「🔄 拉取最新模型」**，会自动同步当前 Key 可用的全部最新 Gemini 4 / 3.8 / 2.5 模型到下拉框。
5. 在左侧边栏把 **主模型** 或任意 **子模型** 切换为 `Google Gemini API`，即可直接在网页输入框里对话并调度其他子模型。

### 方式二：配合 Antigravity 通过标准 MCP 联动（合规用法，免额外 Gemini Key）

> **合规边界说明：** 本项目**不读取**任何客户端登录凭证或 OAuth Token，也**不代理**任何订阅制模型额度。主 AI 始终运行在官方 Antigravity 客户端内，仅通过标准 MCP 协议主动派发子任务给本地 Multi-Agent Studio 中你独立配置的子 AI，并把执行过程实时同步到浏览器看板。

1. **保持 Multi-Agent Studio 本地服务运行**（默认 `http://127.0.0.1:3890`）。
2. **添加 MCP 配置**：将以下内容合并到 `~/.gemini/config/mcp_config.json`（也可点击看板右上角 **「🔗 联动看板 (MCP)」** 一键复制本机完整路径）：

   ```json
   {
     "mcpServers": {
       "multi-agent-studio": {
         "command": "node",
         "args": [
           "/path/to/multi-agent-studio/mcp-server.js"
         ],
         "env": {
           "STUDIO_URL": "http://127.0.0.1:3890"
         }
       }
     }
   }
   ```

3. **加载 MCP 服务**：在 Antigravity 桌面端左侧点击 **「插件」→「已安装」→「MCP 服务器」** 刷新（或重启客户端），看到 `multi-agent-studio` 已连接并包含以下 4 个工具即可：
   - `studio_list_subagents`：查询看板当前配置的子 AI 列表
   - `studio_start_task`：在看板记录任务目标
   - `studio_dispatch_subagents`：并行派单给子 AI，支持传 `workspaceDir`（指定项目根目录）与 `readOnly`（只读免审批直跑）
   - `studio_record_summary`：将主 AI 的最终汇总写入看板并标记完成
4. **日常使用**：
   - 在 Antigravity 对话框里正常提需求，例如：「请通过 `multi-agent-studio` 把任务拆解派发给子 AI 并行处理，你负责审核汇总」。
   - 打开 `http://127.0.0.1:3890` 即可实时观看派单、指令、子 AI 思考与工具动作（刷新网页不会中断正在执行的任务）。
   - 如果需要子 AI **免确认全自动读写文件**，打开顶栏 **「工作区模式」**、填入项目根目录，并取消勾选 **「写/命令需审批」**。
   - 提醒：未触发派单的普通 Antigravity 闲聊不会自动同步到看板。

---

## 快速开始

### 环境要求

- Node.js `>= 20.0.0`（无需执行 `npm install`）

### 启动服务

```bash
node server.js
```

Windows 用户也可直接双击 `start.bat`。

启动后在浏览器访问：`http://127.0.0.1:3890`

### 运行测试

```bash
node --test tests/core.test.js
```

---

## 项目结构

```text
multi-agent-studio/
├── server.js                  # 零依赖 HTTP 服务、REST API、Bridge 接口与 SSE 推送
├── mcp-server.js              # 标准 MCP Server（stdio JSON-RPC 2.0，零依赖）
├── start.bat                  # Windows 一键启动脚本
├── public/
│   ├── index.html             # 三栏指挥台页面结构、设置弹窗与 MCP 联动弹窗
│   ├── styles.css             # 深色指挥台样式
│   └── app.js                 # 状态管理、热切换、直接调度、拓扑与详情抽屉逻辑
├── src/
│   ├── configStore.js         # 配置管理、主流预设无损迁移、API Key 脱敏与会话持久化
│   ├── orchestrator.js        # 多轮主从派单引擎、外部指挥桥接与 100 步工具循环
│   ├── workspaceTools.js      # 路径沙盒工具与人工审批管理器
│   └── providers/             # 多供应商适配器（OpenAI 兼容 / Gemini / Anthropic / CLI / Mock）
└── tests/
    └── core.test.js           # 核心逻辑、API、预设迁移与 MCP 协议自动化测试
```

---

## 安全说明

- 所有 API Key、模型配置与历史会话仅保存在本地 `data/` 目录中（已在 `.gitignore` 中忽略，不会被提交到 Git 仓库）。
- 配置读取接口会对 API Key 自动脱敏，更新其他配置时不会覆盖或泄露已有密钥。
- 工作区工具内置路径越界检查（`resolveSafePath`），写文件、编辑文件与命令执行默认需人工审批（可按需关闭）。
- `mcp-server.js` 仅作为标准本地 MCP 工具桥接进程运行，不读取或转发任何客户端登录凭证。
