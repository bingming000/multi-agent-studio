#!/usr/bin/env node
'use strict';

/**
 * Multi-Agent Studio - Standard MCP Server (stdio, JSON-RPC 2.0, zero dependencies)
 *
 * Bridges an official MCP client (e.g. Antigravity) to the local Multi-Agent Studio
 * HTTP dashboard so the main AI can dispatch sub-tasks to user-configured sub-AIs
 * and display live progress/actions/tokens in the browser UI.
 *
 * This server never reads or proxies any client credentials or subscription tokens.
 */

const STUDIO_URL = (process.env.STUDIO_URL || 'http://127.0.0.1:3890').replace(/\/+$/, '');

const TOOLS = [
  {
    name: 'studio_list_subagents',
    description: '列出 Multi-Agent Studio 中当前配置的所有子 AI（id、名称、角色、供应商、模型、启用状态、擅长领域）。在派单前先调用以获取可用的 agentId。',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'studio_start_task',
    description: '在 Multi-Agent Studio 看板上创建一个新的指挥记录（会话/运行），展示用户下达的目标。返回 sessionId 与 runId 供后续派单和汇总复用。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '可选，复用已有会话 ID；留空则自动新建会话' },
        title: { type: 'string', description: '会话标题（简短概括任务）' },
        userPrompt: { type: 'string', description: '用户下达的原始任务目标' },
        commanderName: { type: 'string', description: '可选，主指挥名称，默认 "Antigravity 主指挥"' },
        commanderModel: { type: 'string', description: '可选，主指挥标识，默认 "external-commander"' }
      },
      required: ['userPrompt']
    }
  },
  {
    name: 'studio_dispatch_subagents',
    description: '并行向 Multi-Agent Studio 中的一个或多个子 AI 派发任务，在 Web 看板上实时展示指令、执行动作与 Token 消耗，并等待返回所有子 AI 的结果。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '可选，会话 ID（推荐传 studio_start_task 返回的值）' },
        runId: { type: 'string', description: '可选，运行 ID（推荐传 studio_start_task 返回的值）' },
        userPrompt: { type: 'string', description: '若未先调用 studio_start_task，可在此传入用户目标' },
        thought: { type: 'string', description: '主指挥的拆解思路与派单理由（将显示在看板上）' },
        commanderName: { type: 'string', description: '可选，主指挥名称' },
        workspaceDir: { type: 'string', description: '可选，目标项目根目录（如 g:\\jiaoyijihua\\replay-edge）；传入后自动为本次任务开启该目录工作区工具权限' },
        readOnly: { type: 'boolean', description: '可选，是否只读模式（仅允许读文件/搜索，免弹窗审批直跑）' },
        tasks: {
          type: 'array',
          description: '要并行派发的子任务列表',
          items: {
            type: 'object',
            properties: {
              agentId: { type: 'string', description: '子 AI ID（如 sub-coder、sub-analyst、sub-reviewer）' },
              title: { type: 'string', description: '子任务简短标题' },
              instruction: { type: 'string', description: '给该子 AI 的完整执行指令' },
              allowWorkspace: { type: 'boolean', description: '是否允许调用工作区工具' },
              workspaceDir: { type: 'string', description: '可选，覆盖本子任务的项目根目录' },
              readOnly: { type: 'boolean', description: '可选，覆盖本子任务是否为只读模式' }
            },
            required: ['agentId', 'instruction']
          }
        }
      },
      required: ['tasks']
    }
  },
  {
    name: 'studio_record_summary',
    description: '在 Multi-Agent Studio 看板上记录主指挥 AI 的最终审核汇总，并将本次任务标记为已完成。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: '会话 ID' },
        runId: { type: 'string', description: '运行 ID' },
        thought: { type: 'string', description: '审核与总结思路' },
        summary: { type: 'string', description: '最终 Markdown 汇总内容' }
      },
      required: ['sessionId', 'runId', 'summary']
    }
  }
];

async function httpJson(path, options = {}) {
  const res = await fetch(`${STUDIO_URL}${path}`, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status} 调用 ${path} 失败`);
  }
  return data;
}

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'studio_list_subagents': {
      const info = await httpJson('/api/bridge/info');
      const list = (info.subAgents || []).map((s) => ({
        id: s.id,
        name: s.name,
        role: s.role,
        providerId: s.providerId,
        model: s.model,
        enabled: s.enabled,
        description: s.description
      }));
      return {
        studioUrl: info.studioUrl || STUDIO_URL,
        subAgents: list
      };
    }

    case 'studio_start_task': {
      return httpJson('/api/bridge/start', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: args.sessionId,
          title: args.title,
          userPrompt: args.userPrompt,
          commanderName: args.commanderName || 'Antigravity 主指挥',
          commanderModel: args.commanderModel || 'external-commander'
        })
      });
    }

    case 'studio_dispatch_subagents': {
      return httpJson('/api/bridge/dispatch', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: args.sessionId,
          runId: args.runId,
          userPrompt: args.userPrompt,
          thought: args.thought || '',
          commanderName: args.commanderName || 'Antigravity 主指挥',
          workspaceDir: args.workspaceDir || '',
          readOnly: Boolean(args.readOnly),
          tasks: Array.isArray(args.tasks) ? args.tasks : [],
          wait: true,
          autoComplete: false
        })
      });
    }

    case 'studio_record_summary': {
      return httpJson('/api/bridge/complete', {
        method: 'POST',
        body: JSON.stringify({
          sessionId: args.sessionId,
          runId: args.runId,
          thought: args.thought || '',
          summary: args.summary || ''
        })
      });
    }

    default:
      throw new Error(`未知工具: ${name}`);
  }
}

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleRequest(req) {
  const hasId = Object.prototype.hasOwnProperty.call(req, 'id') && req.id !== null && req.id !== undefined;
  const { id, method, params } = req;

  // Notifications have no id and expect no response
  if (!hasId) return;

  try {
    switch (method) {
      case 'initialize':
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: (params && params.protocolVersion) || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: {
              name: 'multi-agent-studio',
              version: '1.0.0'
            }
          }
        });
        break;

      case 'ping':
        send({ jsonrpc: '2.0', id, result: {} });
        break;

      case 'tools/list':
        send({
          jsonrpc: '2.0',
          id,
          result: { tools: TOOLS }
        });
        break;

      case 'tools/call': {
        const toolName = params && params.name;
        const toolArgs = (params && params.arguments) || {};
        try {
          const result = await handleToolCall(toolName, toolArgs);
          send({
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(result, null, 2)
                }
              ],
              isError: false
            }
          });
        } catch (err) {
          send({
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: `Error: ${err.message || String(err)}`
                }
              ],
              isError: true
            }
          });
        }
        break;
      }

      default:
        send({
          jsonrpc: '2.0',
          id,
          error: {
            code: -32601,
            message: `Method not found: ${method}`
          }
        });
    }
  } catch (err) {
    send({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: err.message || String(err)
      }
    });
  }
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  const lines = buffer.split(/\r?\n/);
  buffer = lines.pop() || '';
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      process.stderr.write(`[mcp-server] invalid JSON line: ${err.message}\n`);
      continue;
    }
    handleRequest(parsed).catch((err) => {
      process.stderr.write(`[mcp-server] error handling request: ${err.message}\n`);
    });
  }
});

process.stdin.on('end', () => {
  process.exit(0);
});
