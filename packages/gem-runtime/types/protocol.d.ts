/**
 * Shared cross-process protocol types for Hachimi backend and frontend (pure type declarations, zero runtime code).
 *
 * Aligns with:
 * - tools/remote/host-state.mjs (ThreadRecord, ThreadMeta, TurnRecord)
 * - tools/remote/claude-events.mjs & tool-items.mjs (TurnItem variants)
 * - tools/remote/hachimi/authors.mjs & quota.mjs (AuthorRecord, QuotaWindow, QuotaReading, AuthorView)
 */


// ---------------------------------------------------------------------------
// JSON-RPC 2.0 Transport Contracts
// ---------------------------------------------------------------------------

export type JsonRpcId = string | number;

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcRequest<TParams = Record<string, unknown>> {
  jsonrpc?: '2.0';
  id: JsonRpcId;
  method: string;
  params?: TParams;
}

export interface JsonRpcResponse<TResult = unknown> {
  jsonrpc?: '2.0';
  id: JsonRpcId | null;
  result?: TResult;
  error?: JsonRpcError;
}

export interface JsonRpcNotification<TParams = Record<string, unknown>> {
  jsonrpc?: '2.0';
  method: string;
  params?: TParams;
}

// ---------------------------------------------------------------------------
// Thread, Turn, and TurnItem Contracts
// ---------------------------------------------------------------------------

export type TurnStatus = 'inProgress' | 'completed' | 'failed' | 'interrupted';

export type ItemStatus = 'inProgress' | 'completed' | 'failed' | 'interrupted';

export interface TurnErrorInfo {
  message: string;
  codexErrorInfo?: unknown;
  additionalDetails?: unknown;
}

export interface UserMessageTextPart {
  type: 'text';
  text: string;
  text_elements: unknown[];
}

export interface UserMessageImagePart {
  type: 'image' | 'localImage';
  url?: string;
  path?: string;
  mimeType?: string;
  data?: string;
}

export type UserMessagePart =
  | UserMessageTextPart
  | UserMessageImagePart
  | { type: string; [key: string]: unknown };

export interface UserMessageItem {
  id: string;
  type: 'userMessage';
  content: UserMessagePart[];
  status?: ItemStatus;
  uuid?: string;
  [key: string]: unknown;
}

export interface AgentMessageItem {
  id: string;
  type: 'agentMessage';
  text: string;
  phase?: 'commentary' | 'final' | string;
  memoryCitation?: unknown | null;
  status?: ItemStatus;
  [key: string]: unknown;
}

export interface CommandActionRead {
  type: 'read';
  command: string;
  name: string;
  path: string | null;
}

export interface CommandActionSearch {
  type: 'search';
  command: string;
  query: string;
  path: string | null;
}

export interface CommandActionListFiles {
  type: 'listFiles';
  command: string;
  path: string | null;
}

export type CommandAction =
  | CommandActionRead
  | CommandActionSearch
  | CommandActionListFiles;

export interface CommandExecutionItem {
  id: string;
  type: 'commandExecution';
  command: string;
  cwd: string;
  processId: string | number | null;
  source: 'agent' | 'user' | string;
  status: ItemStatus;
  commandActions: CommandAction[];
  commandDescription?: string;
  aggregatedOutput: string | null;
  exitCode: number | null;
  durationMs: number | null;
  [key: string]: unknown;
}

export interface FileChangeKind {
  type: 'add' | 'update' | 'delete';
  move_path?: string | null;
}

export interface FileChangeDiff {
  path: string;
  kind: FileChangeKind;
  diff: string;
}

export interface FileChangeItem {
  id: string;
  type: 'fileChange';
  changes: FileChangeDiff[];
  status: ItemStatus;
  tool?: string;
  arguments?: Record<string, unknown>;
  error?: { message: string };
  [key: string]: unknown;
}

export interface McpToolCallItem {
  id: string;
  type: 'mcpToolCall';
  server: string;
  tool: string;
  arguments: Record<string, unknown>;
  status: ItemStatus;
  result?: unknown;
  error?: { message: string } | null;
  durationMs?: number | null;
  [key: string]: unknown;
}

export interface ReasoningItem {
  id: string;
  type: 'reasoning';
  summary: string[];
  content: string[];
  status?: ItemStatus;
  [key: string]: unknown;
}

export type TurnItem =
  | UserMessageItem
  | AgentMessageItem
  | CommandExecutionItem
  | FileChangeItem
  | McpToolCallItem
  | ReasoningItem;

export interface TurnRecord {
  id: string;
  status: TurnStatus;
  items: TurnItem[];
  error?: TurnErrorInfo | null;
  startedAt?: number;
  completedAt?: number;
  [key: string]: unknown;
}

export interface ThreadStatus {
  type: 'idle' | 'active' | 'running' | 'error' | string;
  [key: string]: unknown;
}

export interface ThreadMeta {
  id: string;
  cwd: string;
  model: string;
  modelSource?: string;
  title?: string;
  name?: string;
  path?: string | null;
  status?: ThreadStatus;
  turns: TurnRecord[];
  turnRunning?: boolean;
  createdAt?: number;
  updatedAt?: number;
  ephemeral?: boolean;
  sideEngine?: string;
  contextWindow?: number;
  autoCompactWindow?: number | 'auto';
  runAutoCompactWindow?: number;
  interruptedByQuitAt?: number;
  hachimiWaitingAt?: number;
  historyTurnsNotShown?: number;
  [key: string]: unknown;
}

export interface ThreadRecord extends ThreadMeta {
  turns: TurnRecord[];
  hachimi?: Record<string, unknown>;
  compactResolved?: {
    rawMaxTokens: number;
    window: string;
    model: string;
  };
}

// ---------------------------------------------------------------------------
// Hachimi Author Queue & Quota Contracts
// ---------------------------------------------------------------------------

export type AuthorProvider =
  | 'anthropic'
  | 'antigravity'
  | 'gemini-web'
  | 'dsh'
  | 'qwen'
  | 'gem';

export type AuthorPlan = 'auto' | 'pro' | 'max' | 'ultra';

export interface AuthorEgressChoice {
  id: string | null;
  source: 'self' | 'proxy' | 'browser' | string;
  [key: string]: unknown;
}

export interface AuthorTriggerWindow {
  enabled: boolean;
  pct: number;
}

export interface AuthorHandoverTrigger {
  h5: AuthorTriggerWindow;
  wk: AuthorTriggerWindow;
  op: 'or' | 'and';
}

export interface AuthorRules {
  trigger: AuthorHandoverTrigger;
  minGapMin: number;
  failoverOn429: boolean;
  maxHoldMin: number;
  maxHoldSetAt?: number;
}

export interface AuthorRecord {
  name: string;
  enabled: boolean;
  provider?: AuthorProvider;
  plan?: AuthorPlan;
  legacy?: boolean;
  pinBottom?: boolean;
  egress: AuthorEgressChoice;
  fingerprint: string;
  browserProfile?: string | null;
  rules?: Partial<AuthorRules>;
  createdAt: number;
  deletedAt?: number;
  [key: string]: unknown;
}

export interface QuotaWindow {
  used: number | null;
  resetsAt: number | null;
  open: boolean;
  known: boolean;
  raw?: number;
}

export interface QuotaReading {
  h5: QuotaWindow;
  wk: QuotaWindow;
  fable?: QuotaWindow;
  updatedAt: number | null;
  rejectedUntil?: number | null;
  fableOutUntil?: number | null;
  [key: string]: unknown;
}

export interface AuthorView extends Omit<AuthorRecord, 'rules'> {
  id: string;
  rules: AuthorRules;
  customRules: boolean;
  browserProfileName?: string | null;
  quota?: QuotaReading;
}
