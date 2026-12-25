'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { DEFAULT_DATA_DIR } = require('../configStore');

const OFFICIAL_CLI = 'G:\\AI\\tools\\codebuddy-cli\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy';
const WORKBUDDY_VERSIONS_ROOT = 'G:\\ruanjian\\work Buddy\\WorkBuddy\\versions';
const DEFAULT_CBC_HOME = 'G:\\AI\\codebuddy-data\\home';
const DISALLOWED_TOOLS = 'Agent,Bash,PowerShell,Edit,Write,NotebookEdit,WebFetch,WebSearch,Read,Glob,Grep';

function resolveCodeBuddyBin() {
  if (fs.existsSync(OFFICIAL_CLI)) {
    return OFFICIAL_CLI;
  }
  try {
    if (fs.existsSync(WORKBUDDY_VERSIONS_ROOT)) {
      const dirs = fs.readdirSync(WORKBUDDY_VERSIONS_ROOT, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .reverse();
      for (const dir of dirs) {
        const candidate = path.join(WORKBUDDY_VERSIONS_ROOT, dir, 'resources', 'app.asar.unpacked', 'cli', 'bin', 'codebuddy');
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
  } catch {
    // ignore lookup error
  }
  return null;
}

function getWorkBuddyStatus() {
  const binPath = resolveCodeBuddyBin();
  return {
    available: Boolean(binPath),
    binPath: binPath || null,
    cbcHome: DEFAULT_CBC_HOME
  };
}

function buildFlatPrompt(messages) {
  const list = Array.isArray(messages) ? messages : [];
  if (list.length === 1 && list[0].role === 'user') {
    return String(list[0].content || '');
  }
  return list.map((m) => {
    const label = m.role === 'assistant' ? '助手上一轮回复' : (m.role === 'system' ? '系统补充' : '用户/指挥指令');
    return `【${label}】\n${String(m.content || '')}`;
  }).join('\n\n---\n\n');
}

function summarizeCliTool(name, input = {}) {
  const inp = input && typeof input === 'object' ? input : {};
  switch (name) {
    case 'Read':
      return `读取 ${inp.file_path || inp.path || '文件'}`;
    case 'Edit':
      return `编辑 ${inp.file_path || inp.path || '文件'}`;
    case 'Write':
      return `写入 ${inp.file_path || inp.path || '文件'}`;
    case 'Glob':
      return `查找文件 ${inp.pattern || ''}`.trim();
    case 'Grep':
      return `搜索内容 ${inp.pattern || ''}`.trim();
    case 'Bash':
    case 'PowerShell':
      return `执行命令: ${String(inp.command || '').slice(0, 80)}`;
    default:
      return `调用 ${name}`;
  }
}

function flattenToolResultContent(content) {
  let raw = '';
  if (typeof content === 'string') {
    raw = content;
  } else if (Array.isArray(content)) {
    raw = content
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item.text === 'string') return item.text;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  } else if (content !== null && content !== undefined) {
    try { raw = JSON.stringify(content, null, 2); } catch { raw = String(content); }
  }
  const maxBytes = 12 * 1024;
  if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
    return `${raw.slice(0, maxBytes)}\n... [输出已截断]`;
  }
  return raw;
}

function extractToolEventsFromCliEvent(ev) {
  const events = [];
  if (!ev || !ev.message || !Array.isArray(ev.message.content)) return events;
  if (ev.type === 'assistant') {
    for (const block of ev.message.content) {
      if (block && block.type === 'tool_use' && block.name) {
        events.push({
          phase: 'start',
          id: block.id || `cli-${crypto.randomUUID().slice(0, 8)}`,
          tool: block.name,
          args: block.input || {},
          summary: summarizeCliTool(block.name, block.input)
        });
      }
    }
  } else if (ev.type === 'user') {
    for (const block of ev.message.content) {
      if (block && block.type === 'tool_result' && block.tool_use_id) {
        events.push({
          phase: 'done',
          id: block.tool_use_id,
          output: flattenToolResultContent(block.content),
          isError: Boolean(block.is_error)
        });
      }
    }
  }
  return events;
}

function callCodeBuddyCli({ provider, model, systemPrompt, messages, signal, onDelta, onToolEvent, workspaceAccess, dataDir }) {
  return new Promise((resolve, reject) => {
    const binPath = resolveCodeBuddyBin();
    if (!binPath) {
      reject(new Error('未找到本地 WorkBuddy / CodeBuddy CLI，请检查安装路径。'));
      return;
    }

    const cbcHome = (provider && provider.cbcHome) || DEFAULT_CBC_HOME;
    const tmpDir = path.join(dataDir || DEFAULT_DATA_DIR, 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    for (const sub of [
      path.join(cbcHome, 'AppData', 'Local'),
      path.join(cbcHome, 'AppData', 'Roaming'),
      path.join(cbcHome, '.codebuddy'),
      path.join(cbcHome, 'Tmp')
    ]) {
      try { fs.mkdirSync(sub, { recursive: true }); } catch { /* ignore */ }
    }

    const wsMode = (workspaceAccess && workspaceAccess.mode) || 'none';
    const wsCwd = (workspaceAccess && workspaceAccess.cwd && fs.existsSync(workspaceAccess.cwd))
      ? workspaceAccess.cwd
      : undefined;

    let sysFile = null;
    const args = [
      binPath,
      '-p',
      '--model', model || 'deepseek-v4.1-flash',
      '--output-format', 'stream-json',
      '--verbose'
    ];

    if (wsMode === 'readonly') {
      args.push('--permission-mode', 'bypassPermissions');
      if (wsCwd) args.push('--add-dir', wsCwd);
      args.push('--allowedTools', 'Read', 'Glob', 'Grep');
      args.push('--disallowedTools', 'Agent,Bash,PowerShell,Edit,Write,NotebookEdit,WebFetch,WebSearch');
    } else if (wsMode === 'full') {
      args.push('--permission-mode', 'bypassPermissions');
      if (wsCwd) args.push('--add-dir', wsCwd);
      args.push('--allowedTools', 'Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'PowerShell');
      args.push('--disallowedTools', 'Agent,WebFetch,WebSearch');
    } else {
      args.push('--disallowedTools', DISALLOWED_TOOLS);
    }

    if (systemPrompt && String(systemPrompt).trim()) {
      sysFile = path.join(tmpDir, `sys-${crypto.randomUUID()}.txt`);
      fs.writeFileSync(sysFile, String(systemPrompt), 'utf8');
      args.push('--system-prompt-file', sysFile);
    }

    const env = {
      ...process.env,
      NODE_OPTIONS: '',
      USERPROFILE: cbcHome,
      HOME: cbcHome,
      LOCALAPPDATA: path.join(cbcHome, 'AppData', 'Local'),
      APPDATA: path.join(cbcHome, 'AppData', 'Roaming'),
      TEMP: path.join(cbcHome, 'Tmp'),
      TMP: path.join(cbcHome, 'Tmp'),
      CODEBUDDY_CONFIG_DIR: path.join(cbcHome, '.codebuddy')
    };

    const startTime = Date.now();
    const spawnOpts = {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true
    };
    if (wsCwd) spawnOpts.cwd = wsCwd;
    const child = spawn(process.execPath, args, spawnOpts);

    let settled = false;
    let stdoutBuf = '';
    let stderrBuf = '';
    let fullText = '';
    let fullReasoning = '';
    let finalResultText = '';
    let usage = {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0
    };
    let durationMs = 0;

    const cleanup = () => {
      if (sysFile) {
        try { fs.unlinkSync(sysFile); } catch { /* ignore */ }
        sysFile = null;
      }
      if (signal && abortHandler) {
        signal.removeEventListener('abort', abortHandler);
      }
    };

    const abortHandler = () => {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
      if (!settled) {
        settled = true;
        cleanup();
        const err = new Error('请求已被用户停止');
        err.name = 'AbortError';
        reject(err);
      }
    };

    if (signal) {
      if (signal.aborted) {
        abortHandler();
        return;
      }
      signal.addEventListener('abort', abortHandler, { once: true });
    }

    const processLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
        for (const block of ev.message.content) {
          if (block.type === 'thinking' && block.thinking) {
            fullReasoning += block.thinking;
            if (onDelta) onDelta({ type: 'reasoning', text: block.thinking });
          } else if (block.type === 'text' && block.text) {
            fullText += block.text;
            if (onDelta) onDelta({ type: 'text', text: block.text });
          }
        }
        if (onToolEvent) {
          for (const te of extractToolEventsFromCliEvent(ev)) {
            onToolEvent(te);
          }
        }
        if (ev.message.usage) {
          usage = {
            inputTokens: Number(ev.message.usage.input_tokens || usage.inputTokens),
            outputTokens: Number(ev.message.usage.output_tokens || usage.outputTokens),
            cacheReadTokens: Number(ev.message.usage.cache_read_input_tokens || usage.cacheReadTokens)
          };
        }
      } else if (ev.type === 'user' && onToolEvent) {
        for (const te of extractToolEventsFromCliEvent(ev)) {
          onToolEvent(te);
        }
      } else if (ev.type === 'result') {
        if (ev.is_error) {
          stderrBuf += `\n${ev.result || 'CodeBuddy CLI returned error'}`;
        }
        if (typeof ev.result === 'string' && ev.result.length > 0) {
          finalResultText = ev.result;
        }
        if (ev.usage) {
          usage = {
            inputTokens: Number(ev.usage.input_tokens || usage.inputTokens),
            outputTokens: Number(ev.usage.output_tokens || usage.outputTokens),
            cacheReadTokens: Number(ev.usage.cache_read_input_tokens || usage.cacheReadTokens)
          };
        }
        if (ev.modelUsage && ev.modelUsage[model]) {
          const mu = ev.modelUsage[model];
          if (typeof mu.inputTokens === 'number') {
            usage.inputTokens = Math.max(usage.inputTokens, mu.inputTokens + Number(mu.cacheReadInputTokens || 0));
          }
          if (typeof mu.outputTokens === 'number') {
            usage.outputTokens = Math.max(usage.outputTokens, mu.outputTokens);
          }
          if (typeof mu.cacheReadInputTokens === 'number') {
            usage.cacheReadTokens = Math.max(usage.cacheReadTokens, mu.cacheReadInputTokens);
          }
        }
        durationMs = Number(ev.duration_ms || 0);
      }
    };

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        processLine(line);
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`启动 WorkBuddy CLI 失败: ${err.message}`));
    });

    child.on('close', (code) => {
      if (stdoutBuf.trim()) processLine(stdoutBuf);
      if (settled) return;
      settled = true;
      cleanup();

      const text = finalResultText || fullText;
      if (code !== 0 && !text) {
        reject(new Error(`WorkBuddy CLI 退出码 ${code}: ${stderrBuf.trim() || '未知错误'}`));
        return;
      }
      if (!text && stderrBuf.trim()) {
        reject(new Error(`WorkBuddy CLI 调用失败: ${stderrBuf.trim()}`));
        return;
      }

      resolve({
        text: text || '',
        reasoning: fullReasoning || '',
        usage,
        latencyMs: durationMs || (Date.now() - startTime),
        providerId: provider.id,
        model
      });
    });

    const prompt = buildFlatPrompt(messages);
    child.stdin.write(prompt, 'utf8');
    child.stdin.end();
  });
}

function fetchCodeBuddyModels(provider) {
  return new Promise((resolve, reject) => {
    const binPath = resolveCodeBuddyBin();
    if (!binPath) {
      reject(new Error('未找到本地 WorkBuddy / CodeBuddy CLI，请检查安装路径。'));
      return;
    }
    const cbcHome = (provider && provider.cbcHome) || DEFAULT_CBC_HOME;
    const env = {
      ...process.env,
      NODE_OPTIONS: '',
      USERPROFILE: cbcHome,
      HOME: cbcHome,
      LOCALAPPDATA: path.join(cbcHome, 'AppData', 'Local'),
      APPDATA: path.join(cbcHome, 'AppData', 'Roaming'),
      TEMP: path.join(cbcHome, 'Tmp'),
      TMP: path.join(cbcHome, 'Tmp'),
      CODEBUDDY_CONFIG_DIR: path.join(cbcHome, '.codebuddy')
    };
    const child = spawn(process.execPath, [binPath, '--help'], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString('utf8'); });
    child.on('error', (e) => reject(new Error(`调用 CLI 失败: ${e.message}`)));
    child.on('close', (code) => {
      const m = out.match(/Currently supported:\s*\(([^)]+)\)/i);
      if (!m) {
        reject(new Error(code !== 0 ? `CLI 退出码 ${code}: ${err.trim()}` : '未在 CLI --help 输出中解析到模型列表。'));
        return;
      }
      const models = m[1]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const unique = Array.from(new Set(models));
      const preferred = ['deepseek-v4-pro', 'deepseek-v4.1-flash', 'qwen4-max', 'kimi-k3.1-pro', 'kimi-k3.2-flash', 'glm-5.4', 'glm-5.3-flash', 'minimax-m4', 'hy4.1-flash'];
      unique.sort((a, b) => {
        const ia = preferred.indexOf(a);
        const ib = preferred.indexOf(b);
        if (ia !== -1 && ib !== -1) return ia - ib;
        if (ia !== -1) return -1;
        if (ib !== -1) return 1;
        return a.localeCompare(b);
      });
      resolve(unique);
    });
  });
}

module.exports = {
  callCodeBuddyCli,
  fetchCodeBuddyModels,
  resolveCodeBuddyBin,
  getWorkBuddyStatus,
  summarizeCliTool,
  extractToolEventsFromCliEvent,
  DISALLOWED_TOOLS
};
