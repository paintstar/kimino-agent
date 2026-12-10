import {
  apiFetch,
  escapeHtml,
  sanitizeSafeExternalHref,
  type ApiApprovalTicket,
  type ApiChannelSummary,
  type ApiOverviewResponse,
  type ApiSecretGroup,
  type ApiSlotConfig,
  type ApiWorkerTask,
} from './api.js';
import { PixelAvatarController } from './pixel-avatar.js';

type TabId = 'overview' | 'models' | 'chat' | 'channels' | 'workers' | 'pim';
type PimSubTabId = 'todos' | 'knowledge' | 'subscriptions' | 'soul';

interface SseFeedEvent {
  time: string;
  type: string;
  summary: string;
}

interface ChatMessageEntry {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
  pixelBadge?: { symbol: string; labelZh: string };
  emotionSticker?: string;
  stickerUrl?: string;
  toolCallsExecuted?: Array<{
    id: string;
    name: string;
    arguments: Record<string, unknown>;
    result: unknown;
  }>;
  approvalPrompt?: {
    ticketToken: string;
    actionType: string;
    title: string;
    summary: string;
    options: Array<{ code: string; key: string; label: string; decision: 'approve' | 'reject' }>;
  };
}

class KiminoConsoleApp {
  private displayName = 'Kimino';
  private activeTab: TabId = 'overview';
  private activeSubTab: PimSubTabId = 'todos';
  private overview: ApiOverviewResponse | null = null;
  private fullConfig: Record<string, unknown> | null = null;
  private secretGroups: ApiSecretGroup[] = [];
  private sseEvents: SseFeedEvent[] = [];
  private workerLogs: SseFeedEvent[] = [];
  private eventSource: EventSource | null = null;
  private weixinPollTimer: number | null = null;
  private readonly pixelAvatar: PixelAvatarController;

  constructor() {
    this.pixelAvatar = new PixelAvatarController({
      canvas: document.getElementById('pixel-avatar-canvas') as HTMLCanvasElement,
      fallback: document.getElementById('pixel-avatar-fallback') as HTMLElement,
      symbol: document.getElementById('pixel-badge-symbol') as HTMLElement,
      label: document.getElementById('pixel-state-label') as HTMLElement,
    });
  }

  async init(): Promise<void> {
    this.initTheme();
    this.bindNavigation();
    this.bindGlobalActions();
    this.bindModelsAndSecretsActions();
    this.bindChatActions();
    this.bindChannelsAndWeixinActions();
    this.bindWorkersAndApprovalsActions();
    this.bindPimActions();

    await Promise.all([
      this.refreshOverview(),
      this.pixelAvatar.refreshFromServer(),
    ]);

    this.connectSseStream();
    window.addEventListener('pagehide', () => {
      this.stopWeixinPollTimer();
      this.eventSource?.close();
    });
  }

  private showToast(message: string, kind: 'ok' | 'err' | 'info' = 'info'): void {
    const stack = document.getElementById('toast-container');
    if (!stack) return;
    const item = document.createElement('div');
    item.className = `toast-item ${kind === 'ok' ? 'ok' : kind === 'err' ? 'err' : ''}`;
    item.textContent = message;
    stack.appendChild(item);
    window.setTimeout(() => {
      item.remove();
    }, 3800);
  }

  private initTheme(): void {
    const saved = window.localStorage.getItem('kimino.webui.theme');
    const initial = saved === 'light' ? 'light' : 'dark';
    this.applyTheme(initial);

    document.getElementById('btn-toggle-theme')?.addEventListener('click', () => {
      const current = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
      const next = current === 'dark' ? 'light' : 'dark';
      this.applyTheme(next);
      window.localStorage.setItem('kimino.webui.theme', next);
    });
  }

  private applyTheme(theme: 'dark' | 'light'): void {
    document.documentElement.dataset.theme = theme;
    const btn = document.getElementById('btn-toggle-theme');
    if (btn) {
      btn.textContent = theme === 'dark' ? '☀️ 浅色模式' : '🌙 深色模式';
    }
  }

  private applyDynamicBrandName(name: string): void {
    const clean = name.trim() || 'Kimino';
    this.displayName = clean;
    document.title = `${clean} 本机控制台`;

    const brandEl = document.getElementById('brand-display-name');
    if (brandEl) brandEl.textContent = clean;

    const pixelNameEl = document.getElementById('pixel-card-name');
    if (pixelNameEl) pixelNameEl.textContent = clean;

    const overviewHeading = document.getElementById('overview-heading');
    if (overviewHeading) overviewHeading.textContent = `${clean} · 总览与运行健康看板`;

    const chatHeading = document.getElementById('chat-heading');
    if (chatHeading) chatHeading.textContent = `💬 与 ${clean} 在线对话 (WebChat)`;

    const chatInput = document.getElementById('chat-input') as HTMLTextAreaElement | null;
    if (chatInput) {
      chatInput.placeholder = `向 ${clean} 发送消息（Enter 发送，Shift + Enter 换行，回复 1/2/3 可快捷确认待决审批）...`;
    }
  }

  private bindNavigation(): void {
    const navButtons = document.querySelectorAll<HTMLButtonElement>('.nav-item[data-tab]');
    navButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.tab as TabId | undefined;
        if (tab) {
          void this.switchTab(tab);
        }
      });
    });

    document.querySelectorAll<HTMLButtonElement>('[data-goto-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tab = btn.dataset.gotoTab as TabId | undefined;
        if (tab) {
          void this.switchTab(tab);
        }
      });
    });

    document.getElementById('btn-jump-to-keys')?.addEventListener('click', () => {
      void this.switchTab('models');
    });

    document.querySelectorAll<HTMLButtonElement>('.subtab-btn[data-subtab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const sub = btn.dataset.subtab as PimSubTabId | undefined;
        if (sub) {
          void this.switchPimSubTab(sub);
        }
      });
    });
  }

  async switchTab(tab: TabId): Promise<void> {
    this.activeTab = tab;

    document.querySelectorAll<HTMLButtonElement>('.nav-item[data-tab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tab === tab);
    });

    document.querySelectorAll<HTMLElement>('.tab-panel[data-panel]').forEach((panel) => {
      const isMatch = panel.dataset.panel === tab;
      panel.hidden = !isMatch;
      panel.classList.toggle('active', isMatch);
    });

    if (tab === 'overview') {
      await this.refreshOverview();
    } else if (tab === 'models') {
      await this.loadSecretsAndModelsView();
    } else if (tab === 'chat') {
      await this.loadChatHistory();
    } else if (tab === 'channels') {
      await this.refreshOverview();
      this.renderChannelsManagement();
    } else if (tab === 'workers') {
      await this.loadApprovalsAndWorkers();
    } else if (tab === 'pim') {
      await this.switchPimSubTab(this.activeSubTab);
    }
  }

  private async switchPimSubTab(sub: PimSubTabId): Promise<void> {
    this.activeSubTab = sub;
    document.querySelectorAll<HTMLButtonElement>('.subtab-btn[data-subtab]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.subtab === sub);
    });
    document.querySelectorAll<HTMLElement>('.subtab-panel[data-subpanel]').forEach((panel) => {
      panel.hidden = panel.dataset.subpanel !== sub;
    });

    if (sub === 'todos') {
      await this.loadTodos();
    } else if (sub === 'subscriptions') {
      await this.loadSubscriptions();
    } else if (sub === 'soul') {
      await this.loadSoulVault();
    }
  }

  private bindGlobalActions(): void {
    document.getElementById('btn-global-refresh')?.addEventListener('click', async () => {
      await this.switchTab(this.activeTab);
      await this.pixelAvatar.refreshFromServer();
      this.showToast('已同步最新状态', 'ok');
    });

    document.getElementById('btn-clear-events')?.addEventListener('click', () => {
      this.sseEvents = [];
      this.renderSseFeed();
    });

    document
      .getElementById('sidebar-chattiness-pills')
      ?.addEventListener('click', async (ev) => {
        const target = (ev.target as HTMLElement).closest<HTMLButtonElement>('.chatty-btn');
        if (!target) return;
        const tier = Number(target.dataset.tier);
        if (![0, 1, 2, 3].includes(tier)) return;

        try {
          await apiFetch('/api/soul/profile', {
            method: 'PUT',
            body: { chattiness: tier },
          });
        } catch {
          // Fallback to config patch if SoulService is not mounted
          await apiFetch('/api/config', {
            method: 'PATCH',
            body: { attention: { defaultChattiness: tier } },
          }).catch(() => undefined);
        }
        await this.refreshOverview();
        this.showToast(`已切换主动打扰活泼度至档位 ${tier}`, 'ok');
      });
  }

  private connectSseStream(): void {
    if (this.eventSource) {
      this.eventSource.close();
    }
    const es = new EventSource('/api/events');
    this.eventSource = es;

    const liveDot = document.getElementById('sse-live-dot');
    const setConnected = (connected: boolean): void => {
      if (!liveDot) return;
      liveDot.dataset.connected = connected ? 'true' : 'false';
      liveDot.textContent = connected ? '● 实时流在线' : '重连中...';
    };

    es.addEventListener('connected', (e) => {
      setConnected(true);
      this.pushSseLog('connected', '已建立本机 SSE 实时事件通道');
      try {
        const payload = JSON.parse((e as MessageEvent).data) as { displayName?: string };
        if (payload.displayName) {
          this.applyDynamicBrandName(payload.displayName);
        }
      } catch {
        // Ignore
      }
    });

    es.onerror = () => {
      setConnected(false);
    };

    es.addEventListener('health', (e) => {
      try {
        const rec = JSON.parse((e as MessageEvent).data) as {
          pluginId: string;
          state: string;
          message?: string;
        };
        this.pushSseLog(
          'health',
          `[${rec.pluginId}] 状态变为 ${rec.state}${rec.message ? ` · ${rec.message}` : ''}`,
        );
        if (this.activeTab === 'overview') {
          void this.refreshOverview();
        }
      } catch {
        // Ignore
      }
    });

    for (const evtName of ['approval-created', 'approval-resolved', 'approval-consumed']) {
      es.addEventListener(evtName, (e) => {
        try {
          const ticket = JSON.parse((e as MessageEvent).data) as ApiApprovalTicket;
          this.pushSseLog(evtName, `[${ticket.actionType}] ${ticket.summary} (${ticket.status})`);
          void this.refreshOverview();
          if (this.activeTab === 'workers') {
            void this.loadApprovalsAndWorkers();
          }
        } catch {
          // Ignore
        }
      });
    }

    es.addEventListener('worker-progress', (e) => {
      try {
        const ev = JSON.parse((e as MessageEvent).data) as {
          type: string;
          taskId: string;
          driver: string;
          state?: string;
          summary?: string;
          delta?: string;
        };
        const detail = ev.state ?? ev.summary ?? ev.delta ?? ev.type;
        const msg = `[${ev.driver}#${ev.taskId.slice(0, 8)}] ${ev.type}: ${detail}`;
        this.pushSseLog('worker', msg);
        this.workerLogs.unshift({
          time: new Date().toLocaleTimeString(),
          type: ev.type,
          summary: msg,
        });
        if (this.workerLogs.length > 60) this.workerLogs.pop();
        this.renderWorkerProgressLogs();
        if (
          this.activeTab === 'workers' &&
          (ev.type === 'state_changed' ||
            ev.type === 'plan_ready' ||
            ev.type === 'question_asked' ||
            ev.type === 'high_risk_approval_needed' ||
            ev.type === 'merge_ready' ||
            ev.type === 'completed' ||
            ev.type === 'failed')
        ) {
          void this.loadApprovalsAndWorkers();
          void this.refreshOverview();
        }
      } catch {
        // Ignore
      }
    });

    es.addEventListener('proactive', (e) => {
      try {
        const cand = JSON.parse((e as MessageEvent).data) as {
          priority: string;
          title: string;
        };
        this.pushSseLog('proactive', `[${cand.priority}] ${cand.title}`);
        this.showToast(`🔔 ${cand.title}`, 'info');
      } catch {
        // Ignore
      }
    });

    es.addEventListener('config-reloaded', (e) => {
      try {
        const data = JSON.parse((e as MessageEvent).data) as { displayName?: string };
        if (data.displayName) {
          this.applyDynamicBrandName(data.displayName);
        }
        this.pushSseLog('config', '配置与环境变量已完成热重载');
        void this.refreshOverview();
      } catch {
        // Ignore
      }
    });
  }

  private pushSseLog(type: string, summary: string): void {
    this.sseEvents.unshift({
      time: new Date().toLocaleTimeString(),
      type,
      summary,
    });
    if (this.sseEvents.length > 50) {
      this.sseEvents.pop();
    }
    this.renderSseFeed();
  }

  // ==================== TAB 1: OVERVIEW ====================
  async refreshOverview(): Promise<void> {
    try {
      const data = await apiFetch<ApiOverviewResponse>('/api/overview');
      this.overview = data;
      this.applyDynamicBrandName(data.displayName);
      this.pixelAvatar.setState(data.soul.pixelState, data.soul.pixelBadge);

      // Quiet hours & chattiness sidebar state
      const qhEl = document.getElementById('quiet-hours-indicator');
      if (qhEl) {
        qhEl.textContent = data.soul.quietHours.enabled
          ? `免打扰 ${data.soul.quietHours.start}-${data.soul.quietHours.end} (${data.soul.quietHoursActive ? '生效中' : '日间活跃'})`
          : '免打扰时段：已关闭';
      }
      document
        .querySelectorAll<HTMLButtonElement>('#sidebar-chattiness-pills .chatty-btn')
        .forEach((btn) => {
          btn.classList.toggle('active', Number(btn.dataset.tier) === data.soul.chattiness);
        });

      // High-priority onboarding banner when core LLM API key is missing
      const banner = document.getElementById('onboarding-key-banner');
      const bannerDetail = document.getElementById('onboarding-key-detail');
      const navBadgeKeys = document.getElementById('nav-badge-keys');
      const missingChatKey = !data.llmKeyStatus.chatSlotKeyConfigured;
      if (banner) {
        banner.hidden = !missingChatKey;
      }
      if (navBadgeKeys) {
        navBadgeKeys.hidden = !missingChatKey;
      }
      if (bannerDetail && missingChatKey) {
        bannerDetail.textContent = `当前主对话槽位 (chat: ${data.llmSlots.chat.provider}/${data.llmSlots.chat.model}) 所需的 ${data.llmKeyStatus.chatApiKeyEnv} 尚未在 .env 中配置。点击右侧按钮即可填入密钥并实时热重载生效！`;
      }

      // Approvals badge on nav
      const navApprovals = document.getElementById('nav-badge-approvals');
      if (navApprovals) {
        const count = data.pendingApprovals.length;
        navApprovals.hidden = count === 0;
        navApprovals.textContent = String(count);
      }

      this.renderOverviewCards(data);
    } catch (err) {
      this.showToast(
        `获取总览失败: ${err instanceof Error ? err.message : String(err)}`,
        'err',
      );
    }
  }

  private renderOverviewCards(data: ApiOverviewResponse): void {
    const statsGrid = document.getElementById('overview-stats-grid');
    if (statsGrid) {
      const healthyCount = data.health.filter((h) => h.state === 'healthy').length;
      const openChannels = data.channels.filter((c) => c.enabled).length;
      statsGrid.innerHTML = [
        {
          label: 'Cordis 插件健康度',
          value: `${healthyCount} / ${data.health.length}`,
          hint: healthyCount === data.health.length ? '全部组件运行正常' : '存在降级或停止组件',
        },
        {
          label: '核心模型密钥状态',
          value: data.llmKeyStatus.chatSlotKeyConfigured ? '已就绪 ✓' : '待配置 !',
          hint: `${data.llmSlots.chat.provider} · ${data.llmSlots.chat.model}`,
        },
        {
          label: '待决物理安全审批',
          value: `${data.pendingApprovals.length} 项`,
          hint: data.pendingApprovals.length > 0 ? '需人工确认后放行' : '当前无阻塞审批',
        },
        {
          label: '活跃外部编码任务',
          value: `${data.activeWorkers.length} 个`,
          hint: `已启用 IM 渠道 ${openChannels} / 4`,
        },
        {
          label: '待办与 ACG 情报',
          value: `${data.stats.todos.open} 待办`,
          hint: `ACG 兑换码 ${data.stats.acg.codesCount} 组 · 精选订阅 ${data.stats.feeds.highValueCount} 篇`,
        },
        {
          label: '周期订阅月均燃烧率',
          value: `${data.stats.billing.monthlyTotal.toFixed(2)} ${data.stats.billing.baseCurrency}`,
          hint: `年化 ${data.stats.billing.yearlyTotal.toFixed(2)} ${data.stats.billing.baseCurrency} (${data.stats.billing.activeCount} 项活跃)`,
        },
      ]
        .map(
          (card) => `
          <div class="stat-card">
            <div class="stat-label">${escapeHtml(card.label)}</div>
            <div class="stat-value">${escapeHtml(card.value)}</div>
            <div class="stat-hint">${escapeHtml(card.hint)}</div>
          </div>`,
        )
        .join('');
    }

    const healthBox = document.getElementById('overview-health-table');
    if (healthBox) {
      if (data.health.length === 0) {
        healthBox.innerHTML = `<div class="card-sub">暂无已注册插件健康记录</div>`;
      } else {
        const badgeClass = (st: string): string =>
          st === 'healthy'
            ? 'ok'
            : st === 'degraded'
              ? 'danger'
              : st === 'reconnecting'
                ? 'warn'
                : 'neutral';
        const stateZh = (st: string): string =>
          st === 'healthy'
            ? '运行正常'
            : st === 'degraded'
              ? '故障降级'
              : st === 'reconnecting'
                ? '指数退避重连'
                : '已停止';

        healthBox.innerHTML = `
          <table>
            <thead>
              <tr>
                <th>组件 ID</th>
                <th>状态</th>
                <th>说明 / 最近错误</th>
              </tr>
            </thead>
            <tbody>
              ${data.health
                .map(
                  (h) => `
                <tr>
                  <td class="mono">${escapeHtml(h.pluginId)}</td>
                  <td><span class="badge ${badgeClass(h.state)}">${stateZh(h.state)}</span></td>
                  <td>${escapeHtml(h.lastError ?? h.message ?? '-')}</td>
                </tr>`,
                )
                .join('')}
            </tbody>
          </table>`;
      }
    }

    const chList = document.getElementById('overview-channels-list');
    if (chList) {
      chList.innerHTML = data.channels
        .map(
          (ch) => `
          <div class="list-item-card">
            <div class="item-top-row">
              <strong>${escapeHtml(ch.label)}</strong>
              <div>
                <span class="badge ${ch.enabled ? 'ok' : 'neutral'}">${ch.enabled ? '已启用' : '未启用'}</span>
                <span class="badge ${ch.credentialsConfigured ? 'ok' : 'warn'}">${ch.credentialsConfigured ? '凭证就绪' : '待绑凭证'}</span>
              </div>
            </div>
            <div class="card-sub">
              白名单授权账号：${ch.allowedSenderIds.length} 个
              ${ch.loginStatus ? ` · 会话状态：${escapeHtml(ch.loginStatus.state)}` : ''}
            </div>
          </div>`,
        )
        .join('');
    }

    const pendingBox = document.getElementById('overview-pending-box');
    if (pendingBox) {
      const itemsHtml: string[] = [];
      for (const ticket of data.pendingApprovals.slice(0, 4)) {
        itemsHtml.push(`
          <div class="list-item-card">
            <div class="item-top-row">
              <span class="badge warn">待审批 · ${escapeHtml(ticket.actionType)}</span>
              <span class="card-sub">过期: ${escapeHtml(new Date(ticket.expiresAt).toLocaleTimeString())}</span>
            </div>
            <div style="margin-top:6px;font-size:0.86rem;">${escapeHtml(ticket.summary)}</div>
          </div>`);
      }
      for (const task of data.activeWorkers.slice(0, 4)) {
        itemsHtml.push(`
          <div class="list-item-card">
            <div class="item-top-row">
              <strong>[${escapeHtml(task.driver)}] ${escapeHtml(task.title)}</strong>
              <span class="badge neutral">${escapeHtml(task.state)}</span>
            </div>
            <div class="card-sub mono">${escapeHtml(task.branchName ?? task.worktreePath)}</div>
          </div>`);
      }
      pendingBox.innerHTML =
        itemsHtml.length > 0
          ? itemsHtml.join('')
          : `<div class="card-sub">当前无待决安全审批或运行中的外部编码代理任务。</div>`;
    }

    this.renderSseFeed();
  }

  private renderSseFeed(): void {
    const box = document.getElementById('overview-sse-feed');
    if (!box) return;
    if (this.sseEvents.length === 0) {
      box.innerHTML = `<div class="card-sub">等待实时事件推送...</div>`;
      return;
    }
    box.innerHTML = this.sseEvents
      .map(
        (ev) =>
          `<div class="event-row"><span class="mono" style="color:var(--text-muted)">${escapeHtml(ev.time)}</span> <strong>[${escapeHtml(ev.type)}]</strong> ${escapeHtml(ev.summary)}</div>`,
      )
      .join('');
  }

  // ==================== TAB 2: API KEYS & MODELS ====================
  private bindModelsAndSecretsActions(): void {
    const customEyeBtn = document.getElementById('btn-toggle-custom-eye');
    const customValInput = document.getElementById('custom-env-val') as HTMLInputElement | null;
    customEyeBtn?.addEventListener('click', () => {
      if (!customValInput) return;
      const isPwd = customValInput.type === 'password';
      customValInput.type = isPwd ? 'text' : 'password';
      customEyeBtn.textContent = isPwd ? '🙈 隐藏' : '👁 显示';
    });

    document.getElementById('btn-add-custom-secret')?.addEventListener('click', async () => {
      const keyEl = document.getElementById('custom-env-key') as HTMLInputElement | null;
      const valEl = document.getElementById('custom-env-val') as HTMLInputElement | null;
      const key = keyEl?.value.trim() ?? '';
      const val = valEl?.value.trim() ?? '';
      if (!key || !val) {
        this.showToast('请填写自定义变量名与变量值', 'err');
        return;
      }
      try {
        await apiFetch('/api/secrets', {
          method: 'PUT',
          body: { secrets: [{ key, value: val }] },
        });
        if (keyEl) keyEl.value = '';
        if (valEl) valEl.value = '';
        await this.loadSecretsAndModelsView();
        await this.refreshOverview();
        this.showToast(`自定义变量 ${key} 已写入 .env (0600) 并热重载生效`, 'ok');
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : String(err), 'err');
      }
    });

    document.getElementById('btn-save-secrets')?.addEventListener('click', async () => {
      await this.saveSecretsForm();
    });

    document.getElementById('secrets-groups-container')?.addEventListener('click', (ev) => {
      const eyeBtn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-toggle-eye]');
      if (!eyeBtn) return;
      const targetId = eyeBtn.dataset.toggleEye;
      if (!targetId) return;
      const input = document.getElementById(targetId) as HTMLInputElement | null;
      if (!input) return;
      const isPwd = input.type === 'password';
      input.type = isPwd ? 'text' : 'password';
      eyeBtn.textContent = isPwd ? '🙈 隐藏' : '👁 显示';
    });

    document.getElementById('llm-slots-container')?.addEventListener('click', async (ev) => {
      const testBtn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-test-slot]');
      if (!testBtn) return;
      const slot = testBtn.dataset.testSlot as 'chat' | 'fast' | 'dream' | undefined;
      if (!slot) return;
      await this.runSlotConnectivityTest(slot, testBtn);
    });

    document.getElementById('btn-save-llm-config')?.addEventListener('click', async () => {
      await this.saveLlmAndAuxConfig();
    });
  }

  private async loadSecretsAndModelsView(): Promise<void> {
    try {
      const [secretsRes, configRes] = await Promise.all([
        apiFetch<{ ok: boolean; groups: ApiSecretGroup[] }>('/api/secrets'),
        apiFetch<{ ok: boolean; editable: boolean; config: Record<string, unknown> }>(
          '/api/config',
        ),
      ]);
      this.secretGroups = secretsRes.groups;
      this.fullConfig = configRes.config;

      this.renderSecretsGroups(secretsRes.groups);
      this.renderLlmSlotsEditor(configRes.config);
    } catch (err) {
      this.showToast(
        `加载密钥与模型配置失败: ${err instanceof Error ? err.message : String(err)}`,
        'err',
      );
    }
  }

  private renderSecretsGroups(groups: ApiSecretGroup[]): void {
    const container = document.getElementById('secrets-groups-container');
    if (!container) return;

    container.innerHTML = groups
      .map((group) => {
        const rowsHtml =
          group.items.length === 0
            ? `<div class="card-sub">当前暂无${escapeHtml(group.title)}项，可通过下方表单新增。</div>`
            : group.items
                .map((item) => {
                  const inputId = `sec_in_${item.key}`;
                  const statusBadge = item.configured
                    ? `<span class="badge ok">✓ 已配置 (${item.source === 'env_file' ? '.env' : '环境变量'})</span>`
                    : `<span class="badge warn">未配置</span>`;
                  const maskedChip =
                    item.configured && item.maskedValue
                      ? `<span class="secret-preview-chip mono">${escapeHtml(item.maskedValue)}</span>`
                      : '';
                  const inputType = item.isSecret ? 'password' : 'text';
                  const placeholder = item.configured
                    ? '留空保持现有值不变；输入新值将覆盖'
                    : item.isSecret
                      ? '粘贴新 API Key / 密钥...'
                      : '输入配置值...';

                  return `
                    <div class="secret-row" data-secret-key="${escapeHtml(item.key)}">
                      <div>
                        <div class="secret-key-line">
                          <span class="secret-key-name mono">${escapeHtml(item.key)}</span>
                          ${statusBadge}
                          ${maskedChip}
                        </div>
                        <div class="secret-desc">${escapeHtml(item.label)} — ${escapeHtml(item.description)}</div>
                      </div>
                      <div class="secret-input-group">
                        <input
                          type="${inputType}"
                          id="${escapeHtml(inputId)}"
                          data-secret-input="${escapeHtml(item.key)}"
                          placeholder="${escapeHtml(placeholder)}"
                          autocomplete="new-password"
                        />
                        ${
                          item.isSecret
                            ? `<button type="button" class="small-btn" data-toggle-eye="${escapeHtml(inputId)}" title="显示或隐藏当前正在输入的新字符">👁 显示</button>`
                            : ''
                        }
                        ${
                          item.configured
                            ? `<label class="clear-check-label" title="勾选后保存将清空此密钥"><input type="checkbox" data-secret-clear="${escapeHtml(item.key)}" />清空</label>`
                            : ''
                        }
                      </div>
                    </div>`;
                })
                .join('');

        return `
          <div class="card">
            <div class="card-header">
              <div>
                <h3>${escapeHtml(group.title)}</h3>
                <span class="card-sub">${escapeHtml(group.description)}</span>
              </div>
            </div>
            <div>${rowsHtml}</div>
          </div>`;
      })
      .join('');
  }

  private async saveSecretsForm(): Promise<void> {
    const mutations: Array<{ key: string; value?: string; clear?: boolean }> = [];

    document.querySelectorAll<HTMLElement>('[data-secret-key]').forEach((row) => {
      const key = row.dataset.secretKey;
      if (!key) return;
      const input = row.querySelector<HTMLInputElement>('[data-secret-input]');
      const clearBox = row.querySelector<HTMLInputElement>('[data-secret-clear]');

      if (clearBox?.checked) {
        mutations.push({ key, clear: true });
      } else if (input && input.value.trim().length > 0) {
        mutations.push({ key, value: input.value.trim() });
      }
    });

    if (mutations.length === 0) {
      this.showToast('没有检测到新输入或勾选清空的密钥项', 'info');
      return;
    }

    try {
      const res = await apiFetch<{
        ok: boolean;
        updatedKeys: string[];
        clearedKeys: string[];
        groups: ApiSecretGroup[];
      }>('/api/secrets', {
        method: 'PUT',
        body: { secrets: mutations },
      });
      this.secretGroups = res.groups;
      this.renderSecretsGroups(res.groups);
      await this.refreshOverview();
      this.showToast(
        `已安全保存 (${res.updatedKeys.length} 项更新，${res.clearedKeys.length} 项清空) 并完成热重载`,
        'ok',
      );
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : String(err), 'err');
    }
  }

  private renderLlmSlotsEditor(config: Record<string, unknown>): void {
    const llm = (config.llm as { slots?: Record<string, ApiSlotConfig> } | undefined)?.slots;
    const container = document.getElementById('llm-slots-container');
    if (container && llm) {
      const slotMeta: ReadonlyArray<{
        id: 'chat' | 'fast' | 'dream';
        title: string;
        desc: string;
      }> = [
        {
          id: 'chat',
          title: '💬 chat 主对话与工具推理槽位',
          desc: '承载日常交互、工具调用与深度情报提取',
        },
        {
          id: 'fast',
          title: '⚡ fast 高频省流初筛槽位',
          desc: '仅消费标题+前 300 字过滤 RSS/ACG/邮件噪音',
        },
        {
          id: 'dream',
          title: '🌙 dream 睡梦记忆整合槽位',
          desc: '凌晨回顾情景日志并温和演进 RELATIONSHIP.md',
        },
      ];

      container.innerHTML = slotMeta
        .map(({ id, title, desc }) => {
          const cfg = llm[id]!;
          return `
            <div class="slot-card" data-slot-card="${id}">
              <div class="slot-card-top">
                <div>
                  <div class="slot-title">${escapeHtml(title)}</div>
                  <div class="card-sub">${escapeHtml(desc)}</div>
                </div>
                <button type="button" class="secondary-btn" data-test-slot="${id}">⚡ 测试连接</button>
              </div>
              <div id="slot-test-result-${id}" class="card-sub"></div>
              <label class="field">
                <span>提供商 (Provider)</span>
                <input type="text" data-slot-field="${id}.provider" value="${escapeHtml(cfg.provider)}" placeholder="anthropic / google / openai / deepseek" />
              </label>
              <label class="field">
                <span>模型 ID (Model)</span>
                <input type="text" data-slot-field="${id}.model" value="${escapeHtml(cfg.model)}" />
              </label>
              <label class="field">
                <span>绑定的 .env 密钥变量名 (apiKeyEnv)</span>
                <input type="text" class="mono" data-slot-field="${id}.apiKeyEnv" value="${escapeHtml(cfg.apiKeyEnv)}" />
              </label>
              <label class="field">
                <span>自定义网关 Base URL (可选)</span>
                <input type="text" data-slot-field="${id}.baseUrl" value="${escapeHtml(cfg.baseUrl)}" placeholder="留空使用官方默认端点" />
              </label>
              <div class="form-row">
                <label class="field">
                  <span>Temperature</span>
                  <input type="number" step="0.1" min="0" max="2" data-slot-field="${id}.temperature" value="${escapeHtml(String(cfg.temperature))}" />
                </label>
                <label class="field">
                  <span>Max Tokens</span>
                  <input type="number" step="256" min="64" data-slot-field="${id}.maxTokens" value="${escapeHtml(String(cfg.maxTokens))}" />
                </label>
              </div>
            </div>`;
        })
        .join('');
    }

    const auxBox = document.getElementById('aux-ai-config-box');
    if (auxBox) {
      const soul = (config.soul as { displayName?: string } | undefined) ?? {};
      const emb = (config.embedding as { mode?: string } | undefined) ?? {};
      const speech = (config.speech as { mode?: string } | undefined) ?? {};
      const att =
        (config.attention as {
          quietHours?: { enabled?: boolean; start?: string; end?: string };
        }) ?? {};
      const quietEnabled = att.quietHours?.enabled ?? true;

      const renderModeSelect = (id: string, current: string): string =>
        `<select id="${id}">
          <option value="local_first" ${current === 'local_first' ? 'selected' : ''}>local_first (本地优先+云回退)</option>
          <option value="local_only" ${current === 'local_only' ? 'selected' : ''}>local_only (纯本地离线)</option>
          <option value="cloud_only" ${current === 'cloud_only' ? 'selected' : ''}>cloud_only (仅云端 API)</option>
        </select>`;

      auxBox.innerHTML = `
        <label class="field">
          <span>管家显示昵称 (soul.displayName)</span>
          <input type="text" id="cfg-soul-display-name" value="${escapeHtml(soul.displayName ?? 'Kimino')}" />
        </label>
        <label class="field">
          <span>向量嵌入模式 (embedding.mode)</span>
          ${renderModeSelect('cfg-embedding-mode', emb.mode ?? 'local_first')}
        </label>
        <label class="field">
          <span>语音转写模式 (speech.mode)</span>
          ${renderModeSelect('cfg-speech-mode', speech.mode ?? 'local_first')}
        </label>
        <label class="field">
          <span>夜间免打扰时段 (HH:MM - HH:MM)</span>
          <div class="secret-input-group">
            <label class="clear-check-label" title="开启或关闭夜间免打扰时段 (attention.quietHours.enabled)">
              <input type="checkbox" id="cfg-quiet-enabled" ${quietEnabled ? 'checked' : ''} />启用
            </label>
            <input type="text" id="cfg-quiet-start" value="${escapeHtml(att.quietHours?.start ?? '00:30')}" style="width:84px" />
            <span>~</span>
            <input type="text" id="cfg-quiet-end" value="${escapeHtml(att.quietHours?.end ?? '08:30')}" style="width:84px" />
          </div>
        </label>`;
    }
  }

  private async runSlotConnectivityTest(
    slot: 'chat' | 'fast' | 'dream',
    btn: HTMLButtonElement,
  ): Promise<void> {
    const resultBox = document.getElementById(`slot-test-result-${slot}`);
    btn.disabled = true;
    btn.textContent = '测试中...';
    if (resultBox) {
      resultBox.innerHTML = `<span class="badge neutral">正在发起轻量真实连通性校验...</span>`;
    }

    try {
      const res = await apiFetch<{
        ok: boolean;
        slot: string;
        provider: string;
        model: string;
        latencyMs: number;
        reply?: string;
        error?: string;
      }>('/api/llm/test-slot', {
        method: 'POST',
        body: { slot },
      });

      if (resultBox) {
        if (res.ok) {
          resultBox.innerHTML = `<span class="badge ok">✓ 连通成功 · ${res.latencyMs} ms</span> <span class="mono">${escapeHtml(res.provider)}/${escapeHtml(res.model)} → "${escapeHtml((res.reply ?? 'OK').slice(0, 40))}"</span>`;
        } else {
          resultBox.innerHTML = `<span class="badge danger">✕ 连通失败 (${res.latencyMs} ms)</span> <span>${escapeHtml(res.error ?? '未知错误')}</span>`;
        }
      }
    } catch (err) {
      if (resultBox) {
        resultBox.innerHTML = `<span class="badge danger">✕ 请求异常</span> <span>${escapeHtml(err instanceof Error ? err.message : String(err))}</span>`;
      }
    } finally {
      btn.disabled = false;
      btn.textContent = '⚡ 测试连接';
    }
  }

  private async saveLlmAndAuxConfig(): Promise<void> {
    const readVal = (sel: string): string =>
      (document.querySelector<HTMLInputElement | HTMLSelectElement>(sel)?.value ?? '').trim();

    const buildSlot = (slot: 'chat' | 'fast' | 'dream'): ApiSlotConfig => ({
      provider: readVal(`[data-slot-field="${slot}.provider"]`) || 'anthropic',
      model: readVal(`[data-slot-field="${slot}.model"]`) || 'claude-sonnet-4-5',
      apiKeyEnv: readVal(`[data-slot-field="${slot}.apiKeyEnv"]`),
      baseUrl: readVal(`[data-slot-field="${slot}.baseUrl"]`),
      temperature: Number(readVal(`[data-slot-field="${slot}.temperature"]`) || '0.5'),
      maxTokens: Number(readVal(`[data-slot-field="${slot}.maxTokens"]`) || '4096'),
    });

    const quietEnabledEl = document.querySelector<HTMLInputElement>('#cfg-quiet-enabled');
    const quietEnabled = quietEnabledEl ? quietEnabledEl.checked : true;

    const patch = {
      llm: {
        slots: {
          chat: buildSlot('chat'),
          fast: buildSlot('fast'),
          dream: buildSlot('dream'),
        },
      },
      soul: {
        displayName: readVal('#cfg-soul-display-name') || 'Kimino',
      },
      embedding: {
        mode: readVal('#cfg-embedding-mode') || 'local_first',
      },
      speech: {
        mode: readVal('#cfg-speech-mode') || 'local_first',
      },
      attention: {
        quietHours: {
          enabled: quietEnabled,
          start: readVal('#cfg-quiet-start') || '00:30',
          end: readVal('#cfg-quiet-end') || '08:30',
        },
      },
    };

    try {
      const res = await apiFetch<{ ok: boolean; config: Record<string, unknown> }>(
        '/api/config',
        {
          method: 'PATCH',
          body: patch,
        },
      );
      this.fullConfig = res.config;
      this.renderLlmSlotsEditor(res.config);
      await this.refreshOverview();
      this.showToast('模型槽位与系统配置已无损写入 config.yaml 并实时生效', 'ok');
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : String(err), 'err');
    }
  }

  // ==================== TAB 3: WEBCHAT ====================
  private bindChatActions(): void {
    const form = document.getElementById('chat-composer-form') as HTMLFormElement | null;
    const input = document.getElementById('chat-input') as HTMLTextAreaElement | null;

    input?.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        form?.requestSubmit();
      }
    });

    form?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (!input) return;
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      await this.sendChatMessage(text);
    });

    document.getElementById('btn-clear-chat')?.addEventListener('click', async () => {
      try {
        await apiFetch('/api/chat/clear', { method: 'POST', body: {} });
        await this.loadChatHistory();
        this.showToast('在线对话上下文已清空', 'ok');
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : String(err), 'err');
      }
    });

    document.getElementById('chat-messages-box')?.addEventListener('click', async (ev) => {
      const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>(
        '[data-inline-approve-token]',
      );
      if (!btn) return;
      const token = btn.dataset.inlineApproveToken;
      const optionKey = btn.dataset.optionKey;
      if (!token || !optionKey) return;
      try {
        await apiFetch(`/api/approvals/${encodeURIComponent(token)}/resolve`, {
          method: 'POST',
          body: { selectedOptionKey: optionKey, applyIfSoulPatch: true },
        });
        btn.disabled = true;
        this.showToast('审批票据已处理', 'ok');
        await this.refreshOverview();
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : String(err), 'err');
      }
    });
  }

  private async loadChatHistory(): Promise<void> {
    try {
      const res = await apiFetch<{ ok: boolean; messages: ChatMessageEntry[] }>(
        '/api/chat/history',
      );
      this.renderChatMessages(res.messages);
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : String(err), 'err');
    }
  }

  private renderChatMessages(messages: ChatMessageEntry[]): void {
    const box = document.getElementById('chat-messages-box');
    if (!box) return;

    if (messages.length === 0) {
      box.innerHTML = `
        <div class="card-sub" style="text-align:center;margin:auto;">
          ✦ 开始与 <strong>${escapeHtml(this.displayName)}</strong> 对话吧！可让它帮你记录待办、检索本地知识库、查询账单或委派外部编码任务。
        </div>`;
      return;
    }

    box.innerHTML = messages.map((m) => this.renderSingleChatBubble(m)).join('');
    box.scrollTop = box.scrollHeight;
  }

  private renderSingleChatBubble(m: ChatMessageEntry): string {
    if (m.role === 'user') {
      return `<div class="chat-bubble user">${escapeHtml(m.text)}</div>`;
    }

    const badgeText = m.pixelBadge
      ? `<span class="badge neutral">${escapeHtml(m.pixelBadge.symbol)} ${escapeHtml(m.pixelBadge.labelZh)}</span>`
      : '';

    const safeStickerSrc =
      m.stickerUrl && m.stickerUrl.startsWith('/api/soul/assets/sticker/')
        ? m.stickerUrl
        : undefined;
    const stickerHtml = safeStickerSrc
      ? `<img class="sticker-bubble-img" src="${escapeHtml(safeStickerSrc)}" alt="${escapeHtml(m.emotionSticker ?? 'sticker')}" />`
      : m.emotionSticker
        ? `<div class="mt-sm"><span class="badge neutral">表情贴纸: ${escapeHtml(m.emotionSticker)}</span></div>`
        : '';

    const toolsHtml =
      m.toolCallsExecuted && m.toolCallsExecuted.length > 0
        ? m.toolCallsExecuted
            .map(
              (tool) => `
              <details class="tool-fold">
                <summary>🔧 已执行工具：<code>${escapeHtml(tool.name)}</code></summary>
                <pre>参数: ${escapeHtml(JSON.stringify(tool.arguments, null, 2))}\n结果: ${escapeHtml(JSON.stringify(tool.result, null, 2))}</pre>
              </details>`,
            )
            .join('')
        : '';

    const approvalHtml = m.approvalPrompt
      ? `
        <div class="list-item-card mt-sm">
          <div><strong>🛡️ 需人工确认 (${escapeHtml(m.approvalPrompt.actionType)})</strong>：${escapeHtml(m.approvalPrompt.summary)}</div>
          <div class="item-actions">
            ${m.approvalPrompt.options
              .map(
                (opt) =>
                  `<button type="button" class="${opt.decision === 'approve' ? 'primary-btn' : 'ghost-btn'}" data-inline-approve-token="${escapeHtml(m.approvalPrompt!.ticketToken)}" data-option-key="${escapeHtml(opt.key)}">${escapeHtml(opt.label)}</button>`,
              )
              .join('')}
          </div>
        </div>`
      : '';

    return `
      <div class="chat-bubble assistant">
        <div class="bubble-meta">
          <strong>${escapeHtml(this.displayName)}</strong>
          ${badgeText}
        </div>
        <div>${escapeHtml(m.text)}</div>
        ${stickerHtml}
        ${toolsHtml}
        ${approvalHtml}
      </div>`;
  }

  private async sendChatMessage(text: string): Promise<void> {
    const box = document.getElementById('chat-messages-box');
    const sendBtn = document.getElementById('btn-send-chat') as HTMLButtonElement | null;
    if (sendBtn) sendBtn.disabled = true;

    this.pixelAvatar.setState('thinking_question');

    if (box) {
      if (box.querySelector('.card-sub')) {
        box.innerHTML = '';
      }
      box.insertAdjacentHTML(
        'beforeend',
        this.renderSingleChatBubble({
          id: 'optimistic_user',
          role: 'user',
          text,
          timestamp: new Date().toISOString(),
        }),
      );
      box.insertAdjacentHTML(
        'beforeend',
        `<div class="chat-bubble assistant" id="chat-thinking-placeholder"><span class="card-sub">? ${escapeHtml(this.displayName)} 正在思考与检索上下文...</span></div>`,
      );
      box.scrollTop = box.scrollHeight;
    }

    try {
      const res = await apiFetch<{
        ok: boolean;
        replyText: string;
        pixelStateBadge: string;
        pixelBadge: { symbol: string; labelZh: string };
        emotionSticker?: string;
        stickerUrl?: string;
        toolCallsExecuted: ChatMessageEntry['toolCallsExecuted'];
        approvalPrompt?: ChatMessageEntry['approvalPrompt'];
      }>('/api/chat/send', {
        method: 'POST',
        body: { text },
      });

      this.pixelAvatar.setState(res.pixelStateBadge, res.pixelBadge);
      await this.loadChatHistory();
      await this.refreshOverview();
    } catch (err) {
      document.getElementById('chat-thinking-placeholder')?.remove();
      this.pixelAvatar.setState('protest_alert');
      this.showToast(
        `发送失败: ${err instanceof Error ? err.message : String(err)}`,
        'err',
      );
    } finally {
      if (sendBtn) sendBtn.disabled = false;
    }
  }

  // ==================== TAB 4: CHANNELS & WEIXIN QR ====================
  private bindChannelsAndWeixinActions(): void {
    document.getElementById('pairing-approve-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const ch = (
        document.getElementById('pairing-channel-select') as HTMLSelectElement | null
      )?.value;
      const codeInput = document.getElementById('pairing-code-input') as HTMLInputElement | null;
      const code = codeInput?.value.trim() ?? '';
      if (!ch || !/^\d{6}$/.test(code)) {
        this.showToast('请输入合法的 6 位数字配对码', 'err');
        return;
      }
      try {
        const res = await apiFetch<{ ok: boolean; senderId: string; channel: string }>(
          '/api/channels/approve-pairing',
          {
            method: 'POST',
            body: { channel: ch, code },
          },
        );
        if (codeInput) codeInput.value = '';
        await this.refreshOverview();
        this.renderChannelsManagement();
        this.showToast(`配对成功！账号 ${res.senderId} 已加入 ${res.channel} 白名单`, 'ok');
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : String(err), 'err');
      }
    });

    document.getElementById('channels-cards-grid')?.addEventListener('click', async (ev) => {
      const toggleBtn = (ev.target as HTMLElement).closest<HTMLButtonElement>(
        '[data-toggle-channel]',
      );
      if (toggleBtn) {
        const cfgKey = toggleBtn.dataset.toggleChannel;
        const nextEnabled = toggleBtn.dataset.nextEnabled === 'true';
        if (!cfgKey) return;
        try {
          await apiFetch('/api/config', {
            method: 'PATCH',
            body: { channels: { [cfgKey]: { enabled: nextEnabled } } },
          });
          await this.refreshOverview();
          this.renderChannelsManagement();
          this.showToast(`已更新渠道启停状态`, 'ok');
        } catch (err) {
          this.showToast(err instanceof Error ? err.message : String(err), 'err');
        }
        return;
      }

      const revokeBtn = (ev.target as HTMLElement).closest<HTMLButtonElement>(
        '[data-revoke-channel]',
      );
      if (revokeBtn) {
        const cfgKey = revokeBtn.dataset.revokeChannel;
        const senderToRemove = revokeBtn.dataset.revokeSender;
        if (!cfgKey || !senderToRemove || !this.overview) return;
        const ch = this.overview.channels.find((c) => c.configKey === cfgKey);
        if (!ch) return;
        const nextAllowed = ch.allowedSenderIds.filter((id) => id !== senderToRemove);
        try {
          await apiFetch('/api/config', {
            method: 'PATCH',
            body: { channels: { [cfgKey]: { allowedSenderIds: nextAllowed } } },
          });
          await this.refreshOverview();
          this.renderChannelsManagement();
          this.showToast(`已从 ${ch.label} 白名单移除 ${senderToRemove}`, 'ok');
        } catch (err) {
          this.showToast(err instanceof Error ? err.message : String(err), 'err');
        }
        return;
      }

      const addAllowBtn = (ev.target as HTMLElement).closest<HTMLButtonElement>(
        '[data-add-allowlist-channel]',
      );
      if (addAllowBtn) {
        const cfgKey = addAllowBtn.dataset.addAllowlistChannel;
        if (!cfgKey || !this.overview) return;
        const ch = this.overview.channels.find((c) => c.configKey === cfgKey);
        const inputEl = document.getElementById(
          `allowlist-add-input-${cfgKey}`,
        ) as HTMLInputElement | null;
        const newSender = inputEl?.value.trim() ?? '';
        if (!ch || !newSender) {
          this.showToast('请输入要加入白名单的账号 ID', 'err');
          return;
        }
        const nextAllowed = Array.from(new Set([...ch.allowedSenderIds, newSender]));
        try {
          await apiFetch('/api/config', {
            method: 'PATCH',
            body: { channels: { [cfgKey]: { allowedSenderIds: nextAllowed } } },
          });
          if (inputEl) inputEl.value = '';
          await this.refreshOverview();
          this.renderChannelsManagement();
          this.showToast(`已将 ${newSender} 加入 ${ch.label} 白名单`, 'ok');
        } catch (err) {
          this.showToast(err instanceof Error ? err.message : String(err), 'err');
        }
        return;
      }

      const wxQrBtn = (ev.target as HTMLElement).closest<HTMLButtonElement>(
        '[data-launch-weixin-qr]',
      );
      if (wxQrBtn) {
        await this.openWeixinQrModal();
      }
    });

    document.getElementById('btn-open-weixin-qr')?.addEventListener('click', async () => {
      await this.openWeixinQrModal();
    });
    document.getElementById('btn-refresh-weixin-qr')?.addEventListener('click', async () => {
      await this.startWeixinQrFlow();
    });
    document.getElementById('btn-close-weixin-modal')?.addEventListener('click', () => {
      this.closeWeixinQrModal();
    });
    document.getElementById('btn-done-weixin-modal')?.addEventListener('click', () => {
      this.closeWeixinQrModal();
    });
  }

  private renderChannelsManagement(): void {
    const grid = document.getElementById('channels-cards-grid');
    if (!grid || !this.overview) return;

    grid.innerHTML = this.overview.channels
      .map((ch: ApiChannelSummary) => {
        const allowlistTags =
          ch.allowedSenderIds.length > 0
            ? ch.allowedSenderIds
                .map(
                  (id) => `
                  <span class="badge neutral mono" style="display:inline-flex;align-items:center;gap:6px;">
                    ${escapeHtml(id)}
                    <button
                      type="button"
                      class="ghost-btn"
                      style="padding:0 4px;line-height:1;font-size:0.75rem;"
                      title="吊销此账号白名单权限"
                      data-revoke-channel="${escapeHtml(ch.configKey)}"
                      data-revoke-sender="${escapeHtml(id)}"
                    >✕</button>
                  </span>`,
                )
                .join(' ')
            : `<span class="card-sub">尚未添加白名单账号（可通过上方 6 位配对码核销或下方输入框添加）</span>`;

        return `
          <div class="card">
            <div class="card-header">
              <div>
                <h3>${escapeHtml(ch.label)}</h3>
                <span class="card-sub">适配器状态: ${ch.adapterRegistered ? '已挂载在线' : '未激活'}</span>
              </div>
              <div style="display:flex;gap:8px;align-items:center;">
                <span class="badge ${ch.enabled ? 'ok' : 'neutral'}">${ch.enabled ? '已启用' : '已停用'}</span>
                <button
                  type="button"
                  class="small-btn"
                  data-toggle-channel="${escapeHtml(ch.configKey)}"
                  data-next-enabled="${ch.enabled ? 'false' : 'true'}"
                >
                  ${ch.enabled ? '停用' : '启用'}
                </button>
              </div>
            </div>
            <div>
              <div class="card-sub" style="margin-bottom:6px;">授权白名单 (allowedSenderIds)：</div>
              <div style="display:flex;flex-wrap:wrap;gap:6px;">${allowlistTags}</div>
              <div class="form-row mt-sm">
                <input
                  type="text"
                  id="allowlist-add-input-${escapeHtml(ch.configKey)}"
                  placeholder="手动输入允许的 Sender ID..."
                  autocomplete="off"
                />
                <button
                  type="button"
                  class="small-btn"
                  data-add-allowlist-channel="${escapeHtml(ch.configKey)}"
                >+ 添加</button>
              </div>
            </div>
            ${
              ch.id === 'weixin-official'
                ? `<div class="item-actions mt-sm">
                    <button type="button" class="secondary-btn" data-launch-weixin-qr="1">📱 网页弹出二维码扫码绑定</button>
                    ${ch.loginStatus ? `<span class="badge neutral">当前登录态: ${escapeHtml(ch.loginStatus.state)}</span>` : ''}
                  </div>`
                : ''
            }
          </div>`;
      })
      .join('');
  }

  private async openWeixinQrModal(): Promise<void> {
    const modal = document.getElementById('weixin-qr-modal');
    if (modal) modal.hidden = false;
    await this.startWeixinQrFlow();
  }

  private closeWeixinQrModal(): void {
    this.stopWeixinPollTimer();
    const modal = document.getElementById('weixin-qr-modal');
    if (modal) modal.hidden = true;
  }

  private stopWeixinPollTimer(): void {
    if (this.weixinPollTimer !== null) {
      window.clearInterval(this.weixinPollTimer);
      this.weixinPollTimer = null;
    }
  }

  private renderSafeSvgIntoStage(stageEl: HTMLElement, rawSvg: string): void {
    stageEl.textContent = '';
    const parser = new DOMParser();
    const parsed = parser.parseFromString(rawSvg, 'image/svg+xml');
    const root = parsed.documentElement;
    if (!root || root.tagName.toLowerCase() !== 'svg' || parsed.querySelector('parsererror')) {
      stageEl.textContent = '二维码 SVG 解析异常';
      return;
    }
    // Whitelist pure geometric SVG tags and strip any event handlers or external references
    const allowedSvgTags = new Set(['svg', 'rect', 'path', 'g', 'title']);
    const allElements = [root, ...Array.from(root.querySelectorAll('*'))];
    for (const el of allElements) {
      if (!allowedSvgTags.has(el.tagName.toLowerCase())) {
        el.remove();
        continue;
      }
      for (const attr of Array.from(el.attributes)) {
        const attrName = attr.name.toLowerCase();
        if (
          attrName.startsWith('on') ||
          attrName === 'href' ||
          attrName === 'xlink:href'
        ) {
          el.removeAttribute(attr.name);
        }
      }
    }
    stageEl.appendChild(document.importNode(root, true));
  }

  private async startWeixinQrFlow(): Promise<void> {
    this.stopWeixinPollTimer();
    const svgBox = document.getElementById('weixin-qr-svg-box');
    const statusPill = document.getElementById('weixin-qr-status-pill');
    if (svgBox) svgBox.innerHTML = `<span style="color:#475569">正在请求微信官方登录票据...</span>`;
    if (statusPill) statusPill.textContent = '正在生成纯本地 ISO QR Code...';

    try {
      const res = await apiFetch<{
        ok: boolean;
        status: { state: string; expiresAt?: string; accountId?: string; errorMessage?: string };
        qrSvg?: string;
      }>('/api/channels/weixin/qr/start', {
        method: 'POST',
        body: {},
      });

      if (svgBox && res.qrSvg) {
        this.renderSafeSvgIntoStage(svgBox, res.qrSvg);
      }
      this.updateWeixinStatusBanner(res.status);

      this.weixinPollTimer = window.setInterval(async () => {
        try {
          const pollRes = await apiFetch<{
            ok: boolean;
            status: {
              state: string;
              accountId?: string;
              ownerUserId?: string;
              errorMessage?: string;
            };
            qrSvg?: string;
          }>('/api/channels/weixin/qr/status?poll=1');

          this.updateWeixinStatusBanner(pollRes.status);
          if (
            pollRes.status.state === 'authenticated' ||
            pollRes.status.state === 'expired' ||
            pollRes.status.state === 'error'
          ) {
            this.stopWeixinPollTimer();
            if (pollRes.status.state === 'authenticated') {
              this.showToast('🎉 微信官方通道扫码绑定成功！', 'ok');
              await this.refreshOverview();
              this.renderChannelsManagement();
            }
          }
        } catch {
          // Transient polling error; wait for next tick
        }
      }, 2000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (svgBox) {
        svgBox.innerHTML = `<span style="color:#e11d48;padding:12px;text-align:center;">无法连接微信票据接口：${escapeHtml(msg)}</span>`;
      }
      if (statusPill) statusPill.textContent = `获取失败：${msg}`;
    }
  }

  private updateWeixinStatusBanner(status: {
    state: string;
    accountId?: string;
    errorMessage?: string;
  }): void {
    const pill = document.getElementById('weixin-qr-status-pill');
    if (!pill) return;
    switch (status.state) {
      case 'qr_pending':
        pill.textContent = '📲 请打开手机微信扫一扫上方二维码...';
        break;
      case 'qr_scanned':
        pill.textContent = '✨ 已扫码！请在手机微信上点击「确认登录」...';
        break;
      case 'authenticated':
        pill.textContent = `✅ 登录成功！已绑定账号 ${status.accountId ?? ''}`;
        break;
      case 'expired':
        pill.textContent = '⏰ 二维码已过期，请点击「重新生成二维码」';
        break;
      case 'error':
        pill.textContent = `✕ 登录异常：${status.errorMessage ?? '未知错误'}`;
        break;
      default:
        pill.textContent = `当前状态：${status.state}`;
    }
  }

  // ==================== TAB 5: APPROVALS & WORKERS ====================
  private bindWorkersAndApprovalsActions(): void {
    document.getElementById('btn-refresh-approvals')?.addEventListener('click', () => {
      void this.loadApprovalsAndWorkers();
    });
    document.getElementById('btn-refresh-workers')?.addEventListener('click', () => {
      void this.loadApprovalsAndWorkers();
    });

    document.getElementById('approvals-list-box')?.addEventListener('click', async (ev) => {
      const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-resolve-token]');
      if (!btn) return;
      const token = btn.dataset.resolveToken;
      const optionKey = btn.dataset.optionKey;
      if (!token || !optionKey) return;

      try {
        await apiFetch(`/api/approvals/${encodeURIComponent(token)}/resolve`, {
          method: 'POST',
          body: {
            selectedOptionKey: optionKey,
            applyIfSoulPatch: true,
          },
        });
        this.showToast(`审批票据已确认 (${optionKey})`, 'ok');
        await this.refreshOverview();
        await this.loadApprovalsAndWorkers();
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : String(err), 'err');
      }
    });

    document.getElementById('worker-delegate-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const formEl = ev.currentTarget as HTMLFormElement | null;
      const submitBtn = formEl?.querySelector<HTMLButtonElement>('button[type="submit"]') ?? null;
      const projVal =
        (document.getElementById('worker-project-select') as HTMLSelectElement | null)?.value ??
        '__scratch__';
      const driver =
        (document.getElementById('worker-driver-select') as HTMLSelectElement | null)?.value ??
        'agy';
      const policy =
        (document.getElementById('worker-policy-select') as HTMLSelectElement | null)?.value ??
        'two_touch';
      const titleEl = document.getElementById('worker-title-input') as HTMLInputElement | null;
      const instrEl = document.getElementById(
        'worker-instruction-input',
      ) as HTMLTextAreaElement | null;

      const title = titleEl?.value.trim() ?? '';
      const instruction = instrEl?.value.trim() ?? '';
      if (!title || !instruction) return;

      if (submitBtn) submitBtn.disabled = true;
      try {
        await apiFetch('/api/workers/delegate', {
          method: 'POST',
          body: {
            title,
            instruction,
            driver,
            policy,
            async: true,
            ...(projVal === '__scratch__' ? { adHocScratch: true } : { projectId: projVal }),
          },
        });
        if (titleEl) titleEl.value = '';
        if (instrEl) instrEl.value = '';
        this.showToast('外部编码任务已非阻塞派发至独立工作树（通过 SSE 实时追踪进度）', 'ok');
        await this.loadApprovalsAndWorkers();
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : String(err), 'err');
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    document.getElementById('workers-tasks-box')?.addEventListener('click', async (ev) => {
      const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-worker-action]');
      if (!btn) return;
      const action = btn.dataset.workerAction;
      const taskId = btn.dataset.taskId;
      const token = btn.dataset.approvalToken;
      if (!action || !taskId) return;

      btn.disabled = true;
      try {
        if (action === 'plan-approve' || action === 'plan-cancel') {
          await apiFetch(`/api/workers/tasks/${encodeURIComponent(taskId)}/plan-decision`, {
            method: 'POST',
            body: {
              decision: action === 'plan-approve' ? 'approve' : 'cancel',
              async: true,
              ...(token ? { approvalToken: token } : {}),
            },
          });
        } else if (
          action === 'high-risk-approve' ||
          action === 'high-risk-revise' ||
          action === 'high-risk-cancel'
        ) {
          const replyInput = document.getElementById(
            `worker-reply-${taskId}`,
          ) as HTMLInputElement | null;
          const msg = replyInput?.value.trim() ?? '';
          const decision =
            action === 'high-risk-approve'
              ? 'approve'
              : action === 'high-risk-revise'
                ? 'revise'
                : 'cancel';
          await apiFetch(`/api/workers/tasks/${encodeURIComponent(taskId)}/reply`, {
            method: 'POST',
            body: {
              decision,
              async: true,
              ...(token ? { approvalToken: token } : {}),
              ...(msg ? { message: msg } : {}),
            },
          });
        } else if (action === 'reply') {
          const replyInput = document.getElementById(
            `worker-reply-${taskId}`,
          ) as HTMLInputElement | null;
          const msg = replyInput?.value.trim() ?? '';
          if (!msg) {
            this.showToast('请输入回复内容', 'err');
            return;
          }
          await apiFetch(`/api/workers/tasks/${encodeURIComponent(taskId)}/reply`, {
            method: 'POST',
            body: { message: msg, async: true },
          });
        } else if (action === 'merge') {
          await apiFetch(`/api/workers/tasks/${encodeURIComponent(taskId)}/merge`, {
            method: 'POST',
            body: {
              approvalToken: token ?? '',
              resolveTicketInWebUi: true,
            },
          });
        } else if (action === 'keep') {
          await apiFetch(`/api/workers/tasks/${encodeURIComponent(taskId)}/keep`, {
            method: 'POST',
            body: {},
          });
        } else if (action === 'discard') {
          await apiFetch(`/api/workers/tasks/${encodeURIComponent(taskId)}/discard`, {
            method: 'POST',
            body: {},
          });
        }

        this.showToast('Worker 操作已执行', 'ok');
        await this.refreshOverview();
        await this.loadApprovalsAndWorkers();
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : String(err), 'err');
      } finally {
        btn.disabled = false;
      }
    });
  }

  private async loadApprovalsAndWorkers(): Promise<void> {
    try {
      const [approvalsRes, projectsRes, tasksRes] = await Promise.all([
        apiFetch<{ ok: boolean; pending: ApiApprovalTicket[] }>('/api/approvals'),
        apiFetch<{
          ok: boolean;
          projects: Array<{ id: string; name: string; preferredDriver: string }>;
        }>('/api/workers/projects'),
        apiFetch<{ ok: boolean; mounted: boolean; tasks: ApiWorkerTask[] }>('/api/workers/tasks'),
      ]);

      this.renderApprovalsList(approvalsRes.pending);
      this.renderWorkerProjectsSelect(projectsRes.projects);
      this.renderWorkerTasksList(tasksRes.tasks, tasksRes.mounted);
      this.renderWorkerProgressLogs();
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : String(err), 'err');
    }
  }

  private renderApprovalsList(tickets: ApiApprovalTicket[]): void {
    const box = document.getElementById('approvals-list-box');
    if (!box) return;
    if (tickets.length === 0) {
      box.innerHTML = `<div class="card-sub">✓ 当前没有待人工审批的敏感操作票据。</div>`;
      return;
    }

    box.innerHTML = tickets
      .map((t) => {
        const diffPreview =
          typeof t.payload.unifiedDiff === 'string'
            ? `<pre class="diff-pre">${escapeHtml(t.payload.unifiedDiff)}</pre>`
            : '';

        return `
          <div class="list-item-card">
            <div class="item-top-row">
              <div>
                <span class="badge warn">${escapeHtml(t.actionType)}</span>
                <strong style="margin-left:6px;">${escapeHtml(t.summary)}</strong>
              </div>
              <span class="card-sub mono">过期时间: ${escapeHtml(new Date(t.expiresAt).toLocaleTimeString())}</span>
            </div>
            ${diffPreview}
            <div class="item-actions">
              ${t.options
                .map(
                  (opt) => `
                  <button
                    type="button"
                    class="${opt.decision === 'approve' ? 'primary-btn' : 'danger-btn'}"
                    data-resolve-token="${escapeHtml(t.token)}"
                    data-option-key="${escapeHtml(opt.key)}"
                  >
                    [${escapeHtml(opt.code)}] ${escapeHtml(opt.label)}
                  </button>`,
                )
                .join('')}
            </div>
          </div>`;
      })
      .join('');
  }

  private renderWorkerProjectsSelect(
    projects: Array<{ id: string; name: string; preferredDriver: string }>,
  ): void {
    const sel = document.getElementById('worker-project-select') as HTMLSelectElement | null;
    if (!sel) return;
    const prev = sel.value;
    const opts = [
      `<option value="__scratch__">临时无仓库任务 (Ad-hoc Scratch)</option>`,
      ...projects.map(
        (p) =>
          `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${escapeHtml(p.id)} · ${escapeHtml(p.preferredDriver)})</option>`,
      ),
    ];
    sel.innerHTML = opts.join('');
    if (prev && Array.from(sel.options).some((o) => o.value === prev)) {
      sel.value = prev;
    }
  }

  private renderWorkerTasksList(tasks: ApiWorkerTask[], mounted: boolean): void {
    const box = document.getElementById('workers-tasks-box');
    if (!box) return;
    if (!mounted) {
      box.innerHTML = `<div class="card-sub">外部编码代理监工服务 (kimino.workers) 当前未挂载。</div>`;
      return;
    }
    if (tasks.length === 0) {
      box.innerHTML = `<div class="card-sub">暂无外部编码任务记录，可通过上方表单派发任务。</div>`;
      return;
    }

    box.innerHTML = tasks
      .map((t) => {
        const planBlock = t.planSummary
          ? `<div class="mt-sm"><strong>实施方案摘要：</strong><pre class="diff-pre">${escapeHtml(t.planSummary)}</pre></div>`
          : '';

        const diffBlock = t.diffSummary
          ? `<div class="mt-sm">
              <strong>Git Worktree Diff (${t.diffSummary.filesChanged} 个文件, +${t.diffSummary.totalAdditions} / -${t.diffSummary.totalDeletions}) · 机械校验: ${t.diffSummary.checksPassed ? '✓ 通过' : '✕ 未通过'}</strong>
              <pre class="diff-pre">${escapeHtml(
                t.diffSummary.files
                  .map((f) => `[${f.status}] ${f.path} (+${f.additions}/-${f.deletions})`)
                  .join('\n'),
              )}</pre>
            </div>`
          : '';

        const isHighRiskGate =
          t.state === 'awaiting_user_input' && Boolean(t.pendingApprovalToken);
        const questionBlock = isHighRiskGate
          ? `<div class="list-item-card mt-sm" style="border-color:var(--danger);">
              <div>
                <span class="badge danger">⚠️ 高危操作需人工确认</span>
                <strong style="margin-left:6px;">${escapeHtml(t.pendingQuestion ?? '外部编码代理申请执行高危操作')}</strong>
              </div>
              <div class="form-row mt-sm">
                <input
                  type="text"
                  id="worker-reply-${escapeHtml(t.id)}"
                  placeholder="可选补充说明（如拒绝时引导代理改走的安全方案）..."
                />
              </div>
              <div class="item-actions mt-sm">
                <button
                  type="button"
                  class="primary-btn"
                  data-worker-action="high-risk-approve"
                  data-task-id="${escapeHtml(t.id)}"
                  data-approval-token="${escapeHtml(t.pendingApprovalToken ?? '')}"
                >✓ 批准高危操作</button>
                <button
                  type="button"
                  class="secondary-btn"
                  data-worker-action="high-risk-revise"
                  data-task-id="${escapeHtml(t.id)}"
                  data-approval-token="${escapeHtml(t.pendingApprovalToken ?? '')}"
                >✎ 拒绝并改走安全方案</button>
                <button
                  type="button"
                  class="danger-btn"
                  data-worker-action="high-risk-cancel"
                  data-task-id="${escapeHtml(t.id)}"
                  data-approval-token="${escapeHtml(t.pendingApprovalToken ?? '')}"
                >✕ 终止任务</button>
              </div>
            </div>`
          : t.state === 'awaiting_user_input' || t.pendingQuestion
            ? `<div class="form-row mt-sm">
                <input type="text" id="worker-reply-${escapeHtml(t.id)}" placeholder="回复代理提问: ${escapeHtml(t.pendingQuestion ?? '')}" />
                <button type="button" class="primary-btn" data-worker-action="reply" data-task-id="${escapeHtml(t.id)}">发送答复</button>
              </div>`
            : '';

        const actions: string[] = [];
        if (t.state === 'awaiting_plan_approval') {
          actions.push(
            `<button type="button" class="primary-btn" data-worker-action="plan-approve" data-task-id="${escapeHtml(t.id)}" data-approval-token="${escapeHtml(t.pendingApprovalToken ?? '')}">✓ 批准方案并执行</button>`,
            `<button type="button" class="danger-btn" data-worker-action="plan-cancel" data-task-id="${escapeHtml(t.id)}" data-approval-token="${escapeHtml(t.pendingApprovalToken ?? '')}">取消任务</button>`,
          );
        }
        if (t.state === 'awaiting_merge') {
          actions.push(
            `<button type="button" class="primary-btn" data-worker-action="merge" data-task-id="${escapeHtml(t.id)}" data-approval-token="${escapeHtml(t.pendingApprovalToken ?? '')}">✓ 批准并合入主分支</button>`,
            `<button type="button" class="secondary-btn" data-worker-action="keep" data-task-id="${escapeHtml(t.id)}">保留分支自查</button>`,
            `<button type="button" class="danger-btn" data-worker-action="discard" data-task-id="${escapeHtml(t.id)}">丢弃工作树</button>`,
          );
        }

        return `
          <div class="list-item-card">
            <div class="item-top-row">
              <div>
                <span class="badge neutral mono">${escapeHtml(t.driver)}</span>
                <strong style="margin-left:6px;">${escapeHtml(t.title)}</strong>
              </div>
              <span class="badge ${t.state === 'completed' ? 'ok' : t.state === 'failed' ? 'danger' : 'warn'}">${escapeHtml(t.state)}</span>
            </div>
            <div class="card-sub mono">分支/工作树: ${escapeHtml(t.branchName ?? t.worktreePath)}</div>
            ${t.errorMessage ? `<div class="badge danger mt-sm">${escapeHtml(t.errorMessage)}</div>` : ''}
            ${planBlock}
            ${diffBlock}
            ${questionBlock}
            ${actions.length > 0 ? `<div class="item-actions">${actions.join('')}</div>` : ''}
          </div>`;
      })
      .join('');
  }

  private renderWorkerProgressLogs(): void {
    const box = document.getElementById('worker-progress-stream');
    if (!box) return;
    if (this.workerLogs.length === 0) {
      box.innerHTML = `<div class="card-sub">暂无活跃编码代理实时输出...</div>`;
      return;
    }
    box.innerHTML = this.workerLogs
      .map(
        (e) =>
          `<div class="event-row"><span class="mono" style="color:var(--text-muted)">${escapeHtml(e.time)}</span> ${escapeHtml(e.summary)}</div>`,
      )
      .join('');
  }

  // ==================== TAB 6: TODOS / KNOWLEDGE / SUBSCRIPTIONS / SOUL ====================
  private bindPimActions(): void {
    // 6A: Todos
    document.getElementById('todo-create-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const titleEl = document.getElementById('todo-title-input') as HTMLInputElement | null;
      const prioEl = document.getElementById('todo-priority-select') as HTMLSelectElement | null;
      const dueEl = document.getElementById('todo-due-input') as HTMLInputElement | null;
      const title = titleEl?.value.trim() ?? '';
      if (!title) return;

      try {
        let dueVal: string | undefined;
        if (dueEl?.value) {
          const parsedDue = new Date(dueEl.value);
          if (Number.isNaN(parsedDue.getTime())) {
            throw new Error('请输入合法的截止日期与时间');
          }
          dueVal = parsedDue.toISOString();
        }
        await apiFetch('/api/todos', {
          method: 'POST',
          body: {
            title,
            priority: prioEl?.value ?? 'P2',
            ...(dueVal ? { dueAt: dueVal } : {}),
          },
        });
        if (titleEl) titleEl.value = '';
        if (dueEl) dueEl.value = '';
        this.showToast('待办事项已创建', 'ok');
        await this.loadTodos();
        await this.refreshOverview();
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : String(err), 'err');
      }
    });

    document.getElementById('btn-refresh-todos')?.addEventListener('click', () => {
      void this.loadTodos();
    });

    document.getElementById('todos-list-box')?.addEventListener('click', async (ev) => {
      const btn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-todo-action]');
      if (!btn) return;
      const action = btn.dataset.todoAction;
      const id = btn.dataset.todoId;
      if (!action || !id) return;
      try {
        await apiFetch(`/api/todos/${encodeURIComponent(id)}/${action}`, {
          method: 'POST',
          body: action === 'snooze' ? { minutes: 60 } : {},
        });
        await this.loadTodos();
        await this.refreshOverview();
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : String(err), 'err');
      }
    });

    // 6B: Knowledge Vault
    document.getElementById('knowledge-search-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const q =
        (document.getElementById('knowledge-query-input') as HTMLInputElement | null)?.value.trim() ??
        '';
      if (!q) return;
      try {
        const res = await apiFetch<{
          ok: boolean;
          hits: Array<{ relativePath: string; title: string; snippet: string; rrfScore: number }>;
        }>(`/api/knowledge/search?q=${encodeURIComponent(q)}`);
        const hitsBox = document.getElementById('knowledge-hits-box');
        if (hitsBox) {
          hitsBox.innerHTML =
            res.hits.length === 0
              ? `<div class="card-sub">未检索到匹配片段。</div>`
              : res.hits
                  .map(
                    (h) => `
                  <div class="list-item-card">
                    <div class="item-top-row">
                      <strong>${escapeHtml(h.title)}</strong>
                      <span class="badge neutral mono">RRF ${h.rrfScore.toFixed(4)} · ${escapeHtml(h.relativePath)}</span>
                    </div>
                    <div class="card-sub mt-sm">${escapeHtml(h.snippet)}</div>
                  </div>`,
                  )
                  .join('');
        }
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : String(err), 'err');
      }
    });

    document.getElementById('knowledge-clip-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const urlEl = document.getElementById('clip-url-input') as HTMLInputElement | null;
      const titleEl = document.getElementById('clip-title-input') as HTMLInputElement | null;
      const tagsEl = document.getElementById('clip-tags-input') as HTMLInputElement | null;
      const url = urlEl?.value.trim() ?? '';
      if (!url) return;
      const tags = (tagsEl?.value ?? '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);

      try {
        const res = await apiFetch<{ document: { relativePath: string } }>(
          '/api/knowledge/clip',
          {
            method: 'POST',
            body: {
              url,
              ...(titleEl?.value.trim() ? { customTitle: titleEl.value.trim() } : {}),
              ...(tags.length > 0 ? { tags } : {}),
            },
          },
        );
        if (urlEl) urlEl.value = '';
        if (titleEl) titleEl.value = '';
        this.showToast(`剪藏成功：${res.document.relativePath}`, 'ok');
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : String(err), 'err');
      }
    });

    document.getElementById('knowledge-note-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const titleEl = document.getElementById('note-title-input') as HTMLInputElement | null;
      const tagsEl = document.getElementById('note-tags-input') as HTMLInputElement | null;
      const bodyEl = document.getElementById('note-body-input') as HTMLTextAreaElement | null;
      const title = titleEl?.value.trim() ?? '';
      const markdownBody = bodyEl?.value ?? '';
      if (!title || !markdownBody.trim()) return;
      const tags = (tagsEl?.value ?? '')
        .split(',')
        .map((t) => t.trim())
        .filter(Boolean);

      try {
        const res = await apiFetch<{ document: { relativePath: string } }>(
          '/api/knowledge/note',
          {
            method: 'POST',
            body: {
              title,
              markdownBody,
              ...(tags.length > 0 ? { tags } : {}),
            },
          },
        );
        if (titleEl) titleEl.value = '';
        if (bodyEl) bodyEl.value = '';
        this.showToast(`笔记已保存至 Vault：${res.document.relativePath}`, 'ok');
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : String(err), 'err');
      }
    });

    // 6C: Subscriptions
    document.getElementById('btn-poll-acg')?.addEventListener('click', async () => {
      try {
        await apiFetch('/api/subscriptions/acg/poll', { method: 'POST', body: {} });
        await this.loadSubscriptions();
        this.showToast('ACG 情报雷达已完成一轮官方动态巡检', 'ok');
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : String(err), 'err');
      }
    });

    document.getElementById('billing-create-form')?.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const nameEl = document.getElementById('bill-name-input') as HTMLInputElement | null;
      const amtEl = document.getElementById('bill-amount-input') as HTMLInputElement | null;
      const curEl = document.getElementById('bill-currency-input') as HTMLInputElement | null;
      const cycEl = document.getElementById('bill-cycle-select') as HTMLSelectElement | null;
      const nextEl = document.getElementById('bill-next-input') as HTMLInputElement | null;

      try {
        await apiFetch('/api/subscriptions/billing', {
          method: 'POST',
          body: {
            serviceName: nameEl?.value.trim() ?? '',
            amount: Number(amtEl?.value ?? '0'),
            currency: curEl?.value.trim() || 'CNY',
            cycle: cycEl?.value ?? 'monthly',
            nextBillingAt: nextEl?.value ?? '',
            upsert: true,
          },
        });
        if (nameEl) nameEl.value = '';
        if (amtEl) amtEl.value = '';
        await this.loadSubscriptions();
        await this.refreshOverview();
        this.showToast('周期订阅已保存并更新燃烧率报表', 'ok');
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : String(err), 'err');
      }
    });

    // 6D: Soul Vault
    document.getElementById('btn-save-soul-profile')?.addEventListener('click', async () => {
      const userMd =
        (document.getElementById('user-md-editor') as HTMLTextAreaElement | null)?.value ?? '';
      const relMd =
        (document.getElementById('relationship-md-editor') as HTMLTextAreaElement | null)?.value ??
        '';
      try {
        await apiFetch('/api/soul/profile', {
          method: 'PUT',
          body: {
            userMarkdown: userMd,
            relationshipMarkdown: relMd,
          },
        });
        this.showToast('USER.md 与 RELATIONSHIP.md 已原子保存至本地 Vault', 'ok');
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : String(err), 'err');
      }
    });

    document.getElementById('btn-propose-soul-patch')?.addEventListener('click', async () => {
      const soulMd =
        (document.getElementById('soul-md-editor') as HTMLTextAreaElement | null)?.value ?? '';
      const ratEl = document.getElementById('soul-patch-rationale') as HTMLInputElement | null;
      const rationale = ratEl?.value.trim() ?? '';
      if (!rationale) {
        this.showToast('请填写修改 SOUL.md 的理由说明，以便生成审批票据', 'err');
        return;
      }
      try {
        await apiFetch('/api/soul/propose-patch', {
          method: 'POST',
          body: {
            rationale,
            proposedContent: soulMd,
          },
        });
        if (ratEl) ratEl.value = '';
        await this.refreshOverview();
        this.showToast('已生成 SOUL.md 修改提案！请前往「外部 Agent 与安全审批」页审阅 Diff 并批准', 'ok');
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : String(err), 'err');
      }
    });

    document.getElementById('btn-run-dream')?.addEventListener('click', async () => {
      const btn = document.getElementById('btn-run-dream') as HTMLButtonElement | null;
      const banner = document.getElementById('dream-result-banner');
      if (btn) btn.disabled = true;
      try {
        const res = await apiFetch<{
          ok: boolean;
          summary: string;
          updatedRelationship: boolean;
        }>('/api/soul/dream', {
          method: 'POST',
          body: {},
        });
        if (banner) {
          banner.hidden = false;
          banner.textContent = `🌙 Nightly Dream 完成${res.updatedRelationship ? '（已更新 RELATIONSHIP.md）' : ''}：${res.summary}`;
        }
        await this.loadSoulVault();
        this.showToast('Nightly Dream 睡梦记忆整合完成', 'ok');
      } catch (err) {
        this.showToast(err instanceof Error ? err.message : String(err), 'err');
      } finally {
        if (btn) btn.disabled = false;
      }
    });
  }

  private async loadTodos(): Promise<void> {
    try {
      const res = await apiFetch<{
        ok: boolean;
        mounted: boolean;
        todos: Array<{
          id: string;
          title: string;
          status: string;
          priority: string;
          dueAt?: string;
        }>;
      }>('/api/todos');
      const box = document.getElementById('todos-list-box');
      if (!box) return;
      if (!res.mounted) {
        box.innerHTML = `<div class="card-sub">待办服务 (kimino.todo) 未挂载。</div>`;
        return;
      }
      if (res.todos.length === 0) {
        box.innerHTML = `<div class="card-sub">当前暂无待办事项。</div>`;
        return;
      }
      box.innerHTML = res.todos
        .map(
          (t) => `
          <div class="list-item-card">
            <div class="item-top-row">
              <div>
                <span class="badge ${t.priority === 'P0' ? 'danger' : t.priority === 'P1' ? 'warn' : 'neutral'}">${escapeHtml(t.priority)}</span>
                <strong style="margin-left:6px;${t.status === 'done' || t.status === 'cancelled' ? 'text-decoration:line-through;opacity:0.65;' : ''}">${escapeHtml(t.title)}</strong>
              </div>
              <span class="badge ${t.status === 'done' ? 'ok' : 'neutral'}">${escapeHtml(t.status)}</span>
            </div>
            ${t.dueAt ? `<div class="card-sub">截止：${escapeHtml(new Date(t.dueAt).toLocaleString())}</div>` : ''}
            ${
              t.status === 'todo' || t.status === 'doing'
                ? `<div class="item-actions">
                    <button type="button" class="small-btn" data-todo-action="complete" data-todo-id="${escapeHtml(t.id)}">✓ 完成</button>
                    <button type="button" class="small-btn" data-todo-action="snooze" data-todo-id="${escapeHtml(t.id)}">💤 延后 1 小时</button>
                    <button type="button" class="small-btn" data-todo-action="cancel" data-todo-id="${escapeHtml(t.id)}">✕ 取消</button>
                  </div>`
                : ''
            }
          </div>`,
        )
        .join('');
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : String(err), 'err');
    }
  }

  private async loadSubscriptions(): Promise<void> {
    try {
      const res = await apiFetch<{
        ok: boolean;
        acgEvents: Array<{
          id: string;
          game: string;
          eventType: string;
          title: string;
          codes: string[];
          deadlineAt?: string;
          deeplinkUrl?: string;
        }>;
        burnRate: {
          baseCurrency: string;
          monthlyTotal: number;
          yearlyTotal: number;
          activeCount: number;
        };
        billingSubscriptions: Array<{
          id: string;
          serviceName: string;
          amount: number;
          currency: string;
          cycle: string;
          nextBillingAt: string;
          status: string;
        }>;
      }>('/api/subscriptions/summary');

      const acgBox = document.getElementById('acg-events-box');
      if (acgBox) {
        acgBox.innerHTML =
          res.acgEvents.length === 0
            ? `<div class="card-sub">暂无已捕获的 ACG 前瞻兑换码或抢票动态。</div>`
            : res.acgEvents
                .map((e) => {
                  const safeDeepLink = sanitizeSafeExternalHref(e.deeplinkUrl);
                  return `
                  <div class="list-item-card">
                    <div class="item-top-row">
                      <strong>[${escapeHtml(e.game)}] ${escapeHtml(e.title)}</strong>
                      <span class="badge ok">${escapeHtml(e.eventType)}</span>
                    </div>
                    ${
                      e.codes.length > 0
                        ? `<div class="mt-sm">兑换码：${e.codes.map((c) => `<code class="secret-preview-chip">${escapeHtml(c)}</code>`).join(' ')}</div>`
                        : ''
                    }
                    ${
                      safeDeepLink
                        ? `<div class="mt-sm"><a href="${escapeHtml(safeDeepLink)}" rel="noopener noreferrer" target="_blank" style="color:var(--accent);font-size:0.8rem;">🔗 唤起官方客户端动态详情</a></div>`
                        : ''
                    }
                  </div>`;
                })
                .join('');
      }

      const burnBox = document.getElementById('billing-burn-summary');
      if (burnBox) {
        burnBox.innerHTML = `
          <div><span class="card-sub">折算月均固定支出</span><strong style="font-size:1.15rem;">${res.burnRate.monthlyTotal.toFixed(2)} ${escapeHtml(res.burnRate.baseCurrency)} / 月</strong></div>
          <div><span class="card-sub">折算年化总支出</span><strong style="font-size:1.15rem;">${res.burnRate.yearlyTotal.toFixed(2)} ${escapeHtml(res.burnRate.baseCurrency)} / 年</strong></div>
          <div><span class="card-sub">活跃订阅项</span><strong>${res.burnRate.activeCount} 项</strong></div>`;
      }

      const billBox = document.getElementById('billing-list-box');
      if (billBox) {
        billBox.innerHTML =
          res.billingSubscriptions.length === 0
            ? `<div class="card-sub">暂无周期账单记录。</div>`
            : res.billingSubscriptions
                .map(
                  (s) => `
                  <div class="list-item-card">
                    <div class="item-top-row">
                      <strong>${escapeHtml(s.serviceName)}</strong>
                      <span class="badge ${s.status === 'active' ? 'ok' : 'neutral'}">${s.amount} ${escapeHtml(s.currency)} / ${escapeHtml(s.cycle)}</span>
                    </div>
                    <div class="card-sub">下次扣款日：${escapeHtml(s.nextBillingAt)} (${escapeHtml(s.status)})</div>
                  </div>`,
                )
                .join('');
      }
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : String(err), 'err');
    }
  }

  private async loadSoulVault(): Promise<void> {
    try {
      const res = await apiFetch<{
        ok: boolean;
        displayName: string;
        snapshot: {
          soulMarkdown: string;
          userMarkdown: string;
          relationshipMarkdown: string;
        };
      }>('/api/soul');

      const soulEl = document.getElementById('soul-md-editor') as HTMLTextAreaElement | null;
      const userEl = document.getElementById('user-md-editor') as HTMLTextAreaElement | null;
      const relEl = document.getElementById('relationship-md-editor') as HTMLTextAreaElement | null;

      if (soulEl) soulEl.value = res.snapshot.soulMarkdown;
      if (userEl) userEl.value = res.snapshot.userMarkdown;
      if (relEl) relEl.value = res.snapshot.relationshipMarkdown;
    } catch (err) {
      this.showToast(err instanceof Error ? err.message : String(err), 'err');
    }
  }
}

window.addEventListener('DOMContentLoaded', () => {
  const app = new KiminoConsoleApp();
  void app.init();
});
