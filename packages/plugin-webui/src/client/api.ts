export interface ApiSlotConfig {
  provider: string;
  model: string;
  apiKeyEnv: string;
  baseUrl: string;
  temperature: number;
  maxTokens: number;
}

export interface ApiPluginHealth {
  pluginId: string;
  state: 'healthy' | 'degraded' | 'reconnecting' | 'stopped';
  message?: string;
  lastError?: string;
  consecutiveFailures: number;
  backoffMs: number;
  updatedAt: string;
}

export interface ApiChannelSummary {
  id: string;
  configKey: 'feishu' | 'telegram' | 'weixinOfficial' | 'qqOfficial';
  label: string;
  enabled: boolean;
  adapterRegistered: boolean;
  credentialsConfigured: boolean;
  allowedSenderIds: string[];
  loginStatus?: {
    state: string;
    accountId?: string;
    ownerUserId?: string;
    expiresAt?: string;
    errorMessage?: string;
  };
}

export interface ApiApprovalOption {
  code: string;
  key: string;
  label: string;
  decision: 'approve' | 'reject';
}

export interface ApiApprovalTicket {
  token: string;
  actionType: string;
  summary: string;
  payload: Record<string, unknown>;
  options: ApiApprovalOption[];
  status: string;
  createdAt: string;
  expiresAt: string;
}

export interface ApiWorkerTask {
  id: string;
  projectId: string | null;
  driver: 'agy' | 'codex' | 'cc';
  state: string;
  policy: string;
  title: string;
  instruction: string;
  worktreePath: string;
  branchName: string | null;
  planSummary: string | null;
  diffSummary: {
    baseBranch: string;
    worktreeBranch: string;
    filesChanged: number;
    totalAdditions: number;
    totalDeletions: number;
    checksPassed: boolean;
    files: Array<{ path: string; status: string; additions: number; deletions: number }>;
    checkOutputs: Array<{ command: string; exitCode: number; summary: string }>;
  } | null;
  pendingApprovalToken: string | null;
  pendingQuestion: string | null;
  errorMessage: string | null;
  updatedAt: string;
}

export interface ApiOverviewResponse {
  ok: boolean;
  displayName: string;
  timezone: string;
  locale: string;
  soul: {
    displayName: string;
    name: string;
    writeLock: boolean;
    pixelState: string;
    pixelBadge: { symbol: string; labelZh: string };
    chattiness: 0 | 1 | 2 | 3;
    quietHoursActive: boolean;
    quietHours: { enabled: boolean; start: string; end: string };
    unansweredCasualCount: number;
  };
  llmKeyStatus: {
    anyLlmKeyConfigured: boolean;
    chatSlotKeyConfigured: boolean;
    chatApiKeyEnv: string;
    missingSlotKeys: Array<{
      slot: 'chat' | 'fast' | 'dream';
      provider: string;
      model: string;
      apiKeyEnv: string;
    }>;
  };
  llmSlots: {
    chat: ApiSlotConfig;
    fast: ApiSlotConfig;
    dream: ApiSlotConfig;
  };
  health: ApiPluginHealth[];
  channels: ApiChannelSummary[];
  activeWorkers: ApiWorkerTask[];
  recentWorkers: ApiWorkerTask[];
  pendingApprovals: ApiApprovalTicket[];
  stats: {
    todos: { total: number; open: number; done: number };
    acg: { totalEvents: number; codesCount: number };
    billing: {
      activeCount: number;
      monthlyTotal: number;
      yearlyTotal: number;
      baseCurrency: string;
    };
    feeds: { totalEntries: number; highValueCount: number };
  };
  diagnostics?: Record<string, unknown>;
}

export interface ApiSecretItem {
  key: string;
  label: string;
  description: string;
  group: 'llm' | 'channels' | 'pim' | 'custom';
  isSecret: boolean;
  configured: boolean;
  source: 'env_file' | 'process_env' | 'unset';
  maskedValue: string;
}

export interface ApiSecretGroup {
  id: 'llm' | 'channels' | 'pim' | 'custom';
  title: string;
  description: string;
  items: ApiSecretItem[];
}

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export async function apiFetch<T = Record<string, unknown>>(
  path: string,
  init: {
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    body?: unknown;
  } = {},
): Promise<T> {
  const method = init.method ?? 'GET';
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (WRITE_METHODS.has(method)) {
    headers['X-Kimino-Csrf'] = '1';
  }
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(path, {
    method,
    headers,
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
  });

  const text = await response.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      data = { error: text };
    }
  }

  if (!response.ok) {
    const errMsg =
      typeof data.error === 'string' && data.error
        ? data.error
        : `HTTP ${response.status} 请求失败`;
    throw new Error(errMsg);
  }

  return data as T;
}

export function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Validates untrusted external / ACG DeepLink URLs before rendering into `<a href="...">`,
 * strictly blocking `javascript:`, `data:`, `vbscript:`, `file:`, and control characters.
 */
export function sanitizeSafeExternalHref(rawUrl: string | undefined | null): string | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\x00-\x20\x7f]/.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto === 'https:' || proto === 'http:' || proto === 'bilibili:') {
      return trimmed;
    }
    return null;
  } catch {
    return null;
  }
}
