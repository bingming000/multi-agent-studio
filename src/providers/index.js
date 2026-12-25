'use strict';

const { callCodeBuddyCli, fetchCodeBuddyModels, getWorkBuddyStatus } = require('./codebuddyCli');
const { callOpenAICompat, fetchOpenAICompatModels } = require('./openaiCompat');
const { callGeminiApi, fetchGeminiModels } = require('./geminiApi');
const { callAnthropicApi, fetchAnthropicModels } = require('./anthropicApi');
const { callMockProvider } = require('./mockProvider');

async function callModel(options) {
  const { provider } = options;
  if (!provider) {
    throw new Error('未找到对应的模型供应商配置');
  }
  switch (provider.type) {
    case 'codebuddy-cli':
      return callCodeBuddyCli(options);
    case 'gemini':
      return callGeminiApi(options);
    case 'anthropic':
      return callAnthropicApi(options);
    case 'openai-compat':
      return callOpenAICompat(options);
    case 'mock':
      return callMockProvider(options);
    default:
      throw new Error(`不支持的供应商类型: ${provider.type}`);
  }
}

async function fetchProviderModels(provider) {
  if (!provider) {
    return { ok: false, error: '未找到对应的模型供应商配置' };
  }
  try {
    let models = [];
    let source = 'remote';
    switch (provider.type) {
      case 'codebuddy-cli':
        models = await fetchCodeBuddyModels(provider);
        source = 'cli';
        break;
      case 'gemini':
        models = await fetchGeminiModels(provider);
        break;
      case 'anthropic':
        models = await fetchAnthropicModels(provider);
        break;
      case 'openai-compat':
        models = await fetchOpenAICompatModels(provider);
        break;
      case 'mock':
        models = Array.isArray(provider.models) ? [...provider.models] : [];
        source = 'builtin';
        break;
      default:
        return { ok: false, error: `不支持的供应商类型: ${provider.type}` };
    }
    return {
      ok: true,
      models,
      count: models.length,
      source
    };
  } catch (err) {
    return {
      ok: false,
      error: err.message || String(err)
    };
  }
}

async function testProviderConnection(provider, model, dataDir) {
  const started = Date.now();
  try {
    const targetModel = model || provider.models?.[0];
    if (!targetModel) {
      return { ok: false, latencyMs: 0, error: '该供应商未配置任何可用模型名称' };
    }
    const result = await callModel({
      provider,
      model: targetModel,
      systemPrompt: '你是连通性测试助手，请简短回答。',
      messages: [{ role: 'user', content: '请只回复：连接成功' }],
      temperature: 0,
      dataDir
    });
    return {
      ok: true,
      model: targetModel,
      latencyMs: result.latencyMs || (Date.now() - started),
      preview: String(result.text || '').slice(0, 120),
      usage: result.usage
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      error: err.message || String(err)
    };
  }
}

module.exports = {
  callModel,
  fetchProviderModels,
  testProviderConnection,
  getWorkBuddyStatus
};
