'use strict';

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const e = new Error('请求已被用户停止');
      e.name = 'AbortError';
      reject(e);
      return;
    }
    const timer = setTimeout(resolve, ms);
    if (signal) {
      signal.addEventListener('abort', () => {
        clearTimeout(timer);
        const e = new Error('请求已被用户停止');
        e.name = 'AbortError';
        reject(e);
      }, { once: true });
    }
  });
}

function extractEnabledAgentIds(systemPrompt) {
  const ids = [];
  const regex = /- id:\s*([a-zA-Z0-9_-]+)/g;
  let m;
  while ((m = regex.exec(systemPrompt || '')) !== null) {
    ids.push(m[1]);
  }
  return ids;
}

async function callMockProvider({ provider, model, systemPrompt, messages, signal, onDelta }) {
  const startTime = Date.now();
  await sleep(120, signal);

  const isMain = /"action"\s*:\s*"dispatch"/.test(systemPrompt || '');
  const hasSubReports = (messages || []).some((m) => String(m.content || '').includes('子 AI 执行汇报'));

  let reasoning = '';
  let text = '';

  if (isMain && !hasSubReports) {
    const agentIds = extractEnabledAgentIds(systemPrompt);
    const chosen = agentIds.slice(0, 2);
    const userMsg = (messages || []).find((m) => m.role === 'user')?.content || '当前任务';
    reasoning = `已分析用户目标「${String(userMsg).slice(0, 40)}」，决定拆解为并行子任务派发给 ${chosen.length} 个低成本子模型处理以节省主模型 Token。`;
    const tasks = chosen.map((agentId, i) => ({
      agentId,
      title: i === 0 ? '方案设计与核心实现' : '风险审查与质量优化',
      instruction: i === 0
        ? `请围绕任务「${String(userMsg).slice(0, 80)}」给出清晰的结构化方案与核心实现示例。`
        : `请从边界条件、性能、安全性与可维护性角度审查该任务并提出可执行建议。`,
      allowWorkspace: false
    }));
    if (tasks.length === 0) {
      text = JSON.stringify({
        action: 'final',
        thought: '当前没有启用的子 AI，由主模型直接回答。',
        summary: `演示模式已完成处理：${userMsg}`
      }, null, 2);
    } else {
      text = JSON.stringify({
        action: 'dispatch',
        thought: reasoning,
        tasks
      }, null, 2);
    }
  } else if (isMain && hasSubReports) {
    reasoning = '已收到所有子 AI 的执行汇报，完成交叉核对与最终汇总。';
    text = JSON.stringify({
      action: 'final',
      thought: reasoning,
      summary: [
        '### 总指挥汇总报告（演示模式）',
        '',
        '各子 AI 已并行完成分工任务，核心结论如下：',
        '- **方案与实现**：已完成模块拆解与示例代码输出，结构清晰可直接落地。',
        '- **审查与优化**：已识别输入校验、错误处理与 Token 成本控制等关键注意点。',
        '',
        '> 提示：当前为演示模拟模式。你可以在左侧直接切换为 **WorkBuddy / CodeBuddy (deepseek-v4.1-flash)** 或填入 Gemini/DeepSeek Key 来体验真实多模型指挥。'
      ].join('\n')
    }, null, 2);
  } else {
    const promptText = String((messages || []).at(-1)?.content || '');
    reasoning = `正在以 ${model} 模拟执行主指挥官派发的子任务。`;
    text = [
      `#### [${model}] 子任务执行结果`,
      '',
      `已收到指挥指令：${promptText.slice(0, 120)}`,
      '',
      '1. **关键拆解**：将问题分为输入层、处理层与展示层，保持低耦合。',
      '2. **核心示例**：',
      '```js',
      'function runTask(input) {',
      '  return { ok: true, summary: String(input).trim() };',
      '}',
      '```',
      '3. **成本说明**：本步骤由子模型承担，显著降低主模型 Token 消耗。'
    ].join('\n');
  }

  if (reasoning && onDelta) onDelta({ type: 'reasoning', text: reasoning });
  if (onDelta) onDelta({ type: 'text', text });

  const inputTokens = Math.max(80, Math.round(((systemPrompt || '').length + JSON.stringify(messages || []).length) / 3));
  const outputTokens = Math.max(40, Math.round(text.length / 2.5));

  return {
    text,
    reasoning,
    usage: {
      inputTokens,
      outputTokens,
      cacheReadTokens: Math.round(inputTokens * 0.35)
    },
    latencyMs: Date.now() - startTime,
    providerId: provider.id,
    model
  };
}

module.exports = { callMockProvider };
