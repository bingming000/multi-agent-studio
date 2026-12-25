'use strict';

function buildOpenAIMessages(systemPrompt, messages) {
  const out = [];
  if (systemPrompt && String(systemPrompt).trim()) {
    out.push({ role: 'system', content: String(systemPrompt) });
  }
  for (const m of (messages || [])) {
    out.push({
      role: m.role === 'assistant' ? 'assistant' : (m.role === 'system' ? 'system' : 'user'),
      content: String(m.content || '')
    });
  }
  return out;
}

async function callOpenAICompat({ provider, model, systemPrompt, messages, temperature = 0.4, signal, onDelta }) {
  const baseUrl = String((provider && provider.baseUrl) || '').replace(/\/+$/, '');
  if (!baseUrl) {
    throw new Error(`供应商「${provider?.name || provider?.id}」未配置 Base URL`);
  }
  const apiKey = String((provider && provider.apiKey) || '').trim();
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(baseUrl);
  if (!apiKey && !isLocal) {
    throw new Error(`供应商「${provider?.name || provider?.id}」未配置 API Key，请先在设置中填写。`);
  }

  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
  const headers = {
    'Content-Type': 'application/json'
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const startTime = Date.now();
  const payload = {
    model,
    messages: buildOpenAIMessages(systemPrompt, messages),
    temperature,
    stream: true,
    stream_options: { include_usage: true }
  };

  let res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal
  });

  // Fallback without stream_options if relay rejects it
  if (res.status === 400) {
    const errText = await res.text();
    if (/stream_options|include_usage/i.test(errText)) {
      delete payload.stream_options;
      res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal
      });
    } else {
      throw new Error(`API 错误 (${res.status}): ${errText.slice(0, 400)}`);
    }
  }

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`API 错误 (${res.status}): ${errText.slice(0, 400)}`);
  }

  const contentType = res.headers.get('content-type') || '';
  if (!contentType.includes('event-stream')) {
    const data = await res.json();
    const msg = data.choices?.[0]?.message || {};
    const text = msg.content || '';
    const reasoning = msg.reasoning_content || '';
    if (reasoning && onDelta) onDelta({ type: 'reasoning', text: reasoning });
    if (text && onDelta) onDelta({ type: 'text', text });
    return {
      text,
      reasoning,
      usage: {
        inputTokens: Number(data.usage?.prompt_tokens || 0),
        outputTokens: Number(data.usage?.completion_tokens || 0),
        cacheReadTokens: Number(data.usage?.prompt_cache_hit_tokens || data.usage?.prompt_tokens_details?.cached_tokens || 0)
      },
      latencyMs: Date.now() - startTime,
      providerId: provider.id,
      model
    };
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
      if (!dataStr || dataStr === '[DONE]') continue;
      let chunk;
      try {
        chunk = JSON.parse(dataStr);
      } catch {
        continue;
      }
      const delta = chunk.choices?.[0]?.delta;
      if (delta) {
        if (delta.reasoning_content) {
          reasoning += delta.reasoning_content;
          if (onDelta) onDelta({ type: 'reasoning', text: delta.reasoning_content });
        }
        if (delta.content) {
          text += delta.content;
          if (onDelta) onDelta({ type: 'text', text: delta.content });
        }
      }
      if (chunk.usage) {
        usage = {
          inputTokens: Number(chunk.usage.prompt_tokens || usage.inputTokens),
          outputTokens: Number(chunk.usage.completion_tokens || usage.outputTokens),
          cacheReadTokens: Number(
            chunk.usage.prompt_cache_hit_tokens ||
            chunk.usage.prompt_tokens_details?.cached_tokens ||
            usage.cacheReadTokens
          )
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

function openaiModelPriority(id) {
  if (/^(gpt-6|gpt-5|o3|o4|deepseek-v4|deepseek-flash|claude-(opus|sonnet|fable|haiku)-5|gemini-4)/i.test(id)) return 0;
  if (/^(openai\/gpt-6|anthropic\/claude-.*-5|google\/gemini-4|deepseek\/deepseek)/i.test(id)) return 1;
  if (/^(gpt-4|deepseek|gemini-3|claude)/i.test(id)) return 2;
  return 3;
}

async function fetchOpenAICompatModels(provider) {
  const baseUrl = String((provider && provider.baseUrl) || '').replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  if (!baseUrl) {
    throw new Error(`供应商「${provider?.name || provider?.id}」未配置 Base URL`);
  }
  const apiKey = String((provider && provider.apiKey) || '').trim();
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(baseUrl);
  if (!apiKey && !isLocal) {
    throw new Error(`请先填写「${provider?.name || provider?.id}」的 API Key 再拉取最新模型列表。`);
  }

  const headers = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  let ids = [];
  let firstErr = null;
  try {
    const res = await fetch(`${baseUrl}/models`, { method: 'GET', headers });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`拉取模型列表失败 (${res.status}): ${errText.slice(0, 300)}`);
    }
    const json = await res.json();
    const list = Array.isArray(json.data) ? json.data : (Array.isArray(json.models) ? json.models : []);
    ids = list.map((m) => String(m.id || m.name || '').trim()).filter(Boolean);
  } catch (err) {
    firstErr = err;
    if (isLocal) {
      try {
        const origin = new URL(baseUrl).origin;
        const ollamaRes = await fetch(`${origin}/api/tags`, { method: 'GET' });
        if (ollamaRes.ok) {
          const ollamaJson = await ollamaRes.json();
          ids = (Array.isArray(ollamaJson.models) ? ollamaJson.models : [])
            .map((m) => String(m.name || '').trim())
            .filter(Boolean);
        }
      } catch {
        // throw original error below
      }
    }
    if (ids.length === 0) throw firstErr;
  }

  const unique = Array.from(new Set(ids));
  unique.sort((a, b) => {
    const pa = openaiModelPriority(a);
    const pb = openaiModelPriority(b);
    if (pa !== pb) return pa - pb;
    return a.localeCompare(b);
  });
  return unique.slice(0, 300);
}

module.exports = { callOpenAICompat, fetchOpenAICompatModels };
