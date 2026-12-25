'use strict';

const { callCodeBuddyCli, getWorkBuddyStatus } = require('./codebuddyCli');
const { callOpenAICompat } = require('./openaiCompat');
const { callGeminiApi } = require('./geminiApi');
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
    case 'openai-compat':
      return callOpenAICompat(options);
    case 'mock':
      return callMockProvider(options);
    default:
      throw new Error(`不支持的供应商类型: ${provider.type}`);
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
  testProviderConnection,
  getWorkBuddyStatus
};
