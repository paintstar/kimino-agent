import type Database from 'better-sqlite3';
import type {
  BillingCycle,
  BillingSubscriptionRecord,
  KiminoConfig,
  ProactiveNotificationCandidate,
} from '@kimino/core';

export const KIMINO_BILLING_SERVICE = 'kimino.billing' as const;
export const KIMINO_STORAGE_SERVICE_TOKEN = 'kimino.storage' as const;

export interface SqliteStorageLike {
  readonly db: Database.Database;
  readonly isOpen?: boolean;
  transaction?<T>(fn: () => T): T;
}

export type BillingSubscriptionStatus = BillingSubscriptionRecord['status'];

export interface CreateBillingSubscriptionInput {
  serviceName: string;
  amount: number;
  currency?: string;
  cycle?: BillingCycle;
  nextBillingAt: string;
  alertDaysBefore?: number;
  status?: BillingSubscriptionStatus;
  lastInvoiceMailId?: string;
}

export interface UpdateBillingSubscriptionInput {
  serviceName?: string;
  amount?: number;
  currency?: string;
  cycle?: BillingCycle;
  nextBillingAt?: string;
  alertDaysBefore?: number;
  status?: BillingSubscriptionStatus;
  lastInvoiceMailId?: string | null;
}

export interface CurrencyBurnBreakdown {
  currency: string;
  activeCount: number;
  monthlyOriginal: number;
  yearlyOriginal: number;
  monthlyInBase: number;
  yearlyInBase: number;
}

export interface SubscriptionBurnItem {
  id: string;
  serviceName: string;
  cycle: BillingCycle;
  originalAmount: number;
  currency: string;
  monthlyInBase: number;
  yearlyInBase: number;
  nextBillingAt: string;
}

export interface BurnRateReport {
  baseCurrency: string;
  monthlyTotal: number;
  yearlyTotal: number;
  activeCount: number;
  pausedCount: number;
  cancelledCount: number;
  byCurrency: CurrencyBurnBreakdown[];
  items: SubscriptionBurnItem[];
}

export interface AnalyzeBurnRateOptions {
  baseCurrency?: string;
  exchangeRatesToCny?: Record<string, number>;
}

export interface InvoiceMailInput {
  mailId?: string;
  fromAddr?: string;
  subject: string;
  body: string;
  receivedAt?: string;
}

export interface ExtractedInvoiceSubscription {
  serviceName: string;
  amount: number;
  currency: string;
  cycle: BillingCycle;
  nextBillingAt: string;
}

export interface BillingDailyCheckResult {
  ingestedInvoices: BillingSubscriptionRecord[];
  rolledOverSubscriptions: BillingSubscriptionRecord[];
  alertsEmitted: ProactiveNotificationCandidate[];
  burnRate: BurnRateReport;
  markdownView: string;
}

export interface BillingPluginOptions {
  /** Optional explicit `KiminoConfig` override (defaults to `ctx.get('kimino.config').get()`). */
  config?: KiminoConfig;
  /** Optional explicit SQLite store override (defaults to `ctx.get('kimino.storage')` or standalone SQLite fallback). */
  storage?: SqliteStorageLike;
  /** Optional SQLite path for standalone fallback when `kimino.storage` is not mounted. */
  dbPath?: string;
  /** Custom FX rates mapping `1 unit of CURRENCY -> CNY` (merged over built-in defaults). */
  exchangeRatesToCny?: Record<string, number>;
  /** Start background `croner` daily check schedule (default: `true`). */
  enableSchedules?: boolean;
  /** Optional cron expression override for daily billing check. */
  checkCron?: string;
  /** Render `views/SUBSCRIPTIONS.md` immediately on plugin startup (default: `true`). */
  renderViewOnStart?: boolean;
  /** Deterministic clock supplier for unit tests. */
  now?: () => Date;
}

export interface BillingSubscriptionServiceContract {
  createSubscription(input: CreateBillingSubscriptionInput): Promise<BillingSubscriptionRecord>;
  upsertSubscription(input: CreateBillingSubscriptionInput): Promise<BillingSubscriptionRecord>;
  updateSubscription(
    id: string,
    patch: UpdateBillingSubscriptionInput,
  ): Promise<BillingSubscriptionRecord>;
  pauseSubscription(id: string): Promise<BillingSubscriptionRecord>;
  resumeSubscription(id: string): Promise<BillingSubscriptionRecord>;
  cancelSubscription(id: string): Promise<BillingSubscriptionRecord>;
  getSubscription(id: string): BillingSubscriptionRecord | null;
  listSubscriptions(filter?: {
    statuses?: BillingSubscriptionStatus[];
  }): BillingSubscriptionRecord[];
  analyzeBurnRate(options?: AnalyzeBurnRateOptions): BurnRateReport;
  extractSubscriptionFromInvoice(
    invoice: InvoiceMailInput,
    now?: Date,
  ): Promise<ExtractedInvoiceSubscription | null>;
  ingestInvoiceMails(now?: Date): Promise<BillingSubscriptionRecord[]>;
  runDailyCheck(now?: Date): Promise<BillingDailyCheckResult>;
  exportMarkdownView(): Promise<string>;
  getActiveJobCount(): number;
  stop(): void;
}
