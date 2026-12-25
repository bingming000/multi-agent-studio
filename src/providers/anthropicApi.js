'use strict';

function buildAnthropicMessages(messages) {
  const out = [];
  for (const m of (messages || [])) {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const text = String(m.content || '');
    if (out.length > 0 && out[out.length - 1].role === role) {
      out[out.length - 1].content += `\n\n${text}`;
    } else {
      out.push({ role, content: text });
    }
  }
  return out.length > 0 ? out : [{ role: 'user', content: '' }];
}

function getAnthropicBaseUrl(provider) {
  return String((provider && provider.baseUrl) || 'https://api.anthropic.com/v1')
    .replace(/\/+$/, '')
    .replace(/\/messages$/, '');
}

async function callAnthropicApi({ provider, model, systemPrompt, messages, temperature = 0.4, signal, onDelta }) {
  const apiKey = String((provider && provider.apiKey) || '').trim();
  if (!apiKey) {
    throw new Error(`供应商「${provider?.name || 'Anthropic Claude API'}」未配置 API Key，请先在设置中填写。`);
  }
  const baseUrl = getAnthropicBaseUrl(provider);
  const endpoint = `${baseUrl}/messages`;

  const body = {
    model,
    max_tokens: 8192,
    temperature,
    stream: true,
    messages: buildAnthropicMessages(messages)
  };
  if (systemPrompt && String(systemPrompt).trim()) {
    body.system = String(systemPrompt);
  }

  const startTime = Date.now();
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    },
    body: JSON.stringify(body),
    signal
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Anthropic API 错误 (${res.status}): ${errText.slice(0, 400)}`);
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
      let ev;
      try {
        ev = JSON.parse(dataStr);
      } catch {
        continue;
      }
      if (ev.type === 'message_start' && ev.message?.usage) {
        usage.inputTokens = Number(ev.message.usage.input_tokens || usage.inputTokens);
        usage.cacheReadTokens = Number(ev.message.usage.cache_read_input_tokens || usage.cacheReadTokens);
      } else if (ev.type === 'content_block_delta' && ev.delta) {
        if (ev.delta.type === 'thinking_delta' && ev.delta.thinking) {
          reasoning += ev.delta.thinking;
          if (onDelta) onDelta({ type: 'reasoning', text: ev.delta.thinking });
        } else if (ev.delta.type === 'text_delta' && ev.delta.text) {
          text += ev.delta.text;
          if (onDelta) onDelta({ type: 'text', text: ev.delta.text });
        }
      } else if (ev.type === 'message_delta' && ev.usage) {
        usage.outputTokens = Number(ev.usage.output_tokens || usage.outputTokens);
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

async function fetchAnthropicModels(provider) {
  const apiKey = String((provider && provider.apiKey) || '').trim();
  if (!apiKey) {
    throw new Error('请先填写 Anthropic API Key 再拉取最新模型列表。');
  }
  const baseUrl = getAnthropicBaseUrl(provider);
  const res = await fetch(`${baseUrl}/models?limit=100`, {
    method: 'GET',
    headers: {
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01'
    }
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`拉取 Anthropic 模型失败 (${res.status}): ${errText.slice(0, 300)}`);
  }
  const json = await res.json();
  const ids = (Array.isArray(json.data) ? json.data : [])
    .map((m) => String(m.id || '').trim())
    .filter(Boolean);
  return Array.from(new Set(ids));
}

module.exports = { callAnthropicApi, fetchAnthropicModels };
