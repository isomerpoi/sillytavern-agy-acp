// SillyTavern 前端扩展 v1.1.14：实时展示 AGY 官方 5h/周剩余额度、上一轮缓存命中率、自动动态拉取最新模型与一键在线更新
(() => {
  const EXT_KEY = 'agy_acp_ui';
  const API_BASE = '/api/plugins/agy-acp';
  const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:8770/v1';

  const DEFAULT_UI_SETTINGS = {
    showChatBar: true,
    autoRefreshAfterGen: true,
  };

  let lastStatus = null;
  let lastQuota = null;
  let isFetchingQuota = false;
  let isFetchingModels = false;
  let isCheckingUpdate = false;
  let isApplyingUpdate = false;
  let lastAutoRefreshAt = 0;

  function getCtx() {
    return window.SillyTavern?.getContext?.() || null;
  }

  function getHeaders() {
    const ctx = getCtx();
    if (typeof ctx?.getRequestHeaders === 'function') {
      return ctx.getRequestHeaders();
    }
    return { 'Content-Type': 'application/json' };
  }

  function getUiSettings() {
    const ctx = getCtx();
    if (!ctx?.extensionSettings) {
      return { ...DEFAULT_UI_SETTINGS };
    }
    if (!ctx.extensionSettings[EXT_KEY] || typeof ctx.extensionSettings[EXT_KEY] !== 'object') {
      ctx.extensionSettings[EXT_KEY] = { ...DEFAULT_UI_SETTINGS };
    }
    const cfg = ctx.extensionSettings[EXT_KEY];
    for (const [k, v] of Object.entries(DEFAULT_UI_SETTINGS)) {
      if (cfg[k] === undefined) cfg[k] = v;
    }
    return cfg;
  }

  function saveUiSettings() {
    const ctx = getCtx();
    ctx?.saveSettingsDebounced?.();
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatNumber(n) {
    const num = Number(n || 0);
    if (!Number.isFinite(num)) return '0';
    if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
    if (num >= 10_000) return `${(num / 1000).toFixed(1)}k`;
    return num.toLocaleString();
  }

  function formatResetCountdown(isoStr) {
    if (!isoStr) return '满额待触发';
    const targetMs = Date.parse(isoStr);
    if (!Number.isFinite(targetMs)) return '未知';
    const diffSec = Math.floor((targetMs - Date.now()) / 1000);
    if (diffSec <= 0) return '即将刷新';
    const days = Math.floor(diffSec / 86400);
    const hours = Math.floor((diffSec % 86400) / 3600);
    const mins = Math.floor((diffSec % 3600) / 60);
    if (days > 0) return `${days}天${hours}小时后重置`;
    if (hours > 0) return `${hours}小时${mins}分后重置`;
    return `${Math.max(1, mins)}分钟后重置`;
  }

  function pctClass(pct) {
    if (pct === null || pct === undefined) return 'mid';
    if (pct >= 50) return 'high';
    if (pct >= 20) return 'mid';
    return 'low';
  }

  function formatPct(pct) {
    if (pct === null || pct === undefined || !Number.isFinite(pct)) return '--';
    return pct === 100 ? '100%' : `${pct.toFixed(1)}%`;
  }

  function notify(type, text) {
    if (window.toastr && typeof window.toastr[type] === 'function') {
      window.toastr[type](text, 'AGY ACP');
    } else {
      console.log(`[AGY ACP][${type}]`, text);
    }
  }

  async function apiGet(path) {
    const res = await fetch(`${API_BASE}${path}`, {
      method: 'GET',
      headers: getHeaders(),
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j?.error) msg = j.error;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    return res.json();
  }

  async function apiPost(path, payload) {
    const res = await fetch(`${API_BASE}${path}`, {
      method: 'POST',
      headers: getHeaders(),
      body: JSON.stringify(payload || {}),
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const j = await res.json();
        if (j?.error) msg = j.error;
      } catch {
        // ignore
      }
      throw new Error(msg);
    }
    return res.json();
  }

  function findGroupSummary(groups, keyword) {
    if (!Array.isArray(groups)) return null;
    const g = groups.find((x) => String(x?.name || '').toLowerCase().includes(keyword));
    if (!g || !Array.isArray(g.buckets)) return null;
    const b5h = g.buckets.find((b) => b.window === '5h' || String(b.id).includes('5h'));
    const bWk = g.buckets.find((b) => b.window === 'weekly' || String(b.id).includes('weekly'));
    return { name: g.name, b5h, bWk };
  }

  function renderChatBar() {
    const bar = document.getElementById('agy-acp-chat-bar');
    if (!bar) return;

    const uiSettings = getUiSettings();
    bar.classList.toggle('hidden', !uiSettings.showChatBar);
    if (!uiSettings.showChatBar) return;

    const running = Boolean(lastStatus?.running);
    const tierName = lastStatus?.tier?.name || lastQuota?.tier?.name || '';
    const groups = lastQuota?.groups || lastStatus?.quota?.groups || [];
    const gemini = findGroupSummary(groups, 'gemini');
    const claude = findGroupSummary(groups, 'claude');
    const lastTurn = lastStatus?.pool?.lastTurnMetrics;
    const warnCount = Array.isArray(lastStatus?.pool?.warnings) ? lastStatus.pool.warnings.length : 0;

    let metricsHtml = '';
    if (!lastStatus) {
      metricsHtml = '<span class="agy-acp-muted">正在连接服务端插件...</span>';
    } else if (!running) {
      metricsHtml = `<span class="agy-acp-pct-low">未启动（${escapeHtml(lastStatus.reason || '离线')}）</span>`;
    } else if (!gemini && !claude) {
      metricsHtml = isFetchingQuota
        ? '<span class="agy-acp-muted">正在拉取官方额度...</span>'
        : '<span class="agy-acp-muted">点击右侧刷新查看额度</span>';
    } else {
      const parts = [];
      if (gemini) {
        const p5 = gemini.b5h?.remainingPercent;
        const pw = gemini.bWk?.remainingPercent;
        const tip = `Gemini 5h: ${formatResetCountdown(gemini.b5h?.resetTime)} | 周: ${formatResetCountdown(gemini.bWk?.resetTime)}`;
        parts.push(
          `<span class="agy-acp-pill-metric" title="${escapeHtml(tip)}">Gemini ` +
            `5h <span class="agy-acp-pct-${pctClass(p5)}">${formatPct(p5)}</span>` +
            ` · 周 <span class="agy-acp-pct-${pctClass(pw)}">${formatPct(pw)}</span></span>`,
        );
      }
      if (claude) {
        const p5 = claude.b5h?.remainingPercent;
        const pw = claude.bWk?.remainingPercent;
        const tip = `Claude 5h: ${formatResetCountdown(claude.b5h?.resetTime)} | 周: ${formatResetCountdown(claude.bWk?.resetTime)}`;
        parts.push(
          `<span class="agy-acp-pill-metric" title="${escapeHtml(tip)}">Claude ` +
            `5h <span class="agy-acp-pct-${pctClass(p5)}">${formatPct(p5)}</span>` +
            ` · 周 <span class="agy-acp-pct-${pctClass(pw)}">${formatPct(pw)}</span></span>`,
        );
      }
      if (lastTurn) {
        const hitPct = Number(lastTurn.cacheHitPercent || 0);
        const hitTip = `上一轮输入: ${formatNumber(lastTurn.inputTokens)} | 缓存命中: ${formatNumber(lastTurn.cachedReadTokens)} | 输出: ${formatNumber(lastTurn.outputTokens)}（思考 ${formatNumber(lastTurn.thoughtTokens)}）`;
        parts.push(
          `<span class="agy-acp-pill-metric" title="${escapeHtml(hitTip)}">缓存 <span class="agy-acp-pct-${pctClass(hitPct)}">${hitPct}%</span></span>`,
        );
      }
      metricsHtml = parts.join('<span class="agy-acp-muted">|</span>');
    }

    const tierHtml = tierName
      ? `<span class="agy-acp-badge tier">${escapeHtml(tierName)}</span>`
      : '';
    const warnHtml =
      warnCount > 0
        ? `<span class="agy-acp-badge off" title="存在 ${warnCount} 条耗额优化提示，请打开扩展栏 AGY ACP 面板查看">提示 ${warnCount}</span>`
        : '';

    bar.innerHTML = `
      <div class="agy-acp-bar-left">
        <span class="agy-acp-dot ${running ? 'ok' : 'off'}"></span>
        <strong>AGY</strong>
        ${tierHtml}
        ${metricsHtml}
        ${warnHtml}
      </div>
      <div class="agy-acp-bar-actions">
        <button type="button" class="agy-acp-icon-btn" id="agy-acp-bar-refresh" title="刷新 AGY 官方额度（0 Token 消耗）">
          <i class="fa-solid fa-rotate ${isFetchingQuota ? 'agy-acp-spin' : ''}"></i>
        </button>
        <button type="button" class="agy-acp-icon-btn" id="agy-acp-bar-reset" title="手动重置全部 AGY ACP 会话（改完前文或切大预设时点此同步）">
          <i class="fa-solid fa-broom"></i>
        </button>
      </div>
    `;

    document.getElementById('agy-acp-bar-refresh')?.addEventListener('click', () => {
      refreshQuota(true);
    });
    document.getElementById('agy-acp-bar-reset')?.addEventListener('click', () => {
      resetSessions('');
    });
  }

  function renderPanel() {
    const statusBadgeEl = document.getElementById('agy-acp-header-meta');
    const warnBox = document.getElementById('agy-acp-warn-container');
    const quotaBox = document.getElementById('agy-acp-quota-box');
    const statsBox = document.getElementById('agy-acp-stats-box');
    const sessionsBox = document.getElementById('agy-acp-sessions-box');
    const quotaTimeEl = document.getElementById('agy-acp-quota-time');

    if (statusBadgeEl) {
      if (!lastStatus) {
        statusBadgeEl.innerHTML = '<span class="agy-acp-badge off">未检测到服务端插件</span>';
      } else {
        const running = Boolean(lastStatus.running);
        const tierName = lastStatus?.tier?.name || lastQuota?.tier?.name || '';
        const upd = lastStatus?.update;
        const updCheck = upd?.lastCheck;
        let updBadge = '';
        if (upd?.pendingRestartVersion) {
          updBadge = `<span class="agy-acp-badge ok" title="已完成在线更新，重启一次酒馆并刷新网页生效">待重启 v${escapeHtml(upd.pendingRestartVersion)}</span>`;
        } else if (updCheck?.ok && updCheck?.hasUpdate) {
          updBadge = `<span class="agy-acp-badge update" title="发现新版本 v${escapeHtml(updCheck.latestVersion)}，可在下方一键在线更新">有更新 v${escapeHtml(updCheck.latestVersion)}</span>`;
        }
        statusBadgeEl.innerHTML =
          `<span class="agy-acp-badge ${running ? 'ok' : 'off'}">${running ? `在线 v${escapeHtml(lastStatus.version || '1.1.14')}` : '未运行'}</span>` +
          (tierName ? `<span class="agy-acp-badge tier">${escapeHtml(tierName)}</span>` : '') +
          updBadge;
      }
    }

    const warnings = lastStatus?.pool?.warnings || [];
    if (warnBox) {
      if (warnings.length === 0) {
        warnBox.innerHTML = '';
      } else {
        warnBox.innerHTML = `
          <div class="agy-acp-warn-box">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px;">
              <strong>省额度 / 缓存诊断提示</strong>
              <button type="button" class="agy-acp-btn" id="agy-acp-btn-clear-warn" style="padding:2px 6px;font-size:11px;">知道了</button>
            </div>
            ${warnings.map((w) => `<div class="agy-acp-warn-item">· ${escapeHtml(w.message)}</div>`).join('')}
          </div>
        `;
        document.getElementById('agy-acp-btn-clear-warn')?.addEventListener('click', async () => {
          await apiPost('/reset', { clearWarnings: true }).catch(() => {});
          await refreshStatus();
        });
      }
    }

    const quota = lastQuota || lastStatus?.quota || null;
    if (quotaTimeEl) {
      if (isFetchingQuota) {
        quotaTimeEl.textContent = '正在查询...';
      } else if (quota?.fetchedAt) {
        const t = new Date(quota.fetchedAt);
        quotaTimeEl.textContent = `更新于 ${t.toLocaleTimeString()}`;
      } else {
        quotaTimeEl.textContent = '尚未拉取';
      }
    }

    if (quotaBox) {
      if (!quota) {
        quotaBox.innerHTML = '<div class="agy-acp-muted">点击右上角「刷新额度」通过官方 agy /usage 查询剩余百分比（0 Token 消耗）。</div>';
      } else if (!quota.ok) {
        quotaBox.innerHTML = `<div class="agy-acp-pct-low">额度拉取失败：${escapeHtml(quota.error || '未知错误')}</div>`;
      } else if (!Array.isArray(quota.groups) || quota.groups.length === 0) {
        quotaBox.innerHTML = '<div class="agy-acp-muted">当前账号未返回分组额度数据。</div>';
      } else {
        quotaBox.innerHTML = quota.groups
          .map((g) => {
            const bucketsHtml = (g.buckets || [])
              .map((b) => {
                const label = b.window === '5h' ? '5 小时额度' : b.window === 'weekly' ? '每周额度' : b.name;
                const pct = b.remainingPercent;
                const cls = pctClass(pct);
                const resetTxt = formatResetCountdown(b.resetTime);
                const width = pct === null ? 0 : Math.max(0, Math.min(100, pct));
                return `
                  <div class="agy-acp-bucket" title="${escapeHtml(b.description || '')}">
                    <div class="agy-acp-bucket-row">
                      <span>${escapeHtml(label)}</span>
                      <span>
                        <strong class="agy-acp-pct-${cls}">${formatPct(pct)}</strong>
                        <span class="agy-acp-muted"> · ${escapeHtml(resetTxt)}</span>
                      </span>
                    </div>
                    <div class="agy-acp-bar-track">
                      <div class="agy-acp-bar-fill ${cls}" style="width:${width}%"></div>
                    </div>
                  </div>
                `;
              })
              .join('');

            return `
              <div class="agy-acp-quota-group">
                <div class="agy-acp-group-name">
                  <span>${escapeHtml(g.name)}</span>
                </div>
                ${bucketsHtml}
              </div>
            `;
          })
          .join('');
      }
    }

    const pool = lastStatus?.pool;
    const totals = pool?.totals || { turns: 0, reusedTurns: 0, inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, thoughtTokens: 0 };
    const lastTurn = pool?.lastTurnMetrics;
    if (statsBox) {
      const denom = (totals.inputTokens || 0) + (totals.cachedReadTokens || 0);
      const cacheRate = denom > 0 ? `${Math.round((totals.cachedReadTokens / denom) * 100)}%` : '0%';
      const lastHitTxt = lastTurn ? `${lastTurn.cacheHitPercent}% (${lastTurn.reused ? '复用' : '首轮'})` : '--';
      statsBox.innerHTML = `
        <div class="agy-acp-stat-card">
          <div class="agy-acp-stat-label">活跃会话 / 复用轮数</div>
          <div class="agy-acp-stat-val">${pool ? pool.activeSessions : 0} 个 · ${totals.reusedTurns || 0}/${totals.turns || 0} 轮</div>
        </div>
        <div class="agy-acp-stat-card">
          <div class="agy-acp-stat-label">上一轮缓存命中率</div>
          <div class="agy-acp-stat-val">${escapeHtml(lastHitTxt)}</div>
        </div>
        <div class="agy-acp-stat-card">
          <div class="agy-acp-stat-label">累计缓存读取 (cachedRead)</div>
          <div class="agy-acp-stat-val">${formatNumber(totals.cachedReadTokens)} (${cacheRate})</div>
        </div>
        <div class="agy-acp-stat-card">
          <div class="agy-acp-stat-label">累计输出 / 思考 Token</div>
          <div class="agy-acp-stat-val">${formatNumber(totals.outputTokens)} / ${formatNumber(totals.thoughtTokens)}</div>
        </div>
      `;
    }

    if (sessionsBox) {
      const list = pool?.sessions || [];
      if (list.length === 0) {
        sessionsBox.innerHTML = '<div class="agy-acp-muted">当前无活跃 ACP 会话（发送消息后自动建立并持续复用吃缓存）。</div>';
      } else {
        sessionsBox.innerHTML = list
          .map((s) => {
            const ctxUsed = s.contextWindow?.used ?? 0;
            const ctxSize = s.contextWindow?.size ?? 0;
            const ctxTxt = ctxSize > 0 ? `${formatNumber(ctxUsed)} / ${formatNumber(ctxSize)}` : '--';
            const closeKey = s.laneKey || s.chatKey;
            return `
              <div class="agy-acp-session-item">
                <div class="agy-acp-session-info">
                  <div><strong>${escapeHtml(s.model || 'default')}</strong> · ${s.turnCount} 轮 ${s.busy ? '（生成中）' : ''}</div>
                  <div class="agy-acp-session-id">key: ${escapeHtml(s.chatKey)} · 上下文: ${ctxTxt}</div>
                </div>
                <button type="button" class="agy-acp-btn danger agy-acp-close-one" data-chat-key="${escapeHtml(closeKey)}">关闭</button>
              </div>
            `;
          })
          .join('');

        sessionsBox.querySelectorAll('.agy-acp-close-one').forEach((btn) => {
          btn.addEventListener('click', () => {
            const key = btn.getAttribute('data-chat-key') || '';
            resetSessions(key);
          });
        });
      }
    }

    const srvCfg = lastStatus?.config;
    if (srvCfg) {
      const agent = document.getElementById('agy-acp-agent');
      if (agent && !agent.disabled) agent.value = srvCfg.agent || '';
      const timeoutInput = document.getElementById('agy-acp-timeout-sec');
      const proxyInput = document.getElementById('agy-acp-proxy-url');
      const thoughtsChk = document.getElementById('agy-acp-include-thoughts');
      const inlineErrChk = document.getElementById('agy-acp-inline-errors');
      const wbDeltaChk = document.getElementById('agy-acp-wb-delta');
      const rewindRebuildChk = document.getElementById('agy-acp-rewind-rebuild');
      const keepRerollChk = document.getElementById('agy-acp-keep-reroll-cache');
      const autoRebuildChk = document.getElementById('agy-acp-auto-rebuild');
      if (timeoutInput && document.activeElement !== timeoutInput) {
        timeoutInput.value = String(srvCfg.turnTimeoutSeconds ?? 300);
      }
      if (proxyInput && document.activeElement !== proxyInput) {
        proxyInput.value = String(srvCfg.proxyUrl || '');
      }
      if (thoughtsChk) thoughtsChk.checked = Boolean(srvCfg.includeThoughts);
      if (inlineErrChk) inlineErrChk.checked = srvCfg.inlineErrors !== false;
      if (wbDeltaChk) wbDeltaChk.checked = srvCfg.injectWorldbookDelta !== false;
      if (rewindRebuildChk) rewindRebuildChk.checked = srvCfg.autoRebuildOnRewind !== false;
      if (keepRerollChk) keepRerollChk.checked = Boolean(srvCfg.keepCacheOnReroll);
      if (autoRebuildChk) autoRebuildChk.checked = Boolean(srvCfg.autoRebuildOnEdit);
    }

    const modelsMetaEl = document.getElementById('agy-acp-models-meta');
    if (modelsMetaEl) {
      if (isFetchingModels) {
        modelsMetaEl.textContent = '正在实时拉取官方最新模型列表...';
      } else if (lastStatus) {
        const cnt = Number(lastStatus.modelsCount || lastStatus.models?.length || 0);
        const src =
          lastStatus.modelsSource === 'cli'
            ? '官方 CLI 实时同步'
            : lastStatus.modelsSource === 'acp_session'
              ? 'ACP 会话实时同步'
              : '兜底缓存（点右侧刷新实时拉取）';
        const timeTxt = lastStatus.modelsFetchedAt
          ? ` · ${new Date(lastStatus.modelsFetchedAt).toLocaleTimeString()}`
          : '';
        modelsMetaEl.textContent = `已发现 ${cnt} 个模型 · ${src}${timeTxt}`;
      } else {
        modelsMetaEl.textContent = '';
      }
    }

    const updateBoxEl = document.getElementById('agy-acp-update-box');
    if (updateBoxEl) {
      const upd = lastStatus?.update;
      const chk = upd?.lastCheck;
      const pending = upd?.pendingRestartVersion || chk?.pendingRestartVersion || null;
      const chTxt = upd?.channel === 'enhanced' ? '特殊增强版 (enhanced)' : '官方原版 (main)';
      const modeTxt = upd?.installMode === 'git' ? 'Git 仓库' : '文件包';

      if (isApplyingUpdate || upd?.updating) {
        updateBoxEl.innerHTML =
          '<div class="agy-acp-muted">正在下载最新版本、校验代码语法并同步后端与前端面板，请勿关闭酒馆...</div>';
      } else if (isCheckingUpdate) {
        updateBoxEl.innerHTML = '<div class="agy-acp-muted">正在连接 GitHub 检查最新版本...</div>';
      } else if (pending) {
        updateBoxEl.innerHTML =
          `<div class="agy-acp-pct-high">已在线更新至 v${escapeHtml(pending)}（当前内存运行 v${escapeHtml(lastStatus?.version || '')}）</div>` +
          '<div class="agy-acp-muted" style="margin-top:3px;">重启一次 SillyTavern 并刷新浏览器页面即可生效；你的代理和面板配置已完整保留。</div>';
      } else if (chk?.ok && chk?.hasUpdate) {
        const notesHtml = chk.releaseNotes
          ? `<div class="agy-acp-update-notes">${escapeHtml(chk.releaseNotes)}</div>`
          : '';
        const linkHtml = chk.releaseUrl
          ? `<a class="agy-acp-btn" href="${escapeHtml(chk.releaseUrl)}" target="_blank" rel="noopener" style="text-decoration:none;"><i class="fa-solid fa-arrow-up-right-from-square"></i> 发布页</a>`
          : '';
        updateBoxEl.innerHTML =
          `<div><strong style="color:#fde68a;">发现新版本 v${escapeHtml(chk.latestVersion)}</strong> <span class="agy-acp-muted">（当前 v${escapeHtml(upd?.currentVersion || lastStatus?.version || '')} · ${escapeHtml(chTxt)} · ${escapeHtml(modeTxt)}）</span></div>` +
          notesHtml +
          `<div class="agy-acp-btn-row">` +
          `<button type="button" class="agy-acp-btn primary" id="agy-acp-btn-apply-update"><i class="fa-solid fa-cloud-arrow-down"></i> 立即在线更新至 v${escapeHtml(chk.latestVersion)}</button>` +
          linkHtml +
          `</div>`;
        document.getElementById('agy-acp-btn-apply-update')?.addEventListener('click', () => {
          applyPluginUpdate(chk.latestVersion);
        });
      } else if (chk?.ok) {
        const tStr = chk.checkedAt ? ` · 检查于 ${new Date(chk.checkedAt).toLocaleTimeString()}` : '';
        updateBoxEl.innerHTML =
          `<div class="agy-acp-muted">当前已是最新版本 v${escapeHtml(upd?.currentVersion || lastStatus?.version || '')} · ${escapeHtml(chTxt)} · ${escapeHtml(modeTxt)}${escapeHtml(tStr)}</div>`;
      } else if (chk && !chk.ok && chk.error) {
        updateBoxEl.innerHTML =
          `<div class="agy-acp-pct-low">检查更新失败：${escapeHtml(chk.error)}</div>` +
          '<div class="agy-acp-muted" style="margin-top:3px;">如未开 TUN 直连 GitHub 超时，请先在下方填写「AGY 子进程代理地址」后再点检查更新。</div>';
      } else if (lastStatus) {
        updateBoxEl.innerHTML =
          `<div class="agy-acp-muted">当前版本 v${escapeHtml(lastStatus.version || '')} · ${escapeHtml(chTxt)} · ${escapeHtml(modeTxt)} · 点击右上角「检查更新」在线检测并一键升级</div>`;
      } else {
        updateBoxEl.innerHTML = '<div class="agy-acp-muted">等待服务端插件连接...</div>';
      }
    }

    renderChatBar();
  }

  async function refreshStatus() {
    try {
      lastStatus = await apiGet('/status');
      if (lastStatus?.quota && !lastQuota) {
        lastQuota = lastStatus.quota;
      }
    } catch {
      lastStatus = null;
    }
    renderPanel();
  }

  async function refreshQuota(force = false) {
    if (isFetchingQuota) return;
    isFetchingQuota = true;
    renderPanel();
    try {
      const data = await apiGet(`/quota${force ? '?force=1' : ''}`);
      lastQuota = data;
      if (data?.tier && lastStatus) {
        lastStatus.tier = data.tier;
      }
      if (force) {
        if (data?.cooldown) {
          notify('info', '15 秒内已刷新过额度，当前展示最新缓存。');
        } else if (data?.ok) {
          notify('success', '已更新 AGY 官方剩余额度。');
        } else {
          notify('warning', `额度刷新失败：${data?.error || '未知错误'}`);
        }
      }
    } catch (err) {
      if (force) {
        notify('error', `无法查询额度：${err.message}`);
      }
    } finally {
      isFetchingQuota = false;
      renderPanel();
    }
  }

  async function refreshAgents() {
    const select = document.getElementById('agy-acp-agent');
    if (!select) return;
    select.disabled = true;
    try {
      const { ok, agents, agent } = await apiGet('/agents');
      select.replaceChildren(new Option('默认', ''));
      for (const name of agents) select.add(new Option(name, name));
      if (agent && !agents.includes(agent)) select.add(new Option(ok ? agent + '（不可用）' : agent, agent));
      select.value = agent;
      select.disabled = false;
      if (!ok) notify('warning', '读取 Agent 列表失败');
    } catch {
      notify('warning', '读取 Agent 列表失败');
    }
  }

  async function refreshModels(force = true) {
    if (isFetchingModels) return;
    isFetchingModels = true;
    renderPanel();
    try {
      const data = await apiGet(`/models${force ? '?force=1' : ''}`);
      if (lastStatus && Array.isArray(data?.models)) {
        lastStatus.models = data.models;
        lastStatus.modelsCount = data.models.length;
        lastStatus.modelsSource = data.source;
        lastStatus.modelsFetchedAt = data.fetchedAt;
      }
      if (data?.cooldown) {
        notify('info', `8 秒内刚同步过模型列表（共 ${data.models?.length || 0} 个），直接去插头面板点「连接」即可看到最新模型。`);
      } else if (data?.ok) {
        notify('success', `已同步官方最新模型（共 ${data.models?.length || 0} 个），点插头面板「连接」即可下拉选择。`);
      } else {
        notify('warning', `拉取最新模型失败：${data?.error || '请检查 AGY 登录与代理'}`);
      }
    } catch (err) {
      notify('error', `无法拉取模型列表：${err.message}`);
    } finally {
      isFetchingModels = false;
      renderPanel();
    }
  }

  async function checkPluginUpdate(force = true) {
    if (isCheckingUpdate) return;
    isCheckingUpdate = true;
    renderPanel();
    try {
      const data = await apiGet(`/update/check${force ? '?force=1' : ''}`);
      if (lastStatus) {
        lastStatus.update = {
          ...(lastStatus.update || {}),
          currentVersion: data.currentVersion || lastStatus.version,
          channel: data.channel || lastStatus.update?.channel || 'main',
          installMode: data.installMode || lastStatus.update?.installMode || 'files',
          pendingRestartVersion: data.pendingRestartVersion || lastStatus.update?.pendingRestartVersion || null,
          lastCheck: data,
        };
      }
      if (data?.cooldown) {
        notify('info', '15 秒内刚检查过更新，当前显示最新检测结果。');
      } else if (!data?.ok) {
        notify('warning', `检查更新失败：${data?.error || '请检查网络或代理设置'}`);
      } else if (data?.hasUpdate) {
        notify('success', `发现新版本 v${data.latestVersion}！可在扩展面板一键在线更新。`);
      } else if (data?.alreadyUpdatedPendingRestart || data?.pendingRestartVersion) {
        notify('info', `已更新至 v${data.pendingRestartVersion || data.latestVersion}，重启一次酒馆即可生效。`);
      } else {
        notify('success', `当前已是最新版本 v${data.latestVersion}。`);
      }
    } catch (err) {
      notify('error', `检查更新失败：${err.message}`);
    } finally {
      isCheckingUpdate = false;
      renderPanel();
    }
  }

  async function applyPluginUpdate(targetVersion = '') {
    if (isApplyingUpdate) return;
    const ok = window.confirm(
      `确认在线更新 AGY ACP 插件${targetVersion ? `至 v${targetVersion}` : ''}吗？\n\n` +
        '更新过程会自动从官方 GitHub 仓库拉取代码、执行语法预检（失败自动回滚），完整保留你的代理与运行期设置，并自动同步前端扩展。\n' +
        '更新完成后需重启一次 SillyTavern 并刷新网页生效。',
    );
    if (!ok) return;

    isApplyingUpdate = true;
    renderPanel();
    try {
      const res = await apiPost('/update/apply', {});
      if (res?.ok && res?.updated) {
        notify('success', res.message || `已在线更新至 v${res.updatedVersion}，请重启酒馆并刷新网页生效。`);
      } else if (res?.ok) {
        notify('info', res.message || '当前已是最新版本。');
      } else {
        notify('error', `在线更新失败：${res?.error || '未知错误'}`);
      }
      await refreshStatus();
    } catch (err) {
      notify('error', `在线更新异常：${err.message}`);
    } finally {
      isApplyingUpdate = false;
      renderPanel();
    }
  }

  async function resetSessions(chatKey = '') {
    try {
      const res = await apiPost('/reset', chatKey ? { chatKey } : {});
      notify('success', chatKey ? `已关闭会话 ${chatKey}` : `已重置全部活跃会话（共 ${res.closedCount || 0} 个）`);
      await refreshStatus();
    } catch (err) {
      notify('error', `重置会话失败：${err.message}`);
    }
  }

  async function pushServerConfig(patch) {
    try {
      const res = await apiPost('/config', patch);
      if (lastStatus && res?.config) {
        lastStatus.config = res.config;
      }
      notify('success', '运行期参数已生效（无需重启酒馆）。');
      renderPanel();
    } catch (err) {
      notify('error', `更新配置失败：${err.message}`);
      renderPanel();
    }
  }

  function quickFillBridgeEndpoint() {
    const rawUrl = lastStatus?.bridgeUrl || DEFAULT_BRIDGE_URL;
    const url = rawUrl.replace(/\/chat\/completions\/?$/i, '');
    const $mainApi = window.jQuery?.('#main_api');
    const $source = window.jQuery?.('#chat_completion_source');
    const $customUrl = window.jQuery?.('#custom_api_url_text');

    if ($mainApi?.length) {
      $mainApi.val('openai').trigger('change');
    }
    if ($source?.length) {
      $source.val('custom').trigger('change');
    }
    if ($customUrl?.length) {
      $customUrl.val(url).trigger('input').trigger('change');
    }

    const fcOn = window.jQuery?.('#openai_function_calling')?.prop('checked');
    setTimeout(() => {
      window.jQuery?.('#api_button_openai')?.trigger('click');
    }, 150);

    notify(
      'success',
      fcOn
        ? `已填入 ${url} 并触发连接（检测到开启了函数调用，如非输出封装预设建议关闭以防偷跑耗额）。`
        : `已填入 ${url} 并触发连接。`,
    );
  }

  function mountChatBar() {
    if (document.getElementById('agy-acp-chat-bar')) return;
    const target = document.getElementById('form_sheld') || document.getElementById('send_form');
    if (!target) return;

    const bar = document.createElement('div');
    bar.id = 'agy-acp-chat-bar';
    target.insertBefore(bar, target.firstChild);
    const modelsMetaEl = document.getElementById('agy-acp-models-meta');
    if (modelsMetaEl) {
      if (isFetchingModels) {
        modelsMetaEl.textContent = '正在实时拉取官方最新模型列表...';
      } else if (lastStatus) {
        const cnt = Number(lastStatus.modelsCount || lastStatus.models?.length || 0);
        const src =
          lastStatus.modelsSource === 'cli'
            ? '官方 CLI 实时同步'
            : lastStatus.modelsSource === 'acp_session'
              ? 'ACP 会话实时同步'
              : '兜底缓存（点右侧刷新实时拉取）';
        const timeTxt = lastStatus.modelsFetchedAt
          ? ` · ${new Date(lastStatus.modelsFetchedAt).toLocaleTimeString()}`
          : '';
        modelsMetaEl.textContent = `已发现 ${cnt} 个模型 · ${src}${timeTxt}`;
      } else {
        modelsMetaEl.textContent = '';
      }
    }

    const updateBoxEl = document.getElementById('agy-acp-update-box');
    if (updateBoxEl) {
      const upd = lastStatus?.update;
      const chk = upd?.lastCheck;
      const pending = upd?.pendingRestartVersion || chk?.pendingRestartVersion || null;
      const chTxt = upd?.channel === 'enhanced' ? '特殊增强版 (enhanced)' : '官方原版 (main)';
      const modeTxt = upd?.installMode === 'git' ? 'Git 仓库' : '文件包';

      if (isApplyingUpdate || upd?.updating) {
        updateBoxEl.innerHTML =
          '<div class="agy-acp-muted">正在下载最新版本、校验代码语法并同步后端与前端面板，请勿关闭酒馆...</div>';
      } else if (isCheckingUpdate) {
        updateBoxEl.innerHTML = '<div class="agy-acp-muted">正在连接 GitHub 检查最新版本...</div>';
      } else if (pending) {
        updateBoxEl.innerHTML =
          `<div class="agy-acp-pct-high">已在线更新至 v${escapeHtml(pending)}（当前内存运行 v${escapeHtml(lastStatus?.version || '')}）</div>` +
          '<div class="agy-acp-muted" style="margin-top:3px;">重启一次 SillyTavern 并刷新浏览器页面即可生效；你的代理和面板配置已完整保留。</div>';
      } else if (chk?.ok && chk?.hasUpdate) {
        const notesHtml = chk.releaseNotes
          ? `<div class="agy-acp-update-notes">${escapeHtml(chk.releaseNotes)}</div>`
          : '';
        const linkHtml = chk.releaseUrl
          ? `<a class="agy-acp-btn" href="${escapeHtml(chk.releaseUrl)}" target="_blank" rel="noopener" style="text-decoration:none;"><i class="fa-solid fa-arrow-up-right-from-square"></i> 发布页</a>`
          : '';
        updateBoxEl.innerHTML =
          `<div><strong style="color:#fde68a;">发现新版本 v${escapeHtml(chk.latestVersion)}</strong> <span class="agy-acp-muted">（当前 v${escapeHtml(upd?.currentVersion || lastStatus?.version || '')} · ${escapeHtml(chTxt)} · ${escapeHtml(modeTxt)}）</span></div>` +
          notesHtml +
          `<div class="agy-acp-btn-row">` +
          `<button type="button" class="agy-acp-btn primary" id="agy-acp-btn-apply-update"><i class="fa-solid fa-cloud-arrow-down"></i> 立即在线更新至 v${escapeHtml(chk.latestVersion)}</button>` +
          linkHtml +
          `</div>`;
        document.getElementById('agy-acp-btn-apply-update')?.addEventListener('click', () => {
          applyPluginUpdate(chk.latestVersion);
        });
      } else if (chk?.ok) {
        const tStr = chk.checkedAt ? ` · 检查于 ${new Date(chk.checkedAt).toLocaleTimeString()}` : '';
        updateBoxEl.innerHTML =
          `<div class="agy-acp-muted">当前已是最新版本 v${escapeHtml(upd?.currentVersion || lastStatus?.version || '')} · ${escapeHtml(chTxt)} · ${escapeHtml(modeTxt)}${escapeHtml(tStr)}</div>`;
      } else if (chk && !chk.ok && chk.error) {
        updateBoxEl.innerHTML =
          `<div class="agy-acp-pct-low">检查更新失败：${escapeHtml(chk.error)}</div>` +
          '<div class="agy-acp-muted" style="margin-top:3px;">如未开 TUN 直连 GitHub 超时，请先在下方填写「AGY 子进程代理地址」后再点检查更新。</div>';
      } else if (lastStatus) {
        updateBoxEl.innerHTML =
          `<div class="agy-acp-muted">当前版本 v${escapeHtml(lastStatus.version || '')} · ${escapeHtml(chTxt)} · ${escapeHtml(modeTxt)} · 点击右上角「检查更新」在线检测并一键升级</div>`;
      } else {
        updateBoxEl.innerHTML = '<div class="agy-acp-muted">等待服务端插件连接...</div>';
      }
    }

    renderChatBar();
  }

  function mountSettingsDrawer() {
    if (document.getElementById('agy-acp-settings-root')) return;
    const container =
      document.getElementById('extensions_settings2') ||
      document.getElementById('extensions_settings');
    if (!container) return;

    const uiSettings = getUiSettings();
    const wrapper = document.createElement('div');
    wrapper.id = 'agy-acp-settings-root';
    wrapper.className = 'agy-acp-panel';
    wrapper.innerHTML = `
      <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
          <b>AGY ACP 额度与控制台 <span id="agy-acp-header-meta" class="agy-acp-header-meta"></span></b>
          <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
          <div id="agy-acp-warn-container"></div>

          <div class="agy-acp-section">
            <div class="agy-acp-section-head">
              <span class="agy-acp-section-title">官方实时剩余额度</span>
              <div style="display:flex;align-items:center;gap:6px;">
                <span id="agy-acp-quota-time" class="agy-acp-muted">加载中...</span>
                <button type="button" class="agy-acp-btn primary" id="agy-acp-btn-refresh-quota">
                  <i class="fa-solid fa-rotate"></i> 刷新额度
                </button>
              </div>
            </div>
            <div id="agy-acp-quota-box"></div>
          </div>

          <div class="agy-acp-section">
            <div class="agy-acp-section-head">
              <span class="agy-acp-section-title">会话与缓存监控</span>
              <button type="button" class="agy-acp-btn" id="agy-acp-btn-refresh-status">
                <i class="fa-solid fa-arrows-rotate"></i> 刷新状态
              </button>
            </div>
            <div id="agy-acp-stats-box" class="agy-acp-stats-grid"></div>
            <div id="agy-acp-sessions-box" class="agy-acp-session-list"></div>
            <div id="agy-acp-models-meta" class="agy-acp-muted" style="margin-top:6px;"></div>
            <div class="agy-acp-btn-row">
              <button type="button" class="agy-acp-btn primary" id="agy-acp-btn-fill-url">
                <i class="fa-solid fa-plug"></i> 一键填入本地桥端点并连接
              </button>
              <button type="button" class="agy-acp-btn" id="agy-acp-btn-refresh-models" title="免重启/免更新插件实时拉取谷歌最新上线模型（如 Helium 等）">
                <i class="fa-solid fa-list-check"></i> 刷新最新模型
              </button>
              <button type="button" class="agy-acp-btn danger" id="agy-acp-btn-reset-all">
                <i class="fa-solid fa-broom"></i> 重置全部 ACP 会话
              </button>
            </div>
          </div>

          <div class="agy-acp-section">
            <div class="agy-acp-section-head">
              <span class="agy-acp-section-title">插件版本与在线更新</span>
              <button type="button" class="agy-acp-btn" id="agy-acp-btn-check-update">
                <i class="fa-solid fa-cloud-arrow-down"></i> 检查更新
              </button>
            </div>
            <div id="agy-acp-update-box"></div>
          </div>

          <div class="agy-acp-section">
            <div class="agy-acp-section-head">
              <span class="agy-acp-section-title">省流保缓存与桥接参数</span>
            </div>
            <label class="checkbox_label" for="agy-acp-show-chatbar">
              <input id="agy-acp-show-chatbar" type="checkbox" ${uiSettings.showChatBar ? 'checked' : ''} />
              <span>在聊天输入框上方显示轻量额度与缓存命中条</span>
            </label>
            <label class="checkbox_label" for="agy-acp-auto-refresh">
              <input id="agy-acp-auto-refresh" type="checkbox" ${uiSettings.autoRefreshAfterGen ? 'checked' : ''} />
              <span>每次对话结束后自动同步状态与额度（60 秒防抖）</span>
            </label>
            <label class="checkbox_label" for="agy-acp-wb-delta">
              <input id="agy-acp-wb-delta" type="checkbox" checked />
              <span>增量补充新触发的绿灯世界书段落（自动过滤时间微变与超大块）</span>
            </label>
            <label class="checkbox_label" for="agy-acp-rewind-rebuild">
              <input id="agy-acp-rewind-rebuild" type="checkbox" checked />
              <span>删楼 / 撤回改词时自动重置会话记忆（防记住已删剧情，正常续聊不破缓存）</span>
            </label>
            <label class="checkbox_label" for="agy-acp-keep-reroll-cache">
              <input id="agy-acp-keep-reroll-cache" type="checkbox" />
              <span>纯点重 Roll 时保留会话省额度（自动加作废草稿防串戏指令，Pro 号推荐开启）</span>
            </label>
            <label class="checkbox_label" for="agy-acp-auto-rebuild">
              <input id="agy-acp-auto-rebuild" type="checkbox" />
              <span>连更早历史楼层的字词微变也强制重建（深度注入/自动隐藏插件请勿勾选）</span>
            </label>
            <label class="checkbox_label" for="agy-acp-inline-errors">
              <input id="agy-acp-inline-errors" type="checkbox" checked />
              <span>报错或工具拦截时在楼层内显示说明（防静默空回）</span>
            </label>
            <label class="checkbox_label" for="agy-acp-include-thoughts">
              <input id="agy-acp-include-thoughts" type="checkbox" />
              <span>将模型思考流（agent_thought_chunk）拼入正文输出</span>
            </label>
            <div class="agy-acp-config-stack">
              <label for="agy-acp-agent">Antigravity Agent</label>
              <select id="agy-acp-agent" class="text_pole" disabled><option value="">默认</option></select>
            </div>
            <div class="agy-acp-config-row">
              <span>单轮生成超时秒数（万字大卡建议 300）</span>
              <div style="display:flex;align-items:center;gap:6px;">
                <input id="agy-acp-timeout-sec" class="text_pole" type="number" min="30" max="900" value="300" />
                <button type="button" class="agy-acp-btn" id="agy-acp-btn-save-timeout">应用</button>
              </div>
            </div>
            <div class="agy-acp-config-stack">
              <span>AGY 子进程代理地址（开了 TUN 可留空；没开 TUN 填本地端口如 127.0.0.1:7890 或 127.0.0.1:10808）</span>
              <div class="agy-acp-proxy-row">
                <input id="agy-acp-proxy-url" class="text_pole" type="text" placeholder="留空默认直连/走 TUN，例: http://127.0.0.1:7890" />
                <button type="button" class="agy-acp-btn" id="agy-acp-btn-save-proxy">应用</button>
              </div>
            </div>
          </div>
        </div>
      </div>
    `;

    container.appendChild(wrapper);

    document.getElementById('agy-acp-btn-refresh-quota')?.addEventListener('click', () => refreshQuota(true));
    document.getElementById('agy-acp-btn-refresh-status')?.addEventListener('click', () => {
      refreshStatus();
      refreshAgents();
    });
    document.getElementById('agy-acp-agent')?.addEventListener('change', (e) => {
      pushServerConfig({ agent: e.target.value });
    });
    document.getElementById('agy-acp-btn-fill-url')?.addEventListener('click', () => quickFillBridgeEndpoint());
    document.getElementById('agy-acp-btn-refresh-models')?.addEventListener('click', () => refreshModels(true));
    document.getElementById('agy-acp-btn-check-update')?.addEventListener('click', () => checkPluginUpdate(true));
    document.getElementById('agy-acp-btn-reset-all')?.addEventListener('click', () => resetSessions(''));

    document.getElementById('agy-acp-show-chatbar')?.addEventListener('change', (e) => {
      const cfg = getUiSettings();
      cfg.showChatBar = Boolean(e.target.checked);
      saveUiSettings();
      const modelsMetaEl = document.getElementById('agy-acp-models-meta');
    if (modelsMetaEl) {
      if (isFetchingModels) {
        modelsMetaEl.textContent = '正在实时拉取官方最新模型列表...';
      } else if (lastStatus) {
        const cnt = Number(lastStatus.modelsCount || lastStatus.models?.length || 0);
        const src =
          lastStatus.modelsSource === 'cli'
            ? '官方 CLI 实时同步'
            : lastStatus.modelsSource === 'acp_session'
              ? 'ACP 会话实时同步'
              : '兜底缓存（点右侧刷新实时拉取）';
        const timeTxt = lastStatus.modelsFetchedAt
          ? ` · ${new Date(lastStatus.modelsFetchedAt).toLocaleTimeString()}`
          : '';
        modelsMetaEl.textContent = `已发现 ${cnt} 个模型 · ${src}${timeTxt}`;
      } else {
        modelsMetaEl.textContent = '';
      }
    }

    const updateBoxEl = document.getElementById('agy-acp-update-box');
    if (updateBoxEl) {
      const upd = lastStatus?.update;
      const chk = upd?.lastCheck;
      const pending = upd?.pendingRestartVersion || chk?.pendingRestartVersion || null;
      const chTxt = upd?.channel === 'enhanced' ? '特殊增强版 (enhanced)' : '官方原版 (main)';
      const modeTxt = upd?.installMode === 'git' ? 'Git 仓库' : '文件包';

      if (isApplyingUpdate || upd?.updating) {
        updateBoxEl.innerHTML =
          '<div class="agy-acp-muted">正在下载最新版本、校验代码语法并同步后端与前端面板，请勿关闭酒馆...</div>';
      } else if (isCheckingUpdate) {
        updateBoxEl.innerHTML = '<div class="agy-acp-muted">正在连接 GitHub 检查最新版本...</div>';
      } else if (pending) {
        updateBoxEl.innerHTML =
          `<div class="agy-acp-pct-high">已在线更新至 v${escapeHtml(pending)}（当前内存运行 v${escapeHtml(lastStatus?.version || '')}）</div>` +
          '<div class="agy-acp-muted" style="margin-top:3px;">重启一次 SillyTavern 并刷新浏览器页面即可生效；你的代理和面板配置已完整保留。</div>';
      } else if (chk?.ok && chk?.hasUpdate) {
        const notesHtml = chk.releaseNotes
          ? `<div class="agy-acp-update-notes">${escapeHtml(chk.releaseNotes)}</div>`
          : '';
        const linkHtml = chk.releaseUrl
          ? `<a class="agy-acp-btn" href="${escapeHtml(chk.releaseUrl)}" target="_blank" rel="noopener" style="text-decoration:none;"><i class="fa-solid fa-arrow-up-right-from-square"></i> 发布页</a>`
          : '';
        updateBoxEl.innerHTML =
          `<div><strong style="color:#fde68a;">发现新版本 v${escapeHtml(chk.latestVersion)}</strong> <span class="agy-acp-muted">（当前 v${escapeHtml(upd?.currentVersion || lastStatus?.version || '')} · ${escapeHtml(chTxt)} · ${escapeHtml(modeTxt)}）</span></div>` +
          notesHtml +
          `<div class="agy-acp-btn-row">` +
          `<button type="button" class="agy-acp-btn primary" id="agy-acp-btn-apply-update"><i class="fa-solid fa-cloud-arrow-down"></i> 立即在线更新至 v${escapeHtml(chk.latestVersion)}</button>` +
          linkHtml +
          `</div>`;
        document.getElementById('agy-acp-btn-apply-update')?.addEventListener('click', () => {
          applyPluginUpdate(chk.latestVersion);
        });
      } else if (chk?.ok) {
        const tStr = chk.checkedAt ? ` · 检查于 ${new Date(chk.checkedAt).toLocaleTimeString()}` : '';
        updateBoxEl.innerHTML =
          `<div class="agy-acp-muted">当前已是最新版本 v${escapeHtml(upd?.currentVersion || lastStatus?.version || '')} · ${escapeHtml(chTxt)} · ${escapeHtml(modeTxt)}${escapeHtml(tStr)}</div>`;
      } else if (chk && !chk.ok && chk.error) {
        updateBoxEl.innerHTML =
          `<div class="agy-acp-pct-low">检查更新失败：${escapeHtml(chk.error)}</div>` +
          '<div class="agy-acp-muted" style="margin-top:3px;">如未开 TUN 直连 GitHub 超时，请先在下方填写「AGY 子进程代理地址」后再点检查更新。</div>';
      } else if (lastStatus) {
        updateBoxEl.innerHTML =
          `<div class="agy-acp-muted">当前版本 v${escapeHtml(lastStatus.version || '')} · ${escapeHtml(chTxt)} · ${escapeHtml(modeTxt)} · 点击右上角「检查更新」在线检测并一键升级</div>`;
      } else {
        updateBoxEl.innerHTML = '<div class="agy-acp-muted">等待服务端插件连接...</div>';
      }
    }

    renderChatBar();
    });

    document.getElementById('agy-acp-auto-refresh')?.addEventListener('change', (e) => {
      const cfg = getUiSettings();
      cfg.autoRefreshAfterGen = Boolean(e.target.checked);
      saveUiSettings();
    });

    document.getElementById('agy-acp-wb-delta')?.addEventListener('change', (e) => {
      pushServerConfig({ injectWorldbookDelta: Boolean(e.target.checked) });
    });

    document.getElementById('agy-acp-rewind-rebuild')?.addEventListener('change', (e) => {
      pushServerConfig({ autoRebuildOnRewind: Boolean(e.target.checked) });
    });

    document.getElementById('agy-acp-keep-reroll-cache')?.addEventListener('change', (e) => {
      pushServerConfig({ keepCacheOnReroll: Boolean(e.target.checked) });
    });

    document.getElementById('agy-acp-auto-rebuild')?.addEventListener('change', (e) => {
      pushServerConfig({ autoRebuildOnEdit: Boolean(e.target.checked) });
    });

    document.getElementById('agy-acp-inline-errors')?.addEventListener('change', (e) => {
      pushServerConfig({ inlineErrors: Boolean(e.target.checked) });
    });

    document.getElementById('agy-acp-include-thoughts')?.addEventListener('change', (e) => {
      pushServerConfig({ includeThoughts: Boolean(e.target.checked) });
    });

    document.getElementById('agy-acp-btn-save-timeout')?.addEventListener('click', () => {
      const val = Number(document.getElementById('agy-acp-timeout-sec')?.value || 300);
      pushServerConfig({ turnTimeoutSeconds: val });
    });

    const saveProxy = () => {
      const val = String(document.getElementById('agy-acp-proxy-url')?.value ?? '').trim();
      pushServerConfig({ proxyUrl: val });
    };
    document.getElementById('agy-acp-btn-save-proxy')?.addEventListener('click', saveProxy);
    document.getElementById('agy-acp-proxy-url')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        saveProxy();
      }
    });
  }

  function bindEvents() {
    const ctx = getCtx();
    const es = ctx?.eventSource;
    const types = ctx?.eventTypes || ctx?.event_types;
    if (!es || !types) return;

    const onGenDone = () => {
      refreshStatus();
      const cfg = getUiSettings();
      if (cfg.autoRefreshAfterGen && Date.now() - lastAutoRefreshAt > 60_000) {
        lastAutoRefreshAt = Date.now();
        refreshQuota(false);
      }
    };

    if (types.GENERATION_ENDED) {
      es.on(types.GENERATION_ENDED, onGenDone);
    }
    if (types.MESSAGE_RECEIVED) {
      es.on(types.MESSAGE_RECEIVED, () => {
        refreshStatus();
      });
    }
  }

  function init() {
    mountSettingsDrawer();
    mountChatBar();
    bindEvents();
    refreshStatus().then(() => {
      if (lastStatus?.running && !lastQuota) {
        refreshQuota(false);
      }
      if (lastStatus?.running) refreshAgents();
    });
  }

  if (window.jQuery) {
    window.jQuery(() => {
      init();
    });
  } else {
    window.addEventListener('DOMContentLoaded', init);
  }
})();
