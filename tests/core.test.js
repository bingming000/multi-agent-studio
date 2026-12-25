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
