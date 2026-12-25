'use strict';

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { ConfigStore } = require('./src/configStore');
const { Orchestrator } = require('./src/orchestrator');
const { testProviderConnection, fetchProviderModels, getWorkBuddyStatus } = require('./src/providers');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function readBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('JSON 格式无效'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function createApp({ dataDir } = {}) {
  const configStore = new ConfigStore(dataDir);
  const orchestrator = new Orchestrator(configStore);
  const publicDir = path.join(__dirname, 'public');
  const sseClients = new Set();

  orchestrator.on('event', (payload) => {
    const msg = `data: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try {
        client.write(msg);
      } catch {
        sseClients.delete(client);
      }
    }
  });

  const heartbeat = setInterval(() => {
    for (const client of sseClients) {
      try {
        client.write(': ping\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, 15000);
  heartbeat.unref?.();

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
    const method = req.method || 'GET';

    try {
      // SSE Events
      if (pathname === '/api/events' && method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no'
        });
        res.write(`data: ${JSON.stringify({
          type: 'connected',
          timestamp: Date.now(),
          data: { pendingApprovals: orchestrator.approvalManager.listPending() }
        })}\n\n`);
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      // Config APIs
      if (pathname === '/api/config' && method === 'GET') {
        sendJson(res, 200, {
          config: configStore.getSanitizedConfig(),
          workbuddyCli: getWorkBuddyStatus()
        });
        return;
      }

      if (pathname === '/api/config' && method === 'PUT') {
        const body = await readBody(req);
        const updated = configStore.updateConfig(body);
        sendJson(res, 200, {
          config: updated,
          workbuddyCli: getWorkBuddyStatus()
        });
        return;
      }

      if (pathname === '/api/test-provider' && method === 'POST') {
        const body = await readBody(req);
        const provider = configStore.getProvider(body.providerId);
        if (!provider) {
          sendJson(res, 404, { ok: false, error: '未找到指定供应商' });
          return;
        }
        const result = await testProviderConnection(provider, body.model, configStore.dataDir);
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/providers/fetch-models' && method === 'POST') {
        const body = await readBody(req);
        const provider = configStore.getProvider(body.providerId);
        if (!provider) {
          sendJson(res, 404, { ok: false, error: '未找到指定供应商' });
          return;
        }
        const result = await fetchProviderModels(provider);
        if (result.ok && result.models.length > 0 && body.save !== false) {
          const cur = configStore.getConfig();
          const nextProviders = cur.providers.map((p) =>
            p.id === provider.id ? { ...p, models: result.models } : p
          );
          const updatedCfg = configStore.updateConfig({ providers: nextProviders });
          sendJson(res, 200, { ...result, config: updatedCfg });
          return;
        }
        sendJson(res, 200, result);
        return;
      }

      if (pathname === '/api/providers/merge-presets' && method === 'POST') {
        configStore.mergeDefaultPresets(true);
        sendJson(res, 200, {
          ok: true,
          config: configStore.getSanitizedConfig()
        });
        return;
      }

      // Bridge APIs (Direct Sub-AI Dispatch & MCP External Commander)
      if (pathname === '/api/bridge/info' && method === 'GET') {
        const addr = server.address();
        const activePort = (addr && typeof addr === 'object' && addr.port) || Number(process.env.PORT || 3890);
        sendJson(res, 200, {
          studioUrl: `http://127.0.0.1:${activePort}`,
          mcpScriptPath: path.resolve(__dirname, 'mcp-server.js'),
          nodePath: process.execPath,
          subAgents: configStore.getConfig().subAgents
        });
        return;
      }

      if (pathname === '/api/bridge/start' && method === 'POST') {
        const body = await readBody(req);
        const result = orchestrator.startExternalRun(body);
        sendJson(res, 201, result);
        return;
      }

      if (pathname === '/api/bridge/dispatch' && method === 'POST') {
        const body = await readBody(req);
        const wait = body.wait !== false;
        const result = await orchestrator.dispatchDirect({
          ...body,
          wait
        });
        sendJson(res, wait ? 200 : 202, result);
        return;
      }

      if (pathname === '/api/bridge/complete' && method === 'POST') {
        const body = await readBody(req);
        const result = orchestrator.completeExternalRun(body);
        sendJson(res, 200, result);
        return;
      }

      // Sessions APIs
      if (pathname === '/api/sessions' && method === 'GET') {
        sendJson(res, 200, { sessions: configStore.listSessions() });
        return;
      }

      if (pathname === '/api/sessions' && method === 'POST') {
        const body = await readBody(req);
        const session = configStore.createSession(body.title || '新指挥任务');
        sendJson(res, 201, { session });
        return;
      }

      const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (sessionMatch) {
        const id = decodeURIComponent(sessionMatch[1]);
        if (method === 'GET') {
          const session = configStore.getSession(id);
          if (!session) {
            sendJson(res, 404, { error: '会话不存在' });
            return;
          }
          sendJson(res, 200, { session });
          return;
        }
        if (method === 'DELETE') {
          const ok = configStore.deleteSession(id);
          sendJson(res, ok ? 200 : 404, { ok });
          return;
        }
      }

      const runMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/run$/);
      if (runMatch && method === 'POST') {
        const sessionId = decodeURIComponent(runMatch[1]);
        const body = await readBody(req);
        const result = await orchestrator.runSession(sessionId, body.prompt);
        sendJson(res, 202, result);
        return;
      }

      const stopMatch = pathname.match(/^\/api\/runs\/([^/]+)\/stop$/);
      if (stopMatch && method === 'POST') {
        const runId = decodeURIComponent(stopMatch[1]);
        const ok = orchestrator.stopRun(runId);
        sendJson(res, 200, { ok });
        return;
      }

      const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)$/);
      if (approvalMatch && method === 'POST') {
        const approvalId = decodeURIComponent(approvalMatch[1]);
        const body = await readBody(req);
        const ok = orchestrator.resolveApproval(approvalId, Boolean(body.approved), body.note || '');
        sendJson(res, ok ? 200 : 404, { ok });
        return;
      }

      // Static files
      if (method === 'GET' || method === 'HEAD') {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const filePath = path.resolve(publicDir, rel);
        if (!filePath.startsWith(path.resolve(publicDir))) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const ext = path.extname(filePath).toLowerCase();
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
            'Cache-Control': 'no-cache'
          });
          if (method === 'HEAD') {
            res.end();
          } else {
            fs.createReadStream(filePath).pipe(res);
          }
          return;
        }
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      sendJson(res, 400, { error: err.message || String(err) });
    }
  });

  return { server, configStore, orchestrator };
}

if (require.main === module) {
  const port = Number(process.env.PORT || 3890);
  const host = '127.0.0.1';
  const { server } = createApp();
  server.listen(port, host, () => {
    const wb = getWorkBuddyStatus();
    console.log('===============================================');
    console.log(`  Multi-Agent Studio 多模型主从指挥台已启动`);
    console.log(`  访问地址: http://${host}:${port}`);
    console.log(`  WorkBuddy CLI: ${wb.available ? '已检测到 (' + wb.binPath + ')' : '未检测到'}`);
    console.log('===============================================');
  });
}

module.exports = { createApp };
