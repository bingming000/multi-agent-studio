# Multi-Agent Studio · 多模型主从指挥台

零外部依赖的 Node.js (>= 20) + Web UI 多模型协作编排工具，支持让主 AI（总指挥）拆解任务并派发给多个子 AI（执行者）并行执行、审核并汇总结果，实时直观展示对话流、推理过程、工具执行动作与 Token 分担情况。

## 核心特性

- **多供应商统一接入**
  - **WorkBuddy / CodeBuddy CLI（本地已登录）**：免额外 API Key 直接调用 `deepseek-v4-pro`、`deepseek-v4.1-flash`、`kimi-k3.2-flash`、`qwen4-max`、`glm-5.4` 等模型
  - **Google Gemini API**：支持 `gemini-2.5-pro`、`gemini-2.5-flash` 等
  - **DeepSeek 官方 API**：支持 `deepseek-chat`、`deepseek-reasoner`（含推理链展示）
  - **自定义 OpenAI 兼容中转站 / Ollama**
  - **演示模拟模式（Mock）**：无需 Key 即可体验完整多轮指挥流程
- **主/子模型实时热切换**：左侧栏下拉框直接切换主 AI 与任意子 AI 的供应商和模型，支持一键互换主/子模型、增删子角色与编辑系统提示词。
- **实时可视化与过程追踪**：
  - 顶部主从指挥拓扑条，实时高亮活跃节点
  - SSE 流式时间线 + 右侧四页签详情显微镜（指令 / 推理与对话 / 执行动作 / 用量统计）
  - 实时对比主模型 vs 子模型 Token 消耗及分担比例
- **双模式与安全审批**：默认纯协作模式；开启工作区模式后支持指定根目录沙盒操作（`list_dir` / `read_file` / `write_file` / `edit_file` / `run_command`），写文件与命令执行默认需人工审批。

## 快速开始

### 环境要求
- Node.js >= 20.0.0（零 npm 依赖，无需 `npm install`）

### 启动方式

```bash
node server.js
```

Windows 用户也可直接双击 `start.bat`。

启动后访问：`http://127.0.0.1:3890`

### 运行测试

```bash
node --test tests/core.test.js
```

## 安全说明

所有 API Key、模型配置和历史会话均仅保存在本地 `data/` 目录中（已加入 `.gitignore`，不会被提交到 Git 仓库），前端接口返回时会自动脱敏 API Key。
