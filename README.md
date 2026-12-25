# Multi-Agent Studio · 多模型主从指挥台

一个**零外部依赖**的 Node.js (`>= 20`) + Web UI 多模型协作编排工具。让一个**主 AI（总指挥）**负责需求拆解、派单调度与审核验收，并将具体执行任务并行交给多个**子 AI（执行者）**完成，同时在可视化界面中直观追踪每一轮对话、推理过程、执行动作与 Token 分担比例。

---

## 核心亮点

- **主从多轮协作引擎**：主模型根据子角色擅长领域自动拆分任务、并行派单、回收汇报、按需追问或打回复核，最后汇总输出 Markdown 结果。
- **主 / 子模型实时热切换**：左侧边栏可直接切换任意角色的供应商与模型，支持一键 **「设为主模型」** 互换主从角色，也可随时增删、停用子角色或自定义系统提示词。
- **可视化拓扑与详情显微镜**：
  - 顶部实时拓扑条高亮活跃节点（`你 ➔ 主 AI ➔ 子 AI 编队`）
  - SSE 流式时间线实时呈现每轮思考、派单与子任务卡片
  - 右侧四页签详情抽屉（**指令 / 推理与对话 / 执行动作 / 用量**）
- **Token 分担统计**：顶栏实时对比主模型与子模型的 Token 消耗及分担占比，方便用轻量级子模型降低主模型成本。
- **双模式与人工审批**：默认纯协作模式（不接触本地文件）；开启工作区模式后支持指定根目录沙盒工具（`list_dir` / `read_file` / `write_file` / `edit_file` / `run_command`），写文件与命令执行默认需人工审批。
- **零 npm 依赖**：仅使用 Node.js 内置模块与原生 `fetch` / `node:test`，开箱即用。

---

## 协作流程

```mermaid
flowchart LR
    User["你（下达目标）"] --> Main["主模型（总指挥）"]
    Main -->|"拆解并并行派单"| Sub1["子模型 A（如代码实现）"]
    Main -->|"拆解并并行派单"| Sub2["子模型 B（如方案分析）"]
    Main -->|"拆解并并行派单"| Sub3["子模型 C（如质检审查）"]
    Sub1 -->|"汇报与动作日志"| Main
    Sub2 -->|"汇报与动作日志"| Main
    Sub3 -->|"汇报与动作日志"| Main
    Main -->|"核验 / 汇总"| Final["最终 Markdown 答复"]
```

---

## 支持的模型接入方式

| 供应商类型 | 说明 | 典型场景 |
| --- | --- | --- |
| **OpenAI 兼容接口** | 支持自定义 Base URL、API Key 与模型列表 | 中转站、聚合平台、本地 Ollama 等 |
| **Google Gemini API** | 原生 `streamGenerateContent` SSE 流式接入 | Gemini 系列模型 |
| **DeepSeek 官方 API** | 支持对话与推理链（`reasoning_content`）展示 | 官方直连 `deepseek-chat` / `deepseek-reasoner` |
| **本地 CLI 适配器** | 复用本机已登录的兼容 CLI 通道 | 免额外填写 API Key 的本地调用 |
| **演示模拟模式（Mock）** | 内置模拟主从多轮协作与 Token 统计 | 无 Key 状态下体验完整交互流程 |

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
├── server.js                  # 零依赖 HTTP 服务、REST API 与 SSE 事件推送
├── start.bat                  # Windows 一键启动脚本
├── public/
│   ├── index.html             # 三栏指挥台页面结构与设置弹窗
│   ├── styles.css             # 深色指挥台样式
│   └── app.js                 # 状态管理、热切换、拓扑与详情抽屉逻辑
├── src/
│   ├── configStore.js         # 配置管理、API Key 脱敏与会话持久化
│   ├── orchestrator.js        # 多轮主从派单引擎与 JSON 协议容错解析
│   ├── workspaceTools.js      # 路径沙盒工具与人工审批管理器
│   └── providers/             # 统一多供应商适配器（OpenAI 兼容 / Gemini / CLI / Mock）
└── tests/
    └── core.test.js           # 核心逻辑与 HTTP API 自动化测试
```

---

## 安全说明

- 所有 API Key、模型配置与历史会话仅保存在本地 `data/` 目录中（已在 `.gitignore` 中忽略，不会被提交到 Git 仓库）。
- 配置读取接口会对 API Key 自动脱敏，更新其他配置时不会覆盖或泄露已有密钥。
- 工作区工具内置路径越界检查（`resolveSafePath`），写文件、编辑文件与命令执行默认需在界面中人工点击批准。
