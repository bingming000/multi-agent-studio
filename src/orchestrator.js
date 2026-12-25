'use strict';

const crypto = require('node:crypto');
const EventEmitter = require('node:events');
const { callModel } = require('./providers');
const { emptyUsage } = require('./configStore');
const { MUTATING_TOOLS, executeWorkspaceTool, ApprovalManager } = require('./workspaceTools');

const MAX_SUB_TOOL_STEPS = 100;

function addUsage(target, delta, latencyMs = 0) {
  target.inputTokens += Number(delta?.inputTokens || 0);
  target.outputTokens += Number(delta?.outputTokens || 0);
  target.cacheReadTokens += Number(delta?.cacheReadTokens || 0);
  target.calls += 1;
  target.latencyMs += Number(latencyMs || 0);
}

function tryParseJson(str) {
  try {
    return JSON.parse(str);
  } catch {
    return null;
  }
}

function findBalancedJsonObjects(text) {
  const results = [];
  const s = String(text || '');
  let depth = 0;
  let start = -1;
  let inString = false;
  let escape = false;

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (escape) {
      escape = false;
      continue;
    }
    if (ch === '\\' && inString) {
      escape = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}') {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) {
          results.push(s.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return results;
}

function extractJsonAction(rawText) {
  const text = String(rawText || '').trim();
  if (!text) {
    return { action: 'final', thought: '', summary: '' };
  }

  // 1. Direct JSON object
  if (text.startsWith('{')) {
    const direct = tryParseJson(text);
    if (direct && typeof direct === 'object' && direct.action) {
      return direct;
    }
  }

  // 2. Fenced ```json block
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fenceRegex.exec(text)) !== null) {
    const parsed = tryParseJson(match[1].trim());
    if (parsed && typeof parsed === 'object' && parsed.action) {
      return parsed;
    }
  }

  // 3. Balanced-brace scan for object containing "action"
  const candidates = findBalancedJsonObjects(text);
  for (const cand of candidates) {
    if (!cand.includes('"action"')) continue;
    const parsed = tryParseJson(cand);
    if (parsed && typeof parsed === 'object' && parsed.action) {
      return parsed;
    }
  }

  // 4. Fallback plain text as final summary
  return {
    action: 'final',
    thought: '',
    summary: text
  };
}

function extractToolCall(rawText) {
  const text = String(rawText || '').trim();
  const candidates = [];
  if (text.startsWith('{')) candidates.push(text);
  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let m;
  while ((m = fenceRegex.exec(text)) !== null) {
    candidates.push(m[1].trim());
  }
  for (const c of findBalancedJsonObjects(text)) {
    candidates.push(c);
  }
  for (const cand of candidates) {
    if (!cand.includes('"tool"')) continue;
    const parsed = tryParseJson(cand);
    if (parsed && typeof parsed === 'object' && typeof parsed.tool === 'string' && !parsed.done) {
      return parsed;
    }
  }
  return null;
}

function buildMainSystemPrompt({ mainAgent, enabledSubs, workspace }) {
  const roster = enabledSubs.length > 0
    ? enabledSubs.map((s) =>
      `- id: ${s.id}\n  name: ${s.name}\n  role: ${s.role}\n  model: ${s.providerId}/${s.model}\n  description: ${s.description || '通用子任务执行者'}`
    ).join('\n')
    : '（当前无可用子 AI，请直接输出 final 汇总）';

  const wsInfo = workspace.enabled
    ? `已开启工作区工具模式，目录：${workspace.rootDir}（写文件/修改/运行命令${workspace.requireApproval ? '需人工审批' : '自动执行'}）。若需要子 AI 操作文件或运行命令，请在任务中设置 "allowWorkspace": true。`
    : '当前为纯协作模式（未开启本地文件读写与命令执行权限）。所有任务请设 "allowWorkspace": false。';

  return [
    mainAgent.systemPrompt || '你是主指挥官 AI。',
    '',
    '## 你的核心职责',
    '你是多模型主从指挥系统的【总指挥 AI】。为了节省主模型 Token 并发挥各模型优势，请优先把具体编写、分析、调研、代码审查等工作拆解派发给最合适的子 AI 执行；收到子 AI 汇报后再核验、决定是否继续派单（例如打回修改或交给审查员复核），最后汇总答复用户。',
    '',
    '## 当前可用的子 AI 编队',
    roster,
    '',
    '## 工具权限状态',
    wsInfo,
    '',
    '## 严格输出协议（每次回复只输出一个 JSON 对象，不要附加多余解释）',
    '当你需要向子 AI 派发任务时：',
    '```json',
    '{',
    '  "action": "dispatch",',
    '  "thought": "你的拆解思路与选人理由（简短清晰）",',
    '  "tasks": [',
    '    {',
    '      "agentId": "上方列表中的子 AI id",',
    '      "title": "子任务简短标题",',
    '      "instruction": "给该子 AI 的清晰、完整执行指令",',
    '      "allowWorkspace": false',
    '    }',
    '  ]',
    '}',
    '```',
    '',
    '当你已经收集到足够结果、准备给用户最终答案时：',
    '```json',
    '{',
    '  "action": "final",',
    '  "thought": "你的审核与总结思路",',
    '  "summary": "面向用户的完整 Markdown 最终答复"',
    '}',
    '```'
  ].join('\n');
}

function buildSubSystemPrompt({ subAgent, workspace, allowWorkspace, readOnly = false, nativeCliTools = false }) {
  const base = [
    subAgent.systemPrompt || `你是 ${subAgent.name} (${subAgent.role})。`,
    '请认真完成总指挥 AI 下达的任务，回答应结构清晰、重点突出、直接可用。'
  ];
  if (!allowWorkspace) {
    base.push('', '【纯协作模式】禁止调用任何本地文件或命令工具，请直接根据上下文文字完成回复。');
    return base.join('\n');
  }

  if (nativeCliTools) {
    base.push(
      '',
      '## 工作区执行权限',
      `工作区根目录：${workspace.rootDir}`,
      readOnly
        ? '当前为**只读模式**：仅允许使用原生 `Read` / `Glob` / `Grep` 工具查阅文件，严禁修改任何文件或执行写命令。'
        : '当前为**完整工作区模式**：可直接调用原生 `Read` / `Glob` / `Grep` / `Edit` / `Write` / `Bash` / `PowerShell` 工具完成任务，无需等待人工弹窗确认。'
    );
    return base.join('\n');
  }

  const toolsDoc = readOnly
    ? [
      '- `list_dir`: `{"path": "."}` 列出目录',
      '- `read_file`: `{"path": "相对路径", "startLine": 1, "endLine": 200}` 读取文件'
    ]
    : [
      '- `list_dir`: `{"path": "."}` 列出目录',
      '- `read_file`: `{"path": "相对路径", "startLine": 1, "endLine": 200}` 读取文件',
      '- `write_file`: `{"path": "相对路径", "content": "完整内容"}` 创建或覆盖文件',
      '- `edit_file`: `{"path": "相对路径", "target": "原片段", "replacement": "新片段"}` 精准替换',
      '- `run_command`: `{"command": "PowerShell 命令"}` 在工作区执行命令'
    ];

  base.push(
    '',
    '## 你可用的工作区工具',
    `工作区根目录：${workspace.rootDir}（所有路径必须为相对该目录的路径）`,
    '如需调用工具，请**只输出**如下 JSON 对象，等待系统返回结果后再继续：',
    '```json',
    '{"tool": "工具名", "args": { ... }}',
    '```',
    '可用工具列表：',
    ...toolsDoc,
    '无需再调用工具时，请直接输出最终 Markdown 汇报（不要再包工具 JSON）。'
  );
  return base.join('\n');
}

class Orchestrator extends EventEmitter {
  constructor(configStore) {
    super();
    this.configStore = configStore;
    this.activeRuns = new Map();
    this.approvalManager = new ApprovalManager((type, payload) => {
      this._emitEvent(type, payload);
    });
  }

  _emitEvent(type, data) {
    this.emit('event', {
      type,
      timestamp: Date.now(),
      data
    });
  }

  stopRun(runId) {
    const controller = this.activeRuns.get(runId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  resolveApproval(approvalId, approved, note) {
    return this.approvalManager.resolveApproval(approvalId, approved, note);
  }

  async runSession(sessionId, userPrompt) {
    const session = this.configStore.getSession(sessionId);
    if (!session) throw new Error('会话不存在');
    const prompt = String(userPrompt || '').trim();
    if (!prompt) throw new Error('请输入任务指令');

    const cfg = this.configStore.getConfig();
    const runId = `run-${crypto.randomUUID().slice(0, 8)}`;
    const controller = new AbortController();
    this.activeRuns.set(runId, controller);

    const run = {
      id: runId,
      userPrompt: prompt,
      status: 'running',
      startedAt: Date.now(),
      endedAt: null,
      mainAgent: {
        id: cfg.mainAgent.id,
        name: cfg.mainAgent.name,
        providerId: cfg.mainAgent.providerId,
        model: cfg.mainAgent.model
      },
      workspace: {
        enabled: cfg.workspace.enabled,
        rootDir: cfg.workspace.rootDir,
        requireApproval: cfg.workspace.requireApproval
      },
      rounds: [],
      finalSummary: '',
      error: null,
      usage: {
        main: emptyUsage(),
        sub: emptyUsage(),
        byAgent: {}
      }
    };

    if (session.runs.length === 0 && (session.title === '新指挥任务' || !session.title)) {
      session.title = prompt.slice(0, 32);
    }
    session.status = 'running';
    session.runs.push(run);
    this.configStore.saveSession(session);

    this._emitEvent('run_start', {
      sessionId,
      runId,
      title: session.title,
      run
    });

    // Execute async in background so HTTP response returns runId immediately
    this._executeRun(sessionId, runId, controller.signal)
      .catch((err) => {
        // handled inside _executeRun
        console.error('[Orchestrator] Unexpected error:', err);
      })
      .finally(() => {
        this.activeRuns.delete(runId);
      });

    return { runId, sessionId };
  }

  _recordUsage(session, run, roleType, agentMeta, usage, latencyMs) {
    const bucket = roleType === 'main' ? 'main' : 'sub';
    addUsage(run.usage[bucket], usage, latencyMs);
    if (!session.usage) {
      session.usage = { main: emptyUsage(), sub: emptyUsage(), byAgent: {} };
    }
    addUsage(session.usage[bucket], usage, latencyMs);

    const key = agentMeta.id || agentMeta.name;
    for (const scope of [run.usage.byAgent, session.usage.byAgent]) {
      if (!scope[key]) {
        scope[key] = {
          id: agentMeta.id,
          name: agentMeta.name,
          roleType,
          model: agentMeta.model,
          providerId: agentMeta.providerId,
          ...emptyUsage()
        };
      }
      scope[key].model = agentMeta.model;
      scope[key].providerId = agentMeta.providerId;
      addUsage(scope[key], usage, latencyMs);
    }
  }

  async _executeRun(sessionId, runId, signal) {
    const session = this.configStore.getSession(sessionId);
    const run = session?.runs.find((r) => r.id === runId);
    if (!session || !run) return;

    const mainHistory = [{ role: 'user', content: run.userPrompt }];
    const maxRounds = Math.max(1, Number(this.configStore.getConfig().workspace.maxRounds || 6));

    try {
      for (let roundNum = 1; roundNum <= maxRounds; roundNum++) {
        if (signal.aborted) {
          throw Object.assign(new Error('任务已被用户停止'), { name: 'AbortError' });
        }

        const cfg = this.configStore.getConfig();
        const mainAgent = cfg.mainAgent;
        const mainProvider = this.configStore.getProvider(mainAgent.providerId);
        const enabledSubs = cfg.subAgents.filter((s) => s.enabled);

        const round = {
          round: roundNum,
          mainStep: {
            agentId: mainAgent.id,
            agentName: mainAgent.name,
            providerId: mainAgent.providerId,
            model: mainAgent.model,
            status: 'running',
            startedAt: Date.now(),
            endedAt: null,
            rawText: '',
            reasoning: '',
            thought: '',
            action: null,
            usage: emptyUsage(),
            latencyMs: 0,
            error: null
          },
          tasks: []
        };
        run.rounds.push(round);
        this.configStore.saveSession(session);

        this._emitEvent('main_start', {
          sessionId,
          runId,
          round: roundNum,
          mainStep: {
            ...round.mainStep
          }
        });

        const mainSystemPrompt = buildMainSystemPrompt({
          mainAgent,
          enabledSubs,
          workspace: cfg.workspace
        });

        const mainRes = await callModel({
          provider: mainProvider,
          model: mainAgent.model,
          systemPrompt: mainSystemPrompt,
          messages: mainHistory,
          temperature: mainAgent.temperature ?? 0.3,
          signal,
          dataDir: this.configStore.dataDir,
          onDelta: (delta) => {
            if (delta.type === 'reasoning') round.mainStep.reasoning += delta.text;
            else round.mainStep.rawText += delta.text;
            this._emitEvent('main_delta', {
              sessionId,
              runId,
              round: roundNum,
              delta
            });
          }
        });

        const parsed = extractJsonAction(mainRes.text);
        round.mainStep.rawText = mainRes.text;
        round.mainStep.reasoning = mainRes.reasoning || round.mainStep.reasoning;
        round.mainStep.thought = String(parsed.thought || '');
        round.mainStep.action = parsed.action;
        round.mainStep.usage = { ...mainRes.usage, calls: 1, latencyMs: mainRes.latencyMs };
        round.mainStep.latencyMs = mainRes.latencyMs;
        round.mainStep.status = 'done';
        round.mainStep.endedAt = Date.now();

        this._recordUsage(session, run, 'main', mainAgent, mainRes.usage, mainRes.latencyMs);
        mainHistory.push({ role: 'assistant', content: mainRes.text });

        this._emitEvent('main_done', {
          sessionId,
          runId,
          round: roundNum,
          mainStep: round.mainStep,
          usage: run.usage,
          sessionUsage: session.usage
        });

        // Final decision or no valid tasks
        const rawTasks = Array.isArray(parsed.tasks) ? parsed.tasks : [];
        const validTasks = rawTasks.filter((t) => t && enabledSubs.some((s) => s.id === t.agentId));

        if (parsed.action === 'final' || validTasks.length === 0 || roundNum === maxRounds) {
          run.finalSummary = parsed.action === 'final'
            ? String(parsed.summary || parsed.thought || mainRes.text)
            : (roundNum === maxRounds
              ? `> 已达到最大协作轮数 (${maxRounds})，以下为当前阶段主 AI 输出：\n\n${parsed.summary || parsed.thought || mainRes.text}`
              : String(parsed.summary || parsed.thought || mainRes.text));
          run.status = 'completed';
          run.endedAt = Date.now();
          session.status = 'completed';
          this.configStore.saveSession(session);
          this._emitEvent('run_complete', {
            sessionId,
            runId,
            status: 'completed',
            finalSummary: run.finalSummary,
            usage: run.usage,
            sessionUsage: session.usage,
            endedAt: run.endedAt
          });
          return;
        }

        // Dispatch tasks to sub-agents in parallel
        round.tasks = validTasks.map((t, idx) => {
          const sub = enabledSubs.find((s) => s.id === t.agentId);
          return {
            taskId: `t-${roundNum}-${idx}-${crypto.randomUUID().slice(0, 4)}`,
            agentId: sub.id,
            agentName: sub.name,
            role: sub.role,
            icon: sub.icon,
            color: sub.color,
            providerId: sub.providerId,
            model: sub.model,
            title: String(t.title || `${sub.name}任务`),
            instruction: String(t.instruction || ''),
            allowWorkspace: Boolean(cfg.workspace.enabled && t.allowWorkspace),
            status: 'pending',
            startedAt: null,
            endedAt: null,
            output: '',
            reasoning: '',
            actions: [],
            usage: emptyUsage(),
            latencyMs: 0,
            error: null
          };
        });
        this.configStore.saveSession(session);

        this._emitEvent('dispatch_created', {
          sessionId,
          runId,
          round: roundNum,
          tasks: round.tasks
        });

        await Promise.all(round.tasks.map((task) => {
          const subAgent = enabledSubs.find((s) => s.id === task.agentId);
          return this._runSubAgentTask({
            session,
            run,
            roundNum,
            task,
            subAgent,
            workspace: cfg.workspace,
            signal
          });
        }));

        this.configStore.saveSession(session);

        // Build report for Main AI
        const reportText = round.tasks.map((t) => {
          const actionSummary = t.actions.length > 0
            ? `\n执行动作：\n${t.actions.map((a) => `- [${a.status}] ${a.tool}: ${a.summary}`).join('\n')}`
            : '';
          if (t.status === 'error') {
            return `### ${t.agentName} (${t.model}) - 任务失败：${t.title}\n错误：${t.error}${actionSummary}`;
          }
          return `### ${t.agentName} (${t.model}) - ${t.title}\n${t.output}${actionSummary}`;
        }).join('\n\n---\n\n');

        mainHistory.push({
          role: 'user',
          content: `以下是第 ${roundNum} 轮子 AI 执行汇报：\n\n${reportText}\n\n请审核这些结果。如需继续派单（如让审查员复核或要求修改），请返回 action: "dispatch"；如已满足用户目标，请返回 action: "final" 给出最终汇总。`
        });
      }
    } catch (err) {
      const isAbort = err.name === 'AbortError' || signal.aborted;
      run.status = isAbort ? 'stopped' : 'error';
      run.error = isAbort ? '任务已由用户手动停止' : (err.message || String(err));
      run.endedAt = Date.now();
      session.status = run.status;
      this.configStore.saveSession(session);
      this._emitEvent('run_complete', {
        sessionId,
        runId,
        status: run.status,
        error: run.error,
        usage: run.usage,
        sessionUsage: session.usage,
        endedAt: run.endedAt
      });
    }
  }

  async _runSubAgentTask({ session, run, roundNum, task, subAgent, workspace, signal }) {
    const provider = this.configStore.getProvider(subAgent.providerId);
    task.status = 'running';
    task.startedAt = Date.now();

    const taskWorkspace = {
      ...workspace,
      rootDir: String(task.workspaceDir || workspace.rootDir || '').trim(),
      enabled: Boolean(workspace.enabled || task.workspaceDir)
    };
    const useNativeCliTools = Boolean(
      task.allowWorkspace &&
      provider &&
      provider.type === 'codebuddy-cli' &&
      (task.readOnly || !taskWorkspace.requireApproval)
    );

    this._emitEvent('sub_start', {
      sessionId: session.id,
      runId: run.id,
      round: roundNum,
      taskId: task.taskId,
      agentId: task.agentId,
      task
    });

    const systemPrompt = buildSubSystemPrompt({
      subAgent,
      workspace: taskWorkspace,
      allowWorkspace: task.allowWorkspace,
      readOnly: Boolean(task.readOnly),
      nativeCliTools: useNativeCliTools
    });
    const subHistory = [{
      role: 'user',
      content: `任务标题：${task.title}\n\n任务指令：\n${task.instruction}`
    }];

    try {
      if (useNativeCliTools) {
        const res = await callModel({
          provider,
          model: subAgent.model,
          systemPrompt,
          messages: subHistory,
          temperature: 0.4,
          signal,
          dataDir: this.configStore.dataDir,
          workspaceAccess: {
            mode: task.readOnly ? 'readonly' : 'full',
            cwd: taskWorkspace.rootDir
          },
          onDelta: (delta) => {
            if (delta.type === 'reasoning') task.reasoning += delta.text;
            this._emitEvent('sub_delta', {
              sessionId: session.id,
              runId: run.id,
              round: roundNum,
              taskId: task.taskId,
              agentId: task.agentId,
              delta
            });
          },
          onToolEvent: (te) => {
            if (te.phase === 'start') {
              const actionRecord = {
                id: te.id,
                tool: te.tool,
                args: te.args || {},
                status: 'running',
                summary: te.summary || `调用 ${te.tool}`,
                output: '',
                startedAt: Date.now(),
                endedAt: null
              };
              task.actions.push(actionRecord);
              this._emitEvent('sub_tool_start', {
                sessionId: session.id,
                runId: run.id,
                round: roundNum,
                taskId: task.taskId,
                agentId: task.agentId,
                action: actionRecord
              });
            } else if (te.phase === 'done') {
              const actionRecord = task.actions.find((a) => a.id === te.id);
              if (actionRecord) {
                actionRecord.status = te.isError ? 'error' : 'done';
                actionRecord.output = te.output || '';
                actionRecord.endedAt = Date.now();
                this.configStore.saveSession(session);
                this._emitEvent('sub_tool_done', {
                  sessionId: session.id,
                  runId: run.id,
                  round: roundNum,
                  taskId: task.taskId,
                  agentId: task.agentId,
                  action: actionRecord
                });
              }
            }
          }
        });

        addUsage(task.usage, res.usage, res.latencyMs);
        task.latencyMs += Number(res.latencyMs || 0);
        this._recordUsage(session, run, 'sub', subAgent, res.usage, res.latencyMs);
        task.output = res.text;
        if (res.reasoning) task.reasoning = res.reasoning;
        task.status = 'done';
        task.endedAt = Date.now();
      } else {
        const maxSteps = task.allowWorkspace ? MAX_SUB_TOOL_STEPS + 1 : 1;
        for (let step = 0; step < maxSteps; step++) {
          if (signal.aborted) {
            throw Object.assign(new Error('任务已停止'), { name: 'AbortError' });
          }

          const res = await callModel({
            provider,
            model: subAgent.model,
            systemPrompt,
            messages: subHistory,
            temperature: 0.4,
            signal,
            dataDir: this.configStore.dataDir,
            onDelta: (delta) => {
              if (delta.type === 'reasoning') task.reasoning += delta.text;
              this._emitEvent('sub_delta', {
                sessionId: session.id,
                runId: run.id,
                round: roundNum,
                taskId: task.taskId,
                agentId: task.agentId,
                delta
              });
            }
          });

          addUsage(task.usage, res.usage, res.latencyMs);
          task.latencyMs += Number(res.latencyMs || 0);
          this._recordUsage(session, run, 'sub', subAgent, res.usage, res.latencyMs);

          if (task.allowWorkspace && step < MAX_SUB_TOOL_STEPS) {
            const toolCall = extractToolCall(res.text);
            if (toolCall) {
              const actionRecord = {
                id: `act-${crypto.randomUUID().slice(0, 6)}`,
                tool: toolCall.tool,
                args: toolCall.args || {},
                status: 'running',
                summary: `正在调用 ${toolCall.tool}`,
                output: '',
                startedAt: Date.now(),
                endedAt: null
              };
              task.actions.push(actionRecord);

              this._emitEvent('sub_tool_start', {
                sessionId: session.id,
                runId: run.id,
                round: roundNum,
                taskId: task.taskId,
                agentId: task.agentId,
                action: actionRecord
              });

              if (task.readOnly && MUTATING_TOOLS.has(toolCall.tool)) {
                actionRecord.status = 'rejected';
                actionRecord.summary = `只读模式已拦截 ${toolCall.tool}`;
                actionRecord.output = '只读任务禁止调用修改类工具';
                actionRecord.endedAt = Date.now();
                this._emitEvent('sub_tool_done', {
                  sessionId: session.id,
                  runId: run.id,
                  round: roundNum,
                  taskId: task.taskId,
                  agentId: task.agentId,
                  action: actionRecord
                });
                subHistory.push({ role: 'assistant', content: res.text });
                subHistory.push({ role: 'user', content: `工具 ${toolCall.tool} 被拦截：只读任务禁止修改文件或执行命令。请仅使用 list_dir / read_file 或直接输出汇报。` });
                continue;
              }

              if (MUTATING_TOOLS.has(toolCall.tool) && taskWorkspace.requireApproval) {
                actionRecord.status = 'awaiting_approval';
                actionRecord.summary = `等待人工审批: ${toolCall.tool}`;
                const decision = await this.approvalManager.requestApproval({
                  runId: run.id,
                  sessionId: session.id,
                  agentId: task.agentId,
                  agentName: task.agentName,
                  tool: toolCall.tool,
                  args: toolCall.args || {},
                  signal
                });
                if (!decision.approved) {
                  actionRecord.status = 'rejected';
                  actionRecord.summary = `已拒绝 ${toolCall.tool}${decision.note ? `: ${decision.note}` : ''}`;
                  actionRecord.output = decision.note || '用户拒绝执行该操作';
                  actionRecord.endedAt = Date.now();
                  this._emitEvent('sub_tool_done', {
                    sessionId: session.id,
                    runId: run.id,
                    round: roundNum,
                    taskId: task.taskId,
                    agentId: task.agentId,
                    action: actionRecord
                  });
                  subHistory.push({ role: 'assistant', content: res.text });
                  subHistory.push({ role: 'user', content: `工具 ${toolCall.tool} 执行被用户拒绝：${actionRecord.output}。请调整方案或直接输出汇报。` });
                  continue;
                }
              }

              try {
                const toolRes = await executeWorkspaceTool({
                  rootDir: taskWorkspace.rootDir,
                  tool: toolCall.tool,
                  args: toolCall.args || {}
                });
                actionRecord.status = toolRes.ok ? 'done' : 'error';
                actionRecord.summary = toolRes.summary;
                actionRecord.output = toolRes.output;
                actionRecord.endedAt = Date.now();
              } catch (toolErr) {
                actionRecord.status = 'error';
                actionRecord.summary = `${toolCall.tool} 失败`;
                actionRecord.output = toolErr.message || String(toolErr);
                actionRecord.endedAt = Date.now();
              }

              this.configStore.saveSession(session);
              this._emitEvent('sub_tool_done', {
                sessionId: session.id,
                runId: run.id,
                round: roundNum,
                taskId: task.taskId,
                agentId: task.agentId,
                action: actionRecord
              });

              subHistory.push({ role: 'assistant', content: res.text });
              subHistory.push({
                role: 'user',
                content: `工具 ${toolCall.tool} 执行结果 (${actionRecord.status})：\n${actionRecord.output}\n\n请基于结果继续，若已完成请直接输出最终汇报。`
              });
              continue;
            }
          }

          task.output = res.text;
          if (res.reasoning) task.reasoning = res.reasoning;
          task.status = 'done';
          task.endedAt = Date.now();
          break;
        }
      }

      if (task.status === 'running') {
        task.status = 'done';
        task.endedAt = Date.now();
        if (!task.output) {
          task.output = `已完成 ${task.actions.length} 次工具操作。`;
        }
      }
    } catch (err) {
      const isAbort = err.name === 'AbortError' || signal.aborted;
      task.status = isAbort ? 'stopped' : 'error';
      task.error = isAbort ? '任务已停止' : (err.message || String(err));
      task.endedAt = Date.now();
    }

    this._emitEvent('sub_done', {
      sessionId: session.id,
      runId: run.id,
      round: roundNum,
      taskId: task.taskId,
      agentId: task.agentId,
      task,
      usage: run.usage,
      sessionUsage: session.usage
    });
  }

  startExternalRun({ sessionId, title, userPrompt, commanderName = 'Antigravity 主指挥', commanderModel = 'external-commander' }) {
    const prompt = String(userPrompt || '').trim();
    if (!prompt) throw new Error('userPrompt 不能为空');

    let session = sessionId ? this.configStore.getSession(sessionId) : null;
    if (!session) {
      session = this.configStore.createSession(title || prompt.slice(0, 32));
    }

    const cfg = this.configStore.getConfig();
    const runId = `run-${crypto.randomUUID().slice(0, 8)}`;
    const run = {
      id: runId,
      mode: 'external',
      userPrompt: prompt,
      status: 'running',
      startedAt: Date.now(),
      endedAt: null,
      mainAgent: {
        id: 'external-main',
        name: commanderName,
        providerId: 'external',
        model: commanderModel
      },
      workspace: {
        enabled: cfg.workspace.enabled,
        rootDir: cfg.workspace.rootDir,
        requireApproval: cfg.workspace.requireApproval
      },
      rounds: [],
      finalSummary: '',
      error: null,
      usage: {
        main: emptyUsage(),
        sub: emptyUsage(),
        byAgent: {}
      }
    };

    if (session.runs.length === 0 && (session.title === '新指挥任务' || !session.title)) {
      session.title = String(title || prompt).slice(0, 32);
    }
    session.status = 'running';
    session.runs.push(run);
    this.configStore.saveSession(session);

    this._emitEvent('run_start', {
      sessionId: session.id,
      runId,
      title: session.title,
      run
    });

    return { sessionId: session.id, runId };
  }

  async dispatchDirect({
    sessionId,
    runId,
    userPrompt,
    thought = '',
    commanderName = '手动调度 / 外部指挥',
    workspaceDir = '',
    readOnly = false,
    tasks = [],
    wait = true,
    autoComplete = false
  }) {
    const cfg = this.configStore.getConfig();
    const rawTasks = Array.isArray(tasks) ? tasks : [];
    const validTasks = rawTasks.filter((t) => t && cfg.subAgents.some((s) => s.id === t.agentId));
    if (validTasks.length === 0) {
      throw new Error('请至少选择一个有效的子 AI 任务');
    }

    let session = sessionId ? this.configStore.getSession(sessionId) : null;
    let run = (session && runId) ? session.runs.find((r) => r.id === runId) : null;

    if (!session || !run) {
      const promptText = String(userPrompt || validTasks[0].title || validTasks[0].instruction || '直接调度任务').trim();
      const started = this.startExternalRun({
        sessionId: session?.id,
        title: promptText.slice(0, 32),
        userPrompt: promptText,
        commanderName,
        commanderModel: autoComplete ? 'direct-dispatch' : 'external-commander'
      });
      session = this.configStore.getSession(started.sessionId);
      run = session.runs.find((r) => r.id === started.runId);
    }

    const roundNum = run.rounds.length + 1;
    const round = {
      round: roundNum,
      mainStep: {
        agentId: 'external-main',
        agentName: commanderName,
        providerId: 'external',
        model: autoComplete ? 'direct-dispatch' : 'external-commander',
        status: 'done',
        startedAt: Date.now(),
        endedAt: Date.now(),
        rawText: thought || `已直接向 ${validTasks.length} 个子 AI 派发任务`,
        reasoning: '',
        thought: String(thought || `已向 ${validTasks.length} 个子 AI 派发并行任务`),
        action: 'dispatch',
        usage: emptyUsage(),
        latencyMs: 0,
        error: null
      },
      tasks: validTasks.map((t, idx) => {
        const sub = cfg.subAgents.find((s) => s.id === t.agentId);
        const taskWsDir = String(t.workspaceDir || workspaceDir || '').trim();
        const hasDirOverride = Boolean(taskWsDir);
        const effectiveRootDir = taskWsDir || String(cfg.workspace.rootDir || '').trim();
        const effectiveAllowWorkspace = Boolean(
          (cfg.workspace.enabled || hasDirOverride) &&
          t.allowWorkspace !== false &&
          (t.allowWorkspace === true || hasDirOverride || cfg.workspace.enabled)
        );
        return {
          taskId: `t-${roundNum}-${idx}-${crypto.randomUUID().slice(0, 4)}`,
          agentId: sub.id,
          agentName: sub.name,
          role: sub.role,
          icon: sub.icon,
          color: sub.color,
          providerId: sub.providerId,
          model: sub.model,
          title: String(t.title || `${sub.name}任务`),
          instruction: String(t.instruction || run.userPrompt || ''),
          allowWorkspace: effectiveAllowWorkspace,
          workspaceDir: effectiveRootDir,
          readOnly: Boolean(t.readOnly ?? readOnly),
          status: 'pending',
          startedAt: null,
          endedAt: null,
          output: '',
          reasoning: '',
          actions: [],
          usage: emptyUsage(),
          latencyMs: 0,
          error: null
        };
      })
    };

    run.rounds.push(round);
    run.status = 'running';
    session.status = 'running';
    this.configStore.saveSession(session);

    this._emitEvent('main_done', {
      sessionId: session.id,
      runId: run.id,
      round: roundNum,
      mainStep: round.mainStep,
      usage: run.usage,
      sessionUsage: session.usage
    });

    this._emitEvent('dispatch_created', {
      sessionId: session.id,
      runId: run.id,
      round: roundNum,
      tasks: round.tasks
    });

    const controller = new AbortController();
    this.activeRuns.set(run.id, controller);

    const execPromise = (async () => {
      try {
        await Promise.all(round.tasks.map((task) => {
          const subAgent = cfg.subAgents.find((s) => s.id === task.agentId);
          return this._runSubAgentTask({
            session,
            run,
            roundNum,
            task,
            subAgent,
            workspace: cfg.workspace,
            signal: controller.signal
          });
        }));

        if (autoComplete) {
          const stopped = controller.signal.aborted;
          const anyErr = round.tasks.some((t) => t.status === 'error');
          run.status = stopped ? 'stopped' : (anyErr && round.tasks.every((t) => t.status === 'error') ? 'error' : 'completed');
          run.endedAt = Date.now();
          session.status = run.status;
          this.configStore.saveSession(session);
          this._emitEvent('run_complete', {
            sessionId: session.id,
            runId: run.id,
            status: run.status,
            finalSummary: '',
            error: stopped ? '任务已由用户手动停止' : null,
            usage: run.usage,
            sessionUsage: session.usage,
            endedAt: run.endedAt
          });
        } else {
          this.configStore.saveSession(session);
        }
      } finally {
        this.activeRuns.delete(run.id);
      }
      return {
        sessionId: session.id,
        runId: run.id,
        round: roundNum,
        tasks: round.tasks,
        usage: run.usage
      };
    })();

    if (!wait) {
      execPromise.catch((err) => console.error('[Orchestrator] direct dispatch error:', err));
      return { sessionId: session.id, runId: run.id, round: roundNum };
    }

    return execPromise;
  }

  completeExternalRun({ sessionId, runId, thought = '', summary = '' }) {
    const session = this.configStore.getSession(sessionId);
    if (!session) throw new Error('会话不存在');
    const run = session.runs.find((r) => r.id === runId);
    if (!run) throw new Error('运行记录不存在');

    const roundNum = run.rounds.length + 1;
    const round = {
      round: roundNum,
      mainStep: {
        agentId: 'external-main',
        agentName: run.mainAgent?.name || 'Antigravity 主指挥',
        providerId: 'external',
        model: run.mainAgent?.model || 'external-commander',
        status: 'done',
        startedAt: Date.now(),
        endedAt: Date.now(),
        rawText: String(summary || ''),
        reasoning: '',
        thought: String(thought || '主指挥已完成审核与最终汇总'),
        action: 'final',
        usage: emptyUsage(),
        latencyMs: 0,
        error: null
      },
      tasks: []
    };

    run.rounds.push(round);
    run.finalSummary = String(summary || '');
    run.status = 'completed';
    run.endedAt = Date.now();
    session.status = 'completed';
    this.configStore.saveSession(session);

    this._emitEvent('main_done', {
      sessionId: session.id,
      runId: run.id,
      round: roundNum,
      mainStep: round.mainStep,
      usage: run.usage,
      sessionUsage: session.usage
    });

    this._emitEvent('run_complete', {
      sessionId: session.id,
      runId: run.id,
      status: 'completed',
      finalSummary: run.finalSummary,
      usage: run.usage,
      sessionUsage: session.usage,
      endedAt: run.endedAt
    });

    return { ok: true, sessionId: session.id, runId: run.id };
  }
}

module.exports = {
  Orchestrator,
  MAX_SUB_TOOL_STEPS,
  extractJsonAction,
  extractToolCall,
  buildMainSystemPrompt
};
