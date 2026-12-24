// Headless Janus (Gemini Mac App) native protocol client for Hachimi.
// Zero browser, zero Gemini.app GUI, zero Computer Use, zero prompt engineering.
// Backend-facing wire protocol, capabilities, device metadata, and persistent HTTP/2 session
// match official Gemini.app (JanusMacOS/1.159.5.1849) strictly through each account's locked exit bridge (fail-closed).
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { resolveGeneratedImagesDir, resolveHachimiStreamLogPath } from '../config.ts';
import { getAccessToken, readGemAuth, writeGemAuth, type GemAuthRecord } from './gem-auth.ts';
import {
  decodeFields,
  decodeProtoStruct,
  encodeMessage,
  encodeProtoStruct,
  fieldBytes,
  fieldMessage,
  fieldString,
  fieldVarint,
  getBytes,
  getField,
  getFields,
  getString,
  getVarint,
  WT_I32,
  WT_LEN,
} from './gem-proto.ts';
import type { BundledMcpServerSpec, FunctionDeclarationSpec, LocalMcpRegistry } from './gem-mcp.ts';
import type { SkillDeclarationSpec } from './gem-skills.ts';
import {
  connectH2ViaProxy,
  httpsRequestViaProxy,
  JANUS_APP_VERSION,
  JANUS_HTTP_USER_AGENT,
  openBidiGrpc,
  openLockedEgress,
  ROBIN_HOST,
  unaryGrpc,
  type BidiGrpcStream,
  type GemLogFn,
  type LockedEgressHandle,
  type ManagedHttp2Session,
  type UnaryGrpcResult,
} from './gem-rpc.ts';
import {
  GEM_DEFAULT_EFFORT,
  GEM_DEFAULT_MODEL,
  GEM_DEFAULT_MODELS,
  GEM_EFFORTS as STATE_EFFORTS,
  resolveGemEffortChoice,
  resolveGemModelChoice,
  type GemEffortInfo,
  type GemModelInfo,
} from './gem-state.ts';
import {
  LocalToolRuntime,
  type BeforeToolExecuteHook,
  type LocalToolEvent,
  type ToolAttachmentPayload,
} from './gem-tools.ts';

function gemStreamLog(account: string | null | undefined, cid: string | null | undefined, msg: string): void {
  try {
    const logPath = resolveHachimiStreamLogPath();
    mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
    appendFileSync(logPath, `${new Date().toISOString()} [${account || '-'}] [${cid || '-'}] ${msg}\n`);
  } catch {}
}

export type GemExecutionMode = 'task' | 'cloud-task' | 'deep-research' | 'google-search' | 'canvas' | 'chat';

export interface DetectedModeResult {
  mode: string;
  changed: boolean;
  label: string;
}

export interface BootstrapFileSpec {
  filename: string;
  content: string;
  mtimeMs?: number;
}

export interface QueryAttachmentInput {
  bytes: Buffer;
  mimeType?: string;
  fileName?: string;
  fileType?: number;
  path?: string;
}

export interface UploadToScottyOptions {
  egress: LockedEgressHandle;
  accessToken: string;
  refreshAccessToken?: (() => Promise<string>) | null;
  bytes: Buffer | Uint8Array;
  mimeType?: string;
  fileName?: string;
  signal?: AbortSignal | null;
}

export interface EnsureJanusTosOptions {
  root: string;
  account: string;
  accessToken: string;
  timeZone: string;
  languageCode: string;
  clientInstanceId?: string;
}

export interface UsagePoolRecord {
  poolType: number;
  label: string;
  utilization: number;
  resetsAt: number;
  remaining: number;
  total: number;
}

export interface UsageWindowSummary {
  utilization: number;
  resetsAt?: number;
}

export interface ParsedUsageResponse {
  tier: number;
  tierName: string;
  pools: UsagePoolRecord[];
  reading: {
    status: 'allowed' | 'rejected';
    resetsAt?: number;
    windows: {
      five_hour?: UsageWindowSummary;
      seven_day?: UsageWindowSummary;
    };
  };
}

export interface FetchGemQuotaOptions {
  root: string;
  account: string;
  egressId?: string | null;
  profileId?: string | null;
  log?: GemLogFn | null;
}

export interface FetchGemQuotaResult extends ParsedUsageResponse {
  ok: true;
  account: string;
  egressId: string | null | undefined;
  exitIp: string;
}

export type GemConversationStatus = 'in_progress' | 'complete' | 'recent' | 'idle';

export type GemActiveCheckMethod =
  | 'list_conversation_turns_completeness'
  | 'list_conversation_turns_completeness_partial'
  | 'recent_updated_window';

export interface DecodedConversationListItem {
  cid: string;
  title: string;
  updatedAtMs: number;
  responseId: string;
  isAgentChat: boolean;
  statusCode: number;
  flags12: number;
}

export interface DecodedConversationListPage {
  items: DecodedConversationListItem[];
  nextPageToken: string;
}

export interface DecodedConversationTurnSummary {
  cid: string;
  requestId: string;
  responseId: string;
  completeness: number;
  deviceId: string;
  deviceHost: string;
}

export interface GemConversationSummary {
  cid: string;
  title: string;
  updatedAtMs: number;
  status: GemConversationStatus;
  responseId: string;
  requestId?: string;
  completeness?: number;
  isAgentChat?: boolean;
  deviceHost?: string;
}

export type GemUnaryRpcFn = (req: { path: string; payload: Buffer; timeoutMs?: number }) => Promise<UnaryGrpcResult>;

export interface ListGemConversationsOptions {
  root: string;
  account: string;
  egressId?: string | null;
  profileId?: string | null;
  pageSize?: number;
  maxPages?: number;
  limit?: number;
  recentWindowMs?: number;
  includeActiveCheck?: boolean;
  activeCheckLimit?: number;
  activeCheckConcurrency?: number;
  activeCheckWindowMs?: number;
  includeChatConversations?: boolean;
  nowMs?: number;
  log?: GemLogFn | null;
  unaryRpc?: GemUnaryRpcFn | null;
}

export interface ListGemConversationsResult {
  ok: true;
  account: string;
  egressId: string | null | undefined;
  exitIp: string;
  totalCount: number;
  agentCount: number;
  chatCount: number;
  truncated: boolean;
  activeCount: number;
  activeCheckMethod: GemActiveCheckMethod;
  activeCheckedCount: number;
  activeCandidateCount: number;
  recentActiveCount: number;
  recentWindowMs: number;
  sessions: GemConversationSummary[];
}

export interface GemDeviceSummary {
  host: string;
  deviceId: string;
  updatedAtMs: number;
  toolDeclCount: number;
  connectedFolderCount?: number;
  enableRemoteCommand?: boolean;
  osType?: number;
}

export interface ListGemDevicesOptions {
  root: string;
  account: string;
  egressId?: string | null;
  profileId?: string | null;
  log?: GemLogFn | null;
  unaryRpc?: GemUnaryRpcFn | null;
}

export interface ListGemDevicesResult {
  ok: true;
  account: string;
  egressId: string | null | undefined;
  exitIp: string;
  deviceCount: number;
  devices: GemDeviceSummary[];
}

export interface GemTransportReadyResult {
  auth: GemAuthRecord;
  egress: LockedEgressHandle;
  h2: ManagedHttp2Session;
  accessToken: string;
  effEgress: string | null | undefined;
}

export interface EnsureDeviceRegisteredOptions {
  h2: ManagedHttp2Session;
  egress: LockedEgressHandle;
  auth: GemAuthRecord;
  accessToken: string;
  effEgress: string | null | undefined;
  reqMeta: Buffer;
  desktopInfo: Buffer;
  regKey: string;
  signal?: AbortSignal | null;
}

export interface GemTransport {
  ensureReady(opts?: { forceReconnect?: boolean; forceRefreshToken?: boolean; signal?: AbortSignal | null }): Promise<GemTransportReadyResult>;
  ensureDeviceRegistered(opts: EnsureDeviceRegisteredOptions): Promise<string>;
  abortedCallIds: Set<string>;
  markAbortedCallId(id: string): void;
  lastTurnAborted: boolean;
  pendingAbort: Promise<void> | null;
  dropH2(): void;
  close(): void;
}

export interface CreateGemTransportOptions {
  root: string;
  account: string;
  egressId?: string | null;
  profileId?: string | null;
  log?: GemLogFn | null;
}

export interface ToolConsentItem {
  toolId: string;
  toolName: string;
  title: string;
}

export interface GeneratedImageItem {
  imageUrl: string;
  downloadUrl: string;
  downloadRequestPayload?: Buffer;
  placeholderUrl: string;
  alt: string;
  mimeType: string;
  referenceId: string;
  isPending: boolean;
  hasError: boolean;
}

export interface DownloadedGeneratedImage {
  localPath: string;
  placeholderUrl: string;
  alt: string;
  mimeType: string;
  bytes: number;
  error?: string;
}

export interface ImmersiveArtifactItem {
  artifactId: string;
  title: string;
  artifactType: number;
  codeLanguage: string;
  isComplete: boolean;
  shareableText: string;
  fileContent: string;
}

export interface ModelResponseParsed {
  responseId: string;
  text: string;
  thoughts: string;
  thoughtHeader: string;
  completeness: number;
  toolConsents: ToolConsentItem[];
  generatedImages: GeneratedImageItem[];
  immersiveArtifacts: ImmersiveArtifactItem[];
}

export interface StatusUpdateParsed {
  text: string;
  stepTitle: string;
  toolLabel: string;
  toolProvider: string;
  toolAction: string;
  callId: string;
  stepId: string;
  stepStatus: number;
  goalStepText: string;
  goalStepStatus: number;
  narration: string;
  title: string;
  subtitle: string;
  tpProvider: string;
  tpText: string;
  tpState: number;
}

export interface GemStatusEvent {
  type: 'status';
  text: string;
  toolLabel: string;
  narration?: string;
  goalStepText?: string;
  goalStepStatus?: number;
  stepTitle?: string;
  stepStatus?: number;
  title?: string;
  subtitle?: string;
}

export type GemTurnEvent =
  | LocalToolEvent
  | { type: 'conversation_id'; conversationId: string; requestId: string; responseId: string }
  | { type: 'web_search_start'; callId: string; query: string }
  | { type: 'web_search_end'; callId: string; query: string; summary: string }
  | GemStatusEvent
  | { type: 'tool_consent'; consents: ToolConsentItem[]; text: string }
  | { type: 'thinking'; delta: string; full: string; header: string }
  | { type: 'text_delta'; delta: string; full: string }
  | { type: 'text_replace'; full: string }
  | { type: 'warning'; message: string }
  | ({ type: 'done' } & GemTurnResult);

export interface GemTurnOptions {
  root: string;
  account: string;
  egressId?: string | null;
  profileId?: string | null;
  transport?: GemTransport | null;
  prompt: string;
  attachments?: QueryAttachmentInput[];
  cwd?: string;
  connectedFolders?: string[] | null;
  bootstrapFiles?: BootstrapFileSpec[];
  bundledMcpServers?: BundledMcpServerSpec[];
  skillDeclarations?: SkillDeclarationSpec[];
  toolDeclarations?: FunctionDeclarationSpec[];
  mcpRegistry?: LocalMcpRegistry | null;
  mode?: string;
  model?: string;
  effort?: string;
  conversationId?: string;
  parentRequestId?: string;
  parentResponseId?: string;
  temporary?: boolean;
  onEvent?: ((ev: GemTurnEvent) => void) | null;
  signal?: AbortSignal | null;
  log?: GemLogFn | null;
  priorCommandLabels?: Map<string, string> | Set<string> | null;
  toolEnv?: Record<string, string> | null;
  beforeToolExecute?: BeforeToolExecuteHook | null;
  timeoutMs?: number;
  proactiveRolloverMs?: number;
  reconnectPollIntervalMs?: number;
}

export interface GemTurnResult {
  text: string;
  thoughts: string;
  conversationId: string;
  requestId: string;
  responseId: string;
  model: string;
  exitIp: string;
  toolConsents: ToolConsentItem[];
  actionCardUrl?: string;
  generatedImages?: DownloadedGeneratedImage[];
  immersiveArtifacts?: ImmersiveArtifactItem[];
}

interface GemGrpcError extends Error {
  grpcStatus?: number | null;
  httpStatus?: number;
  retryableReg?: boolean;
  sawAnyMessage?: boolean;
}

interface StreamStepResult {
  outcome: 'done' | 'rollover';
  reason?: string;
  delayMs?: number;
  forceReconnect?: boolean;
  forceRefreshToken?: boolean;
  msgs?: number;
  rs?: number;
  grpc?: number | null;
}

interface HandledCallEntry {
  status: 'inflight' | 'done';
  name?: string;
  responseMsg: Buffer | null;
}

export const GEM_APP_VERSION = JANUS_APP_VERSION;
export const CLIENT_TYPE_MACOS = 21;
export const TARGET_SURFACE_GEMINI_MACOS = 9;
export const OS_TYPE_MACOS = 1;
export const NETWORK_ACCESS_POLICY_ALWAYS = 3; // 0=UNSPECIFIED, 1=NEVER, 2=ASK, 3=ALWAYS
export const FEATURE_MODE_DEEP_RESEARCH = 1;
export const FEATURE_MODE_IMMERSIVE_COMPOSER = 2;
export const FEATURE_MODE_GOOGLE_SEARCH = 13;
export const FEATURE_MODE_REMY = 40;
export const FEATURE_MODE_JANUS_REMY = 41;

// Official `ROBINClientCapabilities_CapabilityType` enum IDs (RequestMetadata.6 -> field 2 `capabilitiesArray`),
// verified directly from Gemini.app 1.159.5.1849 (`ROBINClientCapabilities` GPBDescriptor + 1089-entry enum table).
// Note: 655 (McpToolUiFrame) & 963 (ClientLocalMcpDirectTools) are intentionally omitted to match DesktopDeviceInfo.7 omitting 505 & 558.
export const ROBIN_CLIENT_CAPABILITIES: number[] = [
  1, // ImageGeneration
  10, // ImageGenerationImageSharing
  45, // ImageGenerationInterleaved
  79, // ImageGenerationStreaming
  367, // RobinShowSearchResults
  374, // ImageGenerationAspectRatio
  392, // CanViewImmersiveArtifactsById
  456, // SupportsImmersiveArtifactsSwitcher
  489, // ImmersiveCanvasCreateBasicFeaturesSupport
  579, // ImageGenerationGempix2
  668, // ClientTools
  724, // RemyAgent
  776, // RemyStreamingProcessing
  777, // ClientMcpTools
  792, // FileImmersive
  803, // JanusNetworkAccessV2
  827, // SupportsImmersiveArtifactStreaming
  850, // JanusRequestConnectedFolders
  863, // ImmersiveArtifactBlockFileImmersive
  864, // ImmersiveArtifactBlockDocImmersive
  865, // ImmersiveArtifactBlockCodeImmersive
  866, // ImmersiveArtifactBlockSlidesImmersive
  872, // ImageGenerationCarousel
  873, // ClientMcpToolsReady
  887, // JanusBlueRemy
  905, // ClientSkillInstallUploadReady
  964, // JanusVmCoexistence
  980, // JanusNetworkAccessAllowForChat
  1006, // JanusVmFileTransfer
];

export const GEM_GENERATED_IMAGE_DIR = resolveGeneratedImagesDir();
const MAX_GENERATED_IMAGE_BYTES = 24 * 1024 * 1024; // Hachimi inline image hard limit (24 MB)
const MCP_LOCAL_CAP_IDS = new Set([451, 506, 611]);
const MCP_ROBIN_CAP_IDS = new Set([777, 873]);

// Native Janus Task, Search/Grounding & Local Mac Tool capabilities verified from Gemini.app (1.159.4.1815)
// SwiftProtobuf ClientCapability NameMap (Computer Use / Virtual Display capabilities intentionally excluded)
export const JANUS_LOCAL_CAPABILITIES: number[] = [
  226, // CAPABILITY_PERSONAL_SAVED_INFO
  250, // CAPABILITY_ROBIN_SHOW_SEARCH_RESULTS
  379, // CAPABILITY_CLIENT_TOOLS
  441, // CAPABILITY_REMY_AGENT
  451, // CAPABILITY_CLIENT_MCP_TOOLS
  453, // CAPABILITY_REMY_STREAMING_PROCESSING
  457, // CAPABILITY_JANUS_YOLO_MODE
  467, // CAPABILITY_JANUS_NETWORK_ACCESS_V2
  471, // CAPABILITY_CLIENT_PYTHON_TOOL
  485, // CAPABILITY_SUPPORT_INLINE_CODE_GEN_WIDGET
  491, // CAPABILITY_JANUS_REQUEST_CONNECTED_FOLDERS
  496, // CAPABILITY_FILE_IMMERSIVE_CANVAS
  497, // CAPABILITY_JANUS_FULL_FS_ACCESS
  // Note: 505 (CAPABILITY_MCP_TOOL_UI_FRAME) intentionally omitted because Hachimi renders Markdown, not ChatCellMCPWebView action cards.
  506, // CAPABILITY_CLIENT_MCP_TOOLS_READY
  517, // CAPABILITY_JANUS_BLUE_REMY
  524, // CAPABILITY_CLIENT_SKILL_INSTALL_UPLOAD_READY
  534, // CAPABILITY_WEB_DESKTOP_EXPERIENCE
  // Note: 558 (CAPABILITY_CLIENT_LOCAL_MCP_DIRECT_TOOLS) is an internal BTM dogfood flag ("no list_mcp/execute_mcp");
  // keeping 451 + 506 without 558 matches official production Gemini.app so Janus exposes client:list_mcp + client:execute_mcp!
  559, // CAPABILITY_JANUS_VM_COEXISTENCE (Cloud Linux VM + Local Mac coexistence)
  560, // CAPABILITY_IMPLICIT_TASK_ROUTING
  567, // CAPABILITY_JANUS_NETWORK_ACCESS_ALLOW_FOR_CHAT
  578, // CAPABILITY_CLIENT_PYTHON_PREVIEW_PACKAGES
  579, // CAPABILITY_JANUS_VM_FILE_TRANSFER
  583, // CAPABILITY_JANUS_TCC_PERMISSION_ELICITATION
  588, // CAPABILITY_JANUS_BACKGROUND_TASKS
  608, // CAPABILITY_HTML_IN_CANVAS
  609, // CAPABILITY_CLIENT_PYTHON_MANAGED_RUNTIME
  611, // CAPABILITY_JANUS_START_MCP_SERVER
  618, // CAPABILITY_JANUS_NETWORK_ACCESS_ALWAYS_ALLOW
];

let cachedMacDeviceName: string | null = null;
/** Match Gemini.app `Host.current().localizedName` (real macOS ComputerName, never a custom wrapper prefix). */
export function getNativeMacDeviceName(): string {
  if (cachedMacDeviceName) return cachedMacDeviceName;
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000 }).trim();
      if (out) {
        cachedMacDeviceName = out;
        return cachedMacDeviceName;
      }
    } catch {}
  }
  cachedMacDeviceName = hostname().replace(/\.local$/, '') || 'MacBook Pro';
  return cachedMacDeviceName;
}

/** Ensure persistent per-account `clientInstanceId` & `deviceId` in auth.json (matching Gemini.app per-install UUIDs). */
function ensureAccountIdentity(root: string, account: string, auth: GemAuthRecord): GemAuthRecord {
  let changed = false;
  const next: GemAuthRecord = { ...auth };
  if (!next.deviceId) {
    next.deviceId = randomUUID();
    changed = true;
  }
  if (!next.clientInstanceId) {
    next.clientInstanceId = randomUUID();
    changed = true;
  }
  if (changed) {
    try { writeGemAuth(root, account, next); } catch {}
  }
  return next;
}

/**
 * Detect explicit natural-language environment/feature-mode directives from the user's message.
 * Default `'task'` (FEATURE_MODE_JANUS_REMY = 41) already includes native Google Search + cloud fetcher + local Mac tools,
 * so we never downgrade to weaker `'chat'` or `'google-search'` modes on normal prompts.
 * Returns { mode: 'task' | 'cloud-task' | 'deep-research', changed: boolean, label: string }
 * without mutating or injecting anything into the user's prompt.
 */
export function detectRequestedMode(promptText: unknown, currentMode = 'task'): DetectedModeResult {
  const s = String(promptText || '');
  const toCloud = /(切换|切到|改用|换到|转到|用)(到)?\s*(云端|你自己的|自己的|你的|远程)\s*(task|任务|沙盒|linux|容器|环境)|(云端\s*(task|沙盒|linux)\s*环境|switch\s+to\s+cloud(\s+task|\s+vm|\s+sandbox)?|use\s+cloud\s+(task|vm|sandbox))/i;
  const toLocal = /(切换|切回|切到|改用|换回|转回|用|在)\s*(本机|本地)\s*(mac|环境|任务|task|工具|跑|执行)?|(本机\s*mac\s*环境|本地\s*mac\s*环境|switch\s+to\s+local(\s+mac|\s+task)?|use\s+local\s+(mac|tools?))/i;
  const toDeepResearch = /(切换|切到|改用|开启|用)\s*(到)?\s*(deep\s*research|深度研究)\s*(模式)?|(switch\s+to\s+deep\s+research)/i;
  const toCanvas = /(切换|切到|改用|开启)\s*(到)?\s*(canvas|画布)\s*(模式)?|(switch\s+to\s+canvas(\s+mode)?)/i;

  let next = currentMode || 'task';
  if (toDeepResearch.test(s)) next = 'deep-research';
  else if (toCanvas.test(s)) next = 'canvas';
  else if (toCloud.test(s) && !toLocal.test(s)) next = 'cloud-task';
  else if (toLocal.test(s) && !toCloud.test(s)) next = 'task';
  else if (toCloud.test(s) && toLocal.test(s)) {
    const cPos = s.search(toCloud);
    const lPos = s.search(toLocal);
    next = cPos > lPos ? 'cloud-task' : 'task';
  }

  const labels: Record<string, string> = {
    task: '本机 Mac Task',
    'cloud-task': '云端 Linux Task',
    'deep-research': 'Deep Research 模式',
    canvas: 'Canvas 沉浸式模式',
  };
  return { mode: next, changed: next !== currentMode, label: labels[next] || '本机 Mac Task' };
}

export const GEM_MODELS: GemModelInfo[] = GEM_DEFAULT_MODELS;
export const GEM_EFFORTS: GemEffortInfo[] = STATE_EFFORTS;

export function resolveGemModel(wanted?: string | null): GemModelInfo {
  return resolveGemModelChoice(null, wanted || GEM_DEFAULT_MODEL);
}

export function resolveGemEffort(wanted?: string | null): GemEffortInfo {
  return resolveGemEffortChoice(wanted || GEM_DEFAULT_EFFORT);
}

function encodeTimestamp(ms = Date.now()): Buffer {
  const sec = Math.floor(ms / 1000);
  const nanos = Math.floor((ms % 1000) * 1e6);
  return encodeMessage([
    fieldVarint(1, sec),
    nanos ? fieldVarint(2, nanos) : null,
  ]);
}

function buildRequestMetadata({
  includeCaps = true,
  includeMcpCaps = false,
  languageCode = 'en-US',
  interfaceLocale = '',
  timeZone = 'America/Los_Angeles',
  bardModeId = '',
  clientInstanceId = '',
}: {
  includeCaps?: boolean;
  includeMcpCaps?: boolean;
  languageCode?: string;
  interfaceLocale?: string;
  timeZone?: string;
  bardModeId?: string;
  clientInstanceId?: string;
} = {}): Buffer {
  const effLocale = interfaceLocale || languageCode || 'en-US';
  const robinCaps = includeMcpCaps
    ? ROBIN_CLIENT_CAPABILITIES
    : ROBIN_CLIENT_CAPABILITIES.filter((c) => !MCP_ROBIN_CAP_IDS.has(c));
  return encodeMessage([
    fieldString(2, effLocale), // RequestMetadata.interface_locale
    fieldVarint(4, CLIENT_TYPE_MACOS),
    fieldVarint(5, 1), // UI_SOURCE_FULL_SCREEN
    includeCaps ? fieldMessage(6, robinCaps.map((c) => fieldVarint(2, c))) : null,
    fieldString(7, languageCode || 'en-US'),
    bardModeId ? fieldString(16, bardModeId) : null, // RequestMetadata.bard_mode_id
    fieldMessage(19, [fieldString(1, timeZone || 'America/Los_Angeles')]),
    clientInstanceId ? fieldString(23, clientInstanceId) : null, // RequestMetadata.client_instance_id
  ]);
}

/** Upload an image or document to Google Scotty (`https://push.clients6.google.com/upload/`) strictly through locked egress. */
export async function uploadToScotty({
  egress,
  accessToken,
  refreshAccessToken = null,
  bytes,
  mimeType = 'image/png',
  fileName = 'attachment.png',
  signal = null,
}: UploadToScottyOptions): Promise<string> {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  if (!buf.length) throw new Error('uploadToScotty: empty buffer');
  let curToken = accessToken;
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal?.aborted) throw new Error('aborted');
    if (attempt > 0 && lastErr) await new Promise((r) => setTimeout(r, 600));
    try {
      const startRes = await httpsRequestViaProxy(egress, {
        url: 'https://push.clients6.google.com/upload/',
        method: 'POST',
        signal,
        headers: {
          Authorization: `Bearer ${curToken}`,
          'User-Agent': JANUS_HTTP_USER_AGENT,
          'Push-ID': 'feeds/mcudyrk2a4khkz',
          'X-Goog-Upload-Protocol': 'resumable',
          'X-Goog-Upload-Command': 'start',
          'X-Goog-Upload-Header-Content-Length': String(buf.length),
          'X-Goog-Upload-Header-Content-Type': mimeType,
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        },
        body: `File name: ${fileName}`,
      });
      const uploadUrl = startRes.headers['x-goog-upload-url'];
      if (!uploadUrl) {
        if (startRes.status === 401 && attempt === 0 && typeof refreshAccessToken === 'function') {
          curToken = await refreshAccessToken();
          lastErr = null;
          continue;
        }
        const err = new Error(`Scotty start failed (HTTP ${startRes.status}): ${startRes.text.slice(0, 200)}`);
        if (startRes.status >= 500 && startRes.status < 600 && attempt === 0) { lastErr = err; continue; }
        throw err;
      }
      const finRes = await httpsRequestViaProxy(egress, {
        url: uploadUrl,
        method: 'POST',
        signal,
        headers: {
          Authorization: `Bearer ${curToken}`,
          'User-Agent': JANUS_HTTP_USER_AGENT,
          'Push-ID': 'feeds/mcudyrk2a4khkz',
          'X-Goog-Upload-Command': 'upload, finalize',
          'X-Goog-Upload-Offset': '0',
          'Content-Type': mimeType,
        },
        body: buf,
      });
      const blobId = finRes.text.trim();
      if (finRes.status < 200 || finRes.status >= 300 || !blobId) {
        if (finRes.status === 401 && attempt === 0 && typeof refreshAccessToken === 'function') {
          curToken = await refreshAccessToken();
          lastErr = null;
          continue;
        }
        const err = new Error(`Scotty finalize failed (HTTP ${finRes.status}): ${finRes.text.slice(0, 200)}`);
        if (finRes.status >= 500 && finRes.status < 600 && attempt === 0) { lastErr = err; continue; }
        throw err;
      }
      return blobId;
    } catch (err) {
      if (signal?.aborted || attempt > 0) throw err;
      lastErr = err;
      if (!/50[0-4]|ECONNRESET|ETIMEDOUT|socket hang up/i.test(String((err as Error | null)?.message || err))) throw err;
    }
  }
  throw lastErr || new Error('uploadToScotty failed');
}

/** Encode Assistant_Mobile_Robin_UserQueryAttachment from a Scotty blobId. */
function buildUserQueryAttachment({
  blobId,
  mimeType = 'image/png',
  fileName = 'image.png',
  fileType = 1,
}: {
  blobId: string;
  mimeType?: string;
  fileName?: string;
  fileType?: number;
}): Buffer {
  return encodeMessage([
    fieldMessage(1, [
      fieldString(1, blobId),
      fieldVarint(2, fileType || 1), // 1=IMAGE, 2=VIDEO, 4=AUDIO, 7=EXCEL, 10=WORD, 11=PDF, 12=POWERPOINT
      fieldString(3, mimeType),
      fieldVarint(4, 1), // FILE_SOURCE_USER_UPLOADED
    ]),
    fileName ? fieldString(2, fileName) : null,
  ]);
}

const BEYOND_SCHEMA_TYPES: Record<string, number> = {
  string: 1,
  number: 2,
  integer: 3,
  boolean: 4,
  array: 5,
  object: 6,
  null: 7,
};

/**
 * Encode JSON Schema into official `Learning_Genai_Beyond_Schema` matching Gemini.app makeFunctionDeclaration:
 *   1: type (TypeEnum), 2: format, 3: description, 4: nullable, 5: enum,
 *   6: items (Schema), 7: properties (map<string, Schema>), 8: required (repeated string)
 */
export function encodeBeyondSchema(raw: unknown): Buffer {
  const s = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : { type: 'object', properties: {} };
  const rawType = Array.isArray(s.type)
    ? String(s.type.find((t) => t !== 'null') || 'string')
    : String(s.type || (s.properties ? 'object' : s.items ? 'array' : 'string'));
  const typeEnum = BEYOND_SCHEMA_TYPES[rawType.toLowerCase()] || 6;
  const nullable = s.nullable === true || (Array.isArray(s.type) && s.type.includes('null'));
  const enumVals = Array.isArray(s.enum) ? s.enum.map((v) => String(v)) : [];
  const propsObj = s.properties && typeof s.properties === 'object' && !Array.isArray(s.properties)
    ? (s.properties as Record<string, unknown>)
    : null;
  const reqList = Array.isArray(s.required) ? s.required.map((v) => String(v)) : [];
  return encodeMessage([
    fieldVarint(1, typeEnum),
    typeof s.format === 'string' && s.format ? fieldString(2, s.format) : null,
    typeof s.description === 'string' && s.description ? fieldString(3, s.description) : null,
    nullable ? fieldVarint(4, 1) : null,
    ...enumVals.map((v) => fieldString(5, v)),
    s.items && typeof s.items === 'object' ? fieldMessage(6, encodeBeyondSchema(s.items)) : null,
    ...(propsObj
      ? Object.entries(propsObj).map(([k, v]) => fieldMessage(7, [fieldString(1, k), fieldMessage(2, encodeBeyondSchema(v))]))
      : []),
    ...reqList.map((r) => fieldString(8, r)),
  ]);
}

/**
 * Encode official `Beyond_FunctionDeclaration` for DesktopDeviceInfo.tool_declarations (field 2),
 * matching Gemini.app `Assistant_Proactive_DesktopDeviceInfo+macOS.swift` (`makeFunctionDeclaration`):
 *   1: name (<=128 chars), 2: description, 3: parameters (Learning_Genai_Beyond_Schema)
 */
export function encodeFunctionDeclaration(decl: FunctionDeclarationSpec): Buffer | null {
  const name = String(decl?.name || '').trim();
  if (!name || name.length > 128) return null;
  const desc = String(decl.description || '');
  const schema = decl.parametersJsonSchema && typeof decl.parametersJsonSchema === 'object'
    ? decl.parametersJsonSchema
    : { type: 'object', properties: {} };
  return encodeMessage([
    fieldString(1, name),
    desc ? fieldString(2, desc) : null,
    fieldMessage(3, encodeBeyondSchema(schema)),
  ]);
}

function toManifestInt64(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 1;
}

function toSchemaHashInt32(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return (v & 0x7fffffff) || 1;
  }
  if (typeof v === 'string' && v.trim()) {
    const parsed = Number.parseInt(v.trim().slice(0, 8), 16);
    if (Number.isFinite(parsed) && parsed !== 0) return (parsed & 0x7fffffff) || 1;
  }
  return 0;
}

/**
 * Encode official `assistant.proactive.DesktopDeviceInfo` matching Gemini.app (1.159.5.1849):
 *   1: device_name, 2: tool_declarations, 3: connected_folders, 4: bootstrap_files,
 *   5: last_registered_time, 6: device_id, 7: supported_client_capabilities,
 *   8: enable_remote_command, 9: consent { 1: find_folders_consented, 2: network_access_policy = ALWAYS (3) },
 *   10: bundled_mcp_servers, 11: skill_declarations, 12: os_type = OS_TYPE_MACOS (1)
 */
export function buildDesktopDeviceInfo({
  deviceId,
  deviceName,
  connectedFolders = [],
  bootstrapFiles = [],
  bundledMcpServers = [],
  skillDeclarations = [],
  toolDeclarations = [],
  includeMcpCaps,
}: {
  deviceId: string | undefined;
  deviceName: string;
  connectedFolders?: string[];
  bootstrapFiles?: BootstrapFileSpec[];
  bundledMcpServers?: BundledMcpServerSpec[];
  skillDeclarations?: SkillDeclarationSpec[];
  toolDeclarations?: FunctionDeclarationSpec[];
  includeMcpCaps?: boolean;
}): Buffer {
  const effectiveIncludeMcp = includeMcpCaps ?? ((bundledMcpServers?.length || 0) > 0);
  const localCaps = effectiveIncludeMcp
    ? JANUS_LOCAL_CAPABILITIES
    : JANUS_LOCAL_CAPABILITIES.filter((c) => !MCP_LOCAL_CAP_IDS.has(c));
  const nowTs = encodeTimestamp(Date.now());
  const encodedToolDecls = (toolDeclarations || [])
    .map((td) => encodeFunctionDeclaration(td))
    .filter((b): b is Buffer => !!b && b.length > 0)
    .map((b) => fieldMessage(2, b));

  const encodedBundledMcp = (bundledMcpServers || [])
    .filter((s) => s?.serverId)
    .map((s) =>
      fieldMessage(10, [
        fieldString(1, String(s.serverId)),
        fieldVarint(2, toManifestInt64(s.manifestVersion)), // int64 manifest_version (verified in ASTPBundledMcpServer)
        ...(Array.isArray(s.tools)
          ? s.tools
              .filter((t) => t?.name)
              .map((t) => {
                const h = toSchemaHashInt32(t.schemaHash);
                return fieldMessage(3, [
                  fieldString(1, String(t.name)),
                  h ? fieldVarint(2, h) : null, // int32 schema_hash (verified in ASTPBundledMcpTool)
                ]);
              })
          : []),
      ]),
    );

  const encodedSkills = (skillDeclarations || [])
    .filter((sk) => sk?.name && Buffer.byteLength(String(sk.content || ''), 'utf8') <= 64 * 1024)
    .map((sk) =>
      fieldMessage(11, [
        fieldString(1, String(sk.namespace || 'local')),
        fieldString(2, String(sk.name)),
        sk.description ? fieldString(3, String(sk.description)) : null,
        sk.content ? fieldString(4, String(sk.content)) : null,
      ]),
    );

  return encodeMessage([
    fieldString(1, deviceName),
    ...encodedToolDecls,
    ...connectedFolders.map((dir) => fieldMessage(3, [fieldString(1, dir)])),
    ...bootstrapFiles
      .filter((bf) => bf?.filename && bf?.content)
      .map((bf) =>
        fieldMessage(4, [
          fieldString(1, String(bf.filename)),
          fieldMessage(2, encodeTimestamp(Number(bf.mtimeMs) || Date.now())),
          fieldString(3, String(bf.content)),
        ]),
      ),
    fieldMessage(5, nowTs), // last_registered_time
    fieldString(6, deviceId),
    ...localCaps.map((c) => fieldVarint(7, c)),
    fieldVarint(8, 1), // enable_remote_command = true
    fieldMessage(9, [
      fieldVarint(1, 1), // find_folders_consented = true
      fieldVarint(2, NETWORK_ACCESS_POLICY_ALWAYS), // network_access_policy = ALWAYS (3)
    ]),
    ...encodedBundledMcp,
    ...encodedSkills,
    fieldVarint(12, OS_TYPE_MACOS),
  ]);
}

/**
 * Encode official `assistant.mobile.robin.device_context.DesktopDeviceContext`
 * (extension `DesktopDeviceContext.ext` = field 1033 on `ClientGenerateRequest.16 device_context`):
 *   1: connected_folders, 2: bootstrap_files, 3: consent { 1: find_folders_consented }, 4: bundled_mcp_servers
 */
export function buildDesktopDeviceContext({
  connectedFolders = [],
  bootstrapFiles = [],
  bundledMcpServers = [],
}: {
  connectedFolders?: string[];
  bootstrapFiles?: BootstrapFileSpec[];
  bundledMcpServers?: BundledMcpServerSpec[];
}): Buffer {
  return encodeMessage([
    ...connectedFolders.map((dir) => fieldMessage(1, [fieldString(1, dir)])),
    ...bootstrapFiles
      .filter((bf) => bf?.filename && bf?.content)
      .map((bf) =>
        fieldMessage(2, [
          fieldString(1, String(bf.filename)),
          fieldMessage(2, encodeTimestamp(Number(bf.mtimeMs) || Date.now())),
          fieldString(3, String(bf.content)),
        ]),
      ),
    fieldMessage(3, [fieldVarint(1, 1)]), // find_folders_consented = true
    ...(bundledMcpServers || [])
      .filter((s) => s?.serverId)
      .map((s) =>
        fieldMessage(4, [
          fieldString(1, String(s.serverId)),
          fieldVarint(2, toManifestInt64(s.manifestVersion)), // int64 manifest_version (verified in DeviceContext.BundledMcpServer)
          ...(Array.isArray(s.tools)
            ? s.tools
                .filter((t) => t?.name)
                .map((t) => {
                  const h = toSchemaHashInt32(t.schemaHash);
                  return fieldMessage(3, [
                    fieldString(1, String(t.name)),
                    h ? fieldVarint(2, h) : null, // int32 schema_hash (verified in DeviceContext.BundledMcpTool)
                  ]);
                })
            : []),
        ]),
      ),
  ]);
}

/** Ensure Janus ToS has been accepted for this account (cached in auth.json after first acceptance). */
export async function ensureJanusTos(
  h2: ManagedHttp2Session,
  { root, account, accessToken, timeZone, languageCode, clientInstanceId }: EnsureJanusTosOptions,
): Promise<void> {
  const auth = readGemAuth(root, account);
  if (auth?.tosAccepted) return;
  const reqMeta = buildRequestMetadata({ includeCaps: false, timeZone, languageCode, clientInstanceId });
  const verRes = await unaryGrpc(h2, {
    path: '/assistant.mobile.robin.RobinService/GetTermsOfServiceVersion',
    payload: encodeMessage([fieldString(1, languageCode || 'en-US'), fieldMessage(2, reqMeta)]),
    accessToken,
  });
  let verStr = '';
  let verNo = 0;
  if (verRes.grpcStatus === 0 && verRes.payload.length) {
    const f = decodeFields(verRes.payload);
    verStr = getString(f, 1);
    verNo = getVarint(f, 2, 0);
  }
  const accRes = await unaryGrpc(h2, {
    path: '/assistant.mobile.robin.RobinService/AcceptTermsOfService',
    payload: encodeMessage([
      verStr ? fieldString(1, verStr) : null,
      fieldString(2, languageCode || 'en-US'),
      fieldVarint(5, CLIENT_TYPE_MACOS),
      verNo ? fieldVarint(6, verNo) : null,
      fieldMessage(7, reqMeta),
    ]),
    accessToken,
  });
  if (accRes.grpcStatus === 0 && auth) {
    writeGemAuth(root, account, { ...auth, tosAccepted: true, tosVersion: verNo || verStr || 9 });
  }
}

/** Parse GetUsageInfoResponse protobuf into Hachimi's exact quota reading shape. */
function parseUsageResponse(buf: Buffer): ParsedUsageResponse {
  const fields = decodeFields(buf);
  const tier = getVarint(fields, 2, 0);
  const usageMsgs = getFields(fields, 3);
  const windows: ParsedUsageResponse['reading']['windows'] = {};
  const pools: UsagePoolRecord[] = [];
  let rejectedUntil = 0;

  for (const um of usageMsgs) {
    if (um.wireType !== WT_LEN) continue;
    const uf = decodeFields(um.value);
    const poolType = getVarint(uf, 1, 0); // 1 = 5h Current usage, 2 = Weekly limit, 3 = AI credits
    const gxuBuf = getBytes(uf, 2);
    if (!gxuBuf) continue;
    const gf = decodeFields(gxuBuf);
    const tsBuf = getBytes(gf, 1);
    const resetsAt = tsBuf ? getVarint(decodeFields(tsBuf), 1, 0) : 0;
    const pctField = getField(gf, 2);
    let pct = 0;
    if (pctField && pctField.wireType === WT_I32) pct = pctField.value.readFloatLE(0);
    const label = getString(gf, 3);
    const remaining = getVarint(gf, 5, 0);
    const total = getVarint(gf, 6, 0);
    let utilization = Number.isFinite(pct) && pct >= 0 ? Math.min(1, Math.max(0, pct)) : 0;
    if (total > 0 && remaining < total && utilization === 0) {
      utilization = Math.min(1, Math.max(0, (total - remaining) / total));
    }
    pools.push({ poolType, label, utilization, resetsAt, remaining, total });
    if (poolType === 1) {
      windows.five_hour = { utilization, ...(resetsAt ? { resetsAt } : {}) };
      if (utilization >= 1 && resetsAt) rejectedUntil = Math.max(rejectedUntil, resetsAt);
    } else if (poolType === 2) {
      windows.seven_day = { utilization, ...(resetsAt ? { resetsAt } : {}) };
      if (utilization >= 1 && resetsAt) rejectedUntil = Math.max(rejectedUntil, resetsAt);
    }
  }

  return {
    tier,
    tierName: tier === 3 ? 'Ultra' : tier === 2 ? 'Pro' : tier === 1 ? 'Free' : `Tier${tier}`,
    pools,
    reading: {
      status: rejectedUntil ? 'rejected' : 'allowed',
      ...(rejectedUntil ? { resetsAt: rejectedUntil } : {}),
      windows,
    },
  };
}

/**
 * Pure headless native gRPC quota fetch (`RobinService/GetUsageInfo`) strictly through locked exit.
 * Zero browser, ~200ms latency.
 */
export async function fetchGemQuota({
  root,
  account,
  egressId = null,
  profileId = null,
  log = null,
}: FetchGemQuotaOptions): Promise<FetchGemQuotaResult> {
  const rawAuth = readGemAuth(root, account);
  if (!rawAuth) throw new Error(`No gem auth for ${account}`);
  const auth = ensureAccountIdentity(root, account, rawAuth);
  const effEgress = egressId || auth.egressId;
  const effProfile = profileId || auth.profileId;
  const egress = await openLockedEgress(root, effEgress, { profileId: effProfile, log, watch: false });
  try {
    const reqMeta = buildRequestMetadata({
      includeCaps: false,
      timeZone: egress.timezone,
      languageCode: 'en-US',
      clientInstanceId: auth.clientInstanceId,
    });
    const callOnce = async (forceRefresh: boolean): Promise<UnaryGrpcResult> => {
      const { accessToken } = await getAccessToken({ root, account, egressId: effEgress, egress, forceRefresh });
      const h2 = await connectH2ViaProxy(egress, ROBIN_HOST, 20000, { keepalive: false });
      try {
        return await unaryGrpc(h2, {
          path: '/assistant.mobile.robin.RobinService/GetUsageInfo',
          payload: encodeMessage([fieldMessage(1, reqMeta)]),
          accessToken,
        });
      } finally {
        try { h2.destroy(); } catch {}
      }
    };
    let res = await callOnce(false);
    if (res.grpcStatus === 16) res = await callOnce(true);
    if (res.grpcStatus !== 0) {
      throw new Error(`GetUsageInfo gRPC ${res.grpcStatus}: ${res.grpcMessage || 'failed'}`);
    }
    const parsed = parseUsageResponse(res.payload);
    return { ok: true, account, egressId: effEgress, exitIp: egress.ip, ...parsed };
  } finally {
    egress.close();
  }
}

const DEFAULT_RECENT_ACTIVE_WINDOW_MS = 10 * 60 * 1000;
const DEFAULT_LIST_CONVERSATIONS_PAGE_SIZE = 50;
const DEFAULT_LIST_CONVERSATIONS_MAX_PAGES = 10;
const DEFAULT_LIST_CONVERSATIONS_LIMIT = 20;
const DEFAULT_ACTIVE_CHECK_LIMIT = 12;
const DEFAULT_ACTIVE_CHECK_CONCURRENCY = 4;

/** Decode a google.protobuf.Timestamp buffer ({ f1: seconds, f2: nanos }) into epoch milliseconds. */
export function decodeTimestampMs(buf: Buffer | Uint8Array | null | undefined): number {
  if (!buf?.length) return 0;
  try {
    const f = decodeFields(buf);
    const sec = getVarint(f, 1, 0);
    const nanos = getVarint(f, 2, 0);
    if (!Number.isFinite(sec) || sec <= 0) return 0;
    return sec * 1000 + Math.floor((Number.isFinite(nanos) && nanos > 0 ? nanos : 0) / 1e6);
  } catch {
    return 0;
  }
}

/**
 * Decode a single `RobinService/ListConversations` protobuf response page.
 * Verified wire fields:
 *   top.1 (repeated msg): conversation entry
 *     f1 = cid, f2 = title, f6 = updated Timestamp, f7 = { f1: statusCode },
 *     f12 = flags, f15 = is_agent_chat (1 on Janus/Remy agent sessions), f16 = latest responseId (rc_...)
 *   top.2 (string): next_page_token
 */
export function decodeListConversationsPage(payload: Buffer | Uint8Array | null | undefined): DecodedConversationListPage {
  if (!payload?.length) return { items: [], nextPageToken: '' };
  const top = decodeFields(payload);
  const nextPageToken = getString(top, 2);
  const items: DecodedConversationListItem[] = [];
  for (const entry of getFields(top, 1)) {
    if (entry.wireType !== WT_LEN) continue;
    try {
      const ef = decodeFields(entry.value);
      const cid = getString(ef, 1).trim();
      if (!cid) continue;
      const title = getString(ef, 2);
      const updatedAtMs = decodeTimestampMs(getBytes(ef, 6));
      const f7Buf = getBytes(ef, 7);
      const statusCode = f7Buf ? getVarint(decodeFields(f7Buf), 1, 0) : 0;
      const flags12 = getVarint(ef, 12, 0);
      const isAgentChat = getVarint(ef, 15, 0) === 1;
      const responseId = getString(ef, 16);
      items.push({
        cid,
        title,
        updatedAtMs,
        responseId,
        isAgentChat,
        statusCode,
        flags12,
      });
    } catch {}
  }
  return { items, nextPageToken };
}

/**
 * Decode a `RobinService/ListConversationTurns` protobuf response (newest turn first).
 * Verified wire fields per turn (top.1):
 *   f1 = ConversationIdentifiers { f1: cid, f2: requestId }
 *   f3 = UserQuery/metadata { f8: DeviceRef { f1: deviceId, f2: deviceHost } }
 *   f4 = ModelResponseWrapper { f1: ModelResponse { f1: responseId, f19: completeness (1=in_progress, 2=complete) } }
 */
export function decodeListConversationTurnsResponse(payload: Buffer | Uint8Array | null | undefined): DecodedConversationTurnSummary[] {
  if (!payload?.length) return [];
  const top = decodeFields(payload);
  const turns: DecodedConversationTurnSummary[] = [];
  for (const entry of getFields(top, 1)) {
    if (entry.wireType !== WT_LEN) continue;
    try {
      const tf = decodeFields(entry.value);
      const idBuf = getBytes(tf, 1);
      const idf = idBuf ? decodeFields(idBuf) : [];
      const cid = getString(idf, 1);
      const requestId = getString(idf, 2);
      let deviceId = '';
      let deviceHost = '';
      const reqBuf = getBytes(tf, 3);
      if (reqBuf) {
        try {
          const devBuf = getBytes(decodeFields(reqBuf), 8);
          if (devBuf) {
            const devf = decodeFields(devBuf);
            deviceId = getString(devf, 1);
            deviceHost = getString(devf, 2);
          }
        } catch {}
      }
      let responseId = '';
      let completeness = 0;
      const respBuf = getBytes(tf, 4);
      if (respBuf) {
        try {
          const mrBuf = getBytes(decodeFields(respBuf), 1);
          if (mrBuf) {
            const mrf = decodeFields(mrBuf);
            responseId = getString(mrf, 1);
            completeness = getVarint(mrf, 19, 0);
          }
        } catch {}
      }
      turns.push({ cid, requestId, responseId, completeness, deviceId, deviceHost });
    } catch {}
  }
  return turns;
}

/**
 * Decode a `GeminiNotifyService/ListDevices` protobuf response.
 * Verified wire fields:
 *   top.1 (repeated msg): DeviceEntry { f2: DesktopDeviceInfo }
 *   DesktopDeviceInfo: f1=host, f2=repeated tool_declarations, f3=repeated connected_folders,
 *                      f5=last_registered_time Timestamp, f6=device_id, f8=enable_remote_command, f12=os_type
 */
export function decodeListDevicesResponse(payload: Buffer | Uint8Array | null | undefined): GemDeviceSummary[] {
  if (!payload?.length) return [];
  const top = decodeFields(payload);
  const devices: GemDeviceSummary[] = [];
  for (const entry of getFields(top, 1)) {
    if (entry.wireType !== WT_LEN) continue;
    try {
      const outer = decodeFields(entry.value);
      const outerLooksDirect = Boolean(getString(outer, 6) || getBytes(outer, 5));
      const f2Entries = getFields(outer, 2);
      const innerBuf = !outerLooksDirect && f2Entries.length === 1 && f2Entries[0].wireType === WT_LEN ? f2Entries[0].value : null;
      let df = outer;
      if (innerBuf && innerBuf.length > 0) {
        try {
          const candidate = decodeFields(innerBuf);
          if (getString(candidate, 1) || getString(candidate, 6) || getBytes(candidate, 5)) {
            df = candidate;
          }
        } catch {}
      }
      const host = getString(df, 1).trim();
      const deviceId = getString(df, 6).trim();
      const updatedAtMs = decodeTimestampMs(getBytes(df, 5));
      const toolDeclCount = getFields(df, 2).length;
      const connectedFolderCount = getFields(df, 3).length;
      const enableRemoteCommand = getVarint(df, 8, 0) === 1;
      const osType = getVarint(df, 12, 0);
      if (!host && !deviceId) continue;
      devices.push({
        host: host || deviceId,
        deviceId,
        updatedAtMs,
        toolDeclCount,
        connectedFolderCount,
        enableRemoteCommand,
        ...(osType ? { osType } : {}),
      });
    } catch {}
  }
  devices.sort((a, b) => (b.updatedAtMs - a.updatedAtMs) || a.host.localeCompare(b.host));
  return devices;
}

async function runWithUnaryGrpcSession<T>(
  opts: {
    root: string;
    account: string;
    egressId?: string | null;
    profileId?: string | null;
    log?: GemLogFn | null;
    unaryRpc?: GemUnaryRpcFn | null;
  },
  fn: (ctx: {
    egressId: string | null | undefined;
    exitIp: string;
    reqMeta: Buffer;
    rpc: GemUnaryRpcFn;
  }) => Promise<T>,
): Promise<T> {
  if (typeof opts.unaryRpc === 'function') {
    const reqMeta = buildRequestMetadata({
      includeCaps: true,
      timeZone: 'America/Los_Angeles',
      languageCode: 'en-US',
    });
    return fn({
      egressId: opts.egressId ?? null,
      exitIp: '',
      reqMeta,
      rpc: opts.unaryRpc,
    });
  }
  const rawAuth = readGemAuth(opts.root, opts.account);
  if (!rawAuth) throw new Error(`No gem auth for ${opts.account}`);
  const auth = ensureAccountIdentity(opts.root, opts.account, rawAuth);
  const effEgress = opts.egressId || auth.egressId;
  const effProfile = opts.profileId || auth.profileId;
  const egress = await openLockedEgress(opts.root, effEgress, { profileId: effProfile, log: opts.log, watch: false });
  let h2: ManagedHttp2Session | null = null;
  try {
    let tokenState = await getAccessToken({ root: opts.root, account: opts.account, egressId: effEgress, egress, forceRefresh: false });
    h2 = await connectH2ViaProxy(egress, ROBIN_HOST, 20000, { keepalive: false });
    const reqMeta = buildRequestMetadata({
      includeCaps: true,
      timeZone: egress.timezone,
      languageCode: 'en-US',
      clientInstanceId: auth.clientInstanceId,
    });
    const rpc: GemUnaryRpcFn = async ({ path, payload, timeoutMs = 20000 }) => {
      if (!h2 || !h2.isUsable?.()) {
        try { h2?.destroy(); } catch {}
        h2 = await connectH2ViaProxy(egress, ROBIN_HOST, 20000, { keepalive: false });
      }
      let res = await unaryGrpc(h2, { path, payload, accessToken: tokenState.accessToken, timeoutMs });
      if (res.grpcStatus === 16) {
        tokenState = await getAccessToken({ root: opts.root, account: opts.account, egressId: effEgress, egress, forceRefresh: true });
        if (!h2 || !h2.isUsable?.()) {
          try { h2?.destroy(); } catch {}
          h2 = await connectH2ViaProxy(egress, ROBIN_HOST, 20000, { keepalive: false });
        }
        res = await unaryGrpc(h2, { path, payload, accessToken: tokenState.accessToken, timeoutMs });
      }
      return res;
    };
    return await fn({ egressId: effEgress, exitIp: egress.ip, reqMeta, rpc });
  } finally {
    try { h2?.destroy(); } catch {}
    egress.close();
  }
}

/**
 * Read-only cross-device conversation summary via `RobinService/ListConversations`
 * (covering both Janus agent/task conversations via `f3={f5:1}` and standard chat conversations),
 * with optional bounded `RobinService/ListConversationTurns` (`completeness === 1`) verification
 * for recently updated candidates.
 */
export async function listGemConversations({
  root,
  account,
  egressId = null,
  profileId = null,
  pageSize = DEFAULT_LIST_CONVERSATIONS_PAGE_SIZE,
  maxPages = DEFAULT_LIST_CONVERSATIONS_MAX_PAGES,
  limit = DEFAULT_LIST_CONVERSATIONS_LIMIT,
  recentWindowMs = DEFAULT_RECENT_ACTIVE_WINDOW_MS,
  includeActiveCheck = true,
  activeCheckLimit = DEFAULT_ACTIVE_CHECK_LIMIT,
  activeCheckConcurrency = DEFAULT_ACTIVE_CHECK_CONCURRENCY,
  activeCheckWindowMs,
  includeChatConversations = true,
  nowMs,
  log = null,
  unaryRpc = null,
}: ListGemConversationsOptions): Promise<ListGemConversationsResult> {
  const effPageSize = Math.max(1, Math.min(100, Math.trunc(Number(pageSize) || DEFAULT_LIST_CONVERSATIONS_PAGE_SIZE)));
  const effMaxPages = Math.max(1, Math.min(50, Math.trunc(Number(maxPages) || DEFAULT_LIST_CONVERSATIONS_MAX_PAGES)));
  const effLimit = Math.max(1, Math.min(200, Math.trunc(Number(limit) || DEFAULT_LIST_CONVERSATIONS_LIMIT)));
  const effRecentWindowMs = Math.max(1000, Math.trunc(Number(recentWindowMs) || DEFAULT_RECENT_ACTIVE_WINDOW_MS));
  const effActiveWindowMs = Math.max(1000, Math.trunc(Number(activeCheckWindowMs) || effRecentWindowMs));
  const effActiveCheckLimit = Math.max(0, Math.min(50, Math.trunc(Number(activeCheckLimit ?? DEFAULT_ACTIVE_CHECK_LIMIT))));
  const effConcurrency = Math.max(1, Math.min(8, Math.trunc(Number(activeCheckConcurrency) || DEFAULT_ACTIVE_CHECK_CONCURRENCY)));

  return runWithUnaryGrpcSession(
    { root, account, egressId, profileId, log, unaryRpc },
    async ({ egressId: effEgress, exitIp, reqMeta, rpc }) => {
      const fetchView = async (agentOnly: boolean): Promise<{ items: DecodedConversationListItem[]; truncated: boolean }> => {
        const collected: DecodedConversationListItem[] = [];
        let pageToken = '';
        let truncated = false;
        const seenTokens = new Set<string>();
        for (let page = 0; page < effMaxPages; page++) {
          const payload = encodeMessage([
            fieldVarint(1, effPageSize),
            pageToken ? fieldString(2, pageToken) : null,
            agentOnly ? fieldMessage(3, [fieldVarint(5, 1)]) : null,
            fieldMessage(4, reqMeta),
          ]);
          const res = await rpc({
            path: '/assistant.mobile.robin.RobinService/ListConversations',
            payload,
            timeoutMs: 20000,
          });
          if (res.grpcStatus !== 0) {
            throw new Error(`ListConversations gRPC ${res.grpcStatus}: ${res.grpcMessage || 'failed'}`);
          }
          const decoded = decodeListConversationsPage(res.payload);
          for (const item of decoded.items) {
            collected.push(agentOnly ? { ...item, isAgentChat: true } : item);
          }
          if (!decoded.nextPageToken) {
            pageToken = '';
            break;
          }
          if (seenTokens.has(decoded.nextPageToken)) {
            truncated = true;
            break;
          }
          seenTokens.add(decoded.nextPageToken);
          pageToken = decoded.nextPageToken;
          if (page + 1 >= effMaxPages) {
            truncated = true;
          }
        }
        return { items: collected, truncated };
      };

      const agentView = await fetchView(true);
      const chatView = includeChatConversations ? await fetchView(false) : { items: [], truncated: false };

      const byCid = new Map<string, DecodedConversationListItem>();
      let agentCount = 0;
      for (const item of agentView.items) {
        if (!byCid.has(item.cid)) {
          byCid.set(item.cid, item);
          agentCount++;
        }
      }
      let chatCount = 0;
      for (const item of chatView.items) {
        if (!byCid.has(item.cid)) {
          byCid.set(item.cid, item);
          chatCount++;
        }
      }

      const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
      const sorted = [...byCid.values()].sort((a, b) => (b.updatedAtMs - a.updatedAtMs) || a.cid.localeCompare(b.cid));

      const summaries: GemConversationSummary[] = sorted.map((item) => {
        const isRecent = item.updatedAtMs > 0 && now - item.updatedAtMs <= effRecentWindowMs;
        return {
          cid: item.cid,
          title: item.title,
          updatedAtMs: item.updatedAtMs,
          status: isRecent ? 'recent' : 'idle',
          responseId: item.responseId,
          isAgentChat: item.isAgentChat,
        };
      });

      const recentActiveCount = summaries.filter((s) => s.updatedAtMs > 0 && now - s.updatedAtMs <= effRecentWindowMs).length;

      let activeCount = recentActiveCount;
      let activeCheckMethod: GemActiveCheckMethod = 'recent_updated_window';
      let activeCheckedCount = 0;
      let activeCandidateCount = 0;

      if (includeActiveCheck) {
        const candidates = summaries.filter((s) => s.updatedAtMs > 0 && now - s.updatedAtMs <= effActiveWindowMs);
        activeCandidateCount = candidates.length;
        const toCheck = candidates.slice(0, effActiveCheckLimit);
        activeCount = 0;
        let hadError = false;
        let cursor = 0;

        const worker = async (): Promise<void> => {
          while (cursor < toCheck.length) {
            const idx = cursor++;
            const target = toCheck[idx];
            try {
              const payload = encodeMessage([
                fieldString(1, target.cid),
                fieldVarint(2, 1),
                fieldMessage(4, reqMeta),
              ]);
              const res = await rpc({
                path: '/assistant.mobile.robin.RobinService/ListConversationTurns',
                payload,
                timeoutMs: 12000,
              });
              if (res.grpcStatus !== 0) {
                hadError = true;
                continue;
              }
              const turns = decodeListConversationTurnsResponse(res.payload);
              const latest = turns[0];
              if (!latest) {
                hadError = true;
                continue;
              }
              activeCheckedCount++;
              if (latest.requestId) target.requestId = latest.requestId;
              if (latest.responseId && !target.responseId) target.responseId = latest.responseId;
              if (latest.deviceHost) target.deviceHost = latest.deviceHost;
              target.completeness = latest.completeness;
              if (latest.completeness === 1) {
                target.status = 'in_progress';
                activeCount++;
              } else {
                target.status = 'complete';
              }
            } catch {
              hadError = true;
            }
          }
        };

        const workerCount = Math.min(effConcurrency, toCheck.length);
        if (workerCount > 0) {
          await Promise.all(Array.from({ length: workerCount }, () => worker()));
        }

        activeCheckMethod =
          !hadError && activeCheckedCount === activeCandidateCount
            ? 'list_conversation_turns_completeness'
            : 'list_conversation_turns_completeness_partial';
      }

      return {
        ok: true,
        account,
        egressId: effEgress,
        exitIp,
        totalCount: summaries.length,
        agentCount,
        chatCount,
        truncated: agentView.truncated || chatView.truncated,
        activeCount,
        activeCheckMethod,
        activeCheckedCount,
        activeCandidateCount,
        recentActiveCount,
        recentWindowMs: effRecentWindowMs,
        sessions: summaries.slice(0, effLimit),
      };
    },
  );
}

/**
 * Read-only list of registered Janus devices via `GeminiNotifyService/ListDevices`
 * strictly through the account's locked egress.
 */
export async function listGemDevices({
  root,
  account,
  egressId = null,
  profileId = null,
  log = null,
  unaryRpc = null,
}: ListGemDevicesOptions): Promise<ListGemDevicesResult> {
  return runWithUnaryGrpcSession(
    { root, account, egressId, profileId, log, unaryRpc },
    async ({ egressId: effEgress, exitIp, reqMeta, rpc }) => {
      const res = await rpc({
        path: '/assistant.mobile.robin.notify.GeminiNotifyService/ListDevices',
        payload: encodeMessage([fieldMessage(1, reqMeta)]),
        timeoutMs: 20000,
      });
      if (res.grpcStatus !== 0) {
        throw new Error(`ListDevices gRPC ${res.grpcStatus}: ${res.grpcMessage || 'failed'}`);
      }
      const devices = decodeListDevicesResponse(res.payload);
      return {
        ok: true,
        account,
        egressId: effEgress,
        exitIp,
        deviceCount: devices.length,
        devices,
      };
    },
  );
}

/**
 * Persistent per-session Janus HTTP/2 transport matching official Gemini.app lifecycle:
 * - Holds ONE locked exit bridge (fail-closed) + ONE HTTP/2 session with PING keepalive
 * - Registers the Mac device once per connection/folder-set (not on every turn)
 * - Transparently reconnects if HTTP/2 drops or goes away
 */
export function createGemTransport({
  root,
  account,
  egressId = null,
  profileId = null,
  log = null,
}: CreateGemTransportOptions): GemTransport {
  let egress: LockedEgressHandle | null = null;
  let h2: ManagedHttp2Session | null = null;
  let registeredKey = '';
  let closed = false;
  let readyInFlight: Promise<GemTransportReadyResult> | null = null;
  let lastTurnAborted = false; // True when previous turn was aborted/steered -> defer next turn's ERT until new requestId arrives
  let pendingAbort: Promise<void> | null = null; // In-flight AbortGeneration RPC promise from an immediately preceding aborted/steered turn
  const abortedCallIds = new Set<string>(); // Bounded conversation-level set of tool callIds aborted by softInterrupt/steer
  const markAbortedCallId = (id: string): void => {
    if (!id) return;
    abortedCallIds.add(id);
    if (abortedCallIds.size > 200) {
      const oldest = abortedCallIds.values().next().value;
      if (oldest !== undefined) abortedCallIds.delete(oldest);
    }
  };

  const dropH2 = (): void => {
    registeredKey = '';
    if (h2) {
      try { h2.destroy(); } catch {}
      h2 = null;
    }
  };

  const runEnsureReady = async ({
    forceReconnect = false,
    forceRefreshToken = false,
    signal = null,
  }: {
    forceReconnect?: boolean;
    forceRefreshToken?: boolean;
    signal?: AbortSignal | null;
  } = {}): Promise<GemTransportReadyResult> => {
    if (closed) throw new Error('gem transport closed');
    if (signal?.aborted) throw new Error('aborted');
    const rawAuth = readGemAuth(root, account);
    if (!rawAuth) throw new Error(`No gem auth stored for ${account}`);
    const auth = ensureAccountIdentity(root, account, rawAuth);
    const effEgress = egressId || auth.egressId;
    const effProfile = profileId || auth.profileId;

    if (forceReconnect) dropH2();

    if (!egress || !egress.isOpen()) {
      const nextEgress = await openLockedEgress(root, effEgress, { profileId: effProfile, log });
      if (closed) {
        try { nextEgress.close(); } catch {}
        throw new Error('gem transport closed');
      }
      egress = nextEgress;
    }
    if (closed) throw new Error('gem transport closed');
    if (signal?.aborted) throw new Error('aborted');

    const activeEgress = egress;
    const { accessToken } = await getAccessToken({ root, account, egressId: effEgress, egress: activeEgress, forceRefresh: forceRefreshToken, signal });
    if (closed) throw new Error('gem transport closed');
    if (signal?.aborted) throw new Error('aborted');

    if (!h2 || !h2.isUsable?.()) {
      dropH2();
      const nextH2 = await connectH2ViaProxy(activeEgress, ROBIN_HOST, 20000, { keepalive: true, signal });
      if (closed) {
        try { nextH2.destroy(); } catch {}
        throw new Error('gem transport closed');
      }
      h2 = nextH2;
      h2.once('close', () => { registeredKey = ''; });
      h2.once('error', () => { registeredKey = ''; });
    }
    return { auth, egress: activeEgress, h2, accessToken, effEgress };
  };

  const ensureReady = async (
    opts: { forceReconnect?: boolean; forceRefreshToken?: boolean; signal?: AbortSignal | null } = {},
  ): Promise<GemTransportReadyResult> => {
    if (closed) throw new Error('gem transport closed');
    if (opts.signal?.aborted) throw new Error('aborted');
    if (readyInFlight) {
      try {
        const res = await readyInFlight;
        if (!closed && !opts.signal?.aborted && res?.h2?.isUsable?.() && res?.egress?.isOpen?.() && !opts.forceRefreshToken) {
          return res;
        }
      } catch {}
    }
    if (closed) throw new Error('gem transport closed');
    if (opts.signal?.aborted) throw new Error('aborted');
    const p = runEnsureReady(opts);
    readyInFlight = p;
    try {
      return await p;
    } finally {
      if (readyInFlight === p) readyInFlight = null;
    }
  };

  const ensureDeviceRegistered = async ({
    h2: activeH2,
    egress: activeEgress,
    accessToken,
    effEgress,
    reqMeta,
    desktopInfo,
    regKey,
    signal = null,
  }: EnsureDeviceRegisteredOptions): Promise<string> => {
    if (registeredKey && registeredKey === regKey && activeH2.isUsable?.()) {
      return accessToken;
    }
    let tok = accessToken;
    const sendReg = (token: string) => unaryGrpc(activeH2, {
      path: '/assistant.mobile.robin.notify.GeminiNotifyService/RegisterDevice',
      payload: encodeMessage([
        fieldMessage(1, reqMeta),
        fieldMessage(4, [fieldString(1, GEM_APP_VERSION)]),
        fieldMessage(5, desktopInfo),
        fieldVarint(6, TARGET_SURFACE_GEMINI_MACOS),
      ]),
      accessToken: token,
    });
    let regRes = await sendReg(tok);
    if (regRes.grpcStatus === 16) {
      ({ accessToken: tok } = await getAccessToken({ root, account, egressId: effEgress, egress: activeEgress, forceRefresh: true, signal }));
      if (signal?.aborted) throw new Error('aborted');
      regRes = await sendReg(tok);
    }
    if (regRes.grpcStatus !== 0) {
      const detail = [
        regRes.httpStatus ? `http=${regRes.httpStatus}` : '',
        regRes.rstCode ? `rst=${regRes.rstCode}` : '',
        regRes.grpcMessage || '',
      ].filter(Boolean).join(' ');
      const err: GemGrpcError = new Error(`RegisterDevice failed (gRPC ${regRes.grpcStatus}): ${detail || 'no trailers'}`);
      err.grpcStatus = regRes.grpcStatus;
      err.httpStatus = regRes.httpStatus;
      err.retryableReg = regRes.grpcStatus === null || regRes.grpcStatus === 14 || regRes.httpStatus >= 500 || regRes.httpStatus === 0;
      throw err;
    }
    registeredKey = regKey;
    return tok;
  };

  return {
    ensureReady,
    ensureDeviceRegistered,
    abortedCallIds,
    markAbortedCallId,
    get lastTurnAborted() { return lastTurnAborted; },
    set lastTurnAborted(v: boolean) { lastTurnAborted = !!v; },
    get pendingAbort() { return pendingAbort; },
    set pendingAbort(p: Promise<void> | null) { pendingAbort = p || null; },
    dropH2,
    close() {
      if (closed) return;
      closed = true;
      dropH2();
      if (egress) {
        try { egress.close(); } catch {}
        egress = null;
      }
    },
  };
}

/** Strip Google Janus internal grounding span markers (`[span_0](start_span)` / `[span_0](end_span)`). */
export function stripJanusSpanTags(text: unknown, { streaming = false }: { streaming?: boolean } = {}): string {
  let s = String(text || '').replace(/\[span_\d+\]\((?:start_span|end_span)\)/g, '');
  if (streaming) {
    // Hold back any incomplete trailing `[span_...` marker at the end of a streaming chunk so it never flickers
    s = s.replace(/\[(?:s(?:p(?:a(?:n(?:_\d*(?:\](?:\((?:(?:start|end)_span)?)?)?)?)?)?)?)?$/, '');
    s = s.replace(/\[span_\d+\]\((?:s(?:t(?:a(?:r(?:t(?:_(?:s(?:p(?:a(?:n)?)?)?)?)?)?)?)?)?|e(?:n(?:d(?:_(?:s(?:p(?:a(?:n)?)?)?)?)?)?)?)?$/, '');
  }
  return s;
}

/** Matches a Google Janus ModelResponse whose entire text is a server-side confirmation/action card URL placeholder. */
export const ACTION_CARD_URL_ONLY_RE = /^\s*(https?:\/\/googleusercontent\.com\/action_card_content\/\d+)\s*$/i;

/** Matches Google Janus internal image-generation placeholder URLs emitted inside text_response. */
export const IMAGE_GEN_PLACEHOLDER_RE = /https?:\/\/googleusercontent\.com\/(?:image_generation_content|generated_image_content)\/[^\s)\]]+/gi;

/** Matches Google Janus internal Canvas / immersive entry chip placeholder URLs emitted inside text_response. */
export const IMMERSIVE_CHIP_PLACEHOLDER_RE = /https?:\/\/googleusercontent\.com\/immersive_entry_chip\/[^\s)\]]+/gi;

/** Matches Google Janus internal rich-card (lmdx_content) placeholder URLs whose random token may rotate on every frame. */
export const LMDX_CONTENT_PLACEHOLDER_RE = /https?:\/\/googleusercontent\.com\/lmdx_content\/[A-Za-z0-9_+=-]+/gi;

const LMDX_PLACEHOLDER_BODY =
  '(?:!?\\[[^\\]]*\\]\\(\\s*https?:\\/\\/googleusercontent\\.com\\/lmdx_content\\/[A-Za-z0-9_+=-]+\\s*\\)|`https?:\\/\\/googleusercontent\\.com\\/lmdx_content\\/[A-Za-z0-9_+=-]+`|https?:\\/\\/googleusercontent\\.com\\/lmdx_content\\/[A-Za-z0-9_+=-]+)';
const LMDX_STANDALONE_LINE_RE = new RegExp(`^[ \\t]*${LMDX_PLACEHOLDER_BODY}[ \\t]*$`, 'gim');
const LMDX_INLINE_RE = new RegExp(`([ \\t]*)${LMDX_PLACEHOLDER_BODY}([ \\t]*)`, 'gi');

const ANY_MEDIA_PLACEHOLDER_RE = /https?:\/\/googleusercontent\.com\/(?:image_generation_content|generated_image_content|immersive_entry_chip|lmdx_content)\/[^\s)\]]+/i;
const TRAILING_PENDING_PLACEHOLDER_RE = /(?:!?\[[^\]]*\]\(\s*|`)?https?:\/\/googleu(?:s(?:e(?:r(?:c(?:o(?:n(?:t(?:e(?:n(?:t(?:\.(?:c(?:o(?:m(?:\/[^\s]*)?)?)?)?)?)?)?)?)?)?)?)?)?)?)?$/i;

/** Strip Google internal action_card_content and lmdx_content rich-card placeholder URLs from mixed Markdown text. */
export function stripActionCardPlaceholderLines(text: string, { trim = true }: { trim?: boolean } = {}): string {
  if (!text) return text;
  const hasActionCard = text.includes('googleusercontent.com/action_card_content/');
  const hasLmdx = /googleusercontent\.com\/lmdx_content\//i.test(text);
  if (!hasActionCard && !hasLmdx) return text;
  let out = text;
  if (hasActionCard) {
    out = out.replace(/^[ \t]*https?:\/\/googleusercontent\.com\/action_card_content\/\d+[ \t]*$/gim, '');
  }
  if (hasLmdx) {
    out = out
      .replace(LMDX_STANDALONE_LINE_RE, '')
      .replace(LMDX_INLINE_RE, (_m, pre: string, post: string) => (pre && post ? ' ' : ''));
  }
  out = out.replace(/\n{3,}/g, '\n\n');
  if (trim) return out.trim();
  // During streaming, remove leading blank lines created by stripping an opening placeholder while preserving
  // trailing newlines so subsequent frames remain a clean prefix.
  return out.replace(/^\n+/, '');
}

/**
 * During live streaming, strip rotating lmdx_content / action_card_content placeholders and hold back
 * Google internal image_generation_content / immersive_entry_chip placeholder URLs (plus any incomplete trailing
 * `http(s)://googleusercontent.com/...` URL prefix) so raw placeholder links never flicker or trigger `text_replace`.
 */
export function trimTextBeforePendingPlaceholder(text: string): string {
  if (!text) return '';
  // First hold back any incomplete trailing `http(s)://googleusercontent.com/...` URL (including open markdown/backtick
  // wrappers like `![card](http://googleusercontent.com/lmdx_con`) BEFORE stripping complete placeholders, so a partial
  // markdown wrapper is never left dangling as `![card](`.
  const withoutTrailingPending = text.replace(TRAILING_PENDING_PLACEHOLDER_RE, '');
  const clean = stripActionCardPlaceholderLines(withoutTrailingPending, { trim: false });
  if (!clean) return '';
  const m = ANY_MEDIA_PLACEHOLDER_RE.exec(clean);
  if (!m) {
    return clean.replace(TRAILING_PENDING_PLACEHOLDER_RE, '').replace(/[ \t]+$/g, '');
  }
  return clean.slice(0, m.index).replace(/[ \t]+$/g, '');
}

/**
 * Compute the minimal streaming event needed to transition from `prevText` to `nextText`:
 * - Suppresses whitespace-only differences (e.g. `.trim()` dropping trailing `\n\n` at `turn_done`).
 * - Emits a pure `delta` when `nextText` extends `prevText` or `prevText.trimEnd()` with real new trailing content.
 * - Falls back to `replace` only for genuine non-prefix rewrites.
 */
export function diffStreamTextTransition(
  prevText: string,
  nextText: string,
): { action: 'noop' } | { action: 'delta'; delta: string; full: string } | { action: 'replace'; full: string } {
  if (!nextText || nextText === prevText) return { action: 'noop' };
  if (!prevText) return { action: 'delta', delta: nextText, full: nextText };

  if (nextText.trimEnd() === prevText.trimEnd() || nextText.trim() === prevText.trim()) {
    return { action: 'noop' };
  }

  if (nextText.startsWith(prevText)) {
    const delta = nextText.slice(prevText.length);
    return delta ? { action: 'delta', delta, full: nextText } : { action: 'noop' };
  }

  const prevTrimEnd = prevText.trimEnd();
  if (prevTrimEnd && nextText.startsWith(prevTrimEnd)) {
    const prevTrailingWs = prevText.slice(prevTrimEnd.length);
    const nextAfterBase = nextText.slice(prevTrimEnd.length);
    if (!nextAfterBase.trim()) {
      return { action: 'noop' };
    }
    let delta = nextAfterBase;
    if (prevTrailingWs) {
      let overlap = 0;
      const maxOverlap = Math.min(prevTrailingWs.length, nextAfterBase.length);
      while (overlap < maxOverlap && prevTrailingWs[overlap] === nextAfterBase[overlap]) {
        overlap++;
      }
      if (overlap > 0) {
        delta = nextAfterBase.slice(overlap);
      } else if (prevTrailingWs.endsWith('\n') && nextAfterBase.startsWith('\n')) {
        delta = nextAfterBase.replace(/^\n+/, '');
      }
    }
    return delta ? { action: 'delta', delta, full: nextText } : { action: 'noop' };
  }

  return { action: 'replace', full: nextText };
}

/** Detect image extension and MIME strictly from binary magic bytes (never trust headers blindly). */
export function detectImageMagic(buf: Buffer | Uint8Array): { ext: string; mimeType: string } | null {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { ext: '.png', mimeType: 'image/png' };
  }
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: '.jpg', mimeType: 'image/jpeg' };
  }
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  ) {
    return { ext: '.webp', mimeType: 'image/webp' };
  }
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return { ext: '.gif', mimeType: 'image/gif' };
  }
  return null;
}

function sanitizeMarkdownAlt(raw: string): string {
  const s = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[[\]()]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s ? s.slice(0, 80) : 'Gemini Generated Image';
}

function extractFilenameFromArtifactId(artifactId: string): string {
  const s = String(artifactId || '').trim();
  if (!s) return '';
  // Google Canvas often encodes IDs like `c_8427093a752239a5_index.html`
  const m = /^c_[0-9a-f]+_([A-Za-z0-9._-]+\.[A-Za-z0-9]{1,12})$/i.exec(s);
  return m ? m[1] : '';
}

function safeCodeFence(body: string, lang: string): string {
  let fence = '```';
  while (body.includes(fence)) fence += '`';
  const cleanLang = String(lang || '').trim().replace(/[^a-zA-Z0-9_+-]/g, '');
  return `${fence}${cleanLang}\n${body.replace(/\n$/, '')}\n${fence}`;
}

/** Format a decoded ROBINParsedImmersiveArtifact into clean Markdown for Hachimi display. */
export function formatImmersiveArtifactMarkdown(art: ImmersiveArtifactItem): string {
  const title = String(art.title || '').trim();
  const fileName = extractFilenameFromArtifactId(art.artifactId);
  const shareable = String(art.shareableText || '').trim();
  const fileContent = String(art.fileContent || '').trim();
  const lang = String(art.codeLanguage || '').trim() || (fileName.includes('.') ? fileName.split('.').pop() || '' : '');
  const rawBody = fileContent || shareable;
  if (!rawBody) return '';

  const headerTitle = title
    ? (fileName && !title.includes(fileName) ? `${title} (\`${fileName}\`)` : title)
    : (fileName ? `\`${fileName}\`` : 'Canvas 内容');

  // If shareableText already contains fenced code or markdown headings and matches the content, prefer it cleanly
  if (shareable && (/^```/m.test(shareable) || !fileContent)) {
    const startsWithHeading = /^#{1,4}\s+/m.test(shareable.split('\n')[0] || '');
    return startsWithHeading ? shareable : `### Canvas：${headerTitle}\n\n${shareable}`;
  }

  // Code / HTML / structured file artifact -> wrap cleanly in a safe fenced code block
  const looksLikeCode =
    Boolean(lang) ||
    /^(?:<!doctype\s+html|<html\b|import\s+|export\s+|function\s+|const\s+|let\s+|class\s+|def\s+|#include\b|package\s+|\{[\s\S]*\})/i.test(fileContent);
  if (looksLikeCode && !/^```/m.test(fileContent)) {
    const inferredLang = lang || (/^(?:<!doctype\s+html|<html\b)/i.test(fileContent) ? 'html' : '');
    return `### Canvas：${headerTitle}\n\n${safeCodeFence(fileContent, inferredLang)}`;
  }

  const startsWithHeading = /^#{1,4}\s+/m.test(fileContent.split('\n')[0] || '');
  return startsWithHeading ? fileContent : `### Canvas：${headerTitle}\n\n${fileContent}`;
}

/**
 * Replace Google internal image_generation_content / immersive_entry_chip placeholders with local Hachimi inline
 * Markdown images (`![alt](/abs/path.png)`) and extracted Canvas artifact content, guaranteeing zero raw placeholder leakage.
 */
export function composeResponseWithMediaAndArtifacts(
  rawText: string,
  downloadedImages: DownloadedGeneratedImage[] = [],
  immersiveArtifacts: ImmersiveArtifactItem[] = [],
): string {
  let text = stripActionCardPlaceholderLines(rawText || '');

  // 1. Materialize downloaded generated images in-place (or append if no placeholder present)
  const appendedImages: string[] = [];
  for (const img of downloadedImages) {
    const md = img.localPath
      ? `![${sanitizeMarkdownAlt(img.alt)}](${img.localPath})`
      : `（图片生成已完成，但经锁定出口下载失败：${img.error || '未知错误'}）`;
    if (img.placeholderUrl && text.includes(img.placeholderUrl)) {
      const escUrl = img.placeholderUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // If Gemini wrapped the placeholder URL inside inline code backticks (`http://...`), unwrap the backticks so Hachimi renders the image!
      const backtickRe = new RegExp(`\`${escUrl}\``);
      if (backtickRe.test(text)) {
        text = text.replace(backtickRe, `\n\n${md}\n\n`);
      } else {
        text = text.replace(img.placeholderUrl, md);
      }
      // Remove any duplicate repetitions of the same placeholder URL
      text = text.replace(new RegExp(`\`?${escUrl}\`?`, 'g'), '');
    } else if (IMAGE_GEN_PLACEHOLDER_RE.test(text)) {
      IMAGE_GEN_PLACEHOLDER_RE.lastIndex = 0;
      const btAnyRe = new RegExp(`\`(${IMAGE_GEN_PLACEHOLDER_RE.source})\``, 'i');
      if (btAnyRe.test(text)) {
        text = text.replace(btAnyRe, `\n\n${md}\n\n`);
      } else {
        text = text.replace(new RegExp(IMAGE_GEN_PLACEHOLDER_RE.source, 'i'), md);
      }
    } else {
      appendedImages.push(md);
    }
    IMAGE_GEN_PLACEHOLDER_RE.lastIndex = 0;
  }
  // Strip any leftover unresolved image_generation_content placeholders (including backtick-wrapped ones)
  text = text.replace(new RegExp(`\`?${IMAGE_GEN_PLACEHOLDER_RE.source}\`?`, 'gi'), '').trim();
  if (appendedImages.length) {
    text = text ? `${text}\n\n${appendedImages.join('\n\n')}` : appendedImages.join('\n\n');
  }

  // 2. Materialize Canvas / immersive artifacts in-place (or append if no chip placeholder present)
  const appendedArtifacts: string[] = [];
  for (let i = 0; i < immersiveArtifacts.length; i++) {
    const formatted = formatImmersiveArtifactMarkdown(immersiveArtifacts[i]);
    if (!formatted) continue;
    const chipUrl = `http://googleusercontent.com/immersive_entry_chip/${i}`;
    const chipHttps = `https://googleusercontent.com/immersive_entry_chip/${i}`;
    if (text.includes(chipUrl)) {
      text = text.replace(chipUrl, formatted);
    } else if (text.includes(chipHttps)) {
      text = text.replace(chipHttps, formatted);
    } else if (IMMERSIVE_CHIP_PLACEHOLDER_RE.test(text)) {
      IMMERSIVE_CHIP_PLACEHOLDER_RE.lastIndex = 0;
      text = text.replace(new RegExp(IMMERSIVE_CHIP_PLACEHOLDER_RE.source, 'i'), formatted);
    } else {
      appendedArtifacts.push(formatted);
    }
    IMMERSIVE_CHIP_PLACEHOLDER_RE.lastIndex = 0;
  }
  // Strip any leftover unresolved immersive_entry_chip or lmdx_content placeholders
  text = text
    .replace(IMMERSIVE_CHIP_PLACEHOLDER_RE, '')
    .replace(LMDX_CONTENT_PLACEHOLDER_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (appendedArtifacts.length) {
    text = text ? `${text}\n\n${appendedArtifacts.join('\n\n')}` : appendedArtifacts.join('\n\n');
  }

  return text;
}

function isGoogleAuthHost(urlStr: string): boolean {
  try {
    const h = new URL(urlStr).hostname.toLowerCase();
    return h === 'googleusercontent.com' || h.endsWith('.googleusercontent.com') || h === 'google.com' || h.endsWith('.google.com') || h.endsWith('.googleapis.com');
  } catch {
    return false;
  }
}

/**
 * Download a generated image from Google Janus strictly through the account's locked egress bridge:
 * 1) Calls official `RobinService/DownloadGeneratedImage` with `downloadRequestPayload` for full high-res URL (matching ImageGenerationBlockView.swift),
 * 2) Falls back to `downloadUrl` -> `imageUrl`,
 * 3) Validates magic bytes & 24 MB Hachimi limit, and writes to `GEM_GENERATED_IMAGE_DIR` with pure ASCII filename.
 */
export async function downloadGeneratedImage({
  h2,
  egress,
  accessToken,
  refreshAccessToken = null,
  reqMeta,
  item,
  temporary = false,
  outputDir = process.env.HACHIMI_GEM_IMAGE_DIR || GEM_GENERATED_IMAGE_DIR,
  signal = null,
}: {
  h2: ManagedHttp2Session | null;
  egress: LockedEgressHandle;
  accessToken: string;
  refreshAccessToken?: (() => Promise<string>) | null;
  reqMeta: Buffer;
  item: GeneratedImageItem;
  temporary?: boolean;
  outputDir?: string;
  signal?: AbortSignal | null;
}): Promise<DownloadedGeneratedImage> {
  let curToken = accessToken;
  const candidateUrls: string[] = [];

  if (item.downloadRequestPayload?.length && h2?.isUsable?.()) {
    try {
      const dlReq = encodeMessage([
        fieldMessage(1, item.downloadRequestPayload),
        fieldMessage(2, reqMeta),
        temporary ? fieldVarint(3, 1) : null,
      ]);
      let dlRes = await unaryGrpc(h2, {
        path: '/assistant.mobile.robin.RobinService/DownloadGeneratedImage',
        payload: dlReq,
        accessToken: curToken,
        timeoutMs: 25000,
      });
      if (dlRes.grpcStatus === 16 && typeof refreshAccessToken === 'function') {
        curToken = await refreshAccessToken();
        dlRes = await unaryGrpc(h2, {
          path: '/assistant.mobile.robin.RobinService/DownloadGeneratedImage',
          payload: dlReq,
          accessToken: curToken,
          timeoutMs: 25000,
        });
      }
      if (dlRes.grpcStatus === 0 && dlRes.payload?.length) {
        const hiUrl = getString(decodeFields(dlRes.payload), 1);
        if (hiUrl) candidateUrls.push(hiUrl);
      }
    } catch {}
  }

  if (item.downloadUrl && !candidateUrls.includes(item.downloadUrl)) candidateUrls.push(item.downloadUrl);
  if (item.imageUrl && !candidateUrls.includes(item.imageUrl)) candidateUrls.push(item.imageUrl);

  if (!candidateUrls.length) {
    return {
      localPath: '',
      placeholderUrl: item.placeholderUrl,
      alt: item.alt,
      mimeType: item.mimeType || 'image/png',
      bytes: 0,
      error: 'no image URL returned',
    };
  }

  let lastErr = 'download failed';
  for (const startUrl of candidateUrls) {
    let curUrl = startUrl;
    let refreshedOnce = false;
    for (let hop = 0; hop < 4; hop++) {
      if (signal?.aborted) throw new Error('aborted');
      try {
        const hdrs: Record<string, string> = { 'User-Agent': JANUS_HTTP_USER_AGENT };
        if (curToken && isGoogleAuthHost(curUrl)) {
          hdrs.Authorization = `Bearer ${curToken}`;
        }
        const res = await httpsRequestViaProxy(egress, {
          url: curUrl,
          method: 'GET',
          headers: hdrs,
          timeoutMs: 30000,
          signal,
        });
        if (res.status === 401 && !refreshedOnce && typeof refreshAccessToken === 'function') {
          refreshedOnce = true;
          curToken = await refreshAccessToken();
          hop--;
          continue;
        }
        if (res.status >= 300 && res.status < 400 && res.headers.location) {
          curUrl = new URL(res.headers.location, curUrl).toString();
          continue;
        }
        if (res.status < 200 || res.status >= 300) {
          lastErr = `HTTP ${res.status}`;
          break;
        }
        const magic = detectImageMagic(res.body);
        if (!magic) {
          lastErr = `invalid image payload (${res.headers['content-type'] || 'unknown'}, ${res.body.length}B)`;
          break;
        }
        if (res.body.length > MAX_GENERATED_IMAGE_BYTES) {
          lastErr = `image exceeds 24MB limit (${res.body.length}B)`;
          break;
        }
        mkdirSync(outputDir, { recursive: true, mode: 0o755 });
        const now = new Date();
        const pad = (n: number) => String(n).padStart(2, '0');
        const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
        const fname = `gem-${ts}-${randomBytes(3).toString('hex')}${magic.ext}`;
        const finalPath = join(outputDir, fname);
        const tmpPath = `${finalPath}.tmp.${process.pid}`;
        writeFileSync(tmpPath, res.body, { mode: 0o644 });
        renameSync(tmpPath, finalPath);
        return {
          localPath: finalPath,
          placeholderUrl: item.placeholderUrl,
          alt: item.alt,
          mimeType: magic.mimeType,
          bytes: res.body.length,
        };
      } catch (err) {
        if (signal?.aborted) throw err;
        lastErr = (err as Error | null)?.message || String(err);
        break;
      }
    }
  }

  return {
    localPath: '',
    placeholderUrl: item.placeholderUrl,
    alt: item.alt,
    mimeType: item.mimeType || 'image/png',
    bytes: 0,
    error: lastErr,
  };
}

function extractTextFromMessageTree(treeBuf: Buffer): string {
  const parts: string[] = [];
  try {
    const blocks = getFields(decodeFields(treeBuf), 1);
    for (const blk of blocks) {
      if (blk.wireType !== WT_LEN) continue;
      const bf = decodeFields(blk.value);
      const paraBuf = getBytes(bf, 1);
      if (paraBuf) {
        const pText = getString(decodeFields(paraBuf), 1);
        if (pText) parts.push(pText);
      }
      const codeBuf = getBytes(bf, 5);
      if (codeBuf) {
        const cf = decodeFields(codeBuf);
        const lang = getString(cf, 1);
        const code = getString(cf, 2) || getString(cf, 3);
        if (code) parts.push(safeCodeFence(code, lang));
      }
    }
  } catch {}
  return parts.join('\n\n').trim();
}

/** Extract text, thoughts, response_id, ToolConsentBlock, ImageGenerationBlock, and Canvas/ImmersiveArtifact blocks from ModelResponse protobuf. */
export function parseModelResponseBuf(buf: Buffer | Uint8Array): ModelResponseParsed {
  const fields = decodeFields(buf);
  const responseId = getString(fields, 1);
  const completeness = getVarint(fields, 19, 0); // 1=in_progress, 2=complete
  // Field 4 carries Google's clean span-free Markdown when finalized; field 2 carries streaming chunks (often with [span_N](start_span) grounding anchors).
  let text = getString(fields, 4);
  if (!text) {
    const textRespBuf = getBytes(fields, 2);
    if (textRespBuf) {
      try {
        const tf = decodeFields(textRespBuf);
        const parts = getFields(tf, 1)
          .filter((x): x is Extract<typeof x, { wireType: typeof WT_LEN }> => x.wireType === WT_LEN)
          .map((x) => x.value.toString('utf8'));
        if (parts.length) text = parts.join('');
      } catch {
        text = textRespBuf.toString('utf8');
      }
    }
  }
  if (!text) text = getString(fields, 7);
  if (text) text = stripJanusSpanTags(text, { streaming: completeness !== 2 });

  let thoughts = '';
  const thoughtBuf = getBytes(fields, 12);
  if (thoughtBuf) {
    try {
      const thf = decodeFields(thoughtBuf);
      const tparts = getFields(thf, 1)
        .filter((x): x is Extract<typeof x, { wireType: typeof WT_LEN }> => x.wireType === WT_LEN)
        .map((x) => x.value.toString('utf8'));
      if (tparts.length) {
        thoughts = tparts.join('\n');
      } else {
        // Fallback to Assistant_Mobile_Robin_Thoughts.thought_steps (field 3: 1=thought_header, 2=thought_body)
        const steps = getFields(thf, 3)
          .filter((x): x is Extract<typeof x, { wireType: typeof WT_LEN }> => x.wireType === WT_LEN)
          .map((x) => {
            try {
              const sf = decodeFields(x.value);
              return [getString(sf, 1), getString(sf, 2)].filter(Boolean).join('\n');
            } catch {
              return '';
            }
          })
          .filter(Boolean);
        if (steps.length) thoughts = steps.join('\n\n');
      }
    } catch {}
  }
  // Field 16 is Assistant_Mobile_Robin_StructuredThoughtHeader (1=title, 2=logo_uri, 3=progress)
  let thoughtHeader = '';
  const thHdrBuf = getBytes(fields, 16);
  if (thHdrBuf) {
    try {
      thoughtHeader = getString(decodeFields(thHdrBuf), 1);
    } catch {
      thoughtHeader = thHdrBuf.toString('utf8');
    }
  }
  // Field 5 is ROBINMessageTree -> repeated field 1 (ROBINBlockNode):
  //   f13 = toolConsentBlock, f21 = imageGenerationBlock, f47 = miniAppContentBlock, f62 = immersiveArtifactBlock
  const toolConsents: ToolConsentItem[] = [];
  const generatedImages: GeneratedImageItem[] = [];
  const blockTitlesById = new Map<string, { title: string; artifactType: number }>();
  const miniAppArtifacts: ImmersiveArtifactItem[] = [];
  const rcBuf = getBytes(fields, 5);
  if (rcBuf) {
    try {
      for (const blk of getFields(decodeFields(rcBuf), 1)) {
        if (blk.wireType !== WT_LEN) continue;
        const bf = decodeFields(blk.value);
        const tcBuf = getBytes(bf, 13);
        if (tcBuf) {
          const tcf = decodeFields(tcBuf);
          const idBuf = getBytes(tcf, 1);
          const dataBuf = getBytes(tcf, 3);
          const idf = idBuf ? decodeFields(idBuf) : [];
          const dataf = dataBuf ? decodeFields(dataBuf) : [];
          const toolId = getString(idf, 3) || getString(dataf, 1) || '';
          const toolName = getString(dataf, 2) || toolId || 'Connected App';
          let title = '';
          const dlgBuf = getBytes(dataf, 11);
          if (dlgBuf) {
            try {
              const inner = getBytes(decodeFields(dlgBuf), 1);
              if (inner) title = getString(decodeFields(inner), 2) || '';
            } catch {}
          }
          toolConsents.push({ toolId, toolName, title });
        }
        const igbBuf = getBytes(bf, 21);
        if (igbBuf) {
          try {
            const igf = decodeFields(igbBuf);
            for (const im of getFields(igf, 1)) {
              if (im.wireType !== WT_LEN) continue;
              const imf = decodeFields(im.value);
              let imageUrl = getString(imf, 1);
              let downloadUrl = getString(imf, 2);
              const downloadRequestPayload = getBytes(imf, 3) || undefined;
              const hasError = Boolean(getVarint(imf, 4, 0));
              const isPending = Boolean(getVarint(imf, 5, 0));
              const referenceId = getString(imf, 7);
              let mimeType = '';
              const faBuf = getBytes(imf, 8);
              if (faBuf) {
                try {
                  const faf = decodeFields(faBuf);
                  mimeType = getString(faf, 12) || getString(faf, 19) || '';
                  if (!imageUrl) imageUrl = getString(faf, 4);
                  const suBuf = getBytes(faf, 8);
                  if (suBuf) {
                    const suf = decodeFields(suBuf);
                    if (!downloadUrl) downloadUrl = getString(suf, 2);
                    if (!imageUrl) imageUrl = getString(suf, 3) || getString(suf, 1);
                  }
                } catch {}
              }
              const dfaBuf = getBytes(imf, 9);
              if (dfaBuf) {
                try {
                  const dfaf = decodeFields(dfaBuf);
                  if (!downloadUrl) downloadUrl = getString(dfaf, 4);
                  const suBuf = getBytes(dfaf, 8);
                  if (suBuf && !downloadUrl) downloadUrl = getString(decodeFields(suBuf), 2);
                } catch {}
              }
              let placeholderUrl = '';
              const cmBuf = getBytes(imf, 11);
              if (cmBuf) {
                try { placeholderUrl = getString(decodeFields(cmBuf), 1); } catch {}
              }
              let alt = '';
              const metaBuf = getBytes(imf, 12);
              if (metaBuf) {
                try { alt = getString(decodeFields(metaBuf), 2); } catch {}
              }
              if (imageUrl || downloadUrl || downloadRequestPayload?.length || isPending) {
                generatedImages.push({
                  imageUrl,
                  downloadUrl,
                  ...(downloadRequestPayload?.length ? { downloadRequestPayload } : {}),
                  placeholderUrl,
                  alt,
                  mimeType: mimeType || 'image/png',
                  referenceId,
                  isPending,
                  hasError,
                });
              }
            }
          } catch {}
        }
        const iabBuf = getBytes(bf, 62);
        if (iabBuf) {
          try {
            const iaf = decodeFields(iabBuf);
            const aid = getString(iaf, 1);
            const atitle = getString(iaf, 2);
            const atype = getVarint(iaf, 3, 0);
            if (aid) blockTitlesById.set(aid, { title: atitle, artifactType: atype });
          } catch {}
        }
        const miniBuf = getBytes(bf, 47);
        if (miniBuf) {
          try {
            const mf = decodeFields(miniBuf);
            const aid = getString(mf, 1);
            const html = getString(mf, 2);
            if (html) {
              miniAppArtifacts.push({
                artifactId: aid || `miniapp_${miniAppArtifacts.length}`,
                title: aid || 'MiniApp HTML',
                artifactType: 0,
                codeLanguage: 'html',
                isComplete: true,
                shareableText: '',
                fileContent: html,
              });
            }
          } catch {}
        }
      }
    } catch {}
  }

  // Field 13 is repeated ROBINParsedImmersiveArtifact (`parsedImmersiveArtifactsArray`)
  const immersiveArtifacts: ImmersiveArtifactItem[] = [];
  const seenArtIds = new Set<string>();
  for (const afEntry of getFields(fields, 13)) {
    if (afEntry.wireType !== WT_LEN) continue;
    try {
      const af = decodeFields(afEntry.value);
      const metaBuf = getBytes(af, 1);
      const metaF = metaBuf ? decodeFields(metaBuf) : [];
      const artifactId = getString(metaF, 1);
      const blkMeta = artifactId ? blockTitlesById.get(artifactId) : undefined;
      const artifactType = getVarint(metaF, 2, 0) || blkMeta?.artifactType || 0;
      const codeLanguage = getString(metaF, 13);
      const isComplete = Boolean(getVarint(af, 2, 0));
      const shareableText = getString(af, 4);
      const title = getString(af, 6) || blkMeta?.title || '';
      let fileContent = getString(af, 15);
      if (!fileContent && !shareableText) {
        const treeBuf = getBytes(af, 3);
        if (treeBuf) fileContent = extractTextFromMessageTree(treeBuf);
      }
      if (shareableText || fileContent) {
        if (artifactId) seenArtIds.add(artifactId);
        immersiveArtifacts.push({
          artifactId,
          title,
          artifactType,
          codeLanguage,
          isComplete,
          shareableText,
          fileContent,
        });
      }
    } catch {}
  }
  for (const ma of miniAppArtifacts) {
    if (!ma.artifactId || !seenArtIds.has(ma.artifactId)) {
      immersiveArtifacts.push(ma);
      if (ma.artifactId) seenArtIds.add(ma.artifactId);
    }
  }

  // Text-level fallback if Google ever emits a bare Connected-App consent prompt without populating ModelResponse.5.1[*].13
  if (!toolConsents.length && text) {
    const bareConsent = /^\s*(?:首先[，,]\s*您需要连接至\s*([^，,。.\n]+?)\s*[，,]\s*以打开该扩展[。.]?|Sure\.\s*First,\s*I'?ll\s+need\s+your\s+permission\s+to\s+turn\s+on\s+(?:the\s+)?([^.\n]+?)(?:\s+app)?\.?)\s*$/i.exec(text);
    if (bareConsent) {
      const appName = (bareConsent[1] || bareConsent[2] || 'Google Workspace').trim();
      toolConsents.push({ toolId: 'workspace_tool', toolName: appName, title: '' });
    }
  }

  return {
    responseId,
    text,
    thoughts,
    thoughtHeader,
    completeness,
    toolConsents,
    generatedImages,
    immersiveArtifacts,
  };
}

/** Normalize a Janus status narration / goal step into a clean concise search topic hint (or empty string if local-tool noise). */
export function cleanSearchHint(raw: unknown): string {
  let s = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  // Skip local-tool status spinners (`• Viewing...`, `• Editing...`, `• Running...`) and bare labels
  if (/^[•·\-*]/.test(s)) return '';
  if (/^(?:google\s*search|searching\s+the\s+web|thinking|working|viewing|editing|syncing|running|reading)\b\.?$/i.test(s)) return '';
  s = s.replace(/^(?:searching\s+(?:online|the\s+web)\s+for|searching\s+google\s+for|searching\s+for|looking\s+up|browsing\s+for)\s+/i, '').trim();
  s = s.replace(/^(?:正在)?(?:在线|联网|网上|网页)?(?:搜索|检索|查询|查找)(?:关于|有关)?\s*/u, '').trim();
  // Clean simple inline LaTeX math tokens like `$\pi_1$` that Janus sometimes emits in Chinese status narrations
  s = s.replace(/\$([^$]{1,40})\$/g, (_, inner: string) => inner.replace(/\\pi(?![a-zA-Z])/g, 'π').replace(/\\alpha(?![a-zA-Z])/g, 'α').replace(/\\beta(?![a-zA-Z])/g, 'β').replace(/\\gamma(?![a-zA-Z])/g, 'γ').replace(/\\delta(?![a-zA-Z])/g, 'δ').replace(/\\lambda(?![a-zA-Z])/g, 'λ').replace(/\\mu(?![a-zA-Z])/g, 'μ').replace(/\\sigma(?![a-zA-Z])/g, 'σ').replace(/\\theta(?![a-zA-Z])/g, 'θ').replace(/[{}]/g, ''));
  s = s.replace(/[.。]+$/, '').trim();
  if (!s || /^google\s*search$/i.test(s)) return '';
  return s.slice(0, 100);
}

const TRIVIAL_STATUS_SPINNER_RE = /^(?:running\s+command|viewing\s+file|reading\s+file|editing\s+file|writing\s+file|searching\s+files|searching\s+the\s+web|google\s*search|thinking|working|syncing|loading)\.?$/i;

function normalizeStatusKey(raw: unknown): string {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/[.。]+$/, '');
}

function cleanStatusPiece(raw: unknown): string {
  return String(raw || '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface StatusThoughtFormatter {
  format(ev: {
    text?: unknown;
    toolLabel?: unknown;
    narration?: unknown;
    goalStepText?: unknown;
    goalStepStatus?: unknown;
    stepTitle?: unknown;
    stepStatus?: unknown;
    title?: unknown;
    subtitle?: unknown;
  }): string;
  onMessageBoundary(): void;
}

/**
 * Stateful per-turn formatter & deduplicator converting Janus `status` events
 * (remy_processing_state narration, goal steps, titles, subtitles, step titles)
 * into clean, concise incremental thinking deltas suitable for ACP `agent_thought_chunk`.
 */
export function createStatusThoughtFormatter(): StatusThoughtFormatter {
  const seen = new Set<string>();
  let lastNarrationRaw = '';
  let hasContentInCurrentBlock = false;

  const remember = (s: string): void => {
    const k = normalizeStatusKey(s);
    if (!k) return;
    seen.add(k);
    if (seen.size > 400) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
  };

  const isNovel = (s: string): boolean => {
    const k = normalizeStatusKey(s);
    if (!k) return false;
    if (TRIVIAL_STATUS_SPINNER_RE.test(k)) return false;
    return !seen.has(k);
  };

  return {
    onMessageBoundary() {
      hasContentInCurrentBlock = false;
      lastNarrationRaw = '';
    },
    format(ev) {
      if (!ev || typeof ev !== 'object') return '';
      const narration = cleanStatusPiece(ev.narration);
      const title = cleanStatusPiece(ev.title);
      const subtitle = cleanStatusPiece(ev.subtitle);
      const goalStepText = cleanStatusPiece(ev.goalStepText);
      const goalStepStatus = Number(ev.goalStepStatus || 0);
      const stepTitle = cleanStatusPiece(ev.stepTitle);
      const fallbackText = cleanStatusPiece(ev.text);

      // Handle incremental prefix-extended narration without inserting extra newlines
      if (narration && lastNarrationRaw && narration.startsWith(lastNarrationRaw) && narration.length > lastNarrationRaw.length) {
        const suffix = narration.slice(lastNarrationRaw.length);
        lastNarrationRaw = narration;
        remember(narration);
        hasContentInCurrentBlock = true;
        return suffix;
      }

      const lines: string[] = [];

      // 1. High-level task title / subtitle (combine concisely when both are new)
      const novelTitle = title && isNovel(title);
      const novelSubtitle = subtitle && isNovel(subtitle);
      if (novelTitle && novelSubtitle && normalizeStatusKey(title) !== normalizeStatusKey(subtitle)) {
        lines.push(`${title} — ${subtitle}`);
        remember(title);
        remember(subtitle);
      } else {
        if (novelTitle) {
          lines.push(title);
          remember(title);
        }
        if (novelSubtitle) {
          lines.push(subtitle);
          remember(subtitle);
        }
      }

      // 2. Narration (highest-signal agentic reasoning between tool calls)
      if (narration) {
        if (isNovel(narration)) {
          lines.push(narration);
          remember(narration);
        }
        lastNarrationRaw = narration;
      }

      // 3. Goal step progress (avoid repeating completed step if subtitle/narration already summarized it)
      if (goalStepText && isNovel(goalStepText)) {
        if (goalStepStatus !== 2 || lines.length === 0) {
          lines.push(goalStepText);
        }
        remember(goalStepText);
      }

      // 4. Active tool step title (preserve alongside narration/goalStepText when distinct)
      if (stepTitle && isNovel(stepTitle)) {
        lines.push(stepTitle);
        remember(stepTitle);
      }

      // 5. Fallback text when structured fields were absent
      if (lines.length === 0 && fallbackText && isNovel(fallbackText)) {
        lines.push(fallbackText);
        remember(fallbackText);
      }

      if (lines.length === 0) return '';
      const chunk = lines.join('\n');
      const prefix = hasContentInCurrentBlock ? '\n' : '';
      hasContentInCurrentBlock = true;
      return `${prefix}${chunk}`;
    },
  };
}

/**
 * Construct `ProcessQueryInitialRequest` (field 1000 of `ProcessQueryRequest`).
 * Exported for unit testing and protocol parity verification.
 */
export function buildProcessQueryInitReq({
  reqMeta,
  turnToken,
  clientGenReq,
  reconnectAttempt = 0,
  contBuf = null,
  routingBuf = null,
}: {
  reqMeta: Buffer;
  turnToken: string;
  clientGenReq: Buffer;
  reconnectAttempt?: number;
  contBuf?: Buffer | null;
  routingBuf?: Buffer | null;
}): Buffer {
  return encodeMessage([
    fieldMessage(1, reqMeta),
    fieldMessage(2, [fieldString(1, turnToken)]),
    reconnectAttempt > 0 && contBuf ? fieldMessage(6, contBuf) : null,
    fieldVarint(7, 1), // enable_long_running_agency = true
    fieldVarint(8, reconnectAttempt > 0 ? 2 : 1), // 1=NEW_REQUEST, 2=RECONNECT_TO_EXISTING_TURN
    reconnectAttempt > 0 ? fieldVarint(9, reconnectAttempt) : null,
    reconnectAttempt > 0 && routingBuf ? fieldMessage(11, routingBuf) : null,
    fieldMessage(1001, [fieldMessage(1, clientGenReq)]), // ClientGenerateFeature
    fieldMessage(1004, Buffer.alloc(0)), // PrefetchInputFeature
    fieldMessage(1009, Buffer.alloc(0)), // RobinOpExecutionFeature
    fieldMessage(1010, Buffer.alloc(0)), // HalfCloseFeature
    fieldMessage(1013, Buffer.alloc(0)), // ClientToolsFeature
  ]);
}

export interface ProcessQueryReconnectClassification {
  reconnectStatus: number; // 0=unspecified, 1=reconnected, 2=session_not_found, 3=not_eligible
  errorKind: 'none' | 'already_completed' | 'session_not_found' | 'prefetch_mismatch';
}

/**
 * Decode `reconnect_status` from `ProcessQueryInitialResponse` (`ext1000` field 2) and classify
 * server gRPC 9 ResQue / Live reconnect error messages observed on `attempt>=1`.
 */
export function parseProcessQueryReconnectStatus(
  ext1000Buf: Buffer | Uint8Array | null | undefined,
  grpcStatus: number | null = null,
  grpcMessage = '',
): ProcessQueryReconnectClassification {
  let reconnectStatus = 0;
  if (ext1000Buf && ext1000Buf.length > 0) {
    try {
      reconnectStatus = getVarint(decodeFields(ext1000Buf), 2, 0);
    } catch {}
  }
  const msg = String(grpcMessage || '');
  if (reconnectStatus === 3 || (grpcStatus === 9 && /already completed/i.test(msg))) {
    return { reconnectStatus: reconnectStatus || 3, errorKind: 'already_completed' };
  }
  if (grpcStatus === 9 && /unknown prefetchId/i.test(msg)) {
    return { reconnectStatus, errorKind: 'prefetch_mismatch' };
  }
  if (
    reconnectStatus === 2 ||
    (grpcStatus === 9 && /(?:unknown turn uuid|no session found|RECONNECT_SESSION_UNKNOWN)/i.test(msg))
  ) {
    return { reconnectStatus: reconnectStatus || 2, errorKind: 'session_not_found' };
  }
  return { reconnectStatus, errorKind: 'none' };
}

/** Extract structured status/step/tool-invocation info from StatusUpdateResponse (field 6 of ClientGenerateResponse). */
export function parseStatusUpdateBuf(buf: Buffer | Uint8Array): StatusUpdateParsed | null {
  try {
    const f = decodeFields(buf);
    const out: StatusUpdateParsed = {
      text: '',
      stepTitle: '',
      toolLabel: '',
      toolProvider: '',
      toolAction: '',
      callId: '',
      stepId: '',
      stepStatus: 0,
      goalStepText: '',
      goalStepStatus: 0,
      narration: '',
      title: '',
      subtitle: '',
      tpProvider: '',
      tpText: '',
      tpState: 0,
    };
    const f2 = getBytes(f, 2); // tool_processing_state
    if (f2) {
      const tp = decodeFields(f2);
      out.tpProvider = getString(tp, 1);
      const tpMsg = getBytes(tp, 2);
      if (tpMsg) out.tpText = getString(decodeFields(tpMsg), 6);
      out.tpState = getVarint(tp, 3, 0); // 1=IN_PROGRESS, 4=COMPLETED
    }
    const f13 = getBytes(f, 13); // remy_processing_state
    if (f13) {
      const s = decodeFields(f13);
      out.narration = getString(s, 4).trim();
      if (!out.narration) {
        const f6 = getBytes(s, 6);
        if (f6) {
          try { out.narration = getString(decodeFields(f6), 1).trim(); } catch {}
        }
      }
      out.title = getString(s, 9).trim();
      out.subtitle = getString(s, 10).trim();
      const step1 = getBytes(s, 1); // active step tool invocation (contains unique callId in f10!)
      if (step1) {
        const sf = decodeFields(step1);
        out.stepTitle = getString(sf, 1).trim();
        out.stepStatus = getVarint(sf, 4, 0); // 1=IN_PROGRESS, 2=COMPLETED
        out.toolLabel = getString(sf, 5).trim();
        out.stepId = getString(sf, 9);
        out.callId = getString(sf, 10);
        const f8 = getBytes(sf, 8);
        if (f8) {
          const f81 = getBytes(decodeFields(f8), 1);
          if (f81) {
            const tf = decodeFields(f81);
            out.toolProvider = getString(tf, 1);
            out.toolAction = getString(tf, 2);
          }
        }
      }
      const step3 = getBytes(s, 3); // goal step progress
      if (step3) {
        const gs = decodeFields(step3);
        out.goalStepStatus = getVarint(gs, 2, 0); // 1=IN_PROGRESS, 2=COMPLETED
        out.goalStepText = getString(gs, 3).trim();
      }
      // Preserve narration & goalStepText even when step1 is present (never discard narration/goalStepText!)
      out.text = out.narration || out.stepTitle || out.goalStepText || out.subtitle || out.title || out.toolLabel;
    }
    if (!out.text && out.tpText) out.text = out.tpText;
    const hasSignal = !!(
      out.text ||
      out.stepTitle ||
      out.callId ||
      out.tpProvider ||
      out.narration ||
      out.goalStepText ||
      out.title ||
      out.subtitle
    );
    return hasSignal ? out : null;
  } catch {
    return null;
  }
}

/**
 * Official Gemini.app `RobinService/AbortGeneration` (`ClientAbortGenerationRequest`):
 * field 1 = identifiers (ConversationIdentifiers: 1=conversationId, 2=requestId),
 * field 2 = request_routing (optional), field 3 = partial_response_already_presented, field 4 = metadata.
 */
async function abortGeneration(
  h2: ManagedHttp2Session,
  {
    conversationId,
    requestId,
    routingBuf = null,
    partialPresented = false,
    accessToken,
    reqMeta,
  }: {
    conversationId: string;
    requestId: string;
    routingBuf?: Buffer | null;
    partialPresented?: boolean;
    accessToken: string;
    reqMeta: Buffer;
  },
): Promise<UnaryGrpcResult | null> {
  if (!conversationId || !requestId || !h2?.isUsable?.()) return null;
  const payload = encodeMessage([
    fieldMessage(1, [fieldString(1, conversationId), fieldString(2, requestId)]),
    routingBuf ? fieldBytes(2, routingBuf) : null,
    partialPresented ? fieldVarint(3, 1) : null,
    fieldMessage(4, reqMeta),
  ]);
  return await unaryGrpc(h2, {
    path: '/assistant.mobile.robin.RobinService/AbortGeneration',
    payload,
    accessToken,
    timeoutMs: 15000,
  });
}

export interface DecodedConversationTurn {
  text: string;
  thoughts: string;
  thoughtHeader: string;
  responseId: string;
  completeness: number;
  toolConsents: ToolConsentItem[];
  generatedImages: GeneratedImageItem[];
  immersiveArtifacts: ImmersiveArtifactItem[];
}

/** Decode a raw `RobinService/GetConversationTurn` protobuf response into a structured turn snapshot. */
export function decodeConversationTurnResponse(payload: Buffer | Uint8Array | null | undefined): DecodedConversationTurn | null {
  if (!payload?.length) return null;
  const top = decodeFields(payload);
  const turnBuf = getBytes(top, 1);
  if (!turnBuf) return null;
  const turn = decodeFields(turnBuf);
  const respBuf = getBytes(turn, 4);
  if (!respBuf) return null;
  const resp = decodeFields(respBuf);
  const mrBuf = getBytes(resp, 1);
  if (!mrBuf) return null;
  const mr = parseModelResponseBuf(mrBuf);
  const mrFields = decodeFields(mrBuf);
  const mdText = stripJanusSpanTags(mr.text || getString(mrFields, 4) || '', { streaming: false });
  return {
    text: mdText,
    thoughts: mr.thoughts || '',
    thoughtHeader: mr.thoughtHeader || '',
    responseId: mr.responseId || getString(mrFields, 1) || '',
    completeness: mr.completeness || 0,
    toolConsents: mr.toolConsents || [],
    generatedImages: mr.generatedImages || [],
    immersiveArtifacts: mr.immersiveArtifacts || [],
  };
}

/** Fetch a saved turn's final ModelResponse via official RobinService/GetConversationTurn (ResQue final-text recovery). */
async function fetchConversationTurnText(
  h2: ManagedHttp2Session,
  {
    conversationId,
    requestId,
    accessToken,
    reqMeta,
  }: {
    conversationId: string;
    requestId: string;
    accessToken: string;
    reqMeta: Buffer;
  },
): Promise<DecodedConversationTurn | null> {
  if (!conversationId || !requestId) return null;
  // Verified via ROBINClientGetConversationTurnRequest GPBDescriptor:
  //   1=conversationId, 2=requestId, 4=rendererPreferences{1=generateMessageTree}, 6=metadata(ROBINRequestMetadata)
  const payload = encodeMessage([
    fieldString(1, conversationId),
    fieldString(2, requestId),
    fieldMessage(4, [fieldVarint(1, 1)]),
    fieldMessage(6, reqMeta),
  ]);
  const r = await unaryGrpc(h2, {
    path: '/assistant.mobile.robin.RobinService/GetConversationTurn',
    payload,
    accessToken,
    timeoutMs: 12000,
  });
  if (r.grpcStatus !== 0 || !r.payload?.length) return null;
  return decodeConversationTurnResponse(r.payload);
}

/**
 * Execute one full streaming turn via Janus (`RobinService/ProcessQuery` + `GeminiNotifyService/ExecuteRemoteTools`).
 * - Default `mode = 'task'`: FEATURE_MODE_JANUS_REMY (41) with local Mac tool execution on `cwd`.
 * - `mode = 'cloud-task'`: FEATURE_MODE_REMY (40) in Google's cloud Linux container.
 * - `mode = 'chat'`: direct streaming chat.
 * When `transport` is provided (from `createGemTransport`), reuses the persistent locked egress + HTTP/2 session
 * just like official Gemini.app.
 */
export async function runGemTurn({
  root,
  account,
  egressId = null,
  profileId = null,
  transport = null,
  prompt,
  attachments = [],
  cwd = process.cwd(),
  connectedFolders = null,
  bootstrapFiles = [],
  bundledMcpServers = [],
  skillDeclarations = [],
  toolDeclarations = [],
  mcpRegistry = null,
  mode = 'task',
  model = 'neon',
  effort = 'high',
  conversationId = '',
  parentRequestId = '',
  parentResponseId = '',
  temporary = false,
  onEvent = null,
  signal = null,
  log = null,
  priorCommandLabels = null,
  toolEnv = null,
  beforeToolExecute = null,
  timeoutMs = 180 * 60 * 1000,
  proactiveRolloverMs = 0,
  reconnectPollIntervalMs = 8000,
}: GemTurnOptions): Promise<GemTurnResult> {
  if (signal?.aborted) throw new Error('aborted');
  const workDir = resolve(cwd || process.cwd());
  const folderList = Array.isArray(connectedFolders) && connectedFolders.length
    ? [...new Set([workDir, ...connectedFolders.map((p) => resolve(p))])]
    : [workDir];
  const deviceName = getNativeMacDeviceName();
  const modelObj = resolveGemModel(model);
  const effortObj = resolveGemEffort(effort);
  const isLocalTask = mode === 'task';
  const isCloudTask = mode === 'cloud-task';
  const featureModeNum = isLocalTask
    ? FEATURE_MODE_JANUS_REMY
    : isCloudTask
      ? FEATURE_MODE_REMY
      : mode === 'deep-research'
        ? FEATURE_MODE_DEEP_RESEARCH
        : mode === 'canvas'
          ? FEATURE_MODE_IMMERSIVE_COMPOSER
          : mode === 'google-search'
            ? FEATURE_MODE_GOOGLE_SEARCH
            : 0;

  const runtime = new LocalToolRuntime({
    root,
    cwd: workDir,
    connectedFolders: folderList,
    signal,
    priorCommandLabels,
    extraEnv: toolEnv,
    mcpRegistry,
    beforeToolExecute,
    onEvent: (ev) => onEvent?.(ev),
  });

  const ownTransport = !transport;
  const activeTransport = transport || createGemTransport({ root, account, egressId, profileId, log });

  let pq: BidiGrpcStream | null = null;
  let ert: BidiGrpcStream | null = null;

  try {
    let committedOnServer = false;
    const runAttempt = async (forceReconnect: boolean): Promise<GemTurnResult> => {
      if (signal?.aborted) throw new Error('aborted');
      // If the previous turn on this conversation was just aborted/steered, wait for its server-side
      // AbortGeneration RPC to settle BEFORE launching the new ProcessQuery (prevents late AbortGeneration
      // from killing the new steered turn with eod=true, comp=2, textLen=0!).
      const pendingAb = activeTransport.pendingAbort;
      if (pendingAb) {
        const waitT0 = Date.now();
        gemStreamLog(account, conversationId || '', 'turn_wait_pending_abort');
        let onSigAbort: (() => void) | null = null;
        let waitTimer: ReturnType<typeof setTimeout> | null = null;
        try {
          await Promise.race([
            pendingAb.catch(() => {}),
            new Promise<void>((r) => { waitTimer = setTimeout(r, 15500); waitTimer.unref?.(); }),
            ...(signal ? [new Promise<never>((_, rej) => {
              if (signal.aborted) return rej(new Error('aborted'));
              onSigAbort = () => rej(new Error('aborted'));
              signal.addEventListener('abort', onSigAbort, { once: true });
            })] : []),
          ]);
        } finally {
          if (waitTimer) clearTimeout(waitTimer);
          if (signal && onSigAbort) signal.removeEventListener('abort', onSigAbort);
        }
        gemStreamLog(account, conversationId || '', `turn_wait_pending_abort_done ms=${Date.now() - waitT0}`);
        if (signal?.aborted) throw new Error('aborted');
      }
      let { auth, egress, h2, accessToken, effEgress } = await activeTransport.ensureReady({ forceReconnect, signal });
      if (signal?.aborted) throw new Error('aborted');

      // 1. Ensure Janus ToS accepted (no-op after first time)
      await ensureJanusTos(h2, {
        root,
        account,
        accessToken,
        timeZone: egress.timezone,
        languageCode: 'en-US',
        clientInstanceId: auth.clientInstanceId,
      });
      if (signal?.aborted) throw new Error('aborted');

      const hasActiveMcp = (bundledMcpServers?.length || 0) > 0;
      const reqMeta = buildRequestMetadata({
        includeCaps: true,
        includeMcpCaps: hasActiveMcp,
        languageCode: 'en-US',
        interfaceLocale: 'en-US',
        timeZone: egress.timezone,
        bardModeId: modelObj?.bardModeId || '',
        clientInstanceId: auth.clientInstanceId,
      });
      const desktopInfo = buildDesktopDeviceInfo({
        deviceId: auth.deviceId,
        deviceName,
        connectedFolders: folderList,
        bootstrapFiles,
        bundledMcpServers,
        skillDeclarations,
        toolDeclarations,
        includeMcpCaps: hasActiveMcp,
      });

      // 2. Register Mac device once per persistent H2 session (or when folders/bootstrap/MCP/skills change)
      if (isLocalTask) {
        const shortHash = (s: string | undefined): string =>
          createHash('sha256').update(String(s || '')).digest('hex').slice(0, 12);
        const regKey = JSON.stringify({
          f: folderList,
          b: (bootstrapFiles || []).map((bf) => `${bf.filename}:${bf.mtimeMs || 0}:${shortHash(bf.content)}`),
          m: (bundledMcpServers || []).map((s) => `${s.serverId}:${s.tools?.length || 0}`),
          s: (skillDeclarations || []).map((sk) => `${sk.namespace}:${sk.name}:${shortHash(sk.content)}`),
          t: (toolDeclarations || []).map((td) => td.name),
        });
        accessToken = await activeTransport.ensureDeviceRegistered({
          h2,
          egress,
          auth,
          accessToken,
          effEgress,
          reqMeta,
          desktopInfo,
          regKey,
          signal,
        });
        if (signal?.aborted) throw new Error('aborted');
      }

      // 2b. Upload any user-attached images/files to Scotty strictly through locked egress
      const refreshScottyToken = async (): Promise<string> => {
        const refreshed = await activeTransport.ensureReady({ forceRefreshToken: true, signal });
        accessToken = refreshed.accessToken;
        return accessToken;
      };
      const queryAttachmentFields: Buffer[] = [];
      for (const att of Array.isArray(attachments) ? attachments : []) {
        if (signal?.aborted) throw new Error('aborted');
        if (!att?.bytes?.length) continue;
        const blobId = await uploadToScotty({
          egress,
          accessToken,
          refreshAccessToken: refreshScottyToken,
          bytes: att.bytes,
          mimeType: att.mimeType || 'image/png',
          fileName: att.fileName || 'image.png',
          signal,
        });
        queryAttachmentFields.push(
          fieldMessage(3, buildUserQueryAttachment({
            blobId,
            mimeType: att.mimeType || 'image/png',
            fileName: att.fileName || 'image.png',
            fileType: att.fileType || 1,
          })),
        );
      }
      if (signal?.aborted) throw new Error('aborted');

      // 3. Build ClientGenerateRequest + ProcessQueryInitialRequest
      const identifiersMsg =
        conversationId
          ? fieldMessage(4, [
              fieldString(1, conversationId),
              parentRequestId ? fieldString(2, parentRequestId) : null,
              parentResponseId ? fieldString(3, parentResponseId) : null,
            ])
          : null;

      const remoteTargetMsg = isLocalTask
        ? fieldMessage(51, [
            fieldString(1, auth.deviceId),
            fieldString(2, deviceName),
            fieldMessage(3, desktopInfo),
            fieldVarint(5, 1), // is_local_session = true
          ])
        : null;

      const desktopContextMsg = isLocalTask
        ? fieldMessage(16, [
            fieldMessage(
              1033, // assistant.mobile.robin.device_context.DesktopDeviceContext.ext
              buildDesktopDeviceContext({
                connectedFolders: folderList,
                bootstrapFiles,
                bundledMcpServers,
              }),
            ),
          ])
        : null;

      const isAutoModel = modelObj?.id === 'auto';
      const clientGenReq = encodeMessage([
        fieldMessage(1, [fieldString(1, prompt), ...queryAttachmentFields]), // UserQuery { text, attachments }
        identifiersMsg,
        fieldVarint(5, 1), // enable_token_streaming = true
        fieldMessage(8, [fieldVarint(1, 1)]), // ROBINRendererPreferences { generate_message_tree = true } -> unlocks ImageGenerationBlock & ImmersiveArtifactBlock
        fieldMessage(13, reqMeta),
        desktopContextMsg,
        fieldVarint(18, 1), // ROBIN_MODE_CLASSIC
        fieldVarint(21, 1), // return_request_routing_early = true (required for ResQue stream rollover!)
        featureModeNum ? fieldVarint(26, featureModeNum) : null,
        temporary ? fieldVarint(31, 1) : null,
        modelObj?.category ? fieldVarint(47, modelObj.category) : null,
        !isAutoModel && effortObj?.level ? fieldVarint(48, effortObj.level) : null,
        (isLocalTask || isCloudTask) ? fieldVarint(49, 1) : null, // is_agent_chat
        remoteTargetMsg,
        !isAutoModel ? fieldVarint(59, 1) : null, // is_first_request_after_manual_picker_override
      ]);

      const turnToken = randomUUID();
      const buildInitReq = ({
        reconnectAttempt = 0,
        contBuf = null,
        routingBuf = null,
      }: {
        reconnectAttempt?: number;
        contBuf?: Buffer | null;
        routingBuf?: Buffer | null;
      } = {}): Buffer =>
        buildProcessQueryInitReq({
          reqMeta,
          turnToken,
          clientGenReq,
          reconnectAttempt,
          contBuf,
          routingBuf,
        });

      let activeConvId = conversationId || '';
      let activeReqId = '';
      let activeRespId = '';
      let activeModelLabel = modelObj?.name || 'Auto';
      let lastText = '';
      let rawLastText = '';
      let lastThoughts = '';
      let lastStatusSig = '';
      let latestSearchHint = '';
      const emitThoughtsIfChanged = (incomingThoughts: string, incomingHeader = ''): void => {
        if (!incomingThoughts || incomingThoughts === lastThoughts) return;
        const delta = incomingThoughts.startsWith(lastThoughts)
          ? incomingThoughts.slice(lastThoughts.length)
          : incomingThoughts;
        lastThoughts = incomingThoughts;
        if (delta) onEvent?.({ type: 'thinking', delta, full: incomingThoughts, header: incomingHeader });
      };
      let activeServerSearch: { callId: string; query: string } | null = null;
      let wsFallbackSeq = 0;
      const seenServerSearchCalls = new Set<string>();
      const closeActiveServerSearch = (summary = ''): void => {
        if (!activeServerSearch) return;
        const doneSearch = activeServerSearch;
        activeServerSearch = null;
        onEvent?.({
          type: 'web_search_end',
          callId: doneSearch.callId,
          query: doneSearch.query || latestSearchHint || '',
          summary,
        });
      };
      let ertConnected = false;
      let ertSessionComplete = false;
      let ertStaleCompletes = 0;
      let turnErtInFlight = 0;
      let sawAnyMessage = false;
      let sawEndOfData = false;
      let lastCompleteness = 0; // 1=in_progress, 2=complete
      let lastToolConsents: ToolConsentItem[] = [];
      let lastGeneratedImages: GeneratedImageItem[] = [];
      let lastImmersiveArtifacts: ImmersiveArtifactItem[] = [];
      let lastActionCardUrl = '';
      let savedContBuf: Buffer | null = null;
      let savedRoutingBuf: Buffer | null = null;

      const mergeGeneratedImages = (incoming: GeneratedImageItem[] | undefined): void => {
        if (!incoming?.length) return;
        const byKey = new Map<string, GeneratedImageItem>();
        for (const prev of lastGeneratedImages) {
          const k = prev.placeholderUrl || prev.referenceId || prev.imageUrl || String(byKey.size);
          byKey.set(k, prev);
        }
        for (const item of incoming) {
          const k = item.placeholderUrl || item.referenceId || item.imageUrl || String(byKey.size);
          const existing = byKey.get(k);
          if (!existing || (existing.isPending && !item.isPending) || (!existing.downloadRequestPayload && item.downloadRequestPayload) || (!existing.imageUrl && item.imageUrl)) {
            byKey.set(k, item);
          }
        }
        lastGeneratedImages = [...byKey.values()];
      };
      const mergeImmersiveArtifacts = (incoming: ImmersiveArtifactItem[] | undefined): void => {
        if (!incoming?.length) return;
        const byKey = new Map<string, ImmersiveArtifactItem>();
        for (const prev of lastImmersiveArtifacts) {
          const k = prev.artifactId || prev.title || String(byKey.size);
          byKey.set(k, prev);
        }
        for (const item of incoming) {
          const k = item.artifactId || item.title || String(byKey.size);
          const existing = byKey.get(k);
          const prevLen = existing ? (existing.fileContent.length + existing.shareableText.length) : 0;
          const nextLen = item.fileContent.length + item.shareableText.length;
          if (!existing || (item.isComplete && !existing.isComplete) || nextLen >= prevLen) {
            byKey.set(k, item);
          }
        }
        lastImmersiveArtifacts = [...byKey.values()];
      };

      const notifyConvIds = (): void => {
        if (!activeConvId) return;
        onEvent?.({
          type: 'conversation_id',
          conversationId: activeConvId,
          requestId: activeReqId,
          responseId: activeRespId,
        });
      };

      const ERT_PROACTIVE_ROLLOVER_MS = 180 * 1000; // Official Gemini.app RemoteControl proactive rollover watchdog
      let ertReconnects = 0;
      const handledCallIds = new Map<string, HandledCallEntry>(); // callId -> { status: 'inflight'|'done', responseMsg } (dedup ERT redeliveries across rollovers)
      let ertRolloverTimer: ReturnType<typeof setTimeout> | null = null;
      let ertDoneTimer: ReturnType<typeof setTimeout> | null = null;
      let notifyErtDone: (() => void) | null = null;
      const clearErtTimer = (): void => {
        if (ertRolloverTimer) {
          clearTimeout(ertRolloverTimer);
          ertRolloverTimer = null;
        }
      };
      const clearErtDoneTimer = (): void => {
        if (ertDoneTimer) {
          clearTimeout(ertDoneTimer);
          ertDoneTimer = null;
        }
      };
      const scheduleErtEnsureRetry = (why: string, isProactive = false, delayMs: number | null = null): void => {
        if (ertSessionComplete || sawEndOfData || signal?.aborted || !activeConvId) return;
        const waitMs = delayMs ?? (isProactive ? 100 : 350);
        setTimeout(async () => {
          if (ertSessionComplete || sawEndOfData || signal?.aborted || !activeConvId || ertConnected) return;
          try {
            const needH2 = !h2?.isUsable?.() || (!isProactive && ertReconnects >= 2);
            const authErr = /grpc=16\b/i.test(String(why));
            if (needH2 || authErr) {
              ({ auth, egress, h2, accessToken, effEgress } = await activeTransport.ensureReady({ forceReconnect: needH2, forceRefreshToken: authErr, signal }));
            }
            if (!ertSessionComplete && !sawEndOfData && !signal?.aborted && activeConvId && h2?.isUsable?.() && !ertConnected) {
              connectErt(activeConvId, isProactive ? 'proactive-rollover' : (needH2 ? 'h2-reconnect' : 'reconnect'));
            }
          } catch (recErr) {
            gemStreamLog(account, activeConvId, `ert_reconnect_ensure_err err=${(recErr as Error | null)?.message || recErr}`);
            if (!ertSessionComplete && !sawEndOfData && !signal?.aborted && activeConvId && ertReconnects < 50) {
              ertReconnects++;
              activeTransport.dropH2();
              scheduleErtEnsureRetry('retry-after-ensure-err', false, 1000 * Math.min(ertReconnects, 5));
            }
          }
        }, waitMs).unref?.();
      };
      const connectErt = (sessionKey: string, reason = 'init'): void => {
        if (!isLocalTask || ertConnected || !sessionKey || ertSessionComplete || sawEndOfData || signal?.aborted) return;
        ertConnected = true;
        clearErtTimer();
        let curErt: BidiGrpcStream;
        try {
          curErt = openBidiGrpc(h2, {
            path: '/assistant.mobile.robin.notify.GeminiNotifyService/ExecuteRemoteTools',
            accessToken,
          });
        } catch (openErr) {
          ertConnected = false;
          gemStreamLog(account, sessionKey, `ert_open_err reason=${reason} err=${(openErr as Error | null)?.message || openErr}`);
          if (ertReconnects < 50) {
            ertReconnects++;
            activeTransport.dropH2();
            scheduleErtEnsureRetry('open-err', false, 400);
          }
          return;
        }
        ert = curErt;
        let ertInFlight = 0;
        let ertRolloverDue = false;
        let ertClosingForRollover = false;
        let ertDrainingStale = false;
        let ertAckAt = 0;
        let ertSawToolCallOnThisStream = false;
        gemStreamLog(account, sessionKey, `ert_connect reason=${reason} reconnects=${ertReconnects}`);

        const executeErtRollover = (why: string): void => {
          if (ert !== curErt || ertClosingForRollover || ertSessionComplete || sawEndOfData || signal?.aborted) return;
          ertClosingForRollover = true;
          clearErtTimer();
          gemStreamLog(account, activeConvId || sessionKey, `ert_proactive_rollover why=${why}`);
          try { curErt.halfClose(); } catch {}
          // Ensure prompt reconnect even if halfClose lingers
          setTimeout(() => {
            if (ert === curErt) {
              try { curErt.cancel(); } catch {}
              scheduleErtReconnect(`proactive-rollover(${why})`, true);
            }
          }, 600).unref?.();
        };

        const scheduleErtReconnect = (why: string, isProactive = false): void => {
          if (ert !== curErt) return;
          ert = null;
          clearErtTimer();
          ertConnected = false;
          if (ertSessionComplete || sawEndOfData || signal?.aborted || !activeConvId) {
            gemStreamLog(account, activeConvId || sessionKey, `ert_stopped why=${why} complete=${ertSessionComplete} eod=${sawEndOfData}`);
            return;
          }
          if (!isProactive) {
            if (ertReconnects >= 50) {
              gemStreamLog(account, activeConvId, `ert_max_reconnects why=${why}`);
              return;
            }
            ertReconnects++;
          }
          gemStreamLog(account, activeConvId, `ert_reconnect proactive=${isProactive} #${ertReconnects} why=${why}`);
          onEvent?.({ type: 'warning', message: `ExecuteRemoteTools reconnecting (#${ertReconnects}): ${why}` });
          scheduleErtEnsureRetry(why, isProactive);
        };

        ertRolloverTimer = setTimeout(() => {
          if (ert !== curErt || ertSessionComplete || sawEndOfData || signal?.aborted) return;
          if (ertInFlight > 0) {
            ertRolloverDue = true;
            gemStreamLog(account, activeConvId || sessionKey, `ert_rollover_deferred inFlight=${ertInFlight}`);
          } else {
            executeErtRollover('watchdog');
          }
        }, ERT_PROACTIVE_ROLLOVER_MS);
        ertRolloverTimer.unref?.();

        curErt.onMessage(async (buf) => {
          try {
            const ef = decodeFields(buf);
            const connRespBuf = getBytes(ef, 1);
            if (connRespBuf) {
              ertAckAt = Date.now();
              const connected = getVarint(decodeFields(connRespBuf), 1, 0);
              gemStreamLog(account, activeConvId || sessionKey, `ert_connected_ack connected=${connected}`);
            }
            const toolCallBuf = getBytes(ef, 2);
            if (toolCallBuf) {
              // Matches official Gemini.app: "[RemoteControl] Stream already closing for rollover, leaving tool call for reconnect"
              if (ertClosingForRollover || ertDrainingStale) {
                gemStreamLog(account, activeConvId || sessionKey, `ert_defer_tool_closing why=${ertClosingForRollover ? 'rollover' : 'stale-drain'}`);
              } else if (sawEndOfData && (rawLastText.length > 0 || lastText.length > 0) && !lastToolConsents.length) {
                gemStreamLog(account, activeConvId || sessionKey, `ert_drop_after_eod textLen=${rawLastText.length || lastText.length}`);
              } else {
                ertSawToolCallOnThisStream = true;
                committedOnServer = true;
                ertReconnects = 0; // Healthy tool dispatch resets reactive reconnect budget
                ertInFlight++;
                turnErtInFlight++;
                try {
                  const callFields = getFields(decodeFields(toolCallBuf), 1);
                  const responseMsgs: Buffer[] = [];
                  for (const cf of callFields) {
                    if (cf.wireType !== WT_LEN) continue;
                    const f = decodeFields(cf.value);
                    const name = getString(f, 1);
                    const callId = getString(f, 2);
                    // Drop tool calls redelivered from an immediately preceding aborted/steered turn on the same conversation!
                    if (callId && activeTransport.abortedCallIds?.has(callId)) {
                      gemStreamLog(account, activeConvId || sessionKey, `ert_drop_aborted_call name=${name} callId=${callId.slice(0, 12)}`);
                      const cancelResp = fieldMessage(1, [
                        fieldString(1, name),
                        fieldString(2, callId),
                        fieldMessage(3, encodeProtoStruct({ error: 'Previous turn was aborted by user.' })),
                      ]);
                      responseMsgs.push(cancelResp);
                      continue;
                    }
                    if (callId && handledCallIds.has(callId)) {
                      const prev = handledCallIds.get(callId);
                      gemStreamLog(account, activeConvId || sessionKey, `ert_dedup_call name=${name} callId=${callId.slice(0, 12)} state=${prev?.status}`);
                      if (prev?.status === 'done' && prev.responseMsg) responseMsgs.push(prev.responseMsg);
                      continue;
                    }
                    if (callId) {
                      handledCallIds.set(callId, { status: 'inflight', name, responseMsg: null });
                      if (handledCallIds.size > 500) {
                        const oldest = handledCallIds.keys().next().value;
                        if (oldest !== undefined) handledCallIds.delete(oldest);
                      }
                    }
                    const argsBuf = getBytes(f, 3);
                    const args = argsBuf ? decodeProtoStruct(argsBuf) : {};
                    // Local Mac tool execution: close any open server WebSearch card & clear stale search hint so local narrations never leak into a later WebSearch
                    closeActiveServerSearch();
                    latestSearchHint = '';
                    const execRes = await runtime.execute(name, args);
                    if (signal?.aborted) return;
                    let attachmentField: Buffer | null = null;
                    let payloadObj: Record<string, unknown>;
                    const resRec = execRes.ok && execRes.result && typeof execRes.result === 'object'
                      ? (execRes.result as { _attachment?: ToolAttachmentPayload })
                      : null;
                    if (execRes.ok && resRec?._attachment) {
                      const att = resRec._attachment;
                      try {
                        const blobId = await uploadToScotty({
                          egress,
                          accessToken,
                          refreshAccessToken: refreshScottyToken,
                          bytes: att.bytes,
                          mimeType: att.mimeType,
                          fileName: att.fileName,
                          signal,
                        });
                        attachmentField = fieldMessage(4, buildUserQueryAttachment({
                          blobId,
                          mimeType: att.mimeType,
                          fileName: att.fileName,
                          fileType: att.fileType,
                        }));
                        payloadObj = {
                          result: `Attached ${att.mimeType} (${att.bytes.length} bytes) from ${att.path} for visual inspection.`,
                        };
                      } catch (upErr) {
                        payloadObj = { error: `Failed to upload attachment ${att.path}: ${(upErr as Error | null)?.message || String(upErr)}` };
                      }
                    } else {
                      payloadObj = execRes.ok ? { result: execRes.result } : { error: execRes.error };
                    }
                    const structBuf = encodeProtoStruct(payloadObj);
                    const respMsg = fieldMessage(1, [
                      fieldString(1, name),
                      fieldString(2, callId),
                      fieldMessage(3, structBuf),
                      attachmentField,
                    ]);
                    if (callId) handledCallIds.set(callId, { status: 'done', responseMsg: respMsg });
                    responseMsgs.push(respMsg);
                  }
                  if (responseMsgs.length) {
                    // If ERT is mid-rollover or mid-reconnect when a tool finishes, wait briefly for a writable ERT stream!
                    for (let w = 0; w < 120 && (!ert || (ert === curErt && ertClosingForRollover)) && !ertSessionComplete && !sawEndOfData && !signal?.aborted; w++) {
                      await new Promise((r) => setTimeout(r, 50));
                    }
                    const liveErt = (ert && !(ert === curErt && ertClosingForRollover)) ? ert : null;
                    if (liveErt) {
                      try {
                        liveErt.send(encodeMessage([fieldMessage(2, responseMsgs), fieldMessage(4, reqMeta)]));
                      } catch (sendErr) {
                        gemStreamLog(account, activeConvId || sessionKey, `ert_send_err err=${(sendErr as Error | null)?.message || sendErr}`);
                      }
                    } else {
                      gemStreamLog(account, activeConvId || sessionKey, 'ert_send_skipped_no_stream');
                    }
                  }
                } finally {
                  ertInFlight = Math.max(0, ertInFlight - 1);
                  turnErtInFlight = Math.max(0, turnErtInFlight - 1);
                  if (ertRolloverDue && ertInFlight === 0) {
                    executeErtRollover('deferred-after-tool');
                  }
                }
              }
            }
            if (getField(ef, 3)) {
              // Ignore stale RemoteToolSessionComplete drained from an immediately preceding aborted/previous turn
              // (arrives <1s after ert_connected_ack with zero tools executed and no model output yet).
              const ackAgeMs = ertAckAt ? (Date.now() - ertAckAt) : 0;
              const isStaleDrain = !ertSawToolCallOnThisStream && handledCallIds.size === 0 && rawLastText.length === 0 && lastText.length === 0 && lastCompleteness === 0 && ackAgeMs < 1000 && ertStaleCompletes < 2;
              if (isStaleDrain) {
                ertStaleCompletes++;
                ertDrainingStale = true;
                gemStreamLog(account, activeConvId || sessionKey, `ert_stale_complete_ignored #${ertStaleCompletes} ackAgeMs=${ackAgeMs} comp=${lastCompleteness}`);
                try { curErt.halfClose(); } catch {}
                return;
              }
              ertSessionComplete = true;
              clearErtTimer();
              gemStreamLog(account, activeConvId || sessionKey, 'ert_session_complete');
              try { curErt.halfClose(); } catch {}
              // If ProcessQuery doesn't finish streaming within 5s of ert_session_complete (when no text arrived yet)
              // or 12s (if text is still streaming) or 20s (if comp===0 & no tools yet), finish cleanly and recover via GetConversationTurn!
              clearErtDoneTimer();
              const waitMs = (rawLastText.length > 0 || lastText.length > 0) ? 12000 : (lastCompleteness === 0 && handledCallIds.size === 0 ? 20000 : 5000);
              ertDoneTimer = setTimeout(() => {
                if (!sawEndOfData && !signal?.aborted) {
                  gemStreamLog(account, activeConvId || sessionKey, 'ert_complete_watchdog_fired');
                  try { notifyErtDone?.(); } catch {}
                }
              }, waitMs);
              ertDoneTimer.unref?.();
            }
          } catch (err) {
            onEvent?.({ type: 'warning', message: `ExecuteRemoteTools handler error: ${(err as Error | null)?.message || String(err)}` });
          }
        });
        curErt.onEnd((info) => {
          scheduleErtReconnect(`end grpc=${info.grpcStatus} ${info.grpcMessage || ''}`, ertClosingForRollover || ertDrainingStale);
        });
        curErt.onError((err) => {
          scheduleErtReconnect(`error ${err.message}`, ertClosingForRollover || ertDrainingStale);
        });
        curErt.send(
          encodeMessage([
            fieldMessage(1, [fieldString(1, sessionKey), fieldString(2, auth.deviceId)]),
            fieldMessage(4, reqMeta),
          ]),
        );
      };

      // Matching official Gemini.app: start ERT eagerly on normal follow-up turns,
      // but defer ERT until ProcessQuery returns the new turn's requestId right after a steer/abort!
      const deferErtPostAbort = !!activeTransport.lastTurnAborted;
      activeTransport.lastTurnAborted = false;
      if (isLocalTask && activeConvId && !deferErtPostAbort) connectErt(activeConvId);

      // 4. ProcessQuery bidi stream loop with official Gemini.app ResQue stream rollover + active GetConversationTurn fallback!
      // On attempt=0, avoid prematurely cancelling a healthy streaming ProcessQuery at 145s (Google closes cleanly via
      // end_of_data or its own ~180-240s deadline); on attempt>=1, pair RECONNECT_TO_EXISTING_TURN with an active
      // GetConversationTurn poller whenever no ext1003 frames arrive so long turns never stall for 145s silently.
      const envRolloverMs = Number(process.env.HACHIMI_PQ_ROLLOVER_MS || 0);
      const explicitRolloverMs =
        Number.isFinite(proactiveRolloverMs) && proactiveRolloverMs > 0
          ? proactiveRolloverMs
          : (Number.isFinite(envRolloverMs) && envRolloverMs > 0 ? envRolloverMs : 0);
      const ATTEMPT0_PROACTIVE_ROLLOVER_MS = explicitRolloverMs || 285 * 1000;
      const RECONNECT_PROACTIVE_ROLLOVER_MS = explicitRolloverMs || 60 * 1000;
      const effectivePollIntervalMs = Math.max(1000, Number(reconnectPollIntervalMs) || 8000);
      const MAX_ROLLOVERS = 80;
      const MAX_PQ_AUTH_REFRESHES = 2;
      const MAX_PQ_INTERNAL_RETRIES = 3;
      const MAX_PQ_SESSION_NOT_FOUND_RETRIES = 6;
      let pqAuthRefreshes = 0;
      let pqInternalRetries = 0;
      let pqSessionNotFoundRetries = 0;
      const turnDeadlineAt = Date.now() + timeoutMs;

      const applyRecoveredTurnSnapshot = (
        snap: {
          text: string;
          thoughts: string;
          thoughtHeader: string;
          responseId: string;
          completeness: number;
          toolConsents: ToolConsentItem[];
          generatedImages: GeneratedImageItem[];
          immersiveArtifacts: ImmersiveArtifactItem[];
        } | null,
      ): { textGrew: boolean; complete: boolean } => {
        if (!snap) return { textGrew: false, complete: false };
        if (snap.toolConsents?.length) lastToolConsents = snap.toolConsents;
        if (snap.generatedImages?.length) mergeGeneratedImages(snap.generatedImages);
        if (snap.immersiveArtifacts?.length) mergeImmersiveArtifacts(snap.immersiveArtifacts);
        if (snap.thoughts) emitThoughtsIfChanged(snap.thoughts, snap.thoughtHeader || '');
        if (snap.responseId && snap.responseId !== activeRespId) {
          activeRespId = snap.responseId;
          notifyConvIds();
        }
        let textGrew = false;
        if (snap.text && snap.text.length > rawLastText.length) {
          textGrew = true;
          rawLastText = snap.text;
          const cardOnly = ACTION_CARD_URL_ONLY_RE.exec(snap.text);
          if (cardOnly) {
            lastActionCardUrl = cardOnly[1];
            lastText = snap.text;
          } else {
            lastActionCardUrl = '';
            const cleanSnap = trimTextBeforePendingPlaceholder(snap.text);
            if (!lastToolConsents.length && cleanSnap) {
              const transition = diffStreamTextTransition(lastText, cleanSnap);
              if (transition.action === 'delta') {
                lastText = transition.full;
                onEvent?.({ type: 'text_delta', delta: transition.delta, full: transition.full });
              } else if (transition.action === 'replace') {
                lastText = transition.full;
                onEvent?.({ type: 'text_replace', full: transition.full });
              }
            }
          }
        }
        if (snap.completeness === 2) {
          lastCompleteness = 2;
          sawEndOfData = true;
          ertSessionComplete = true;
          return { textGrew, complete: true };
        }
        return { textGrew, complete: false };
      };

      let settleAbort: (() => void) | null = null;
      const onAbort = (): void => {
        activeTransport.lastTurnAborted = true;
        runtime.cleanup();
        // Record any in-flight tool callIds on the shared transport so a steered next turn won't re-execute them,
        // and send cancelled ToolResponses + halfClose (not RST_STREAM) so the frames reach Google before AbortGeneration!
        const cancelMsgs: Buffer[] = [];
        for (const [cid, entry] of handledCallIds) {
          if (entry?.status === 'inflight') {
            activeTransport.markAbortedCallId?.(cid);
            cancelMsgs.push(fieldMessage(1, [
              fieldString(1, entry.name || 'run_command'),
              fieldString(2, cid),
              fieldMessage(3, encodeProtoStruct({ error: 'Turn aborted by user.' })),
            ]));
          }
        }
        if (cancelMsgs.length && ert) {
          try { ert.send(encodeMessage([fieldMessage(2, cancelMsgs), fieldMessage(4, reqMeta)])); } catch {}
          try { ert.halfClose(); } catch {}
        } else {
          try { ert?.cancel(); } catch {}
        }
        try { pq?.cancel(); } catch {}
        try { settleAbort?.(); } catch {}
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          throw new Error('aborted');
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const runOneStream = (reconnectAttempt: number): Promise<StreamStepResult> => new Promise((resolveStream, rejectStream) => {
        if (signal?.aborted) return rejectStream(new Error('aborted'));
        const remMs = turnDeadlineAt - Date.now();
        if (remMs <= 0) return rejectStream(new Error(`gem turn timed out after ${timeoutMs}ms`));

        const curPq = openBidiGrpc(h2, { path: '/assistant.mobile.robin.RobinService/ProcessQuery', accessToken });
        pq = curPq;

        let settled = false;
        let rollingOver = false;
        let reconnectStatus = 0; // 1=SESSION_RECONNECTED, 2=SESSION_NOT_FOUND, 3=NOT_ELIGIBLE
        let streamMsgs = 0;
        let streamExt1003Data = 0;
        let rolloverTimer: ReturnType<typeof setTimeout> | null = null;
        let pollTimer: ReturnType<typeof setTimeout> | null = null;
        let pollInFlight = false;
        const stopPoller = (): void => {
          if (pollTimer) {
            clearTimeout(pollTimer);
            pollTimer = null;
          }
        };
        const finishStream = (val: StreamStepResult | Error, isErr = false): void => {
          if (settled) return;
          settled = true;
          clearTimeout(turnTimer);
          if (rolloverTimer) clearTimeout(rolloverTimer);
          stopPoller();
          if (notifyErtDone === onErtDone) notifyErtDone = null;
          if (isErr) rejectStream(val);
          else resolveStream(val as StreamStepResult);
        };
        const onErtDone = (): void => {
          if (settled || sawEndOfData) return;
          try { curPq.cancel(); } catch {}
          finishStream({ outcome: 'done', reason: 'ert-complete-watchdog', msgs: streamMsgs, rs: reconnectStatus });
        };
        notifyErtDone = onErtDone;
        settleAbort = () => finishStream(new Error('aborted'), true);

        const turnTimer = setTimeout(() => {
          onAbort();
          finishStream(new Error(`gem turn timed out after ${timeoutMs}ms`), true);
        }, remMs);

        // Active GetConversationTurn progress poller during attempt>=1 silent reconnect windows:
        // streams partial text/thoughts and finishes promptly on completeness===2 without waiting for rollover timeout.
        const scheduleReconnectPoll = (): void => {
          if (settled || reconnectAttempt <= 0 || streamExt1003Data > 0 || sawEndOfData || signal?.aborted) return;
          stopPoller();
          pollTimer = setTimeout(async () => {
            pollTimer = null;
            if (settled || streamExt1003Data > 0 || sawEndOfData || signal?.aborted || pollInFlight) return;
            if (!activeConvId || !activeReqId || !h2?.isUsable?.()) {
              scheduleReconnectPoll();
              return;
            }
            pollInFlight = true;
            try {
              const snap = await fetchConversationTurnText(h2, {
                conversationId: activeConvId,
                requestId: activeReqId,
                accessToken,
                reqMeta,
              });
              if (settled || signal?.aborted) return;
              const applied = applyRecoveredTurnSnapshot(snap);
              if (applied.complete) {
                gemStreamLog(account, activeConvId, `pq_reconnect_poll_complete attempt=${reconnectAttempt} textLen=${rawLastText.length} thoughtsLen=${lastThoughts.length}`);
                try { curPq.cancel(); } catch {}
                finishStream({ outcome: 'done', reason: 'reconnect-poll-complete', msgs: streamMsgs, rs: reconnectStatus, grpc: 0 });
                return;
              }
            } catch {} finally {
              pollInFlight = false;
            }
            scheduleReconnectPoll();
          }, effectivePollIntervalMs);
          pollTimer.unref?.();
        };
        if (reconnectAttempt > 0) scheduleReconnectPoll();

        // Proactive rollover watchdog: keep attempt=0 alive through active streaming; roll over attempt>=1 on shorter cadence.
        let textDeferredOnce = false;
        const triggerProactiveRollover = (): void => {
          if (settled || signal?.aborted || sawEndOfData || lastCompleteness === 2 || ertSessionComplete) return;
          if (!savedContBuf && !activeConvId) return;
          // If final answer text is already actively streaming, grant one 20s grace window so we don't clip the reply
          if ((rawLastText.length > 0 || lastText.length > 0) && !textDeferredOnce && (turnDeadlineAt - Date.now()) > 25000) {
            textDeferredOnce = true;
            rolloverTimer = setTimeout(triggerProactiveRollover, 20000);
            rolloverTimer.unref?.();
            return;
          }
          rollingOver = true;
          try { curPq.cancel(); } catch {}
          finishStream({ outcome: 'rollover', reason: 'proactive-deadline', msgs: streamMsgs, rs: reconnectStatus });
        };
        const baseRolloverMs = reconnectAttempt === 0 ? ATTEMPT0_PROACTIVE_ROLLOVER_MS : RECONNECT_PROACTIVE_ROLLOVER_MS;
        const effectiveRolloverDelay = explicitRolloverMs > 0
          ? Math.min(explicitRolloverMs, Math.max(1000, remMs - 1000))
          : Math.min(baseRolloverMs, Math.max(30000, remMs - 5000));
        rolloverTimer = setTimeout(triggerProactiveRollover, effectiveRolloverDelay);
        rolloverTimer.unref?.();

        curPq.onMessage((buf) => {
          sawAnyMessage = true;
          committedOnServer = true;
          streamMsgs++;
          try {
            const top = decodeFields(buf);
            if (reconnectAttempt > 0 && streamMsgs <= 3) {
              gemStreamLog(account, activeConvId, `pq_reconnect_msg attempt=${reconnectAttempt} #${streamMsgs} fields=${top.map((x) => x.field).join(',')} bytes=${buf.length}`);
            }
            const ext1000 = getBytes(top, 1000);
            if (ext1000) {
              const { reconnectStatus: rs } = parseProcessQueryReconnectStatus(ext1000);
              if (rs) reconnectStatus = rs;
              if (rs === 1) {
                pqSessionNotFoundRetries = 0;
              } else if (reconnectAttempt > 0 && rs === 3) {
                // Match official Gemini.app RobinProcessQueryStreamer.swift:
                // ": Server rejected reconnect (.notEligibleToReconnect); cancelled RPC"
                gemStreamLog(account, activeConvId, `pq_reconnect_rejected attempt=${reconnectAttempt} rs=3`);
                try { curPq.cancel(); } catch {}
                return finishStream({ outcome: 'done', reason: 'not-eligible-to-reconnect(rs=3)', msgs: streamMsgs, rs: 3, grpc: 0 });
              } else if (reconnectAttempt > 0 && rs === 2) {
                // Match official Gemini.app RobinProcessQueryStreamer.swift:
                // ": Server rejected reconnect (.sessionNotFoundToReconnect); cancelled RPC" (retryable with cap)
                pqSessionNotFoundRetries++;
                gemStreamLog(account, activeConvId, `pq_reconnect_rejected attempt=${reconnectAttempt} rs=2 retries=${pqSessionNotFoundRetries}`);
                try { curPq.cancel(); } catch {}
                if (pqSessionNotFoundRetries <= MAX_PQ_SESSION_NOT_FOUND_RETRIES) {
                  return finishStream({
                    outcome: 'rollover',
                    reason: `session-not-found-retry(#${pqSessionNotFoundRetries})`,
                    delayMs: 1200 * Math.min(pqSessionNotFoundRetries, 3),
                    msgs: streamMsgs,
                    rs: 2,
                    grpc: 0,
                  });
                }
                return finishStream({ outcome: 'done', reason: 'session-not-found-exhausted(rs=2)', msgs: streamMsgs, rs: 2, grpc: 0 });
              }
            }
            const ext1016 = getBytes(top, 1016);
            if (ext1016) {
              const rb = getBytes(decodeFields(ext1016), 1);
              if (rb?.length) savedRoutingBuf = rb;
            }
            const ext1014 = getBytes(top, 1014);
            if (ext1014) {
              const inner = getBytes(decodeFields(ext1014), 1);
              if (inner?.length) savedContBuf = inner;
              const cid = inner ? getString(decodeFields(inner), 1) : '';
              if (cid && cid !== activeConvId) {
                activeConvId = cid;
                notifyConvIds();
                if (isLocalTask && !ertConnected) connectErt(cid);
              }
            }
            const ext1003 = getBytes(top, 1003);
            if (ext1003) {
              pqSessionNotFoundRetries = 0;
              const sFields = decodeFields(ext1003);
              const dataBuf = getBytes(sFields, 1);
              if (dataBuf) {
                streamExt1003Data++;
                stopPoller();
                const cgr = decodeFields(dataBuf);
                const idBuf = getBytes(cgr, 2);
                if (idBuf) {
                  const idf = decodeFields(idBuf);
                  const cid = getString(idf, 1);
                  const rid = getString(idf, 2);
                  let idChanged = false;
                  if (cid && cid !== activeConvId) {
                    activeConvId = cid;
                    idChanged = true;
                    if (isLocalTask && !ertConnected) connectErt(cid);
                  }
                  if (rid && rid !== activeReqId) {
                    activeReqId = rid;
                    idChanged = true;
                    if (isLocalTask && activeConvId && !ertConnected) connectErt(activeConvId, 'deferred-post-abort');
                  }
                  if (idChanged) notifyConvIds();
                }
                const dispModel = getString(cgr, 52);
                if (dispModel && dispModel !== 'Legacy') activeModelLabel = dispModel;

                const statusBuf = getBytes(cgr, 6);
                if (statusBuf) {
                  const st = parseStatusUpdateBuf(statusBuf);
                  if (st) {
                    const isGoogleSearchStep =
                      (st.toolProvider === 'google' && st.toolAction === 'search') ||
                      (/^google\s*search$/i.test(st.toolLabel) && Boolean(st.callId || st.stepId));
                    const isLocalOrOtherToolStep =
                      turnErtInFlight > 0 ||
                      (Boolean(st.toolProvider) && st.toolProvider !== 'google') ||
                      (Boolean(st.toolLabel) && !/^google\s*search$/i.test(st.toolLabel));
                    if (!isLocalOrOtherToolStep) {
                      const hintCandidate = cleanSearchHint(st.narration) || cleanSearchHint(st.goalStepText) || cleanSearchHint(st.subtitle);
                      if (hintCandidate) latestSearchHint = hintCandidate;
                    }
                    if (isGoogleSearchStep) {
                      const callKey = st.callId || st.stepId;
                      if (st.stepStatus === 2) {
                        if (activeServerSearch?.callId === callKey) closeActiveServerSearch(st.subtitle || '');
                      } else if (callKey && !seenServerSearchCalls.has(callKey)) {
                        closeActiveServerSearch();
                        seenServerSearchCalls.add(callKey);
                        const q = cleanSearchHint(st.stepTitle || st.text) || latestSearchHint;
                        latestSearchHint = '';
                        activeServerSearch = { callId: callKey, query: q };
                        onEvent?.({ type: 'web_search_start', callId: callKey, query: q });
                      }
                    } else if (st.tpProvider === 'google') {
                      if (st.tpState === 4) {
                        closeActiveServerSearch();
                      } else if (st.tpState === 1 && !activeServerSearch) {
                        const callKey = `ws_tp_${++wsFallbackSeq}`;
                        const q = cleanSearchHint(st.tpText) || latestSearchHint;
                        latestSearchHint = '';
                        activeServerSearch = { callId: callKey, query: q };
                        onEvent?.({ type: 'web_search_start', callId: callKey, query: q });
                      }
                    }

                    const statusSig = JSON.stringify([
                      st.narration,
                      st.goalStepText,
                      st.goalStepStatus,
                      st.stepTitle,
                      st.stepStatus,
                      st.title,
                      st.subtitle,
                      st.text,
                      st.toolLabel,
                    ]);
                    if ((st.text || st.narration || st.goalStepText || st.stepTitle || st.title || st.subtitle) && statusSig !== lastStatusSig) {
                      lastStatusSig = statusSig;
                      onEvent?.({
                        type: 'status',
                        text: st.text,
                        toolLabel: st.toolLabel || '',
                        ...(st.narration ? { narration: st.narration } : {}),
                        ...(st.goalStepText ? { goalStepText: st.goalStepText, goalStepStatus: st.goalStepStatus } : {}),
                        ...(st.stepTitle ? { stepTitle: st.stepTitle, stepStatus: st.stepStatus } : {}),
                        ...(st.title ? { title: st.title } : {}),
                        ...(st.subtitle ? { subtitle: st.subtitle } : {}),
                      });
                    }
                  }
                }

                for (const mrf of getFields(cgr, 1)) {
                  if (mrf.wireType !== WT_LEN) continue;
                  const mr = parseModelResponseBuf(mrf.value);
                  if (mr.completeness) lastCompleteness = mr.completeness;
                  if (mr.responseId && mr.responseId !== activeRespId) {
                    activeRespId = mr.responseId;
                    notifyConvIds();
                  }
                  if (mr.toolConsents?.length) {
                    lastToolConsents = mr.toolConsents;
                    gemStreamLog(account, activeConvId, `tool_consent_intercept tools=${mr.toolConsents.map((c) => `${c.toolId}:${c.toolName}`).join(',')}`);
                    onEvent?.({ type: 'tool_consent', consents: mr.toolConsents, text: mr.text || '' });
                  }
                  if (mr.generatedImages?.length) mergeGeneratedImages(mr.generatedImages);
                  if (mr.immersiveArtifacts?.length) mergeImmersiveArtifacts(mr.immersiveArtifacts);
                  if (mr.thoughts) {
                    emitThoughtsIfChanged(mr.thoughts, mr.thoughtHeader || '');
                  }
                  if (mr.text && mr.text !== rawLastText) {
                    closeActiveServerSearch();
                    rawLastText = mr.text;
                    const cardOnly = ACTION_CARD_URL_ONLY_RE.exec(mr.text);
                    if (cardOnly) {
                      // Hold bare server confirmation card placeholder URL off live stream so gem-runner can auto-confirm & continue cleanly.
                      lastActionCardUrl = cardOnly[1];
                      lastText = mr.text;
                      gemStreamLog(account, activeConvId, `action_card_intercept url=${lastActionCardUrl}`);
                    } else if (lastToolConsents.length) {
                      // Hold raw English ToolConsentBlock prompt ("Sure. First, I'll need your permission...")
                      // off the live stream so gem-runner can seamlessly auto-decline & continue without UI flicker.
                      lastText = mr.text;
                    } else {
                      lastActionCardUrl = '';
                      const streamSafe = trimTextBeforePendingPlaceholder(mr.text);
                      if (streamSafe) {
                        const transition = diffStreamTextTransition(lastText, streamSafe);
                        if (transition.action === 'delta') {
                          lastText = transition.full;
                          onEvent?.({ type: 'text_delta', delta: transition.delta, full: transition.full });
                        } else if (transition.action === 'replace') {
                          lastText = transition.full;
                          onEvent?.({ type: 'text_replace', full: transition.full });
                        }
                      }
                    }
                  }
                }
              }
              if (getField(sFields, 2)) {
                const trulyDone = !isLocalTask || ertSessionComplete || lastCompleteness === 2 || ((rawLastText.length > 0 || lastText.length > 0) && lastCompleteness !== 1);
                if (trulyDone) {
                  sawEndOfData = true;
                  try { ert?.halfClose(); } catch {}
                } else {
                  // Matches official Gemini.app: "[Stream] ProcessQuery complete, keeping ExecuteRemoteTools session alive"
                  gemStreamLog(account, activeConvId, `pq_eod_kept_ert_alive comp=${lastCompleteness} ertDone=${ertSessionComplete} textLen=${lastText.length}`);
                }
              }
            }
          } catch (err) {
            gemStreamLog(account, activeConvId, `pq_parse_err err=${(err as Error | null)?.message || err}`);
            onEvent?.({ type: 'warning', message: `ProcessQuery parse note: ${(err as Error | null)?.message || String(err)}` });
          }
        });

        curPq.onEnd((info) => {
          if (rollingOver) {
            pqInternalRetries = 0;
            return finishStream({ outcome: 'rollover', reason: 'proactive-deadline', msgs: streamMsgs, rs: reconnectStatus, grpc: info.grpcStatus });
          }
          if (signal?.aborted) return finishStream(new Error('aborted'), true);
          const msg = String(info.grpcMessage || '');
          const endReconn = parseProcessQueryReconnectStatus(null, info.grpcStatus, msg);
          const effRs = reconnectStatus || endReconn.reconnectStatus;
          // Turn already completed or non-Remy prefetch mismatch on reconnect -> recover cleanly via GetConversationTurn!
          if (reconnectAttempt > 0 && (effRs === 3 || endReconn.errorKind === 'already_completed' || endReconn.errorKind === 'prefetch_mismatch')) {
            return finishStream({ outcome: 'done', reason: `${endReconn.errorKind === 'prefetch_mismatch' ? 'prefetch-mismatch-recover' : 'already-completed'}(rs=${effRs},grpc=${info.grpcStatus})`, msgs: streamMsgs, rs: effRs, grpc: info.grpcStatus });
          }
          // Server says session not found yet (retryable during failover/rollover, capped so evicted turns recover cleanly)
          if (reconnectAttempt > 0 && (effRs === 2 || endReconn.errorKind === 'session_not_found')) {
            pqSessionNotFoundRetries++;
            if (pqSessionNotFoundRetries <= MAX_PQ_SESSION_NOT_FOUND_RETRIES) {
              return finishStream({ outcome: 'rollover', reason: `session-not-found-retry(#${pqSessionNotFoundRetries})`, delayMs: 1200 * Math.min(pqSessionNotFoundRetries, 3), msgs: streamMsgs, rs: 2, grpc: info.grpcStatus });
            }
            return finishStream({ outcome: 'done', reason: 'session-not-found-exhausted(rs=2)', msgs: streamMsgs, rs: 2, grpc: info.grpcStatus });
          }
          // Stream hit deadline / closed cleanly or with DEADLINE_EXCEEDED(4) / UNAVAILABLE(14) / UNAUTHENTICATED(16) / INTERNAL(13) / UNKNOWN(2) / null BEFORE end_of_data!
          const incomplete = !sawEndOfData && lastCompleteness !== 2 && !ertSessionComplete;
          if (incomplete && info.grpcStatus === 16 && (savedContBuf || activeConvId) && pqAuthRefreshes < MAX_PQ_AUTH_REFRESHES) {
            pqAuthRefreshes++;
            return finishStream({
              outcome: 'rollover',
              reason: `unauthenticated-refresh(#${pqAuthRefreshes})`,
              forceRefreshToken: true,
              delayMs: 300,
              msgs: streamMsgs,
              rs: reconnectStatus,
              grpc: info.grpcStatus,
            });
          }
          if (incomplete && (savedContBuf || activeConvId) && (info.grpcStatus === 13 || info.grpcStatus === 2) && pqInternalRetries < MAX_PQ_INTERNAL_RETRIES) {
            pqInternalRetries++;
            return finishStream({
              outcome: 'rollover',
              reason: `transient-internal-retry(#${pqInternalRetries},grpc=${info.grpcStatus})`,
              forceReconnect: true,
              delayMs: 1500 * pqInternalRetries,
              msgs: streamMsgs,
              rs: reconnectStatus,
              grpc: info.grpcStatus,
            });
          }
          const canRollover = incomplete && (savedContBuf || activeConvId) && (
            info.grpcStatus === 0 || info.grpcStatus === null || info.grpcStatus === 4 || info.grpcStatus === 14
          );
          if (canRollover) {
            if (info.grpcStatus === 0) pqInternalRetries = 0;
            return finishStream({ outcome: 'rollover', reason: `stream-ended-incomplete(grpc=${info.grpcStatus})`, delayMs: info.grpcStatus ? 800 : 200, msgs: streamMsgs, rs: reconnectStatus, grpc: info.grpcStatus });
          }
          if (info.grpcStatus !== null && info.grpcStatus !== 0) {
            const err: GemGrpcError = new Error(`ProcessQuery gRPC ${info.grpcStatus}: ${msg || 'failed'}`);
            err.grpcStatus = info.grpcStatus;
            err.sawAnyMessage = sawAnyMessage;
            return finishStream(err, true);
          }
          finishStream({ outcome: 'done', reason: 'stream-end', msgs: streamMsgs, rs: reconnectStatus, grpc: info.grpcStatus });
        });

        curPq.onError((err) => {
          if (rollingOver) return finishStream({ outcome: 'rollover', reason: 'proactive-deadline' });
          if (signal?.aborted) return finishStream(new Error('aborted'), true);
          const incomplete = !sawEndOfData && lastCompleteness !== 2 && !ertSessionComplete;
          if (incomplete && (savedContBuf || activeConvId)) {
            return finishStream({ outcome: 'rollover', reason: `stream-error(${err.message})`, delayMs: 800 });
          }
          const gErr: GemGrpcError = err;
          gErr.sawAnyMessage = sawAnyMessage;
          finishStream(gErr, true);
        });

        const initPayload = buildInitReq({
          reconnectAttempt,
          contBuf: savedContBuf || (activeConvId ? encodeMessage([fieldString(1, activeConvId)]) : null),
          routingBuf: savedRoutingBuf,
        });
        curPq.send(encodeMessage([fieldMessage(1000, initPayload)]));
        if (reconnectAttempt === 0) {
          curPq.send(encodeMessage([fieldMessage(1007, [fieldString(1, prompt)])]));
        }
        curPq.send(encodeMessage([fieldMessage(1007, [fieldMessage(2, Buffer.alloc(0))])]));
        curPq.halfClose();
      });

      try {
        gemStreamLog(account, activeConvId, `turn_start mode=${mode} model=${modelObj?.id} turnToken=${turnToken.slice(0, 8)}`);
        for (let attempt = 0; attempt <= MAX_ROLLOVERS; attempt++) {
          let step: StreamStepResult;
          try {
            if (attempt > 0 && !h2.isUsable?.()) {
              ({ auth, egress, h2, accessToken, effEgress } = await activeTransport.ensureReady({ forceReconnect: true, signal }));
              ertConnected = false;
              if (isLocalTask && activeConvId) connectErt(activeConvId, 'h2-reconnect');
            }
            step = await runOneStream(attempt);
          } catch (stepErr) {
            const gStepErr = stepErr as GemGrpcError | null;
            if (signal?.aborted || !(attempt > 0 || sawAnyMessage) || !(savedContBuf || activeConvId)) {
              if (gStepErr && typeof gStepErr === 'object' && (sawAnyMessage || committedOnServer)) gStepErr.sawAnyMessage = true;
              throw stepErr;
            }
            gemStreamLog(account, activeConvId, `pq_rollover_step_err attempt=${attempt} err=${gStepErr?.message || stepErr}`);
            step = {
              outcome: 'rollover',
              reason: `rollover-open-err(${gStepErr?.message || 'h2'})`,
              delayMs: 600,
              forceReconnect: true,
              forceRefreshToken: gStepErr?.grpcStatus === 16,
            };
          }
          gemStreamLog(account, activeConvId, `pq_step attempt=${attempt} outcome=${step.outcome} reason=${step.reason || '-'} msgs=${step.msgs ?? '-'} rs=${step.rs ?? '-'} grpc=${step.grpc ?? '-'} eod=${sawEndOfData} comp=${lastCompleteness} ertDone=${ertSessionComplete} textLen=${lastText.length}`);
          if (step.outcome === 'done') break;
          if (attempt >= MAX_ROLLOVERS) {
            gemStreamLog(account, activeConvId, `pq_max_rollovers_reached max=${MAX_ROLLOVERS} comp=${lastCompleteness} ertDone=${ertSessionComplete} textLen=${lastText.length}`);
            break;
          }
          if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
          if (signal?.aborted) throw new Error('aborted');
          // Ensure OAuth2 accessToken stays fresh across long multi-rollover turns, and
          // transparently reconnect H2 (and re-attach ExecuteRemoteTools) if H2 dropped mid-rollover.
          const needH2Reconnect = !h2.isUsable?.() || !!step.forceReconnect;
          try {
            ({ auth, egress, h2, accessToken, effEgress } = await activeTransport.ensureReady({
              forceReconnect: needH2Reconnect,
              forceRefreshToken: !!step.forceRefreshToken,
              signal,
            }));
          } catch (ensErr) {
            if (signal?.aborted) throw ensErr;
            gemStreamLog(account, activeConvId, `pq_rollover_ensure_retry attempt=${attempt} err=${(ensErr as Error | null)?.message || ensErr}`);
            activeTransport.dropH2();
            await new Promise((r) => setTimeout(r, 800));
            ({ auth, egress, h2, accessToken, effEgress } = await activeTransport.ensureReady({
              forceReconnect: true,
              forceRefreshToken: !!step.forceRefreshToken,
              signal,
            }));
          }
          if (needH2Reconnect) {
            ertConnected = false;
            if (isLocalTask && activeConvId) connectErt(activeConvId, 'h2-reconnect');
          }
          // Official Gemini.app async-handoff polling safety net: on each rollover after attempt=0,
          // check GetConversationTurn so even if ert_session_complete was missed during an ERT reconnect gap,
          // we still emit any thoughts/partial text and detect completeness===2 cleanly!
          if (attempt >= 1 && activeConvId && activeReqId && !ertSessionComplete) {
            try {
              const poll = await fetchConversationTurnText(h2, {
                conversationId: activeConvId,
                requestId: activeReqId,
                accessToken,
                reqMeta,
              });
              const applied = applyRecoveredTurnSnapshot(poll);
              if (applied.complete) {
                gemStreamLog(account, activeConvId, `pq_rollover_poll_complete attempt=${attempt} textLen=${rawLastText.length} thoughtsLen=${lastThoughts.length}`);
                break;
              }
            } catch {}
          }
        }

        // Official ResQue final-turn recovery: if the turn ended without full text or with unresolved
        // image_generation_content / immersive_entry_chip placeholders, pull the persisted final
        // ModelResponse from RobinService/GetConversationTurn!
        const hasPendingImgPlaceholder = /googleusercontent\.com\/(?:image_generation_content|generated_image_content)\//i.test(rawLastText) && !lastGeneratedImages.some((i) => !i.isPending && !i.hasError && (i.imageUrl || i.downloadUrl || i.downloadRequestPayload?.length));
        const hasPendingCanvasPlaceholder = /googleusercontent\.com\/immersive_entry_chip\//i.test(rawLastText) && !lastImmersiveArtifacts.some((a) => Boolean(a.fileContent || a.shareableText));
        if ((!rawLastText || !sawEndOfData || hasPendingImgPlaceholder || hasPendingCanvasPlaceholder) && activeConvId && activeReqId && !signal?.aborted) {
          let stableCount = 0;
          for (let tryIdx = 0; tryIdx < 6; tryIdx++) {
            try {
              if (!h2.isUsable?.()) {
                ({ auth, egress, h2, accessToken, effEgress } = await activeTransport.ensureReady({ forceReconnect: true, signal }));
              }
              const rec = await fetchConversationTurnText(h2, {
                conversationId: activeConvId,
                requestId: activeReqId,
                accessToken,
                reqMeta,
              });
              const applied = applyRecoveredTurnSnapshot(rec);
              if (applied.textGrew) {
                stableCount = 0;
                gemStreamLog(account, activeConvId, `turn_recovered_via_get_turn try=${tryIdx} comp=${rec?.completeness ?? 0} textLen=${rec?.text.length ?? 0} thoughtsLen=${lastThoughts.length} imgs=${rec?.generatedImages.length ?? 0} arts=${rec?.immersiveArtifacts.length ?? 0}`);
                if (applied.complete) break;
              } else if (rawLastText.length > 0 || lastGeneratedImages.length > 0 || lastImmersiveArtifacts.length > 0) {
                stableCount++;
                if (applied.complete || stableCount >= 2) break;
              }
            } catch (recErr) {
              gemStreamLog(account, activeConvId, `turn_recover_err try=${tryIdx} err=${(recErr as Error | null)?.message || recErr}`);
            }
            if (tryIdx < 5) await new Promise((r) => setTimeout(r, 1500));
          }
        }

        // If ProcessQuery was cut short by an unauthorized cloud-app ToolConsentBlock while a parallel local Mac tool
        // was already running on ERT, wait briefly (<= 3s) for that local tool to finish so its result is carried forward!
        if (lastToolConsents.length && turnErtInFlight > 0 && !signal?.aborted) {
          const waitUntil = Date.now() + 3000;
          while (turnErtInFlight > 0 && Date.now() < waitUntil && !signal?.aborted) {
            await new Promise((r) => setTimeout(r, 80));
          }
        }

        // Download any generated images strictly through the account's locked egress bridge into ~/Pictures/hachimi-share/gem-gen/
        const readyImages = lastGeneratedImages.filter((im) => !im.isPending && !im.hasError && (im.imageUrl || im.downloadUrl || im.downloadRequestPayload?.length));
        const downloadedImages: DownloadedGeneratedImage[] = [];
        if (readyImages.length && !signal?.aborted) {
          for (const item of readyImages) {
            const dl = await downloadGeneratedImage({
              h2,
              egress,
              accessToken,
              refreshAccessToken: refreshScottyToken,
              reqMeta,
              item,
              temporary,
              signal,
            });
            downloadedImages.push(dl);
            gemStreamLog(
              account,
              activeConvId,
              dl.localPath
                ? `gen_image_downloaded bytes=${dl.bytes} mime=${dl.mimeType} path=${dl.localPath}`
                : `gen_image_download_err err=${dl.error || 'unknown'}`,
            );
          }
        }

        const effectiveRawText = rawLastText || lastText;
        const cardOnlyFinal = ACTION_CARD_URL_ONLY_RE.exec(effectiveRawText);
        if (cardOnlyFinal) {
          lastActionCardUrl = cardOnlyFinal[1];
        }
        const cleanedFinalText = cardOnlyFinal
          ? ''
          : composeResponseWithMediaAndArtifacts(effectiveRawText, downloadedImages, lastImmersiveArtifacts);

        if (!cardOnlyFinal && !lastToolConsents.length && cleanedFinalText) {
          const transition = diffStreamTextTransition(lastText, cleanedFinalText);
          if (transition.action === 'delta') {
            lastText = transition.full;
            onEvent?.({ type: 'text_delta', delta: transition.delta, full: transition.full });
          } else if (transition.action === 'replace') {
            lastText = transition.full;
            onEvent?.({ type: 'text_replace', full: transition.full });
          }
        }

        const finalInfo: GemTurnResult = {
          text: cleanedFinalText,
          thoughts: lastThoughts,
          conversationId: activeConvId,
          requestId: activeReqId,
          responseId: activeRespId,
          model: activeModelLabel,
          exitIp: egress.ip,
          toolConsents: lastToolConsents,
          ...(lastActionCardUrl ? { actionCardUrl: lastActionCardUrl } : {}),
          ...(downloadedImages.length ? { generatedImages: downloadedImages } : {}),
          ...(lastImmersiveArtifacts.length ? { immersiveArtifacts: lastImmersiveArtifacts } : {}),
        };
        closeActiveServerSearch();
        gemStreamLog(
          account,
          activeConvId,
          `turn_done textLen=${cleanedFinalText.length} thoughtsLen=${lastThoughts.length}${lastToolConsents.length ? ` toolConsents=${lastToolConsents.length}` : ''}${lastActionCardUrl ? ` actionCard=${lastActionCardUrl}` : ''}${downloadedImages.length ? ` genImages=${downloadedImages.filter((d) => d.localPath).length}/${downloadedImages.length}` : ''}${lastImmersiveArtifacts.length ? ` canvasArts=${lastImmersiveArtifacts.length}` : ''}`,
        );
        onEvent?.({ type: 'done', ...finalInfo });
        return finalInfo;
      } finally {
        clearErtTimer();
        clearErtDoneTimer();
        signal?.removeEventListener('abort', onAbort);
        if (signal?.aborted && activeConvId && activeReqId && h2?.isUsable?.()) {
          // Send official AbortGeneration with a 15s RPC deadline (active Remy tasks take ~4-13s to drain on Google).
          // Keep Stop-button responsiveness at <= 600ms, while storing the promise on activeTransport.pendingAbort so
          // any immediate steer turn on the same conversation awaits server drain BEFORE sending its new ProcessQuery.
          let trackedAbort: Promise<void> | null = null;
          const abortP = abortGeneration(h2, {
            conversationId: activeConvId,
            requestId: activeReqId,
            routingBuf: savedRoutingBuf,
            partialPresented: lastText.length > 0,
            accessToken,
            reqMeta,
          }).then(
            (abRes) => gemStreamLog(account, activeConvId, `turn_abort_rpc grpc=${abRes?.grpcStatus ?? '-'} msg=${abRes?.grpcMessage || ''}`),
            (abErr) => gemStreamLog(account, activeConvId, `turn_abort_rpc_err err=${(abErr as Error | null)?.message || abErr}`),
          );
          trackedAbort = abortP.finally(() => {
            if (activeTransport.pendingAbort === trackedAbort) activeTransport.pendingAbort = null;
          });
          activeTransport.pendingAbort = trackedAbort;
          await Promise.race([trackedAbort, new Promise<void>((r) => { setTimeout(r, 600).unref?.(); })]);
        }
        try { ert?.cancel(); } catch {}
        try { pq?.cancel(); } catch {}
        ert = null;
        pq = null;
      }
    };

    try {
      return await runAttempt(false);
    } catch (err) {
      const gErr = err as GemGrpcError | null;
      // If an H2 stream/channel dropped or RegisterDevice hit a transient reset/5xx strictly BEFORE the turn committed on Google, reconnect once and retry!
      // NEVER re-send a NEW_REQUEST once committedOnServer is true (e.g. 61-min H2 GOAWAY mid-rollover).
      const isTransient = !signal?.aborted && !committedOnServer && !gErr?.sawAnyMessage && (
        gErr?.retryableReg ||
        gErr?.grpcStatus === 16 ||
        gErr?.grpcStatus === 14 ||
        gErr?.grpcStatus === 13 ||
        gErr?.grpcStatus === 2 ||
        gErr?.grpcStatus === null ||
        /GOAWAY|ERR_HTTP2|ECONNRESET|EPIPE|closed|destroyed|socket hang up|502|503|504/i.test(String(gErr?.message || ''))
      );
      if (isTransient) {
        activeTransport.dropH2();
        return await runAttempt(true);
      }
      throw err;
    }
  } finally {
    runtime.cleanup();
    const cancelBidi = (s: BidiGrpcStream | null): void => {
      try { s?.cancel(); } catch {}
    };
    cancelBidi(ert);
    cancelBidi(pq);
    if (ownTransport) {
      activeTransport.close();
    }
  }
}
