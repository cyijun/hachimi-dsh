// Native local MCP runtime ported from Gemini.app (1.159.5.1849):
// - StdioMCPClient: JSON-RPC 2.0 over stdio (initialize -> notifications/initialized -> tools/list -> tools/call)
//   with AbortSignal cancellation, process-group cleanup, and StartMcpServerTool security guards
// - LocalMcpRegistry: discovers ALL 9 bundled Go MCP servers from Gemini.app/Contents/Helpers/
//   (git, obsidian, messages, apple_calendar, apple_reminders, apple_notes, apple_mail, blender, autodesk)
//   + user stdio MCPs (~/.claude.json, ~/.gemini/config/mcp_config.json, ~/.gemini/plugins, state/gem-mcp-servers.json)
// - FileBackedMcpOperationsCache: disk-cached tools/list + SHA-256 schema_hash keyed by runtimeFingerprint
// - Official runtime tools: list_mcp / list_mcp_servers, execute_mcp / run_mcp_tool, start_mcp_server,
//   and direct dispatch for custom_local_mcp__<server>:<tool> / bundled_mcp__<server>:<tool>.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { executeListLocalMemories, executeReadLocalMemory } from './gem-memory.ts';
import {
  executeInstallCloudSkill,
  executeListSkills,
  executeLookupSkills,
  executePackageAndUploadSkill,
} from './gem-skills.ts';
import { resolveGeminiAppDir, resolveHachimiRoot } from '../config.ts';
import { JANUS_APP_VERSION } from './gem-rpc.ts';

export const GEMINI_HELPERS_DIR =
  process.env.GEMINI_APP_HELPERS_DIR ||
  join(resolveGeminiAppDir(), 'Contents', 'Helpers');
// Official Gemini.app 1.159.5.1849 protobuf ASTPBundledMcpServer.manifestVersion is int64 (varint),
// and ASTPBundledMcpTool.schemaHash is int32 (varint).
export const BUNDLED_MCP_MANIFEST_VERSION = 1;

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: McpToolAnnotations;
  schemaHash: number;
}

export interface LocalMcpServerConfig {
  id: string;
  name: string;
  description?: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  source: 'bundled' | 'builtin-local' | 'claude-json' | 'gemini-config' | 'gemini-plugin' | 'custom-persisted';
  bundled: boolean;
  builtin?: boolean;
  enabled: boolean;
}

export interface BundledMcpServerSpec {
  serverId: string;
  manifestVersion: number;
  tools: Array<{ name: string; schemaHash: number }>;
}

export interface FunctionDeclarationSpec {
  name: string;
  description: string;
  parametersJsonSchema: Record<string, unknown>;
}

interface CachedServerProbe {
  fingerprint: string;
  probedAt: number;
  tools: McpToolInfo[];
}

type ProbeCacheStore = Record<string, CachedServerProbe>;

interface PersistedCustomServer {
  id: string;
  name: string;
  description?: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  addedAt: string;
  enabled?: boolean;
}

const BLOCKED_ENV_EXACT = new Set([
  'NODE_OPTIONS',
  'PYTHONPATH',
  'PATH',
  'BASH_ENV',
  'ENV',
  'IFS',
  'RUBYOPT',
  'PERL5OPT',
  'ZDOTDIR',
]);

export const BUNDLED_MCP_SERVER_IDS = new Set([
  'git',
  'obsidian',
  'messages',
  'apple_calendar',
  'apple_reminders',
  'apple_notes',
  'apple_mail',
  'blender',
  'autodesk',
  'local_skills',
  'local_memory',
]);

const BUILTIN_LOCAL_TOOL_CATALOG: Record<string, McpToolInfo[]> = {
  local_skills: [
    {
      name: 'list_skills',
      description: 'List locally installed Agent Skills (SKILL.md across repo, ~/.claude/skills, ~/.agents/skills, ~/.gemini/plugins, cloud cache).',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional keyword filter' },
          scope: { type: 'string', description: 'Optional scope: repo, user, plugin, cloud-cache' },
          limit: { type: 'integer', description: 'Max skills to return (default 200)' },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      schemaHash: 0x10a10001,
    },
    {
      name: 'lookup_skills',
      description: 'Read full SKILL.md instructions for one or more local skills by name.',
      inputSchema: {
        type: 'object',
        properties: {
          names: { type: 'array', items: { type: 'string' }, description: 'Skill names to load (e.g. ["hackathons"])' },
        },
        required: ['names'],
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      schemaHash: 0x10a10002,
    },
    {
      name: 'install_cloud_skill',
      description: 'Download and install a cloud skill ZIP archive into local Hachimi skills cache.',
      inputSchema: {
        type: 'object',
        properties: {
          skill_name: { type: 'string', description: 'Safe skill identifier name' },
          file_download_url: { type: 'string', description: 'HTTPS URL of the skill ZIP archive' },
        },
        required: ['skill_name', 'file_download_url'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      schemaHash: 0x10a10003,
    },
    {
      name: 'package_and_upload_skill',
      description: 'Validate and package a local skill directory inside $GEMINI_WORKSPACE_DIR into a ZIP archive.',
      inputSchema: {
        type: 'object',
        properties: {
          skill_dir: { type: 'string', description: 'Absolute path to skill directory inside workspace' },
        },
        required: ['skill_dir'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      schemaHash: 0x10a10004,
    },
  ],
  local_memory: [
    {
      name: 'list_local_memories',
      description: 'List local shared memory files in ~/.claude/shared-memory/ with titles and summaries.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Optional keyword filter' },
          limit: { type: 'integer', description: 'Max entries (default 80)' },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      schemaHash: 0x10a20001,
    },
    {
      name: 'read_local_memory',
      description: 'Read a specific shared memory file from ~/.claude/shared-memory/ (defaults to MEMORY.md).',
      inputSchema: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Filename inside ~/.claude/shared-memory/ (default "MEMORY.md")' },
        },
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
      schemaHash: 0x10a20002,
    },
  ],
};

function defaultRuntimeRoot(): string {
  return resolveHachimiRoot();
}

function buildSanitizedBaseEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const home = homedir();
  const nodeBin = dirname(process.execPath);
  const pathParts = [
    nodeBin,
    join(home, '.local/bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    ...String(process.env.PATH || '').split(':').filter(Boolean),
  ];
  const mergedPath = [...new Set(pathParts)].join(':');
  return {
    ...process.env,
    ...(extra || {}),
    PATH: mergedPath,
  };
}

function killProcGroup(proc: ChildProcess | null | undefined, sig: NodeJS.Signals = 'SIGTERM'): void {
  if (!proc?.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', () => { try { proc.kill(sig); } catch {} });
      killer.unref?.();
      return;
    } catch {}
  } else {
    try { process.kill(-proc.pid, sig); return; } catch {}
  }
  try { proc.kill(sig); } catch {}
}

/** Deterministic positive 31-bit int32 hash matching ASTPBundledMcpTool.schemaHash (protobuf int32). */
export function computeToolSchemaHash(tool: { name?: string; description?: string; inputSchema?: unknown }): number {
  const canonical = JSON.stringify({
    name: tool.name || '',
    description: tool.description || '',
    inputSchema: tool.inputSchema || {},
  });
  return (createHash('sha256').update(canonical).digest().readUInt32BE(0) & 0x7fffffff) || 1;
}

/** Exact Gemini.app StartMcpServerTool.swift command validator. */
export function validateMcpCommand(command: unknown): string {
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error("Invalid parameter: 'Command' must be a non-empty string.");
  }
  const trimmed = command.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    throw new Error(
      'start_mcp_server only supports local stdio MCP servers, not HTTP(S) URLs. Direct the user to Settings > Connected Apps to add a remote or local HTTP MCP endpoint.',
    );
  }
  const hasControlChar = Array.from(trimmed).some((ch) => {
    const code = ch.charCodeAt(0);
    return code <= 0x1f || code === 0x7f;
  });
  if (hasControlChar || /[\s;|&$`><(){}[\]*?~!]/.test(trimmed)) {
    throw new Error(
      "Invalid parameter: 'Command' must be a single executable name or path without whitespace, control characters, or shell metacharacters. Pass all flags and targets in 'Arguments'.",
    );
  }
  return trimmed;
}

/**
 * Exact Gemini.app StartMcpServerTool.swift environment sanitizer.
 * When `allowUserRuntimePathVars` is true (ONLY for user-owned config files on disk such as ~/.claude.json),
 * permits `PYTHONPATH` while still blocking dynamic linker / shell injection variables (DYLD_*, LD_*, NODE_OPTIONS, PATH, BASH_ENV, etc.).
 * Dynamic LLM `start_mcp_server` calls and persisted `gem-mcp-servers.json` ALWAYS use strict mode (`allowUserRuntimePathVars: false`).
 */
export function validateMcpEnvironment(
  env: unknown,
  opts: { allowUserRuntimePathVars?: boolean } = {},
): Record<string, string> {
  if (env === undefined || env === null) return {};
  if (typeof env !== 'object' || Array.isArray(env)) {
    throw new Error("Invalid parameter 'Environment': must be an object mapping string keys to string values.");
  }
  const allowUserRuntimePathVars = opts.allowUserRuntimePathVars === true;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env as Record<string, unknown>)) {
    const key = String(k).trim();
    if (!key) continue;
    const upper = key.toUpperCase();
    const isBlockedExact = BLOCKED_ENV_EXACT.has(upper) && !(allowUserRuntimePathVars && upper === 'PYTHONPATH');
    if (upper.startsWith('DYLD_') || upper.startsWith('LD_') || isBlockedExact) {
      throw new Error(
        `Rejected blocked environment variable '${key}'. Loader and runtime injection variables (such as DYLD_*, LD_*, NODE_OPTIONS, PYTHONPATH, PATH) are not allowed.`,
      );
    }
    if (typeof v !== 'string') {
      throw new Error(`Invalid parameter 'Environment': value for '${key}' must be a string.`);
    }
    out[key] = v;
  }
  return out;
}

export function normalizeMcpServerId(rawName: string): string {
  const id = String(rawName || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return id;
}

/**
 * Clean JSON-RPC 2.0 stdio MCP client matching Gemini.app StdioMCPClient.swift:
 * - Newline-delimited JSON-RPC framing over stdin/stdout
 * - Handshake: initialize (protocolVersion 2024-11-05) -> notifications/initialized
 * - Per-call timeout + AbortSignal cancellation (notifications/cancelled)
 * - Detached process group cleanup with zero orphan processes
 */
export class StdioMCPClient {
  config: LocalMcpServerConfig;
  proc: ChildProcess | null = null;
  procExited = false;
  started = false;
  closed = false;
  nextId = 1;
  stdoutBuf = '';
  stderrTail = '';
  pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  initPromise: Promise<void> | null = null;

  constructor(config: LocalMcpServerConfig) {
    this.config = config;
  }

  isAlive(): boolean {
    return !!this.proc && !this.closed && !this.procExited && this.proc.exitCode === null && this.proc.signalCode === null;
  }

  async ensureStarted(timeoutMs = 15000, signal?: AbortSignal | null): Promise<void> {
    if (this.started && this.isAlive()) return;
    if (this.initPromise) return this.initPromise;
    this.closed = false;
    this.initPromise = this._startAndHandshake(timeoutMs, signal).finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  private async _startAndHandshake(timeoutMs: number, signal?: AbortSignal | null): Promise<void> {
    if (signal?.aborted) throw new Error('aborted');
    const cwd = this.config.cwd && existsSync(this.config.cwd) ? this.config.cwd : homedir();
    const env = buildSanitizedBaseEnv(this.config.env);
    let proc: ChildProcess;
    try {
      proc = spawn(this.config.command, this.config.args || [], {
        cwd,
        env,
        detached: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      throw new Error(`Failed to start MCP server '${this.config.id}': ${(err as Error)?.message || err}`);
    }
    this.proc = proc;
    this.procExited = false;
    this.stdoutBuf = '';
    this.stderrTail = '';

    proc.stderr?.on('data', (d: Buffer | string) => {
      this.stderrTail = (this.stderrTail + String(d)).slice(-4096);
    });
    proc.stdout?.on('data', (d: Buffer | string) => {
      this.stdoutBuf += String(d);
      const lines = this.stdoutBuf.split(/\r?\n/);
      this.stdoutBuf = lines.pop() || '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        let msg: { id?: number; result?: unknown; error?: { code?: number; message?: string; data?: unknown } };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
          const waiter = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          clearTimeout(waiter.timer);
          if (msg.error) {
            waiter.reject(new Error(`MCP error ${msg.error.code ?? ''}: ${msg.error.message || 'unknown error'}`.trim()));
          } else {
            waiter.resolve(msg.result);
          }
        }
      }
    });
    const failAllPending = (reason: string): void => {
      this.started = false;
      for (const [id, waiter] of this.pending.entries()) {
        this.pending.delete(id);
        clearTimeout(waiter.timer);
        waiter.reject(new Error(reason));
      }
    };
    proc.on('error', (err) => {
      failAllPending(`Failed to start MCP server '${this.config.id}': ${err.message}`);
    });
    proc.on('close', (code, sig) => {
      if (this.proc === proc) {
        this.procExited = true;
        this.proc = null;
      }
      const tail = this.stderrTail.trim();
      failAllPending(
        `MCP server '${this.config.id}' exited (code=${code ?? 'null'}, sig=${sig ?? 'null'})${tail ? `: ${tail.slice(-300)}` : ''}`,
      );
    });

    try {
      await this.request(
        'initialize',
        {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'hachimi-gem', version: JANUS_APP_VERSION },
        },
        timeoutMs,
        signal,
      );
      this.notify('notifications/initialized', {});
      this.started = true;
    } catch (err) {
      this.close();
      throw err;
    }
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    if (!this.proc?.stdin?.writable) return;
    try {
      this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }) + '\n');
    } catch {}
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = 30000, signal?: AbortSignal | null): Promise<unknown> {
    if (!this.proc?.stdin?.writable) {
      return Promise.reject(new Error(`MCP server '${this.config.id}' stdin is not writable`));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error(`MCP call '${method}' on '${this.config.id}' was cancelled.`));
    }
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      const cleanupSig = (): void => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        cleanupSig();
        this.notify('notifications/cancelled', { requestId: id, reason: 'timeout' });
        rejectReq(new Error(`Timed out calling '${method}' on server '${this.config.id}' after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = (): void => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        clearTimeout(timer);
        this.notify('notifications/cancelled', { requestId: id, reason: 'aborted' });
        rejectReq(new Error(`'${method}' on '${this.config.id}' was cancelled.`));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      this.pending.set(id, {
        resolve: (v) => { cleanupSig(); resolveReq(v); },
        reject: (e) => { cleanupSig(); rejectReq(e); },
        timer,
      });

      try {
        this.proc!.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        cleanupSig();
        rejectReq(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async listTools(timeoutMs = 12000, signal?: AbortSignal | null): Promise<McpToolInfo[]> {
    await this.ensureStarted(timeoutMs, signal);
    const res = (await this.request('tools/list', {}, timeoutMs, signal)) as {
      tools?: Array<{
        name?: string;
        description?: string;
        inputSchema?: Record<string, unknown>;
        annotations?: McpToolAnnotations;
      }>;
    } | null;
    const rawTools = Array.isArray(res?.tools) ? res.tools : [];
    return rawTools
      .filter((t): t is { name: string; description?: string; inputSchema?: Record<string, unknown>; annotations?: McpToolAnnotations } => typeof t?.name === 'string' && t.name.length > 0)
      .map((t) => ({
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}),
        ...(t.annotations ? { annotations: t.annotations } : {}),
        schemaHash: computeToolSchemaHash(t),
      }));
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown> = {},
    timeoutMs = 45000,
    signal?: AbortSignal | null,
  ): Promise<unknown> {
    await this.ensureStarted(Math.min(15000, timeoutMs), signal);
    const res = (await this.request('tools/call', { name: toolName, arguments: args || {} }, timeoutMs, signal)) as {
      content?: Array<{ type?: string; text?: string; data?: string; mimeType?: string }>;
      isError?: boolean;
      structuredContent?: unknown;
    } | null;
    if (!res) return { ok: true, content: '' };
    const textParts = Array.isArray(res.content)
      ? res.content
          .map((c) => {
            if (c?.type === 'text' && typeof c.text === 'string') return c.text;
            if (c?.type === 'image' && c.mimeType) return `[image:${c.mimeType}, ${c.data?.length || 0} base64 chars]`;
            return JSON.stringify(c);
          })
          .filter(Boolean)
      : [];
    const combinedText = textParts.join('\n');
    if (res.isError) {
      throw new Error(combinedText || `MCP tool '${toolName}' on '${this.config.id}' returned an error.`);
    }
    if (res.structuredContent !== undefined) return res.structuredContent;
    if (combinedText) {
      try {
        return JSON.parse(combinedText);
      } catch {
        return combinedText;
      }
    }
    return res;
  }

  close(): void {
    this.closed = true;
    this.started = false;
    const proc = this.proc;
    this.proc = null;
    for (const [id, waiter] of this.pending.entries()) {
      this.pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(new Error(`MCP server '${this.config.id}' closed`));
    }
    if (proc) {
      const wasExited = this.procExited;
      try { proc.stdin?.end(); } catch {}
      if (!wasExited && proc.exitCode === null && proc.signalCode === null) {
        killProcGroup(proc, 'SIGTERM');
        setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) killProcGroup(proc, 'SIGKILL');
        }, 400).unref?.();
      }
    }
  }
}

export interface LocalMcpRegistryOptions {
  root?: string;
  home?: string;
  cwd?: string;
  helpersDir?: string;
  /** Opt-in to Gemini.app bundled Go MCP servers (default false; enable via HACHIMI_GEM_BUNDLED_MCP=1 or true). */
  includeBundled?: boolean;
  /** Opt-in to ~/.claude.json user MCP servers (default false; enable via HACHIMI_GEM_CLAUDE_MCP=1 or true). */
  includeClaudeJson?: boolean;
  /** Opt-in to builtin in-process local_skills/local_memory MCP bridges (default false; native Skills & Bootstrap already cover them without triggering pointless list_mcp calls). */
  includeBuiltins?: boolean;
}

function readJsonQuietly(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null;
    const raw = readFileSync(filePath, 'utf8').trim();
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function computeServerFingerprint(srv: LocalMcpServerConfig): string {
  let statPart = '';
  try {
    if (existsSync(srv.command)) {
      const st = statSync(srv.command);
      statPart = `${st.size}:${Math.round(st.mtimeMs)}`;
    }
  } catch {}
  return createHash('sha256')
    .update(JSON.stringify({ id: srv.id, cmd: srv.command, args: srv.args, stat: statPart }))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Full Local MCP Registry + Client Pool + FileBackedMcpOperationsCache matching Gemini.app 1.159.5.1849.
 */
export class LocalMcpRegistry {
  root: string;
  home: string;
  cwd: string;
  helpersDir: string;
  includeBundled: boolean;
  includeClaudeJson: boolean;
  includeBuiltins: boolean;
  clients = new Map<string, StdioMCPClient>();
  inFlightProbes = new Map<string, Promise<McpToolInfo[]>>();

  constructor(opts: LocalMcpRegistryOptions = {}) {
    this.root = opts.root || defaultRuntimeRoot();
    this.home = resolve(opts.home || homedir());
    this.cwd = resolve(opts.cwd || this.home);
    this.helpersDir = opts.helpersDir || GEMINI_HELPERS_DIR;
    this.includeBundled = opts.includeBundled ?? process.env.HACHIMI_GEM_BUNDLED_MCP === '1';
    this.includeClaudeJson = opts.includeClaudeJson ?? process.env.HACHIMI_GEM_CLAUDE_MCP === '1';
    this.includeBuiltins = opts.includeBuiltins ?? process.env.HACHIMI_GEM_LOCAL_BRIDGE_MCP === '1';
  }

  customServersFile(): string {
    return join(this.root, 'state', 'gem-mcp-servers.json');
  }

  probeCacheFile(): string {
    return join(this.root, 'state', 'gem-mcp-ops-cache.json');
  }

  private loadProbeCache(): ProbeCacheStore {
    const parsed = readJsonQuietly(this.probeCacheFile());
    return (parsed as unknown as ProbeCacheStore) || {};
  }

  private saveProbeCache(store: ProbeCacheStore): void {
    const file = this.probeCacheFile();
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(file + '.tmp', JSON.stringify(store, null, 2), { mode: 0o600 });
      renameSync(file + '.tmp', file);
    } catch {}
  }

  private loadPersistedCustomServers(): PersistedCustomServer[] {
    try {
      const file = this.customServersFile();
      if (!existsSync(file)) return [];
      const raw = readFileSync(file, 'utf8').trim();
      if (!raw) return [];
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as PersistedCustomServer[]) : [];
    } catch {
      return [];
    }
  }

  private savePersistedCustomServers(list: PersistedCustomServer[]): void {
    const file = this.customServersFile();
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file + '.tmp', JSON.stringify(list, null, 2), { mode: 0o600 });
    renameSync(file + '.tmp', file);
  }

  /** Discover all enabled local stdio MCP servers across bundled helpers, ~/.claude.json, ~/.gemini/config, plugins, and persisted custom servers. */
  listServers(): LocalMcpServerConfig[] {
    const servers = new Map<string, LocalMcpServerConfig>();

    // 1. Official 9 bundled Go MCP servers from Gemini.app/Contents/Helpers/
    if (this.includeBundled && existsSync(this.helpersDir)) {
      const bundledDefs: Array<{ id: string; name: string; bin: string; args: string[]; description: string }> = [
        { id: 'git', name: 'Git', bin: 'git_mcp_server', args: [], description: 'Local Git repository operations (status, diff, log, branch, commit, etc.).' },
        { id: 'obsidian', name: 'Obsidian', bin: 'obsidian_mcp_server', args: [], description: 'Obsidian vault and Markdown note management.' },
        { id: 'messages', name: 'Apple Messages', bin: 'messages_mcp_server', args: [], description: 'macOS Messages & Contacts lookup/search.' },
        { id: 'apple_calendar', name: 'Apple Calendar', bin: 'apple_apps_mcp_server', args: ['--app', 'calendar'], description: 'macOS Calendar events.' },
        { id: 'apple_reminders', name: 'Apple Reminders', bin: 'apple_apps_mcp_server', args: ['--app', 'reminders'], description: 'macOS Reminders lists & tasks.' },
        { id: 'apple_notes', name: 'Apple Notes', bin: 'apple_apps_mcp_server', args: ['--app', 'notes'], description: 'macOS Apple Notes.' },
        { id: 'apple_mail', name: 'Apple Mail', bin: 'apple_apps_mcp_server', args: ['--app', 'mail'], description: 'macOS Apple Mail.' },
        { id: 'blender', name: 'Blender', bin: 'blender_mcp_server', args: [], description: 'Live Blender 3D scene editing.' },
        { id: 'autodesk', name: 'Autodesk Fusion', bin: 'autodesk_mcp_server', args: [], description: 'Live Autodesk Fusion CAD modeling.' },
      ];
      for (const b of bundledDefs) {
        const binPath = join(this.helpersDir, b.bin);
        if (!existsSync(binPath)) continue;
        servers.set(b.id, {
          id: b.id,
          name: b.name,
          description: b.description,
          command: binPath,
          args: b.args,
          cwd: this.cwd,
          source: 'bundled',
          bundled: true,
          enabled: true,
        });
      }
    }

    const addFromConfigMap = (
      mapObj: unknown,
      source: LocalMcpServerConfig['source'],
    ): void => {
      if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) return;
      for (const [rawKey, rawVal] of Object.entries(mapObj as Record<string, unknown>)) {
        if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
        const entry = rawVal as Record<string, unknown>;
        if (entry.disabled === true || entry.enabled === false) continue;
        // Skip HTTP/SSE remote servers in local stdio registry
        if (typeof entry.url === 'string' && !entry.command) continue;
        const rawCmd = typeof entry.command === 'string' ? entry.command.trim() : '';
        if (!rawCmd) continue;
        let cmd: string;
        try {
          cmd = validateMcpCommand(rawCmd);
        } catch {
          continue;
        }
        const id = normalizeMcpServerId(rawKey);
        if (!id || BUNDLED_MCP_SERVER_IDS.has(id) || servers.has(id)) continue;
        const args = Array.isArray(entry.args) ? entry.args.map((x) => String(x)) : [];
        let env: Record<string, string> | undefined;
        if (entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)) {
          try {
            env = validateMcpEnvironment(entry.env, { allowUserRuntimePathVars: source === 'claude-json' || source === 'gemini-config' });
          } catch {
            continue;
          }
        }
        servers.set(id, {
          id,
          name: String(entry.name || rawKey),
          description: typeof entry.description === 'string' ? entry.description : undefined,
          command: cmd,
          args,
          env,
          cwd: typeof entry.cwd === 'string' ? entry.cwd : this.cwd,
          source,
          bundled: false,
          enabled: true,
        });
      }
    };

    // 2. ~/.gemini/config/mcp_config.json (official Gemini.app config)
    const gemCfg = readJsonQuietly(join(this.home, '.gemini', 'config', 'mcp_config.json'));
    if (gemCfg) addFromConfigMap(gemCfg.mcpServers || gemCfg.mcp_servers || gemCfg, 'gemini-config');

    // 3. ~/.gemini/plugins/*/mcp.json or mcp_config.json
    const pluginsDir = join(this.home, '.gemini', 'plugins');
    if (existsSync(pluginsDir)) {
      try {
        for (const sub of readdirSync(pluginsDir).sort()) {
          if (sub.startsWith('.')) continue;
          const pdir = join(pluginsDir, sub);
          for (const fname of ['mcp.json', 'mcp_config.json']) {
            const pcfg = readJsonQuietly(join(pdir, fname));
            if (pcfg) addFromConfigMap(pcfg.mcpServers || pcfg.mcp_servers || pcfg, 'gemini-plugin');
          }
        }
      } catch {}
    }

    // 4. ~/.claude.json user mcpServers (opt-in via includeClaudeJson / HACHIMI_GEM_CLAUDE_MCP=1; default off for lean Skill-first mode)
    if (this.includeClaudeJson) {
      const claudeCfg = readJsonQuietly(join(this.home, '.claude.json'));
      if (claudeCfg) addFromConfigMap(claudeCfg.mcpServers, 'claude-json');
    }

    // 5. Built-in in-process local Skills & Shared Memory MCP bridges (opt-in only; native skill_declarations & bootstrap_files already cover them with 0 pointless list_mcp turns)
    if (this.includeBuiltins) {
      servers.set('local_skills', {
        id: 'local_skills',
        name: 'Local Skills',
        description: 'Local Agent Skills runtime (list_skills, lookup_skills, install_cloud_skill, package_and_upload_skill).',
        command: 'builtin:local_skills',
        args: [],
        cwd: this.cwd,
        source: 'builtin-local',
        bundled: false,
        builtin: true,
        enabled: true,
      });
      servers.set('local_memory', {
        id: 'local_memory',
        name: 'Local Shared Memory',
        description: 'Read-on-demand local shared memory (~/.claude/shared-memory/MEMORY.md and topic memories).',
        command: 'builtin:local_memory',
        args: [],
        cwd: this.cwd,
        source: 'builtin-local',
        bundled: false,
        builtin: true,
        enabled: true,
      });
    }

    // 6. Persisted custom servers created via start_mcp_server
    for (const p of this.loadPersistedCustomServers()) {
      if (p.enabled === false) continue;
      if (!p.id || !p.command) continue;
      const safeId = normalizeMcpServerId(p.id);
      if (!safeId || BUNDLED_MCP_SERVER_IDS.has(safeId)) continue;
      let safeCmd: string;
      let safeEnv: Record<string, string> | undefined;
      try {
        safeCmd = validateMcpCommand(p.command);
        if (p.env && typeof p.env === 'object') safeEnv = validateMcpEnvironment(p.env);
      } catch {
        continue;
      }
      servers.set(safeId, {
        id: safeId,
        name: p.name || safeId,
        description: p.description,
        command: safeCmd,
        args: Array.isArray(p.args) ? p.args.map((x) => String(x)) : [],
        env: safeEnv && Object.keys(safeEnv).length ? safeEnv : undefined,
        cwd: this.cwd,
        source: 'custom-persisted',
        bundled: false,
        enabled: true,
      });
    }

    // Reap any resident stdio MCP clients whose server entry was removed, disabled, or had its command/args changed
    for (const [activeId, client] of this.clients.entries()) {
      const nextCfg = servers.get(activeId);
      if (!nextCfg || computeServerFingerprint(nextCfg) !== computeServerFingerprint(client.config)) {
        try { client.close(); } catch {}
        this.clients.delete(activeId);
      }
    }

    return [...servers.values()];
  }

  /** Stop and remove a running stdio MCP client by server ID (matching Gemini.app McpTools.stopServer). */
  stopServer(serverId: string): boolean {
    const id = normalizeMcpServerId(serverId);
    const client = this.clients.get(serverId) || this.clients.get(id);
    if (!client) return false;
    try { client.close(); } catch {}
    this.clients.delete(serverId);
    this.clients.delete(id);
    return true;
  }

  findServer(serverName: string): LocalMcpServerConfig | null {
    const raw = String(serverName || '').trim();
    if (!raw) return null;
    const low = raw.toLowerCase();
    const norm = normalizeMcpServerId(raw);
    const all = this.listServers();
    return (
      all.find((s) => s.id === raw) ||
      all.find((s) => s.id.toLowerCase() === low || s.id === norm) ||
      all.find((s) => s.name.toLowerCase() === low) ||
      null
    );
  }

  getCachedTools(srv: LocalMcpServerConfig): McpToolInfo[] | null {
    if (srv.builtin && BUILTIN_LOCAL_TOOL_CATALOG[srv.id]) {
      return BUILTIN_LOCAL_TOOL_CATALOG[srv.id];
    }
    const cache = this.loadProbeCache();
    const hit = cache[srv.id];
    if (!hit) return null;
    if (hit.fingerprint !== computeServerFingerprint(srv)) return null;
    if (!Array.isArray(hit.tools)) return null;
    return hit.tools.map((t) => ({
      ...t,
      schemaHash:
        typeof t.schemaHash === 'number' && Number.isFinite(t.schemaHash) && t.schemaHash > 0
          ? (t.schemaHash & 0x7fffffff) || 1
          : computeToolSchemaHash(t),
    }));
  }

  async probeServer(
    srv: LocalMcpServerConfig,
    opts: { useCache?: boolean; timeoutMs?: number; signal?: AbortSignal | null } = {},
  ): Promise<McpToolInfo[]> {
    if (srv.builtin && BUILTIN_LOCAL_TOOL_CATALOG[srv.id]) {
      return BUILTIN_LOCAL_TOOL_CATALOG[srv.id];
    }
    const useCache = opts.useCache !== false;
    const fp = computeServerFingerprint(srv);
    if (useCache) {
      const cached = this.getCachedTools(srv);
      if (cached) return cached;
    }
    const inflightKey = `${srv.id}:${fp}`;
    if (this.inFlightProbes.has(inflightKey)) {
      return this.inFlightProbes.get(inflightKey)!;
    }
    const p = (async () => {
      const tempClient = new StdioMCPClient(srv);
      try {
        const tools = await tempClient.listTools(opts.timeoutMs ?? 8000, opts.signal);
        const cache = this.loadProbeCache();
        cache[srv.id] = { fingerprint: fp, probedAt: Date.now(), tools };
        this.saveProbeCache(cache);
        return tools;
      } finally {
        tempClient.close();
      }
    })().finally(() => {
      this.inFlightProbes.delete(inflightKey);
    });
    this.inFlightProbes.set(inflightKey, p);
    return p;
  }

  private getOrCreateClient(srv: LocalMcpServerConfig): StdioMCPClient {
    const existing = this.clients.get(srv.id);
    if (existing && !existing.closed) return existing;
    const client = new StdioMCPClient(srv);
    this.clients.set(srv.id, client);
    return client;
  }

  /** Warm probe cache for bundled servers (fast parallel probe, ~300ms for all 9 Go binaries). */
  async warmBundledCache(timeoutMs = 5000): Promise<void> {
    const bundled = this.listServers().filter((s) => s.bundled && !this.getCachedTools(s));
    if (!bundled.length) return;
    await Promise.allSettled(bundled.map((s) => this.probeServer(s, { useCache: true, timeoutMs })));
  }

  /** Build official DesktopDeviceInfo.bundled_mcp_servers (field 10) from cached probes (never blocks if already cached). */
  buildBundledMcpDeclarations(): BundledMcpServerSpec[] {
    const out: BundledMcpServerSpec[] = [];
    for (const srv of this.listServers()) {
      if (!srv.bundled) continue;
      const tools = this.getCachedTools(srv) || [];
      out.push({
        serverId: srv.id,
        manifestVersion: BUNDLED_MCP_MANIFEST_VERSION,
        tools: tools.map((t) => ({ name: t.name, schemaHash: t.schemaHash })),
      });
    }
    return out;
  }

  /**
   * Build DesktopDeviceInfo.tool_declarations (field 2, FunctionDeclaration) for local Skills, Memory, and MCP tools,
   * strictly enforcing Gemini.app's 128-character tool name limit.
   */
  buildToolDeclarations(opts: { includeDirectTools?: boolean; maxDirectTools?: number } = {}): FunctionDeclarationSpec[] {
    const decls: FunctionDeclarationSpec[] = [
      {
        name: 'client:list_mcp',
        description:
          'List all available local stdio MCP servers on this Mac (bundled macOS/Git/Obsidian/Messages/Calendar/Reminders/Notes/Mail/Blender/Autodesk servers and user-configured local MCP servers) along with their tool names and schemas.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            ServerName: { type: 'string', description: 'Optional server ID or name to inspect in detail (with full tool schemas).' },
            IncludeTools: { type: 'boolean', description: 'Whether to probe and include tool lists for each server (default true).' },
          },
        },
      },
      {
        name: 'client:execute_mcp',
        description:
          'Execute a tool on a local stdio MCP server discovered via client:list_mcp or registered via client:start_mcp_server.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            ServerName: { type: 'string', description: 'The local MCP server ID or display name (e.g. "git", "obsidian", "apple_notes", "hindsight").' },
            ToolName: { type: 'string', description: 'The exact MCP tool name to invoke on that server.' },
            Arguments: { type: 'object', description: 'JSON object of arguments for the MCP tool.' },
            destructiveHint: { type: 'boolean', description: 'Optional toolAnnotations.destructiveHint from list_mcp.' },
          },
          required: ['ServerName', 'ToolName'],
        },
      },
      {
        name: 'client:list_skills',
        description:
          'List all locally installed Agent Skills (SKILL.md) across repo, ~/.claude/skills, ~/.agents/skills, ~/.gemini/plugins, and cached cloud skills.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Optional keyword filter matching skill name or description.' },
            scope: { type: 'string', description: 'Optional scope filter: repo, user, plugin, cloud-cache.' },
          },
        },
      },
      {
        name: 'client:lookup_skills',
        description:
          'Read the full SKILL.md instructions for one or more local skills by name. Returns "Path for this skill: <path>" followed by the full Markdown instructions.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            names: {
              type: 'array',
              items: { type: 'string' },
              description: 'List of local skill names to look up (e.g. ["hackathons"]).',
            },
          },
          required: ['names'],
        },
      },
      {
        name: 'client:install_cloud_skill',
        description: 'Download and install a cloud skill ZIP archive into the local Hachimi Gemini skills cache.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            skill_name: { type: 'string', description: 'Safe skill identifier name.' },
            file_download_url: { type: 'string', description: 'HTTPS download URL of the skill ZIP archive.' },
          },
          required: ['skill_name', 'file_download_url'],
        },
      },
      {
        name: 'client:package_and_upload_skill',
        description: 'Validate and package a local skill directory inside $GEMINI_WORKSPACE_DIR into a ZIP archive (refuses local_only skills).',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            skill_dir: { type: 'string', description: 'Absolute path to the skill directory inside $GEMINI_WORKSPACE_DIR.' },
          },
          required: ['skill_dir'],
        },
      },
      {
        name: 'client:list_local_memories',
        description: 'List local shared memory files in ~/.claude/shared-memory/ with titles and summaries.',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Optional keyword filter.' },
          },
        },
      },
      {
        name: 'client:read_local_memory',
        description: 'Read a local shared memory file from ~/.claude/shared-memory/ (defaults to MEMORY.md).',
        parametersJsonSchema: {
          type: 'object',
          properties: {
            name: { type: 'string', description: 'Memory filename inside ~/.claude/shared-memory/ (default "MEMORY.md").' },
          },
        },
      },
    ];

    // Optionally expose cached user custom local MCP tools directly as custom_local_mcp__<server>:<tool>
    if (opts.includeDirectTools !== false) {
      const maxDirect = opts.maxDirectTools ?? 32;
      let added = 0;
      for (const srv of this.listServers()) {
        if (srv.bundled || srv.builtin) continue; // Bundled servers use field 10; builtins are already declared above as client:* tools
        const tools = this.getCachedTools(srv);
        if (!tools?.length) continue;
        for (const t of tools) {
          if (added >= maxDirect) break;
          const fullName = `custom_local_mcp__${srv.id}:${t.name}`;
          if (fullName.length > 128) continue; // Official Gemini.app 128-char limit
          decls.push({
            name: fullName,
            description: (t.description || `Invoke ${t.name} on local MCP server ${srv.name}.`).slice(0, 512),
            parametersJsonSchema: t.inputSchema || { type: 'object', properties: {} },
          });
          added++;
        }
      }
    }

    return decls;
  }

  /** Official `list_mcp` / `list_mcp_servers` tool implementation matching ListMcpTool.swift. */
  async executeListMcp(
    args: Record<string, unknown> = {},
    opts: { signal?: AbortSignal | null; maxChars?: number } = {},
  ) {
    const serverFilter = String(args.ServerName || args.serverName || args.server || '').trim();
    const includeTools = args.IncludeTools !== false && args.include_tools !== false;
    const maxChars = opts.maxChars ?? 42000;

    let targets = this.listServers();
    if (serverFilter) {
      const found = this.findServer(serverFilter);
      if (!found) {
        throw new Error(`Unknown MCP server: '${serverFilter}'. Use list_mcp to see available servers.`);
      }
      targets = [found];
    }

    const compactSchemaOf = (schema: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
      if (!schema || typeof schema !== 'object') return undefined;
      const props = schema.properties && typeof schema.properties === 'object' ? (schema.properties as Record<string, Record<string, unknown>>) : null;
      const compactProps: Record<string, Record<string, unknown>> = {};
      if (props) {
        for (const [k, v] of Object.entries(props)) {
          compactProps[k] = {
            ...(v?.type ? { type: v.type } : {}),
            ...(typeof v?.description === 'string' ? { description: v.description.slice(0, 90) } : {}),
          };
        }
      }
      return {
        type: schema.type || 'object',
        ...(props ? { properties: compactProps } : {}),
        ...(Array.isArray(schema.required) && schema.required.length ? { required: schema.required } : {}),
      };
    };

    const serverEntries = await Promise.all(
      targets.map(async (srv) => {
        if (!includeTools) {
          const cached = this.getCachedTools(srv);
          return {
            server_id: srv.id,
            name: srv.name,
            source: srv.source,
            bundled: srv.bundled,
            ...(srv.description ? { description: srv.description } : {}),
            cached_tool_count: cached ? cached.length : null,
          };
        }
        try {
          // Probe fast for bundled/builtin servers or when explicitly filtered; use cache first for user servers
          const tools = await this.probeServer(srv, { useCache: true, timeoutMs: serverFilter ? 12000 : 5000, signal: opts.signal });
          return {
            server_id: srv.id,
            name: srv.name,
            source: srv.source,
            bundled: srv.bundled,
            ...(srv.description ? { description: srv.description } : {}),
            tools: tools.map((t) => ({
              name: t.name,
              ...(t.description ? { description: t.description.slice(0, serverFilter ? 400 : 120) } : {}),
              ...(serverFilter ? (t.inputSchema ? { inputSchema: t.inputSchema } : {}) : (t.inputSchema ? { inputSchema: compactSchemaOf(t.inputSchema) } : {})),
              ...(t.annotations ? { toolAnnotations: t.annotations } : {}),
            })),
          };
        } catch (err) {
          return {
            server_id: srv.id,
            name: srv.name,
            source: srv.source,
            bundled: srv.bundled,
            error: `(Failed to load tools: ${(err as Error)?.message || String(err)})`,
          };
        }
      }),
    );

    let payload: Record<string, unknown> = { total: serverEntries.length, servers: serverEntries };
    if (JSON.stringify(payload).length > maxChars) {
      // Match Gemini.app ListMcpTool.swift compact fallback: drop prose descriptions first while keeping parameter names!
      const compact = serverEntries.map((e) => {
        if (!('tools' in e) || !Array.isArray(e.tools)) return e;
        return {
          ...e,
          tools: e.tools.map((t) => {
            const schema = 'inputSchema' in t && t.inputSchema && typeof t.inputSchema === 'object' ? (t.inputSchema as Record<string, unknown>) : null;
            const propKeys = schema?.properties && typeof schema.properties === 'object' ? Object.keys(schema.properties as Record<string, unknown>) : [];
            const reqKeys = Array.isArray(schema?.required) ? schema.required : [];
            return {
              name: t.name,
              ...(propKeys.length ? { params: propKeys } : {}),
              ...(reqKeys.length ? { required: reqKeys } : {}),
              ...('toolAnnotations' in t && t.toolAnnotations ? { toolAnnotations: t.toolAnnotations } : {}),
            };
          }),
        };
      });
      payload = {
        total: compact.length,
        note: '(Tool descriptions omitted to fit the output limit.)',
        servers: compact,
      };
    }
    return payload;
  }

  /** Official `execute_mcp` / `run_mcp_tool` tool implementation matching McpTools.swift. */
  async executeMcpTool(
    args: Record<string, unknown> = {},
    opts: { timeoutMs?: number; signal?: AbortSignal | null } = {},
  ) {
    const serverName = String(args.ServerName || args.serverName || args.server || '').trim();
    const toolName = String(args.ToolName || args.toolName || args.tool || '').trim();
    if (!serverName) throw new Error('Missing required parameter: ServerName');
    if (!toolName) throw new Error('Missing required parameter: ToolName');

    const srv = this.findServer(serverName);
    if (!srv) {
      throw new Error(`Unknown MCP server: '${serverName}'. Use list_mcp to see available servers.`);
    }

    let toolArgs: Record<string, unknown> = {};
    const rawArgs = args.Arguments ?? args.arguments ?? args.args;
    if (typeof rawArgs === 'string' && rawArgs.trim()) {
      try {
        const parsed: unknown = JSON.parse(rawArgs);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          toolArgs = parsed as Record<string, unknown>;
        } else {
          throw new Error('Arguments JSON must be an object');
        }
      } catch (err) {
        throw new Error(`Failed to parse Arguments: ${(err as Error)?.message || err}`);
      }
    } else if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      toolArgs = rawArgs as Record<string, unknown>;
    }

    // Fast in-process dispatch for built-in local_skills & local_memory MCP servers
    if (srv.builtin) {
      let result: unknown;
      if (srv.id === 'local_skills') {
        switch (toolName) {
          case 'list_skills':
            result = executeListSkills(toolArgs, { cwd: this.cwd, root: this.root, home: this.home });
            break;
          case 'lookup_skill':
          case 'lookup_skills':
            result = executeLookupSkills(toolArgs, { cwd: this.cwd, root: this.root, home: this.home });
            break;
          case 'install_cloud_skill':
            result = await executeInstallCloudSkill(toolArgs, { root: this.root, signal: opts.signal });
            break;
          case 'package_and_upload_skill':
            result = await executePackageAndUploadSkill(toolArgs, { cwd: this.cwd, signal: opts.signal });
            break;
          default:
            throw new Error(`Unknown tool '${toolName}' on server '${srv.id}'.`);
        }
      } else if (srv.id === 'local_memory') {
        switch (toolName) {
          case 'list_local_memories':
            result = executeListLocalMemories(toolArgs, { home: this.home });
            break;
          case 'read_local_memory':
            result = executeReadLocalMemory(toolArgs, { home: this.home });
            break;
          default:
            throw new Error(`Unknown tool '${toolName}' on server '${srv.id}'.`);
        }
      } else {
        throw new Error(`Unknown builtin MCP server: '${srv.id}'`);
      }
      return { server: srv.id, tool: toolName, result };
    }

    const client = this.getOrCreateClient(srv);
    try {
      const result = await client.callTool(toolName, toolArgs, opts.timeoutMs ?? 45000, opts.signal);
      return { server: srv.id, tool: toolName, result };
    } catch (err) {
      // Auto-retry once if a resident stdio MCP process unexpectedly died before this call
      const msg = (err as Error)?.message || String(err);
      if (!opts.signal?.aborted && /exited|not writable|EPIPE|closed/i.test(msg)) {
        client.close();
        this.clients.delete(srv.id);
        const fresh = this.getOrCreateClient(srv);
        const result = await fresh.callTool(toolName, toolArgs, opts.timeoutMs ?? 45000, opts.signal);
        return { server: srv.id, tool: toolName, result };
      }
      throw err;
    }
  }

  /** Official `start_mcp_server` tool implementation matching StartMcpServerTool.swift & device_tools_agent.json. */
  async executeStartMcpServer(
    args: Record<string, unknown> = {},
    opts: { signal?: AbortSignal | null } = {},
  ) {
    const rawName = String(args.Name || args.name || '').trim();
    if (!rawName) {
      throw new Error("Invalid parameter: 'Name' must be a non-empty string.");
    }
    const command = validateMcpCommand(args.Command ?? args.command);
    let cmdArgs: string[] = [];
    if (args.Arguments !== undefined && args.Arguments !== null) {
      if (!Array.isArray(args.Arguments) || !args.Arguments.every((x) => typeof x === 'string')) {
        throw new Error("Invalid parameter 'Arguments': must be an array of strings.");
      }
      cmdArgs = args.Arguments;
    }
    const env = validateMcpEnvironment(args.Environment ?? args.Env ?? args.env);
    const description = typeof args.Description === 'string' ? args.Description.trim() : '';

    const id = normalizeMcpServerId(rawName);
    if (!id) {
      throw new Error("Invalid parameter: 'Name' must contain alphanumeric characters.");
    }
    if (BUNDLED_MCP_SERVER_IDS.has(id)) {
      throw new Error(
        `Unable to register local MCP server because the generated ID conflicted with a reserved server ID ('${id}').`,
      );
    }

    const srv: LocalMcpServerConfig = {
      id,
      name: rawName,
      description: description || undefined,
      command,
      args: cmdArgs,
      env: Object.keys(env).length ? env : undefined,
      cwd: this.cwd,
      source: 'custom-persisted',
      bundled: false,
      enabled: true,
    };

    // Stop any prior client with the same ID, start fresh, and probe tools/list to verify health
    const oldClient = this.clients.get(id);
    if (oldClient) {
      oldClient.close();
      this.clients.delete(id);
    }
    const client = new StdioMCPClient(srv);
    let tools: McpToolInfo[];
    try {
      tools = await client.listTools(20000, opts.signal);
    } catch (err) {
      client.close();
      throw new Error(`Failed to start MCP server '${rawName}': ${(err as Error)?.message || err}`);
    }
    this.clients.set(id, client);

    // Update probe cache + persist server config to state/gem-mcp-servers.json
    const fp = computeServerFingerprint(srv);
    const cache = this.loadProbeCache();
    cache[id] = { fingerprint: fp, probedAt: Date.now(), tools };
    this.saveProbeCache(cache);

    const persisted = this.loadPersistedCustomServers().filter((s) => s.id !== id);
    persisted.push({
      id,
      name: rawName,
      ...(description ? { description } : {}),
      command,
      args: cmdArgs,
      ...(Object.keys(env).length ? { env } : {}),
      addedAt: new Date().toISOString(),
      enabled: true,
    });
    this.savePersistedCustomServers(persisted);

    const mentionHandle = `@${id}`;
    return {
      started: true,
      server_id: id,
      name: rawName,
      mention_handle: mentionHandle,
      tools_count: tools.length,
      tools: tools.map((t) => ({ name: t.name, description: t.description || '' })),
      message: `Started local MCP server '${rawName}' (${tools.length} discovered tool(s)) and saved it. You can call its tools using client:execute_mcp with ServerName='${id}', mention handle: ${mentionHandle}.`,
    };
  }

  /** Parse and dispatch direct local MCP tool invocations (`custom_local_mcp__<server>:<tool>` or `bundled_mcp__<server>:<tool>`). */
  parseDirectMcpToolName(rawName: string): { serverName: string; toolName: string } | null {
    const clean = String(rawName || '').replace(/^client:/, '');
    const m = /^(?:custom_local_mcp__|bundled_mcp__)([a-zA-Z0-9_-]+)[:.](.+)$/.exec(clean);
    if (m) return { serverName: m[1], toolName: m[2] };
    // Also support `<knownServerId>:<tool>` when serverId is registered
    const colon = /^([a-zA-Z0-9_-]+):([a-zA-Z0-9_.-]+)$/.exec(clean);
    if (colon && this.findServer(colon[1])) {
      return { serverName: colon[1], toolName: colon[2] };
    }
    return null;
  }

  async executeDirectMcpTool(
    rawName: string,
    args: Record<string, unknown> = {},
    opts: { timeoutMs?: number; signal?: AbortSignal | null } = {},
  ) {
    const parsed = this.parseDirectMcpToolName(rawName);
    if (!parsed) throw new Error(`Unsupported local MCP tool: ${rawName}`);
    return this.executeMcpTool(
      { ServerName: parsed.serverName, ToolName: parsed.toolName, Arguments: args },
      opts,
    );
  }

  cleanup(): void {
    for (const client of this.clients.values()) {
      try { client.close(); } catch {}
    }
    this.clients.clear();
  }
}
