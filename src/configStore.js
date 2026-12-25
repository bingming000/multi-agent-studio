'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_DATA_DIR = path.join(__dirname, '..', 'data');

function createDefaultConfig() {
  return {
    providers: [
      {
        id: 'workbuddy-cli',
        name: 'WorkBuddy / CodeBuddy (本地已登录)',
        type: 'codebuddy-cli',
        enabled: true,
        cbcHome: 'G:\\AI\\codebuddy-data\\home',
        baseUrl: '',
        apiKey: '',
        models: [
          'deepseek-v4-pro',
          'deepseek-v4.1-flash',
          'qwen4-max',
          'kimi-k3.1-pro',
          'kimi-k3.2-flash',
          'glm-5.4',
          'glm-5.3-flash',
          'minimax-m4',
          'hy4.1-flash',
          'step-5',
          'mimo-v2.6-pro'
        ]
      },
      {
        id: 'gemini',
        name: 'Google Gemini API',
        type: 'gemini',
        enabled: true,
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: '',
        models: [
          'gemini-4-carbon',
          'gemini-4-neon',
          'gemini-4-hydrogen',
          'gemini-helium',
          'gemini-3.8-flash',
          'gemini-2.5-pro',
          'gemini-2.5-flash'
        ]
      },
      {
        id: 'openai',
        name: 'OpenAI 官方 API',
        type: 'openai-compat',
        enabled: true,
        baseUrl: 'https://api.openai.com/v1',
        apiKey: '',
        models: [
          'gpt-6.3-astra',
          'gpt-6.2-sol',
          'gpt-6.1-terra',
          'gpt-6-luna'
        ]
      },
      {
        id: 'anthropic',
        name: 'Anthropic Claude API',
        type: 'anthropic',
        enabled: true,
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: '',
        models: [
          'claude-opus-5-6',
          'claude-sonnet-5-6',
          'claude-fable-5-2',
          'claude-haiku-5-5'
        ]
      },
      {
        id: 'deepseek',
        name: 'DeepSeek 官方 API',
        type: 'openai-compat',
        enabled: true,
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: '',
        models: [
          'deepseek-v4-pro',
          'deepseek-flash',
          'deepseek-v4.1-flash'
        ]
      },
      {
        id: 'openai-compat',
        name: '自定义中转站 / OpenRouter / Ollama',
        type: 'openai-compat',
        enabled: true,
        baseUrl: 'https://openrouter.ai/api/v1',
        apiKey: '',
        models: [
          'google/gemini-4-carbon',
          'google/gemini-4-neon',
          'google/gemini-3.8-flash',
          'openai/gpt-6.3-astra',
          'openai/gpt-6.2-sol',
          'anthropic/claude-opus-5-6',
          'anthropic/claude-sonnet-5-6',
          'deepseek/deepseek-v4-pro',
          'deepseek/deepseek-flash'
        ]
      },
      {
        id: 'mock',
        name: '演示模拟模式 (无需 Key)',
        type: 'mock',
        enabled: true,
        baseUrl: '',
        apiKey: '',
        models: [
          'mock-gemini-4-neon',
          'mock-deepseek-flash',
          'mock-claude-sonnet',
          'mock-gpt-6'
        ]
      }
    ],
    mainAgent: {
      id: 'main',
      name: '总指挥 AI',
      role: 'Orchestrator',
      icon: '👑',
      color: '#f59e0b',
      providerId: 'workbuddy-cli',
      model: 'deepseek-v4-pro',
      systemPrompt: '你是主指挥官 AI，擅长将复杂任务拆解并合理分配给最合适、高性价比的子 AI 执行，审核结果并最终汇总。',
      temperature: 0.3
    },
    subAgents: [
      {
        id: 'sub-coder',
        name: '代码工程师',
        role: 'Coder',
        icon: '💻',
        color: '#38bdf8',
        providerId: 'workbuddy-cli',
        model: 'deepseek-v4.1-flash',
        enabled: true,
        description: '擅长编写高质量代码、重构脚本、实现功能与工作区文件操作',
        systemPrompt: '你是资深开发工程师，输出精准、可直接运行的代码和清晰实现说明。'
      },
      {
        id: 'sub-analyst',
        name: '架构与方案分析师',
        role: 'Analyst',
        icon: '🧠',
        color: '#a78bfa',
        providerId: 'workbuddy-cli',
        model: 'kimi-k3.2-flash',
        enabled: true,
        description: '擅长需求拆解、技术选型、方案对比与文档撰写',
        systemPrompt: '你是技术架构与需求分析师，逻辑清晰、结构化强，善于权衡利弊。'
      },
      {
        id: 'sub-reviewer',
        name: '质检与审查员',
        role: 'Reviewer',
        icon: '🛡️',
        color: '#34d399',
        providerId: 'workbuddy-cli',
        model: 'deepseek-v4.1-flash',
        enabled: true,
        description: '擅长代码审查、发现边界 bug、安全问题并提出改进意见',
        systemPrompt: '你是严格的代码与方案审查专家，擅长找出潜在缺陷、逻辑漏洞和可优化点。'
      }
    ],
    workspace: {
      enabled: false,
      rootDir: 'g:\\AI\\.gemini',
      requireApproval: true,
      maxRounds: 6
    }
  };
}

function maskApiKey(key) {
  if (!key || typeof key !== 'string') return '';
  if (key.length <= 8) return '****';
  return `${key.slice(0, 4)}...${key.slice(-4)}`;
}

function isMaskedPlaceholder(value) {
  if (typeof value !== 'string') return false;
  return value === '****' || /^[A-Za-z0-9_-]{3,6}\.\.\.[A-Za-z0-9_-]{3,6}$/.test(value);
}

class ConfigStore {
  constructor(dataDir = DEFAULT_DATA_DIR) {
    this.dataDir = dataDir;
    this.configPath = path.join(dataDir, 'config.json');
    this.sessionsPath = path.join(dataDir, 'sessions.json');
    this.ensureDirs();
    this.config = this._loadConfig();
    this.sessions = this._loadSessions();
  }

  ensureDirs() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(path.join(this.dataDir, 'tmp'), { recursive: true });
  }

  _readJsonSafe(filePath, fallback) {
    try {
      if (!fs.existsSync(filePath)) return fallback;
      const raw = fs.readFileSync(filePath, 'utf8');
      if (!raw.trim()) return fallback;
      return JSON.parse(raw);
    } catch {
      return fallback;
    }
  }

  _writeJsonAtomic(filePath, data) {
    this.ensureDirs();
    const tmpPath = `${filePath}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  }

  _loadConfig() {
    const defaults = createDefaultConfig();
    const loaded = this._readJsonSafe(this.configPath, null);
    if (!loaded || typeof loaded !== 'object') {
      this._writeJsonAtomic(this.configPath, defaults);
      return defaults;
    }
    const mergedProviders = Array.isArray(loaded.providers) && loaded.providers.length > 0
      ? loaded.providers
      : defaults.providers;
    const cfg = {
      providers: mergedProviders,
      mainAgent: { ...defaults.mainAgent, ...(loaded.mainAgent || {}) },
      subAgents: Array.isArray(loaded.subAgents) ? loaded.subAgents : defaults.subAgents,
      workspace: { ...defaults.workspace, ...(loaded.workspace || {}) }
    };
    this.config = cfg;
    this.mergeDefaultPresets(true);
    return this.config;
  }

  mergeDefaultPresets(persist = true) {
    const defaults = createDefaultConfig();
    let changed = false;
    const byId = new Map(this.config.providers.map((p) => [p.id, p]));

    for (const def of defaults.providers) {
      const existing = byId.get(def.id);
      if (!existing) {
        this.config.providers.push(structuredClone(def));
        changed = true;
        continue;
      }

      const currentModels = Array.isArray(existing.models) ? existing.models : [];
      let nextModels = [...currentModels];

      // Replace retired DeepSeek legacy alias pair only if untouched
      if (
        def.id === 'deepseek' &&
        nextModels.length === 2 &&
        nextModels.includes('deepseek-chat') &&
        nextModels.includes('deepseek-reasoner')
      ) {
        nextModels = [];
        changed = true;
      }

      const missing = def.models.filter((m) => !nextModels.includes(m));
      if (missing.length > 0) {
        nextModels = [...missing, ...nextModels];
        changed = true;
      }
      existing.models = nextModels;
    }

    if (changed && persist) {
      this._writeJsonAtomic(this.configPath, this.config);
    }
    return changed;
  }

  _loadSessions() {
    const list = this._readJsonSafe(this.sessionsPath, []);
    return Array.isArray(list) ? list : [];
  }

  getConfig() {
    return structuredClone(this.config);
  }

  getSanitizedConfig() {
    const cfg = structuredClone(this.config);
    cfg.providers = cfg.providers.map((p) => {
      const hasKey = Boolean(p.apiKey && String(p.apiKey).trim().length > 0);
      return {
        ...p,
        apiKey: hasKey ? maskApiKey(p.apiKey) : '',
        hasKey
      };
    });
    return cfg;
  }

  updateConfig(patch) {
    if (!patch || typeof patch !== 'object') return this.getSanitizedConfig();

    if (Array.isArray(patch.providers)) {
      const existingById = new Map(this.config.providers.map((p) => [p.id, p]));
      this.config.providers = patch.providers.map((incoming) => {
        const prev = existingById.get(incoming.id);
        let apiKey = prev ? (prev.apiKey || '') : '';
        if (typeof incoming.apiKey === 'string') {
          if (incoming.apiKey === '') {
            // Explicit empty clears key only if clearApiKey is true or incoming had no previous key
            if (incoming.clearApiKey === true) {
              apiKey = '';
            }
          } else if (!isMaskedPlaceholder(incoming.apiKey)) {
            apiKey = incoming.apiKey.trim();
          }
        }
        const models = Array.isArray(incoming.models)
          ? incoming.models.map((m) => String(m).trim()).filter(Boolean)
          : (prev ? prev.models : []);
        const { hasKey: _ignoreHasKey, clearApiKey: _ignoreClear, ...rest } = incoming;
        return {
          ...(prev || {}),
          ...rest,
          models,
          apiKey
        };
      });
    }

    if (patch.mainAgent && typeof patch.mainAgent === 'object') {
      this.config.mainAgent = {
        ...this.config.mainAgent,
        ...patch.mainAgent
      };
    }

    if (Array.isArray(patch.subAgents)) {
      this.config.subAgents = patch.subAgents.map((s) => ({
        id: s.id || `sub-${crypto.randomUUID().slice(0, 8)}`,
        name: String(s.name || '未命名子 AI').trim(),
        role: String(s.role || 'Worker').trim(),
        icon: String(s.icon || '🤖'),
        color: String(s.color || '#60a5fa'),
        providerId: s.providerId || 'workbuddy-cli',
        model: s.model || 'deepseek-v4.1-flash',
        enabled: s.enabled !== false,
        description: String(s.description || '').trim(),
        systemPrompt: String(s.systemPrompt || '').trim()
      }));
    }

    if (patch.workspace && typeof patch.workspace === 'object') {
      const maxRounds = Number(patch.workspace.maxRounds);
      this.config.workspace = {
        ...this.config.workspace,
        ...patch.workspace,
        enabled: Boolean(patch.workspace.enabled ?? this.config.workspace.enabled),
        requireApproval: patch.workspace.requireApproval !== undefined
          ? Boolean(patch.workspace.requireApproval)
          : this.config.workspace.requireApproval,
        rootDir: typeof patch.workspace.rootDir === 'string' && patch.workspace.rootDir.trim()
          ? patch.workspace.rootDir.trim()
          : this.config.workspace.rootDir,
        maxRounds: Number.isFinite(maxRounds) && maxRounds >= 1 && maxRounds <= 20
          ? Math.floor(maxRounds)
          : this.config.workspace.maxRounds
      };
    }

    this._writeJsonAtomic(this.configPath, this.config);
    return this.getSanitizedConfig();
  }

  getProvider(providerId) {
    return this.config.providers.find((p) => p.id === providerId) || null;
  }

  listSessions() {
    return this.sessions
      .slice()
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map((s) => ({
        id: s.id,
        title: s.title,
        status: s.status,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        runCount: Array.isArray(s.runs) ? s.runs.length : 0,
        usage: s.usage || { main: emptyUsage(), sub: emptyUsage() }
      }));
  }

  getSession(id) {
    const s = this.sessions.find((x) => x.id === id);
    return s ? structuredClone(s) : null;
  }

  createSession(title = '新指挥任务') {
    const now = Date.now();
    const session = {
      id: `sess-${crypto.randomUUID().slice(0, 10)}`,
      title: String(title || '新指挥任务').trim().slice(0, 80),
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      runs: [],
      usage: {
        main: emptyUsage(),
        sub: emptyUsage(),
        byAgent: {}
      }
    };
    this.sessions.unshift(session);
    this._writeJsonAtomic(this.sessionsPath, this.sessions);
    return structuredClone(session);
  }

  saveSession(session) {
    if (!session || !session.id) return null;
    session.updatedAt = Date.now();
    const idx = this.sessions.findIndex((x) => x.id === session.id);
    if (idx >= 0) {
      this.sessions[idx] = structuredClone(session);
    } else {
      this.sessions.unshift(structuredClone(session));
    }
    this._writeJsonAtomic(this.sessionsPath, this.sessions);
    return structuredClone(session);
  }

  deleteSession(id) {
    const before = this.sessions.length;
    this.sessions = this.sessions.filter((x) => x.id !== id);
    if (this.sessions.length !== before) {
      this._writeJsonAtomic(this.sessionsPath, this.sessions);
      return true;
    }
    return false;
  }
}

function emptyUsage() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    calls: 0,
    latencyMs: 0
  };
}

module.exports = {
  ConfigStore,
  createDefaultConfig,
  maskApiKey,
  isMaskedPlaceholder,
  emptyUsage,
  DEFAULT_DATA_DIR
};
