/* Multi-Agent Studio Frontend (Zero-dependency, strict XSS escaping) */
(() => {
  'use strict';

  const state = {
    config: null,
    workbuddyCli: null,
    sessions: [],
    currentSession: null,
    activeRunId: null,
    pendingApprovals: [],
    selectedInspect: null, // { kind: 'main' | 'sub', runId, round, taskId }
    inspectorTab: 'instruction',
    liveAgentStatus: {}, // { [agentId]: 'idle' | 'running' | 'done' | 'error' }
    editingAgent: null, // { mode: 'main' | 'sub-edit' | 'sub-new', id }
    dispatchMode: 'auto', // 'auto' | 'direct'
    selectedDirectSubIds: new Set(),
    autoScrollTimeline: true,
    autoScrollInspector: true,
    sseConnectedOnce: false,
    _pendingStreamRender: null,
    _syncingSessionId: null,
    eventSource: null
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function fmtNum(n) {
    const num = Number(n || 0);
    if (num >= 10000) return `${(num / 1000).toFixed(1)}k`;
    return num.toLocaleString('zh-CN');
  }

  function fmtMs(ms) {
    const n = Number(ms || 0);
    if (n <= 0) return '-';
    if (n < 1000) return `${n}ms`;
    return `${(n / 1000).toFixed(1)}s`;
  }

  function toast(msg, type = 'ok') {
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    $('#toast-container').appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  // Safe lightweight Markdown renderer (escapes HTML first!)
  function renderMarkdown(raw) {
    const text = String(raw || '');
    if (!text.trim()) return '';
    const codeBlocks = [];
    const withPlaceholders = text.replace(/```([a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g, (_, lang, code) => {
      const idx = codeBlocks.length;
      const safeLang = esc(lang || 'text');
      const safeCode = esc(code.replace(/\n$/, ''));
      codeBlocks.push(
        `<div class="code-block"><div class="code-block-head"><span>${safeLang}</span><button class="copy-btn" data-copy-idx="${idx}">复制</button></div><pre><code>${safeCode}</code></pre></div>`
      );
      return `@@CODEBLOCK_${idx}@@`;
    });

    const lines = withPlaceholders.split(/\r?\n/);
    const out = [];
    let inList = null;

    const closeList = () => {
      if (inList) {
        out.push(`</${inList}>`);
        inList = null;
      }
    };

    const inlineFormat = (s) => {
      let r = esc(s);
      r = r.replace(/`([^`]+)`/g, '<code>$1</code>');
      r = r.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
      r = r.replace(/\*([^*]+)\*/g, '<em>$1</em>');
      return r;
    };

    for (const line of lines) {
      const blockMatch = line.trim().match(/^@@CODEBLOCK_(\d+)@@$/);
      if (blockMatch) {
        closeList();
        out.push(codeBlocks[Number(blockMatch[1])]);
        continue;
      }
      if (/^#{1,4}\s+/.test(line)) {
        closeList();
        const level = line.match(/^(#{1,4})/)[1].length;
        out.push(`<h${Math.min(4, level)}>${inlineFormat(line.replace(/^#{1,4}\s+/, ''))}</h${Math.min(4, level)}>`);
        continue;
      }
      if (/^>\s?/.test(line)) {
        closeList();
        out.push(`<blockquote>${inlineFormat(line.replace(/^>\s?/, ''))}</blockquote>`);
        continue;
      }
      if (/^[-*]\s+/.test(line)) {
        if (inList !== 'ul') { closeList(); out.push('<ul>'); inList = 'ul'; }
        out.push(`<li>${inlineFormat(line.replace(/^[-*]\s+/, ''))}</li>`);
        continue;
      }
      if (/^\d+\.\s+/.test(line)) {
        if (inList !== 'ol') { closeList(); out.push('<ol>'); inList = 'ol'; }
        out.push(`<li>${inlineFormat(line.replace(/^\d+\.\s+/, ''))}</li>`);
        continue;
      }
      if (!line.trim()) {
        closeList();
        continue;
      }
      closeList();
      out.push(`<p>${inlineFormat(line)}</p>`);
    }
    closeList();
    return out.join('');
  }

  async function api(url, options = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
      ...options
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || `请求失败 (${res.status})`);
    }
    return data;
  }

  function providerOptionsHtml(selectedId) {
    return (state.config?.providers || []).map((p) => {
      const badge = p.type === 'codebuddy-cli' ? ' [免Key]' : (p.type === 'mock' ? ' [演示]' : (p.hasKey ? ' [已配Key]' : ''));
      return `<option value="${esc(p.id)}" ${p.id === selectedId ? 'selected' : ''}>${esc(p.name)}${badge}</option>`;
    }).join('');
  }

  function modelOptionsHtml(providerId, selectedModel) {
    const provider = (state.config?.providers || []).find((p) => p.id === providerId);
    const models = provider?.models ? [...provider.models] : [];
    if (selectedModel && !models.includes(selectedModel)) {
      models.unshift(selectedModel);
    }
    return models.map((m) => `<option value="${esc(m)}" ${m === selectedModel ? 'selected' : ''}>${esc(m)}</option>`).join('');
  }

  async function saveConfigPatch(patch, silent = false) {
    const res = await api('/api/config', {
      method: 'PUT',
      body: JSON.stringify(patch)
    });
    state.config = res.config;
    state.workbuddyCli = res.workbuddyCli;
    renderHeader();
    renderRoster();
    renderTopology();
    renderDispatchControls();
    if (!silent) toast('配置已保存并立即生效');
  }

  function renderHeader() {
    const badge = $('#wb-status-badge');
    if (state.workbuddyCli?.available) {
      badge.className = 'status-pill ok';
      badge.querySelector('.label').textContent = '本地通道已就绪';
      badge.title = `CLI: ${state.workbuddyCli.binPath}`;
    } else {
      badge.className = 'status-pill warn';
      badge.querySelector('.label').textContent = '本地通道未检测到';
    }

    const usage = state.currentSession?.usage || { main: {}, sub: {} };
    const mainTotal = Number(usage.main?.inputTokens || 0) + Number(usage.main?.outputTokens || 0);
    const subTotal = Number(usage.sub?.inputTokens || 0) + Number(usage.sub?.outputTokens || 0);
    const grand = mainTotal + subTotal;
    const pct = grand > 0 ? Math.round((subTotal / grand) * 100) : 0;
    $('#stat-main-tokens').textContent = fmtNum(mainTotal);
    $('#stat-sub-tokens').textContent = fmtNum(subTotal);
    $('#stat-offload-pct').textContent = `子模型分担 ${pct}%`;

    const ws = state.config?.workspace || {};
    $('#ws-enabled-toggle').checked = Boolean(ws.enabled);
    $('#ws-mode-label').textContent = ws.enabled ? '工作区模式' : '纯协作';
    $('#ws-root-input').value = ws.rootDir || '';
    $('#ws-root-input').classList.toggle('hidden', !ws.enabled);
    $('#ws-approval-wrap').classList.toggle('hidden', !ws.enabled);
    $('#ws-approval-toggle').checked = ws.requireApproval !== false;
  }

  function renderRoster() {
    if (!state.config) return;
    const main = state.config.mainAgent;
    const usageByAgent = state.currentSession?.usage?.byAgent || {};
    const mainStats = usageByAgent[main.id] || {};
    const mainStatus = state.liveAgentStatus[main.id] || 'idle';

    $('#main-agent-card').className = `agent-card main-card ${mainStatus === 'running' ? 'running' : ''}`;
    $('#main-agent-card').innerHTML = `
      <div class="agent-card-top">
        <div class="agent-id-row">
          <div class="agent-icon">${esc(main.icon || '👑')}</div>
          <div style="min-width:0">
            <div class="agent-name">${esc(main.name)}</div>
            <div class="agent-role">${esc(main.role || 'Orchestrator')}</div>
          </div>
        </div>
        ${mainStatus === 'running' ? '<span class="spinner"></span>' : ''}
      </div>
      <div class="agent-selects">
        <select id="quick-main-provider">${providerOptionsHtml(main.providerId)}</select>
        <select id="quick-main-model">${modelOptionsHtml(main.providerId, main.model)}</select>
      </div>
      <div class="agent-meta-row">
        <span>调用 ${mainStats.calls || 0} 次 · ${fmtNum((mainStats.inputTokens || 0) + (mainStats.outputTokens || 0))} tok</span>
        <span style="color:var(--gold)">主控热切换</span>
      </div>
    `;

    $('#quick-main-provider').onchange = (e) => {
      const pid = e.target.value;
      const p = state.config.providers.find((x) => x.id === pid);
      saveConfigPatch({ mainAgent: { ...state.config.mainAgent, providerId: pid, model: p?.models?.[0] || '' } });
    };
    $('#quick-main-model').onchange = (e) => {
      saveConfigPatch({ mainAgent: { ...state.config.mainAgent, model: e.target.value } });
    };

    const subList = $('#sub-agents-list');
    subList.innerHTML = state.config.subAgents.map((sub) => {
      const st = usageByAgent[sub.id] || {};
      const status = state.liveAgentStatus[sub.id] || 'idle';
      return `
        <div class="agent-card ${sub.enabled ? '' : 'disabled'} ${status === 'running' ? 'running' : ''}" data-sub-id="${esc(sub.id)}" style="border-left:3px solid ${esc(sub.color || '#38bdf8')}">
          <div class="agent-card-top">
            <div class="agent-id-row">
              <input type="checkbox" class="sub-enable-cb" data-sub-id="${esc(sub.id)}" ${sub.enabled ? 'checked' : ''} title="启用/停用该子 AI" />
              <div class="agent-icon">${esc(sub.icon || '🤖')}</div>
              <div style="min-width:0">
                <div class="agent-name">${esc(sub.name)}</div>
                <div class="agent-role">${esc(sub.role)}</div>
              </div>
            </div>
            <div class="agent-card-actions">
              ${status === 'running' ? '<span class="spinner"></span>' : ''}
              <button class="icon-btn sub-edit-btn" data-sub-id="${esc(sub.id)}" title="编辑角色">✏️</button>
            </div>
          </div>
          <div class="agent-selects">
            <select class="sub-provider-sel" data-sub-id="${esc(sub.id)}">${providerOptionsHtml(sub.providerId)}</select>
            <select class="sub-model-sel" data-sub-id="${esc(sub.id)}">${modelOptionsHtml(sub.providerId, sub.model)}</select>
          </div>
          <div class="agent-meta-row">
            <span>${st.calls || 0} 次 · ${fmtNum((st.inputTokens || 0) + (st.outputTokens || 0))} tok</span>
            <div style="display:flex;gap:4px">
              <button class="swap-btn sub-direct-btn" data-direct-id="${esc(sub.id)}" style="border-color:rgba(56,189,248,0.4);background:var(--primary-bg);color:var(--primary)" title="在下方直接给此子 AI 派单">⚡ 派单</button>
              <button class="swap-btn" data-swap-id="${esc(sub.id)}" title="将该子模型与主模型互换">设为主模型</button>
            </div>
          </div>
        </div>
      `;
    }).join('');

    subList.querySelectorAll('.sub-enable-cb').forEach((cb) => {
      cb.onchange = () => {
        const subs = state.config.subAgents.map((s) => s.id === cb.dataset.subId ? { ...s, enabled: cb.checked } : s);
        saveConfigPatch({ subAgents: subs });
      };
    });
    subList.querySelectorAll('.sub-provider-sel').forEach((sel) => {
      sel.onchange = () => {
        const pid = sel.value;
        const p = state.config.providers.find((x) => x.id === pid);
        const subs = state.config.subAgents.map((s) => s.id === sel.dataset.subId ? { ...s, providerId: pid, model: p?.models?.[0] || '' } : s);
        saveConfigPatch({ subAgents: subs });
      };
    });
    subList.querySelectorAll('.sub-model-sel').forEach((sel) => {
      sel.onchange = () => {
        const subs = state.config.subAgents.map((s) => s.id === sel.dataset.subId ? { ...s, model: sel.value } : s);
        saveConfigPatch({ subAgents: subs });
      };
    });
    subList.querySelectorAll('.sub-edit-btn').forEach((btn) => {
      btn.onclick = () => openAgentModal('sub-edit', btn.dataset.subId);
    });
    subList.querySelectorAll('.sub-direct-btn').forEach((btn) => {
      btn.onclick = () => {
        state.dispatchMode = 'direct';
        state.selectedDirectSubIds = new Set([btn.dataset.directId]);
        renderDispatchControls();
        $('#prompt-input').focus();
      };
    });
    subList.querySelectorAll('.swap-btn').forEach((btn) => {
      btn.onclick = () => {
        const sub = state.config.subAgents.find((s) => s.id === btn.dataset.swapId);
        if (!sub) return;
        const oldMain = { providerId: state.config.mainAgent.providerId, model: state.config.mainAgent.model };
        const nextMain = { ...state.config.mainAgent, providerId: sub.providerId, model: sub.model };
        const nextSubs = state.config.subAgents.map((s) => s.id === sub.id ? { ...s, providerId: oldMain.providerId, model: oldMain.model } : s);
        saveConfigPatch({ mainAgent: nextMain, subAgents: nextSubs });
        toast(`已将 ${sub.model} 设为临时主模型`);
      };
    });
  }

  function renderSessionsList() {
    const wrap = $('#sessions-list');
    if (state.sessions.length === 0) {
      wrap.innerHTML = `<div style="font-size:12px;color:var(--text-dim);padding:4px 2px">暂无历史任务</div>`;
      return;
    }
    wrap.innerHTML = state.sessions.map((s) => {
      const active = state.currentSession?.id === s.id;
      const tot = Number(s.usage?.main?.inputTokens || 0) + Number(s.usage?.main?.outputTokens || 0) +
                  Number(s.usage?.sub?.inputTokens || 0) + Number(s.usage?.sub?.outputTokens || 0);
      return `
        <div class="session-item ${active ? 'active' : ''}" data-session-id="${esc(s.id)}">
          <div style="min-width:0;flex:1">
            <div class="session-item-title">${esc(s.title || '新指挥任务')}</div>
            <div class="session-item-sub">${s.runCount || 0} 次指挥 · ${fmtNum(tot)} tok</div>
          </div>
          <button class="session-del" data-del-id="${esc(s.id)}" title="删除任务">🗑</button>
        </div>
      `;
    }).join('');

    wrap.querySelectorAll('.session-item').forEach((item) => {
      item.onclick = (e) => {
        if (e.target.closest('.session-del')) return;
        loadSession(item.dataset.sessionId);
      };
    });
    wrap.querySelectorAll('.session-del').forEach((btn) => {
      btn.onclick = async (e) => {
        e.stopPropagation();
        await api(`/api/sessions/${encodeURIComponent(btn.dataset.delId)}`, { method: 'DELETE' });
        state.sessions = state.sessions.filter((x) => x.id !== btn.dataset.delId);
        if (state.currentSession?.id === btn.dataset.delId) {
          state.currentSession = null;
          if (state.sessions.length > 0) await loadSession(state.sessions[0].id);
        }
        renderSessionsList();
        renderTimeline();
        renderHeader();
      };
    });
  }

  function renderTopology() {
    if (!state.config) return;
    const main = state.config.mainAgent;
    const mainSt = state.liveAgentStatus[main.id] || 'idle';
    const enabledSubs = state.config.subAgents.filter((s) => s.enabled);
    const anySubActive = enabledSubs.some((s) => state.liveAgentStatus[s.id] === 'running');

    const subNodes = enabledSubs.map((s) => {
      const st = state.liveAgentStatus[s.id] || 'idle';
      return `
        <div class="topo-node ${st}" style="border-bottom:2px solid ${esc(s.color || '#38bdf8')}">
          <span>${esc(s.icon || '🤖')}</span>
          <div>
            <div class="t-title">${esc(s.name)} ${st === 'running' ? '<span class="spinner"></span>' : ''}</div>
            <div class="t-model">${esc(s.model)}</div>
          </div>
        </div>
      `;
    }).join('');

    $('#topology-canvas').innerHTML = `
      <div class="topo-node">
        <span>🧑</span>
        <div><div class="t-title">你</div><div class="t-model">下达目标</div></div>
      </div>
      <div class="topo-arrow ${mainSt === 'running' ? 'active' : ''}">➔</div>
      <div class="topo-node main ${mainSt}">
        <span>${esc(main.icon || '👑')}</span>
        <div>
          <div class="t-title">${esc(main.name)} ${mainSt === 'running' ? '<span class="spinner"></span>' : ''}</div>
          <div class="t-model">${esc(main.providerId)} / ${esc(main.model)}</div>
        </div>
      </div>
      <div class="topo-arrow ${anySubActive ? 'active' : ''}">➔</div>
      <div class="topo-subs-group">${subNodes || '<span style="color:var(--text-dim);font-size:12px">未启用任何子 AI</span>'}</div>
    `;
  }

  function renderTimeline() {
    const el = $('#timeline');
    const runs = state.currentSession?.runs || [];
    if (runs.length === 0) {
      el.innerHTML = `
        <div class="empty-state">
          <div style="font-size:44px">🚀</div>
          <h2>Multi-Agent Studio · 多模型主从指挥台</h2>
          <p>在左侧自由配置并热切换<strong>主模型</strong>与<strong>子模型</strong>，让主 AI 负责拆解规划、派单调度与审核验收，子 AI 并行执行具体任务，直观追踪对话流、行动步骤与 Token 分配。</p>
          <div class="empty-badges">
            <span class="empty-badge">✓ 多模型自由混搭与热切换</span>
            <span class="empty-badge">✓ 主从派单与并行协作</span>
            <span class="empty-badge">✓ 实时对话流与动作追踪</span>
            <span class="empty-badge">✓ 工作区工具 + 人工审批开关</span>
          </div>
        </div>
      `;
      return;
    }

    const html = runs.map((run) => {
      const roundsHtml = (run.rounds || []).map((r) => {
        const ms = r.mainStep || {};
        const mainTok = Number(ms.usage?.inputTokens || 0) + Number(ms.usage?.outputTokens || 0);
        const isMainSel = state.selectedInspect?.kind === 'main' && state.selectedInspect.runId === run.id && state.selectedInspect.round === r.round;
        const mainActionLabel = ms.status === 'running'
          ? '<span class="spinner"></span> 指挥思考中...'
          : (ms.action === 'dispatch' ? `📢 派发 ${r.tasks?.length || 0} 个子任务` : (ms.action === 'final' ? '✅ 完成审核汇总' : ms.status));

        const tasksHtml = (r.tasks || []).map((t) => {
          const tTok = Number(t.usage?.inputTokens || 0) + Number(t.usage?.outputTokens || 0);
          const isSel = state.selectedInspect?.kind === 'sub' && state.selectedInspect.taskId === t.taskId;
          const actions = Array.isArray(t.actions) ? t.actions : [];
          const errCount = actions.filter((a) => a.status === 'error' || a.status === 'rejected').length;
          const recentActions = actions.slice(-6);
          const overflowHint = actions.length > 6
            ? `<div class="actions-overflow-hint">已执行 ${actions.length} 步${errCount ? `（含 ${errCount} 次报错重试）` : ''} · 显示最近 6 步，点击查看全部</div>`
            : '';
          const actionsHtml = recentActions.map((a) => `
            <div class="action-chip ${esc(a.status)}">
              <span>${a.status === 'done' ? '✓' : (a.status === 'awaiting_approval' ? '⏳' : (a.status === 'running' ? '↻' : '✕'))}</span>
              <strong>${esc(a.tool)}</strong>
              <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(a.summary)}</span>
            </div>
          `).join('');
          const latestAct = actions.length > 0 ? actions[actions.length - 1] : null;
          const liveProgressHtml = t.status === 'running'
            ? `<div class="live-progress-line"><span class="spinner"></span><span style="overflow:hidden;text-overflow:ellipsis">${esc(latestAct
              ? `${latestAct.status === 'running' ? '正在执行' : (latestAct.status === 'error' ? '报错处理中' : '最新完成')}（第 ${actions.length} 步）：${latestAct.tool} · ${latestAct.summary}`
              : '正在思考与处理...')}</span></div>`
            : '';
          const outputPreview = t.output
            ? (t.status === 'running' && t.output.length > 600 ? `…\n${t.output.slice(-600)}` : t.output.slice(0, 600))
            : '';
          return `
            <div class="sub-card ${isSel ? 'selected' : ''}" data-inspect-sub="${esc(t.taskId)}" data-run-id="${esc(run.id)}" data-round="${r.round}" style="--sub-color:${esc(t.color || '#38bdf8')}">
              <div class="step-head">
                <div class="step-title-wrap">
                  <span>${esc(t.icon || '🤖')}</span>
                  <span class="step-title">${esc(t.agentName)}</span>
                  <span class="model-tag">${esc(t.model)}</span>
                </div>
                <span class="stat-pill">
                  ${t.status === 'running' ? '<span class="spinner"></span> ' : (t.status === 'done' ? '✓ ' : (t.status === 'error' ? '✕ ' : ''))}${fmtNum(tTok)} tok · ${fmtMs(t.latencyMs)}
                </span>
              </div>
              <div style="font-weight:600;font-size:12.5px">${esc(t.title)}</div>
              <div class="sub-card-instruction">指令：${esc(t.instruction)}</div>
              ${liveProgressHtml}
              ${(overflowHint || actionsHtml) ? `<div class="actions-list">${overflowHint}${actionsHtml}</div>` : ''}
              ${t.error ? `<div style="color:var(--red);font-size:12px">错误：${esc(t.error)}</div>` : ''}
              ${outputPreview ? `<div class="sub-card-output ${t.status === 'running' ? '' : 'fade'} md">${renderMarkdown(outputPreview)}</div>` : ''}
              <div class="sub-card-footer">
                <button class="sub-copy-btn" data-copy-task="${esc(t.taskId)}" data-run-id="${esc(run.id)}" data-round="${r.round}">📋 复制汇报</button>
                <span style="font-size:11px;color:var(--primary)">点击查看完整对话与动作 ▸</span>
              </div>
            </div>
          `;
        }).join('');

        return `
          <div class="round-divider">第 ${r.round} 轮指挥</div>
          <div class="step-card main-step ${isMainSel ? 'selected' : ''}" data-inspect-main="${r.round}" data-run-id="${esc(run.id)}" style="cursor:pointer">
            <div class="step-head">
              <div class="step-title-wrap">
                <span>👑</span>
                <span class="step-title">${esc(ms.agentName || '总指挥 AI')}</span>
                <span class="model-tag">${esc(ms.providerId)} / ${esc(ms.model)}</span>
                <span class="stat-pill">${mainActionLabel}</span>
              </div>
              <span class="stat-pill">${fmtNum(mainTok)} tok · ${fmtMs(ms.latencyMs)}</span>
            </div>
            ${ms.thought ? `<div class="thought-box">💭 ${esc(ms.thought)}</div>` : (ms.reasoning ? `<div class="thought-box">💭 ${esc(ms.reasoning.slice(0, 260))}</div>` : '')}
          </div>
          ${tasksHtml ? `<div class="sub-tasks-grid">${tasksHtml}</div>` : ''}
        `;
      }).join('');

      const approvalsHtml = state.pendingApprovals
        .filter((a) => a.runId === run.id)
        .map((a) => `
          <div class="approval-card">
            <div class="step-head">
              <div class="step-title-wrap">
                <span>⚠️</span>
                <span class="step-title">等待你的审批：${esc(a.agentName)} 请求调用 <code>${esc(a.tool)}</code></span>
              </div>
            </div>
            <div class="approval-preview">${esc(a.preview)}</div>
            <div class="approval-btns">
              <button class="btn btn-success btn-approve" data-id="${esc(a.id)}">✓ 批准执行</button>
              <button class="btn btn-danger btn-reject" data-id="${esc(a.id)}">✕ 拒绝</button>
            </div>
          </div>
        `).join('');

      const finalHtml = run.finalSummary ? `
        <div class="step-card final-card">
          <div class="step-head">
            <div class="step-title-wrap">
              <span>🎯</span>
              <span class="step-title">总指挥最终汇总</span>
              <span class="stat-pill">主模型 ${fmtNum((run.usage?.main?.inputTokens || 0) + (run.usage?.main?.outputTokens || 0))} tok · 子模型 ${fmtNum((run.usage?.sub?.inputTokens || 0) + (run.usage?.sub?.outputTokens || 0))} tok</span>
            </div>
          </div>
          <div class="md">${renderMarkdown(run.finalSummary)}</div>
        </div>
      ` : '';

      const errorHtml = run.error ? `
        <div class="step-card error-card">
          <div class="step-title">⚠️ ${run.status === 'stopped' ? '任务已停止' : '执行出错'}</div>
          <div style="font-size:12.5px">${esc(run.error)}</div>
        </div>
      ` : '';

      return `
        <div class="run-block" data-run-block="${esc(run.id)}">
          <div class="user-bubble">
            <div class="bubble-label">你下达的目标</div>
            <div>${esc(run.userPrompt)}</div>
          </div>
          ${roundsHtml}
          ${approvalsHtml}
          ${finalHtml}
          ${errorHtml}
        </div>
      `;
    }).join('');

    el.innerHTML = html;

    // Attach click handlers
    el.querySelectorAll('[data-inspect-main]').forEach((card) => {
      card.onclick = () => {
        state.selectedInspect = {
          kind: 'main',
          runId: card.dataset.runId,
          round: Number(card.dataset.inspectMain)
        };
        state.inspectorTab = 'trace';
        renderInspector();
      };
    });
    el.querySelectorAll('[data-inspect-sub]').forEach((card) => {
      card.onclick = () => {
        state.selectedInspect = {
          kind: 'sub',
          runId: card.dataset.runId,
          round: Number(card.dataset.round),
          taskId: card.dataset.inspectSub
        };
        state.inspectorTab = 'trace';
        renderInspector();
        renderTimeline();
      };
    });
    el.querySelectorAll('.btn-approve').forEach((btn) => {
      btn.onclick = () => decideApproval(btn.dataset.id, true);
    });
    el.querySelectorAll('.btn-reject').forEach((btn) => {
      btn.onclick = () => decideApproval(btn.dataset.id, false);
    });
    el.querySelectorAll('.copy-btn').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const codeEl = btn.closest('.code-block')?.querySelector('pre code');
        if (codeEl) {
          navigator.clipboard?.writeText(codeEl.textContent || '');
          toast('代码已复制');
        }
      };
    });
    el.querySelectorAll('.sub-copy-btn').forEach((btn) => {
      btn.onclick = (e) => {
        e.stopPropagation();
        const run = state.currentSession?.runs.find((r) => r.id === btn.dataset.runId);
        const round = run?.rounds.find((x) => x.round === Number(btn.dataset.round));
        const task = round?.tasks.find((t) => t.taskId === btn.dataset.copyTask);
        if (task) {
          const text = `### ${task.agentName} (${task.model}) · ${task.title}\n\n${task.output || task.error || ''}`;
          navigator.clipboard?.writeText(text);
          toast('已复制子 AI 汇报，可直接粘贴回主 AI 对话');
        }
      };
    });
  }

  function renderInspector() {
    const panel = $('#inspector');
    const sel = state.selectedInspect;
    if (!sel || !state.currentSession) {
      panel.classList.add('hidden');
      return;
    }
    const run = state.currentSession.runs.find((r) => r.id === sel.runId);
    const round = run?.rounds.find((x) => x.round === sel.round);
    if (!run || !round) {
      panel.classList.add('hidden');
      return;
    }

    panel.classList.remove('hidden');
    $$('.inspector-tabs .tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === state.inspectorTab);
    });

    const isMain = sel.kind === 'main';
    const target = isMain ? round.mainStep : round.tasks.find((t) => t.taskId === sel.taskId);
    if (!target) return;

    $('#inspector-title').textContent = isMain
      ? `👑 ${target.agentName} · 第 ${round.round} 轮`
      : `${target.icon || '🤖'} ${target.agentName} · ${target.title}`;
    $('#inspector-subtitle').textContent = `${target.providerId} / ${target.model}`;

    const body = $('#inspector-body');
    if (state.inspectorTab === 'instruction') {
      body.innerHTML = isMain
        ? `<div class="inspect-block"><div class="inspect-label">用户原始目标</div><pre class="inspect-pre">${esc(run.userPrompt)}</pre></div>`
        : `<div class="inspect-block"><div class="inspect-label">主 AI 下达的子任务标题</div><div style="font-weight:700">${esc(target.title)}</div></div>
           <div class="inspect-block"><div class="inspect-label">精确指令内容</div><pre class="inspect-pre">${esc(target.instruction)}</pre></div>`;
    } else if (state.inspectorTab === 'trace') {
      const reasoning = target.reasoning || target.thought || '';
      const output = isMain ? target.rawText : target.output;
      body.innerHTML = `
        ${reasoning ? `<div class="inspect-block"><div class="inspect-label">💭 推理 / 思考过程</div><pre class="inspect-pre">${esc(reasoning)}</pre></div>` : ''}
        <div class="inspect-block"><div class="inspect-label">完整回复内容</div><div class="md">${renderMarkdown(output || '(暂无输出)')}</div></div>
        ${target.error ? `<div class="inspect-block" style="border-color:var(--red)"><div class="inspect-label" style="color:var(--red)">错误信息</div><pre class="inspect-pre">${esc(target.error)}</pre></div>` : ''}
      `;
    } else if (state.inspectorTab === 'actions') {
      if (isMain) {
        body.innerHTML = `<div class="inspect-block"><div class="inspect-label">本轮决策</div><pre class="inspect-pre">${esc(JSON.stringify({ action: target.action, thought: target.thought, dispatchedTasks: round.tasks.map((t) => ({ agent: t.agentName, model: t.model, title: t.title })) }, null, 2))}</pre></div>`;
      } else if (!target.actions || target.actions.length === 0) {
        body.innerHTML = `<div class="inspect-block"><div style="color:var(--text-muted);font-size:12.5px">本任务在纯协作模式下运行，未调用本地文件/命令工具。</div></div>`;
      } else {
        body.innerHTML = target.actions.map((a) => `
          <div class="inspect-block">
            <div class="inspect-label">${esc(a.tool)} · ${esc(a.status)}</div>
            <div style="font-size:12px;margin-bottom:6px;font-weight:600">${esc(a.summary)}</div>
            <div class="inspect-label">参数</div>
            <pre class="inspect-pre" style="max-height:120px">${esc(JSON.stringify(a.args, null, 2))}</pre>
            <div class="inspect-label" style="margin-top:8px">返回输出</div>
            <pre class="inspect-pre" style="max-height:180px">${esc(a.output || '')}</pre>
          </div>
        `).join('');
      }
    } else {
      const u = target.usage || {};
      body.innerHTML = `
        <div class="kv-grid">
          <div class="kv-item"><div class="kv-k">输入 Token</div><div class="kv-v">${fmtNum(u.inputTokens)}</div></div>
          <div class="kv-item"><div class="kv-k">输出 Token</div><div class="kv-v">${fmtNum(u.outputTokens)}</div></div>
          <div class="kv-item"><div class="kv-k">缓存命中 Token</div><div class="kv-v">${fmtNum(u.cacheReadTokens)}</div></div>
          <div class="kv-item"><div class="kv-k">耗时</div><div class="kv-v">${fmtMs(target.latencyMs)}</div></div>
          <div class="kv-item"><div class="kv-k">供应商</div><div class="kv-v" style="font-size:12px">${esc(target.providerId)}</div></div>
          <div class="kv-item"><div class="kv-k">模型</div><div class="kv-v" style="font-size:12px">${esc(target.model)}</div></div>
        </div>
      `;
    }
  }

  async function decideApproval(approvalId, approved) {
    try {
      await api(`/api/approvals/${encodeURIComponent(approvalId)}`, {
        method: 'POST',
        body: JSON.stringify({ approved })
      });
      state.pendingApprovals = state.pendingApprovals.filter((a) => a.id !== approvalId);
      renderTimeline();
      toast(approved ? '已批准执行' : '已拒绝该操作');
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  function setRunningUI(running, runId = null) {
    state.activeRunId = running ? runId : null;
    $('#btn-send').disabled = running;
    $('#btn-stop').classList.toggle('hidden', !running);
  }

  async function refreshSessions() {
    const res = await api('/api/sessions');
    state.sessions = res.sessions || [];
    renderSessionsList();
  }

  async function loadSession(id) {
    const res = await api(`/api/sessions/${encodeURIComponent(id)}`);
    state.currentSession = res.session;
    state.selectedInspect = null;
    state.autoScrollTimeline = true;
    renderSessionsList();
    renderHeader();
    renderRoster();
    renderTimeline();
    renderInspector();
    scrollTimelineBottom(true);
  }

  async function createNewSession() {
    const res = await api('/api/sessions', { method: 'POST', body: JSON.stringify({ title: '新指挥任务' }) });
    state.currentSession = res.session;
    state.selectedInspect = null;
    await refreshSessions();
    renderHeader();
    renderRoster();
    renderTimeline();
    renderInspector();
    $('#prompt-input').focus();
  }

  function renderDispatchControls() {
    const isDirect = state.dispatchMode === 'direct';
    $('#mode-btn-auto')?.classList.toggle('active', !isDirect);
    $('#mode-btn-direct')?.classList.toggle('active', isDirect);
    const bar = $('#direct-targets-bar');
    if (!bar) return;
    bar.classList.toggle('hidden', !isDirect);
    if (!state.config) return;

    const validIds = new Set(state.config.subAgents.map((s) => s.id));
    for (const id of Array.from(state.selectedDirectSubIds)) {
      if (!validIds.has(id)) state.selectedDirectSubIds.delete(id);
    }
    if (isDirect && state.selectedDirectSubIds.size === 0) {
      const firstEnabled = state.config.subAgents.find((s) => s.enabled) || state.config.subAgents[0];
      if (firstEnabled) state.selectedDirectSubIds.add(firstEnabled.id);
    }

    bar.innerHTML = state.config.subAgents.map((s) => {
      const sel = state.selectedDirectSubIds.has(s.id);
      return `<button type="button" class="target-pill ${sel ? 'selected' : ''}" data-target-id="${esc(s.id)}">${sel ? '✓ ' : ''}${esc(s.icon || '🤖')} ${esc(s.name)} <span style="opacity:0.65;font-size:10px">(${esc(s.model)})</span></button>`;
    }).join('');

    bar.querySelectorAll('.target-pill').forEach((btn) => {
      btn.onclick = () => {
        const id = btn.dataset.targetId;
        if (state.selectedDirectSubIds.has(id)) state.selectedDirectSubIds.delete(id);
        else state.selectedDirectSubIds.add(id);
        renderDispatchControls();
      };
    });

    const input = $('#prompt-input');
    if (input) {
      input.placeholder = isDirect
        ? '直接给选中的子 AI 下达任务，并行执行（不消耗主模型 Token）...'
        : '向总指挥 AI 下达任务...（Enter 发送，Shift+Enter 换行）';
    }
  }

  async function openMcpModal() {
    try {
      const info = await api('/api/bridge/info');
      const cfg = {
        mcpServers: {
          'multi-agent-studio': {
            command: info.nodePath || 'node',
            args: [info.mcpScriptPath],
            env: {
              STUDIO_URL: info.studioUrl || 'http://127.0.0.1:3890'
            }
          }
        }
      };
      $('#mcp-config-code').textContent = JSON.stringify(cfg, null, 2);
      $('#mcp-modal').classList.remove('hidden');
    } catch (err) {
      toast(`加载 MCP 配置失败: ${err.message}`, 'err');
    }
  }

  async function sendPrompt() {
    const input = $('#prompt-input');
    const prompt = input.value.trim();
    if (!prompt) return;
    if (!state.currentSession) {
      await createNewSession();
    }

    if (state.dispatchMode === 'direct') {
      const chosen = (state.config?.subAgents || []).filter((s) => state.selectedDirectSubIds.has(s.id));
      if (chosen.length === 0) {
        toast('请至少选择一个要直接调度的子 AI', 'err');
        return;
      }
      input.value = '';
      try {
        const res = await api('/api/bridge/dispatch', {
          method: 'POST',
          body: JSON.stringify({
            sessionId: state.currentSession.id,
            userPrompt: prompt,
            thought: `你在指挥台中直接向 ${chosen.map((s) => s.name).join('、')} 下达了并行任务`,
            commanderName: '手动调度（你）',
            wait: false,
            autoComplete: true,
            tasks: chosen.map((s) => ({
              agentId: s.id,
              title: prompt.slice(0, 28),
              instruction: prompt,
              allowWorkspace: Boolean(state.config?.workspace?.enabled)
            }))
          })
        });
        setRunningUI(true, res.runId);
      } catch (err) {
        toast(err.message, 'err');
      }
      return;
    }

    input.value = '';
    try {
      const res = await api(`/api/sessions/${encodeURIComponent(state.currentSession.id)}/run`, {
        method: 'POST',
        body: JSON.stringify({ prompt })
      });
      setRunningUI(true, res.runId);
    } catch (err) {
      toast(err.message, 'err');
    }
  }

  function isNearBottom(el, threshold = 140) {
    if (!el) return true;
    return el.scrollHeight - el.scrollTop - el.clientHeight <= threshold;
  }

  function scrollTimelineBottom(force = false) {
    const sc = $('#timeline-scroll');
    const btn = $('#btn-scroll-bottom');
    if (!sc) return;
    if (force || state.autoScrollTimeline) {
      requestAnimationFrame(() => {
        sc.scrollTop = sc.scrollHeight;
        if (btn) btn.classList.add('hidden');
      });
    } else if (btn) {
      btn.classList.remove('hidden');
    }
  }

  function scrollInspectorBottom(force = false) {
    const body = $('#inspector-body');
    if (!body) return;
    if (force || state.autoScrollInspector) {
      requestAnimationFrame(() => {
        body.scrollTop = body.scrollHeight;
      });
    }
  }

  function scheduleStreamRender(taskId) {
    if (state._pendingStreamRender) return;
    state._pendingStreamRender = setTimeout(() => {
      state._pendingStreamRender = null;
      renderTimeline();
      if (taskId && state.selectedInspect?.taskId === taskId) {
        renderInspector();
        scrollInspectorBottom();
      }
      scrollTimelineBottom();
    }, 120);
  }

  function autoSyncSession(sessionId) {
    if (!sessionId || state._syncingSessionId === sessionId) return;
    state._syncingSessionId = sessionId;
    loadSession(sessionId)
      .then(() => refreshSessions())
      .catch(() => { /* ignore */ })
      .finally(() => {
        if (state._syncingSessionId === sessionId) state._syncingSessionId = null;
      });
  }

  function handleSseEvent(ev) {
    const { type, data } = ev;
    if (type === 'connected') {
      state.pendingApprovals = data.pendingApprovals || [];
      return;
    }

    if (type === 'approval_required') {
      state.pendingApprovals.push(data);
      renderTimeline();
      scrollTimelineBottom();
      toast(`审批请求：${data.agentName} 想调用 ${data.tool}`, 'err');
      return;
    }
    if (type === 'approval_resolved') {
      state.pendingApprovals = state.pendingApprovals.filter((a) => a.id !== data.id);
      renderTimeline();
      return;
    }

    if (type === 'run_start') {
      const isExternal = data.run?.mode === 'external';
      if (!state.currentSession || state.currentSession.id !== data.sessionId) {
        state.currentSession = {
          id: data.sessionId,
          title: data.title || '新指挥任务',
          status: 'running',
          runs: [],
          usage: { main: {}, sub: {}, byAgent: {} }
        };
      }
      state.currentSession.title = data.title || state.currentSession.title;
      if (!state.currentSession.runs.some((r) => r.id === data.runId)) {
        state.currentSession.runs.push(data.run);
      }
      state.liveAgentStatus = {};
      setRunningUI(true, data.runId);
      refreshSessions();
      renderHeader();
      renderTopology();
      renderTimeline();
      scrollTimelineBottom();
      if (isExternal) toast(`📡 收到新指挥任务：${data.title || '外部任务'}`);
      return;
    }

    if (!state.currentSession || data.sessionId !== state.currentSession.id) {
      if (type === 'run_complete') refreshSessions();
      else if (data.sessionId && ['main_done', 'dispatch_created', 'sub_start', 'sub_tool_start', 'sub_tool_done', 'sub_done'].includes(type)) {
        autoSyncSession(data.sessionId);
      }
      return;
    }

    const run = state.currentSession.runs.find((r) => r.id === data.runId);
    if (!run) {
      if (data.sessionId && ['main_done', 'dispatch_created', 'sub_start', 'sub_tool_start', 'sub_tool_done', 'sub_done'].includes(type)) {
        autoSyncSession(data.sessionId);
      }
      return;
    }

    if (type === 'main_start') {
      run.rounds.push({ round: data.round, mainStep: data.mainStep, tasks: [] });
      state.liveAgentStatus[state.config.mainAgent.id] = 'running';
      renderTopology();
      renderRoster();
      renderTimeline();
      scrollTimelineBottom();
    } else if (type === 'main_delta') {
      const round = run.rounds.find((r) => r.round === data.round);
      if (round) {
        if (data.delta.type === 'reasoning') round.mainStep.reasoning += data.delta.text;
        else round.mainStep.rawText += data.delta.text;
      }
    } else if (type === 'main_done') {
      let round = run.rounds.find((r) => r.round === data.round);
      if (!round) {
        round = { round: data.round, mainStep: data.mainStep, tasks: [] };
        run.rounds.push(round);
      } else {
        round.mainStep = data.mainStep;
      }
      if (data.usage) run.usage = data.usage;
      if (data.sessionUsage) state.currentSession.usage = data.sessionUsage;
      state.liveAgentStatus[state.config.mainAgent.id] = 'done';
      renderHeader();
      renderTopology();
      renderRoster();
      renderTimeline();
      scrollTimelineBottom();
    } else if (type === 'dispatch_created') {
      let round = run.rounds.find((r) => r.round === data.round);
      if (!round) {
        round = { round: data.round, mainStep: {}, tasks: [] };
        run.rounds.push(round);
      }
      round.tasks = data.tasks;
      renderTimeline();
      scrollTimelineBottom();
    } else if (type === 'sub_start') {
      const round = run.rounds.find((r) => r.round === data.round);
      const idx = round?.tasks.findIndex((t) => t.taskId === data.taskId);
      if (round && idx >= 0) round.tasks[idx] = data.task;
      state.liveAgentStatus[data.agentId] = 'running';
      renderTopology();
      renderRoster();
      renderTimeline();
      scrollTimelineBottom();
    } else if (type === 'sub_delta') {
      const round = run.rounds.find((r) => r.round === data.round);
      const task = round?.tasks.find((t) => t.taskId === data.taskId);
      if (task) {
        if (data.delta.type === 'reasoning') task.reasoning += data.delta.text;
        else task.output += data.delta.text;
        scheduleStreamRender(data.taskId);
      }
    } else if (type === 'sub_tool_start' || type === 'sub_tool_done') {
      const round = run.rounds.find((r) => r.round === data.round);
      const task = round?.tasks.find((t) => t.taskId === data.taskId);
      if (task) {
        const ai = task.actions.findIndex((a) => a.id === data.action.id);
        if (ai >= 0) task.actions[ai] = data.action;
        else task.actions.push(data.action);
        renderTimeline();
        if (state.selectedInspect?.taskId === data.taskId) {
          renderInspector();
          scrollInspectorBottom();
        }
        scrollTimelineBottom();
      }
    } else if (type === 'sub_done') {
      const round = run.rounds.find((r) => r.round === data.round);
      const idx = round?.tasks.findIndex((t) => t.taskId === data.taskId);
      if (round && idx >= 0) round.tasks[idx] = data.task;
      if (data.usage) run.usage = data.usage;
      if (data.sessionUsage) state.currentSession.usage = data.sessionUsage;
      state.liveAgentStatus[data.agentId] = data.task.status === 'error' ? 'error' : 'done';
      renderHeader();
      renderTopology();
      renderRoster();
      renderTimeline();
      if (state.selectedInspect?.taskId === data.taskId) {
        renderInspector();
        scrollInspectorBottom();
      }
      scrollTimelineBottom();
    } else if (type === 'run_complete') {
      run.status = data.status;
      run.finalSummary = data.finalSummary || run.finalSummary;
      run.error = data.error || null;
      if (data.usage) run.usage = data.usage;
      if (data.sessionUsage) state.currentSession.usage = data.sessionUsage;
      state.liveAgentStatus = {};
      setRunningUI(false);
      renderHeader();
      renderTopology();
      renderRoster();
      renderTimeline();
      refreshSessions();
      scrollTimelineBottom();
      if (data.status === 'completed') toast('指挥任务已完成');
      else if (data.status === 'error') toast(`任务失败: ${data.error}`, 'err');
    }
  }

  function connectSse() {
    if (state.eventSource) state.eventSource.close();
    const es = new EventSource('/api/events');
    es.onopen = () => {
      if (state.sseConnectedOnce && state.currentSession?.id) {
        loadSession(state.currentSession.id).catch(() => { /* ignore */ });
      }
      state.sseConnectedOnce = true;
    };
    es.onmessage = (e) => {
      try {
        handleSseEvent(JSON.parse(e.data));
      } catch { /* ignore */ }
    };
    es.onerror = () => {
      setTimeout(() => connectSse(), 2500);
    };
    state.eventSource = es;
  }

  // Settings Modal
  function openSettingsModal() {
    const wrap = $('#providers-editor');
    wrap.innerHTML = (state.config?.providers || []).map((p) => `
      <div class="provider-box" data-provider-id="${esc(p.id)}">
        <div class="provider-box-head">
          <div>
            <span class="provider-name">${esc(p.name)}</span>
            <span class="provider-type">${esc(p.type)}</span>
          </div>
          <div class="provider-box-actions">
            <button class="btn-mini btn-fetch-models" data-provider-id="${esc(p.id)}">🔄 拉取最新模型</button>
            <button class="btn-mini btn-test-provider" data-provider-id="${esc(p.id)}">测试连通性</button>
          </div>
        </div>
        <div class="form-grid">
          ${p.type !== 'codebuddy-cli' && p.type !== 'mock' ? `
            <label class="form-field">
              <span>Base URL</span>
              <input type="text" class="pv-url" value="${esc(p.baseUrl || '')}" />
            </label>
            <label class="form-field">
              <span>API Key ${p.hasKey ? '<span style="color:var(--green)">(已保存，留空不修改)</span>' : ''}</span>
              <input type="password" class="pv-key" value="${esc(p.apiKey || '')}" placeholder="输入 API Key" />
            </label>
          ` : ''}
          ${p.type === 'codebuddy-cli' ? `
            <label class="form-field full">
              <span>WorkBuddy / CodeBuddy 数据目录 (cbcHome)</span>
              <input type="text" class="pv-cbchome" value="${esc(p.cbcHome || '')}" />
            </label>
          ` : ''}
          <label class="form-field full">
            <span>可用模型列表（英文逗号分隔）</span>
            <input type="text" class="pv-models" value="${esc((p.models || []).join(', '))}" />
          </label>
        </div>
        <div class="test-result" id="test-res-${esc(p.id)}"></div>
      </div>
    `).join('');

    wrap.querySelectorAll('.btn-fetch-models').forEach((btn) => {
      btn.onclick = async () => {
        const pid = btn.dataset.providerId;
        const box = btn.closest('.provider-box');
        const resEl = $(`#test-res-${pid}`);
        resEl.className = 'test-result';
        resEl.textContent = '正在拉取最新模型列表...';
        btn.disabled = true;
        try {
          await saveSettingsModal(true);
          const res = await api('/api/providers/fetch-models', {
            method: 'POST',
            body: JSON.stringify({ providerId: pid, save: true })
          });
          if (res.ok) {
            if (res.config) {
              state.config = res.config;
              renderHeader();
              renderRoster();
              renderTopology();
            }
            const modelsInput = box?.querySelector('.pv-models');
            if (modelsInput && Array.isArray(res.models)) {
              modelsInput.value = res.models.join(', ');
            }
            resEl.className = 'test-result ok';
            resEl.textContent = `✓ 已拉取 ${res.count} 个最新模型并同步到下拉列表`;
          } else {
            resEl.className = 'test-result err';
            resEl.textContent = `✕ 拉取失败：${res.error}`;
          }
        } catch (err) {
          resEl.className = 'test-result err';
          resEl.textContent = `✕ 拉取失败：${err.message}`;
        } finally {
          btn.disabled = false;
        }
      };
    });

    wrap.querySelectorAll('.btn-test-provider').forEach((btn) => {
      btn.onclick = async () => {
        const pid = btn.dataset.providerId;
        const resEl = $(`#test-res-${pid}`);
        resEl.className = 'test-result';
        resEl.textContent = '正在测试连通性...';
        btn.disabled = true;
        try {
          // Save current edits first so key/url updates apply before test
          await saveSettingsModal(true);
          const p = state.config.providers.find((x) => x.id === pid);
          const res = await api('/api/test-provider', {
            method: 'POST',
            body: JSON.stringify({ providerId: pid, model: p?.models?.[0] })
          });
          if (res.ok) {
            resEl.className = 'test-result ok';
            resEl.textContent = `✓ 连通成功 (${res.model}, ${fmtMs(res.latencyMs)})：${res.preview}`;
          } else {
            resEl.className = 'test-result err';
            resEl.textContent = `✕ 测试失败：${res.error}`;
          }
        } catch (err) {
          resEl.className = 'test-result err';
          resEl.textContent = `✕ 测试失败：${err.message}`;
        } finally {
          btn.disabled = false;
        }
      };
    });

    $('#settings-modal').classList.remove('hidden');
  }

  async function saveSettingsModal(silent = false) {
    const boxes = $$('#providers-editor .provider-box');
    const nextProviders = boxes.map((box) => {
      const pid = box.dataset.providerId;
      const orig = state.config.providers.find((p) => p.id === pid);
      const urlInput = box.querySelector('.pv-url');
      const keyInput = box.querySelector('.pv-key');
      const cbcInput = box.querySelector('.pv-cbchome');
      const modelsInput = box.querySelector('.pv-models');
      return {
        ...orig,
        baseUrl: urlInput ? urlInput.value.trim() : orig.baseUrl,
        apiKey: keyInput ? keyInput.value.trim() : orig.apiKey,
        cbcHome: cbcInput ? cbcInput.value.trim() : orig.cbcHome,
        models: (modelsInput?.value || '').split(',').map((s) => s.trim()).filter(Boolean)
      };
    });
    await saveConfigPatch({ providers: nextProviders }, silent);
    if (!silent) $('#settings-modal').classList.add('hidden');
  }

  // Agent Editor Modal
  function openAgentModal(mode, id = null) {
    state.editingAgent = { mode, id };
    const isMain = mode === 'main';
    const agent = isMain
      ? state.config.mainAgent
      : (mode === 'sub-edit'
        ? state.config.subAgents.find((s) => s.id === id)
        : { name: '', role: 'Specialist', icon: '🤖', color: '#38bdf8', providerId: 'workbuddy-cli', model: 'deepseek-v4.1-flash', description: '', systemPrompt: '' });

    $('#agent-modal-title').textContent = isMain ? '编辑主指挥官 AI' : (mode === 'sub-new' ? '新增子 AI 角色' : '编辑子 AI 角色');
    $('#am-name').value = agent.name || '';
    $('#am-role').value = agent.role || '';
    $('#am-icon').value = agent.icon || '🤖';
    $('#am-color').value = agent.color || '#38bdf8';
    $('#am-provider').innerHTML = providerOptionsHtml(agent.providerId);
    $('#am-model').innerHTML = modelOptionsHtml(agent.providerId, agent.model);
    $('#am-provider').onchange = () => {
      $('#am-model').innerHTML = modelOptionsHtml($('#am-provider').value, '');
    };
    $('#am-desc-wrap').classList.toggle('hidden', isMain);
    $('#am-desc').value = agent.description || '';
    $('#am-prompt').value = agent.systemPrompt || '';
    $('#btn-delete-agent').classList.toggle('hidden', mode !== 'sub-edit');
    $('#agent-modal').classList.remove('hidden');
  }

  async function saveAgentModal() {
    const info = state.editingAgent;
    if (!info) return;
    const data = {
      name: $('#am-name').value.trim() || '未命名 AI',
      role: $('#am-role').value.trim() || 'Worker',
      icon: $('#am-icon').value.trim() || '🤖',
      color: $('#am-color').value || '#38bdf8',
      providerId: $('#am-provider').value,
      model: $('#am-model').value,
      description: $('#am-desc').value.trim(),
      systemPrompt: $('#am-prompt').value.trim()
    };
    if (info.mode === 'main') {
      await saveConfigPatch({ mainAgent: { ...state.config.mainAgent, ...data } });
    } else if (info.mode === 'sub-new') {
      const nextSubs = [...state.config.subAgents, { ...data, enabled: true }];
      await saveConfigPatch({ subAgents: nextSubs });
    } else {
      const nextSubs = state.config.subAgents.map((s) => s.id === info.id ? { ...s, ...data } : s);
      await saveConfigPatch({ subAgents: nextSubs });
    }
    $('#agent-modal').classList.add('hidden');
  }

  async function deleteEditingAgent() {
    const info = state.editingAgent;
    if (!info || info.mode !== 'sub-edit') return;
    const nextSubs = state.config.subAgents.filter((s) => s.id !== info.id);
    await saveConfigPatch({ subAgents: nextSubs });
    $('#agent-modal').classList.add('hidden');
  }

  function bindGlobalEvents() {
    $('#btn-open-mcp').onclick = openMcpModal;
    $('#btn-copy-mcp').onclick = () => {
      const text = $('#mcp-config-code').textContent || '';
      navigator.clipboard?.writeText(text);
      toast('MCP 配置已复制');
    };
    $('#mode-btn-auto').onclick = () => {
      state.dispatchMode = 'auto';
      renderDispatchControls();
    };
    $('#mode-btn-direct').onclick = () => {
      state.dispatchMode = 'direct';
      renderDispatchControls();
    };
    $('#btn-open-settings').onclick = openSettingsModal;
    $('#btn-save-settings').onclick = () => saveSettingsModal(false);
    $('#btn-merge-presets').onclick = async () => {
      try {
        const res = await api('/api/providers/merge-presets', { method: 'POST' });
        if (res.config) {
          state.config = res.config;
          renderHeader();
          renderRoster();
          renderTopology();
          openSettingsModal();
          toast('已合并最新主流模型预设');
        }
      } catch (err) {
        toast(`同步预设失败: ${err.message}`, 'err');
      }
    };
    $('#btn-new-session').onclick = createNewSession;
    $('#btn-edit-main').onclick = () => openAgentModal('main');
    $('#btn-add-sub').onclick = () => openAgentModal('sub-new');
    $('#btn-save-agent').onclick = saveAgentModal;
    $('#btn-delete-agent').onclick = deleteEditingAgent;
    $('#btn-close-inspector').onclick = () => {
      state.selectedInspect = null;
      renderInspector();
      renderTimeline();
    };
    $('#btn-scroll-bottom').onclick = () => {
      state.autoScrollTimeline = true;
      scrollTimelineBottom(true);
    };
    $('#timeline-scroll').addEventListener('scroll', () => {
      const sc = $('#timeline-scroll');
      const near = isNearBottom(sc);
      state.autoScrollTimeline = near;
      if (near) $('#btn-scroll-bottom')?.classList.add('hidden');
    });
    $('#inspector-body').addEventListener('scroll', () => {
      state.autoScrollInspector = isNearBottom($('#inspector-body'), 100);
    });

    $$('.inspector-tabs .tab-btn').forEach((btn) => {
      btn.onclick = () => {
        state.inspectorTab = btn.dataset.tab;
        renderInspector();
      };
    });

    $$('[data-close-modal]').forEach((btn) => {
      btn.onclick = () => $(`#${btn.dataset.closeModal}`).classList.add('hidden');
    });

    $('#ws-enabled-toggle').onchange = (e) => {
      saveConfigPatch({ workspace: { ...state.config.workspace, enabled: e.target.checked } });
    };
    $('#ws-root-input').onchange = (e) => {
      saveConfigPatch({ workspace: { ...state.config.workspace, rootDir: e.target.value.trim() } });
    };
    $('#ws-approval-toggle').onchange = (e) => {
      saveConfigPatch({ workspace: { ...state.config.workspace, requireApproval: e.target.checked } });
    };

    $('#btn-send').onclick = sendPrompt;
    $('#btn-stop').onclick = async () => {
      if (!state.activeRunId) return;
      await api(`/api/runs/${encodeURIComponent(state.activeRunId)}/stop`, { method: 'POST' });
    };
    $('#prompt-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendPrompt();
      }
    });

    $$('.chip').forEach((chip) => {
      chip.onclick = () => {
        $('#prompt-input').value = chip.dataset.prompt || '';
        $('#prompt-input').focus();
      };
    });
  }

  async function init() {
    bindGlobalEvents();
    const cfgRes = await api('/api/config');
    state.config = cfgRes.config;
    state.workbuddyCli = cfgRes.workbuddyCli;
    renderHeader();
    renderRoster();
    renderTopology();
    renderDispatchControls();
    await refreshSessions();
    if (state.sessions.length > 0) {
      await loadSession(state.sessions[0].id);
    } else {
      renderTimeline();
    }
    connectSse();
  }

  init().catch((err) => {
    console.error(err);
    toast(`初始化失败: ${err.message}`, 'err');
  });
})();
