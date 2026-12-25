'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { ConfigStore } = require('../src/configStore');
const { extractJsonAction, Orchestrator } = require('../src/orchestrator');
const { resolveSafePath } = require('../src/workspaceTools');
const { createApp } = require('../server');

function makeTempDir() {
  // Note: keep temp test dirs inside g:\AI\.gemini\multi-agent-studio\data\tmp-tests (never C:\Users)
  const root = path.join(__dirname, '..', 'data', 'tmp-tests');
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, 'case-'));
}

function cleanupDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
}

test('extractJsonAction parses raw JSON, fenced JSON, noisy text, and falls back cleanly', () => {
  const raw = '{"action":"dispatch","thought":"go","tasks":[{"agentId":"sub-coder","title":"t","instruction":"i"}]}';
  assert.equal(extractJsonAction(raw).action, 'dispatch');

  const fenced = '好的，我的计划如下：\n```json\n{"action":"final","thought":"done","summary":"结果OK"}\n```\n结束。';
  assert.equal(extractJsonAction(fenced).action, 'final');
  assert.equal(extractJsonAction(fenced).summary, '结果OK');

  const noisy = '前导文字 {"action":"dispatch","thought":"ok","tasks":[]} 尾随文字';
  assert.equal(extractJsonAction(noisy).action, 'dispatch');

  const plain = '这是一段普通文本回复';
  const fb = extractJsonAction(plain);
  assert.equal(fb.action, 'final');
  assert.equal(fb.summary, plain);
});

test('workspaceTools.resolveSafePath blocks path traversal and allows valid relative paths', () => {
  const root = path.resolve('g:\\AI\\.gemini\\multi-agent-studio');
  const valid = resolveSafePath(root, 'public/index.html');
  assert.equal(valid, path.resolve(root, 'public', 'index.html'));

  assert.throws(() => resolveSafePath(root, '../outside.txt'), /路径越界/);
  assert.throws(() => resolveSafePath(root, '..\\..\\Windows\\System32'), /路径越界/);
});

test('configStore masks API keys and preserves them when masked placeholder is submitted', () => {
  const dir = makeTempDir();
  try {
    const store = new ConfigStore(dir);
    const initial = store.getConfig();
    const providers = initial.providers.map((p) =>
      p.id === 'deepseek' ? { ...p, apiKey: 'sk-1234567890abcdef' } : p
    );
    store.updateConfig({ providers });

    const sanitized = store.getSanitizedConfig();
    const dsSan = sanitized.providers.find((p) => p.id === 'deepseek');
    assert.equal(dsSan.hasKey, true);
    assert.match(dsSan.apiKey, /^sk-1\.\.\.cdef$/);

    // Re-submit sanitized payload (simulating UI saving other settings)
    store.updateConfig({ providers: sanitized.providers });
    assert.equal(store.getProvider('deepseek').apiKey, 'sk-1234567890abcdef');

    // Also preserve when empty string without clearApiKey
    const emptyKey = sanitized.providers.map((p) =>
      p.id === 'deepseek' ? { ...p, apiKey: '' } : p
    );
    store.updateConfig({ providers: emptyKey });
    assert.equal(store.getProvider('deepseek').apiKey, 'sk-1234567890abcdef');
  } finally {
    cleanupDir(dir);
  }
});

test('Orchestrator completes multi-round dispatch -> parallel sub-agents -> final synthesis using mock provider', async () => {
  const dir = makeTempDir();
  try {
    const store = new ConfigStore(dir);
    const cfg = store.getConfig();
    store.updateConfig({
      mainAgent: { ...cfg.mainAgent, providerId: 'mock', model: 'mock-gemini-pro' },
      subAgents: cfg.subAgents.map((s) => ({ ...s, providerId: 'mock', model: 'mock-deepseek-chat' }))
    });

    const orch = new Orchestrator(store);
    const events = [];
    const donePromise = new Promise((resolve) => {
      orch.on('event', (ev) => {
        events.push(ev);
        if (ev.type === 'run_complete') resolve(ev);
      });
    });

    const session = store.createSession('测试任务');
    const { runId } = await orch.runSession(session.id, '帮我设计并审查一个简单任务队列');
    const doneEv = await donePromise;

    assert.equal(doneEv.data.runId, runId);
    assert.equal(doneEv.data.status, 'completed');
    assert.ok(doneEv.data.finalSummary.includes('总指挥汇总报告'));

    const saved = store.getSession(session.id);
    const run = saved.runs.find((r) => r.id === runId);
    assert.equal(run.rounds.length, 2);
    assert.equal(run.rounds[0].mainStep.action, 'dispatch');
    assert.equal(run.rounds[0].tasks.length, 2);
    assert.equal(run.rounds[1].mainStep.action, 'final');
    assert.ok(run.usage.main.calls === 2);
    assert.ok(run.usage.sub.calls === 2);
    assert.ok(run.usage.sub.inputTokens > 0);
  } finally {
    cleanupDir(dir);
  }
});

test('HTTP API serves config, sessions, static UI, and test-provider on ephemeral port', async () => {
  const dir = makeTempDir();
  const { server } = createApp({ dataDir: dir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const cfgRes = await fetch(`${base}/api/config`);
    assert.equal(cfgRes.status, 200);
    const cfgJson = await cfgRes.json();
    assert.ok(Array.isArray(cfgJson.config.providers));
    assert.equal(typeof cfgJson.workbuddyCli.available, 'boolean');

    const testRes = await fetch(`${base}/api/test-provider`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: 'mock', model: 'mock-deepseek-chat' })
    });
    const testJson = await testRes.json();
    assert.equal(testJson.ok, true);

    const createRes = await fetch(`${base}/api/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'API 测试会话' })
    });
    assert.equal(createRes.status, 201);
    const { session } = await createRes.json();
    assert.ok(session.id);

    for (const staticPath of ['/', '/styles.css', '/app.js']) {
      const r = await fetch(`${base}${staticPath}`);
      assert.equal(r.status, 200);
      const body = await r.text();
      assert.ok(body.length > 100);
    }

    const delRes = await fetch(`${base}/api/sessions/${session.id}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    cleanupDir(dir);
  }
});

test('default config includes 2026 mainstream presets (Gemini 4, OpenAI GPT-6, Anthropic Claude 5, DeepSeek V4)', () => {
  const dir = makeTempDir();
  try {
    const store = new ConfigStore(dir);
    const cfg = store.getConfig();
    const byId = new Map(cfg.providers.map((p) => [p.id, p]));

    assert.ok(byId.get('gemini').models.includes('gemini-4-carbon'));
    assert.ok(byId.get('gemini').models.includes('gemini-4-neon'));
    assert.ok(byId.get('gemini').models.includes('gemini-3.8-flash'));
    assert.ok(byId.get('openai').models.includes('gpt-6.3-astra'));
    assert.ok(byId.get('anthropic').models.includes('claude-opus-5-6'));
    assert.ok(byId.get('deepseek').models.includes('deepseek-v4-pro'));
    assert.ok(byId.get('deepseek').models.includes('deepseek-flash'));
  } finally {
    cleanupDir(dir);
  }
});

test('legacy config.json auto-migrates new providers and presets while preserving API keys', () => {
  const dir = makeTempDir();
  try {
    const legacy = {
      providers: [
        {
          id: 'gemini',
          name: 'Google Gemini API',
          type: 'gemini',
          enabled: true,
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          apiKey: 'AIzaTestKey12345',
          models: ['gemini-2.5-pro', 'my-custom-gemini']
        },
        {
          id: 'deepseek',
          name: 'DeepSeek 官方 API',
          type: 'openai-compat',
          enabled: true,
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'sk-ds-999999',
          models: ['deepseek-chat', 'deepseek-reasoner']
        }
      ]
    };
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(legacy, null, 2), 'utf8');

    const store = new ConfigStore(dir);
    const gemini = store.getProvider('gemini');
    assert.equal(gemini.apiKey, 'AIzaTestKey12345');
    assert.ok(gemini.models.includes('gemini-4-carbon'));
    assert.ok(gemini.models.includes('my-custom-gemini'));

    const deepseek = store.getProvider('deepseek');
    assert.equal(deepseek.apiKey, 'sk-ds-999999');
    assert.ok(deepseek.models.includes('deepseek-v4-pro'));
    assert.ok(deepseek.models.includes('deepseek-flash'));
    assert.ok(!deepseek.models.includes('deepseek-chat'));

    assert.ok(store.getProvider('openai'));
    assert.ok(store.getProvider('anthropic'));
  } finally {
    cleanupDir(dir);
  }
});

test('POST /api/providers/fetch-models parses Gemini and OpenAI-compatible /models responses and saves them', async () => {
  const http = require('node:http');
  const mockUpstream = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url.startsWith('/v1beta/models')) {
      res.end(JSON.stringify({
        models: [
          { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] }
        ]
      }));
    } else if (req.url.startsWith('/v1/models')) {
      res.end(JSON.stringify({
        data: [
          { id: 'gpt-4o-mini' },
          { id: 'gpt-6.3-astra' },
          { id: 'gpt-6.2-sol' }
        ]
      }));
    } else {
      res.end('{}');
    }
  });
  await new Promise((resolve) => mockUpstream.listen(0, '127.0.0.1', resolve));
  const upPort = mockUpstream.address().port;

  const dir = makeTempDir();
  const { server, configStore } = createApp({ dataDir: dir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const cur = configStore.getConfig();
    configStore.updateConfig({
      providers: cur.providers.map((p) => {
        if (p.id === 'gemini') return { ...p, baseUrl: `http://127.0.0.1:${upPort}/v1beta`, apiKey: 'test-gem-key' };
        if (p.id === 'openai') return { ...p, baseUrl: `http://127.0.0.1:${upPort}/v1`, apiKey: 'test-oa-key' };
        return p;
      })
    });

    const gemRes = await fetch(`${base}/api/providers/fetch-models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: 'gemini', save: true })
    });
    const gemJson = await gemRes.json();
    assert.equal(gemJson.ok, true);
    assert.deepEqual(gemJson.models, ['gemini-4-neon', 'gemini-2.5-flash']);
    assert.deepEqual(configStore.getProvider('gemini').models, ['gemini-4-neon', 'gemini-2.5-flash']);

    const oaRes = await fetch(`${base}/api/providers/fetch-models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: 'openai', save: true })
    });
    const oaJson = await oaRes.json();
    assert.equal(oaJson.ok, true);
    assert.deepEqual(oaJson.models, ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-4o-mini']);
    assert.deepEqual(configStore.getProvider('openai').models, ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-4o-mini']);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => mockUpstream.close(resolve));
    cleanupDir(dir);
  }
});

test('Bridge API supports external commander start -> direct parallel dispatch -> complete', async () => {
  const dir = makeTempDir();
  const { server, configStore } = createApp({ dataDir: dir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const cfg = configStore.getConfig();
    configStore.updateConfig({
      subAgents: cfg.subAgents.map((s) => ({ ...s, providerId: 'mock', model: 'mock-deepseek-flash' }))
    });

    const info = await (await fetch(`${base}/api/bridge/info`)).json();
    assert.ok(info.mcpScriptPath.endsWith('mcp-server.js'));
    assert.ok(info.subAgents.length >= 2);

    const startRes = await fetch(`${base}/api/bridge/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Antigravity 桥接测试', userPrompt: '让两个子 AI 并行分析任务' })
    });
    assert.equal(startRes.status, 201);
    const { sessionId, runId } = await startRes.json();

    const dispRes = await fetch(`${base}/api/bridge/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        runId,
        thought: '拆解为代码实现与质检审查两路并行',
        tasks: [
          { agentId: 'sub-coder', title: '实现示例', instruction: '写出核心函数' },
          { agentId: 'sub-reviewer', title: '边界审查', instruction: '找出风险点' }
        ],
        wait: true
      })
    });
    assert.equal(dispRes.status, 200);
    const dispJson = await dispRes.json();
    assert.equal(dispJson.tasks.length, 2);
    assert.ok(dispJson.tasks.every((t) => t.status === 'done' && t.output.length > 0));
    assert.equal(dispJson.usage.main.calls, 0);
    assert.equal(dispJson.usage.sub.calls, 2);

    const compRes = await fetch(`${base}/api/bridge/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId,
        runId,
        thought: '已完成核验',
        summary: '最终汇总结论 OK'
      })
    });
    assert.equal(compRes.status, 200);

    const saved = configStore.getSession(sessionId);
    const run = saved.runs.find((r) => r.id === runId);
    assert.equal(run.status, 'completed');
    assert.equal(run.finalSummary, '最终汇总结论 OK');
    assert.equal(run.rounds.length, 2);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    cleanupDir(dir);
  }
});

test('mcp-server.js handles JSON-RPC initialize, tools/list, and tools/call against Studio HTTP API', async () => {
  const { spawn } = require('node:child_process');
  const dir = makeTempDir();
  const { server, configStore } = createApp({ dataDir: dir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const studioUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const cfg = configStore.getConfig();
    configStore.updateConfig({
      subAgents: cfg.subAgents.map((s) => ({ ...s, providerId: 'mock', model: 'mock-deepseek-flash' }))
    });

    const mcpPath = path.resolve(__dirname, '..', 'mcp-server.js');
    const child = spawn(process.execPath, [mcpPath], {
      env: { ...process.env, STUDIO_URL: studioUrl },
      stdio: ['pipe', 'pipe', 'pipe']
    });

    const responses = [];
    let buf = '';
    const waitForCount = (count) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${count} MCP responses, got ${responses.length}`)), 8000);
      const check = () => {
        if (responses.length >= count) {
          clearTimeout(timer);
          resolve();
        } else {
          setTimeout(check, 20);
        }
      };
      check();
    });

    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() || '';
      for (const l of lines) {
        if (l.trim()) responses.push(JSON.parse(l));
      }
    });

    const sendRpc = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);

    sendRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
    sendRpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
    sendRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    sendRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'studio_list_subagents', arguments: {} } });
    sendRpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'studio_dispatch_subagents',
        arguments: {
          userPrompt: 'MCP 派单测试',
          tasks: [{ agentId: 'sub-coder', title: '测试编码', instruction: '输出 hello' }]
        }
      }
    });

    await waitForCount(4);
    child.stdin.end();

    assert.equal(responses[0].result.serverInfo.name, 'multi-agent-studio');
    assert.ok(responses[1].result.tools.some((t) => t.name === 'studio_dispatch_subagents'));
    const listData = JSON.parse(responses[2].result.content[0].text);
    assert.ok(listData.subAgents.length >= 2);
    const dispData = JSON.parse(responses[3].result.content[0].text);
    assert.equal(dispData.tasks[0].status, 'done');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    cleanupDir(dir);
  }
});

test('MAX_SUB_TOOL_STEPS is 100 and extractToolEventsFromCliEvent parses tool_use and tool_result', () => {
  const { MAX_SUB_TOOL_STEPS } = require('../src/orchestrator');
  const { extractToolEventsFromCliEvent } = require('../src/providers/codebuddyCli');

  assert.equal(MAX_SUB_TOOL_STEPS, 100);

  const startEvents = extractToolEventsFromCliEvent({
    type: 'assistant',
    message: {
      content: [
        { type: 'tool_use', id: 'call_1', name: 'Read', input: { file_path: 'src/app.js' } }
      ]
    }
  });
  assert.equal(startEvents.length, 1);
  assert.equal(startEvents[0].phase, 'start');
  assert.equal(startEvents[0].id, 'call_1');
  assert.equal(startEvents[0].tool, 'Read');
  assert.match(startEvents[0].summary, /读取.*src\/app\.js/);

  const doneEvents = extractToolEventsFromCliEvent({
    type: 'user',
    message: {
      content: [
        { type: 'tool_result', tool_use_id: 'call_1', content: [{ type: 'text', text: 'line 1 content' }], is_error: false }
      ]
    }
  });
  assert.equal(doneEvents.length, 1);
  assert.equal(doneEvents[0].phase, 'done');
  assert.equal(doneEvents[0].id, 'call_1');
  assert.equal(doneEvents[0].isError, false);
  assert.equal(doneEvents[0].output, 'line 1 content');
});

test('dispatchDirect passes workspaceDir and readOnly through to tasks even when global workspace is off', async () => {
  const dir = makeTempDir();
  try {
    const store = new ConfigStore(dir);
    const cfg = store.getConfig();
    store.updateConfig({
      workspace: { ...cfg.workspace, enabled: false },
      subAgents: cfg.subAgents.map((s) => ({ ...s, providerId: 'mock', model: 'mock-deepseek-flash' }))
    });
    const orch = new Orchestrator(store);
    const res = await orch.dispatchDirect({
      userPrompt: '只读检查项目目录',
      workspaceDir: dir,
      readOnly: true,
      tasks: [{ agentId: 'sub-coder', title: '检查文件', instruction: '列出信息' }],
      wait: true
    });
    assert.equal(res.tasks.length, 1);
    assert.equal(res.tasks[0].allowWorkspace, true);
    assert.equal(res.tasks[0].workspaceDir, dir);
    assert.equal(res.tasks[0].readOnly, true);
    assert.equal(res.tasks[0].status, 'done');
  } finally {
    cleanupDir(dir);
  }
});
