'use strict';

function buildGeminiContents(messages) {
  const contents = [];
  for (const m of (messages || [])) {
    const role = m.role === 'assistant' ? 'model' : 'user';
    const text = String(m.content || '');
    if (contents.length > 0 && contents[contents.length - 1].role === role) {
      contents[contents.length - 1].parts.push({ text });
    } else {
      contents.push({ role, parts: [{ text }] });
    }
  }
  return contents.length > 0 ? contents : [{ role: 'user', parts: [{ text: '' }] }];
}

async function callGeminiApi({ provider, model, systemPrompt, messages, temperature = 0.4, signal, onDelta }) {
  const apiKey = String((provider && provider.apiKey) || '').trim();
  if (!apiKey) {
    throw new Error('Google Gemini API 未配置 API Key，请先在设置中填写。');
  }
  const baseUrl = String((provider && provider.baseUrl) || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const endpoint = `${baseUrl}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;

  const body = {
    contents: buildGeminiContents(messages),
    generationConfig: {
      temperature
    }
  };
  if (systemPrompt && String(systemPrompt).trim()) {
    body.systemInstruction = {
      parts: [{ text: String(systemPrompt) }]
    };
  }

  const startTime = Date.now();
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini API 错误 (${res.status}): ${errText.slice(0, 400)}`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let text = '';
  let reasoning = '';
  let usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const dataStr = trimmed.slice(5).trim();
      if (!dataStr) continue;
      let chunk;
      try {
        chunk = JSON.parse(dataStr);
      } catch {
        continue;
      }
      const parts = chunk.candidates?.[0]?.content?.parts || [];
      for (const part of parts) {
        if (!part.text) continue;
        if (part.thought === true) {
          reasoning += part.text;
          if (onDelta) onDelta({ type: 'reasoning', text: part.text });
        } else {
          text += part.text;
          if (onDelta) onDelta({ type: 'text', text: part.text });
        }
      }
      if (chunk.usageMetadata) {
        usage = {
          inputTokens: Number(chunk.usageMetadata.promptTokenCount || usage.inputTokens),
          outputTokens: Number(chunk.usageMetadata.candidatesTokenCount || usage.outputTokens),
          cacheReadTokens: Number(chunk.usageMetadata.cachedContentTokenCount || usage.cacheReadTokens)
        };
      }
    }
  }

  return {
    text,
    reasoning,
    usage,
    latencyMs: Date.now() - startTime,
    providerId: provider.id,
    model
  };
}

function geminiPriority(id) {
  if (/^gemini-4/i.test(id)) return 0;
  if (/^gemini-helium/i.test(id)) return 1;
  if (/^gemini-3/i.test(id)) return 2;
  if (/^gemini-2\.5/i.test(id)) return 3;
  return 4;
}

async function fetchGeminiModels(provider) {
  const apiKey = String((provider && provider.apiKey) || '').trim();
  if (!apiKey) {
    throw new Error('请先填写 Google Gemini API Key 再拉取最新模型列表。');
  }
  const baseUrl = String((provider && provider.baseUrl) || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const endpoint = `${baseUrl}/models?pageSize=100&key=${encodeURIComponent(apiKey)}`;
  const res = await fetch(endpoint, { method: 'GET' });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`拉取 Gemini 模型失败 (${res.status}): ${errText.slice(0, 300)}`);
  }
  const json = await res.json();
  const raw = Array.isArray(json.models) ? json.models : [];
  const filtered = raw
    .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
    .map((m) => String(m.name || '').replace(/^models\//, '').trim())
    .filter(Boolean);

  return Array.from(new Set(filtered)).sort((a, b) => {
    const pa = geminiPriority(a);
    const pb = geminiPriority(b);
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });
}

module.exports = { callGeminiApi, fetchGeminiModels };
