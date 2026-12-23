// Native local Mac tool runtime ported from Gemini.app (Janus) device_tools_agent.json.
// Strips all Computer Use / Virtual Display / GUI tools; provides clean local filesystem,
// grep/find, bash command (sync + background), Python 3, connected folders, and MCP tools.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { readdir as readdirAsync, stat as statAsync } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, extname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { resolveGeminiAppDir } from '../config.ts';
import { LocalMcpRegistry } from './gem-mcp.ts';
import { executeListLocalMemories, executeReadLocalMemory } from './gem-memory.ts';
import {
  executeInstallCloudSkill,
  executeListSkills,
  executeLookupSkills,
  executePackageAndUploadSkill,
} from './gem-skills.ts';

const execFileAsync = promisify(execFile);
const SCHEMAS_PATH =
  process.env.GEMINI_APP_TOOL_SCHEMAS_PATH ||
  join(resolveGeminiAppDir(), 'Contents', 'Resources', 'FirstPartyToolSchemas.bundle', 'device_tools_agent.json');

export type BeforeToolExecuteDecision =
  | { allowed: true }
  | { allowed: false; cancelled?: boolean; reason?: string };

export type BeforeToolExecuteHook = (ctx: {
  callId: string;
  name: string;
  args: Record<string, unknown>;
  cwd: string;
}) => Promise<BeforeToolExecuteDecision> | BeforeToolExecuteDecision;

export interface MediaMimeSpec {
  mime: string;
  fileType: number;
}

export interface JanusToolOperation {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface ToolAttachmentPayload {
  path: string;
  bytes: Buffer;
  mimeType: string;
  fileType: number;
  fileName: string;
}

export interface ToolStartEvent {
  type: 'tool_start';
  callId: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolEndEvent {
  type: 'tool_end';
  callId: string;
  name: string;
  ok: boolean;
  result?: unknown;
  error?: string;
  cancelled?: boolean;
}

export type LocalToolEvent = ToolStartEvent | ToolEndEvent;

export interface LocalToolRuntimeOptions {
  root?: string;
  cwd?: string;
  connectedFolders?: string[];
  onEvent?: ((ev: LocalToolEvent) => void) | null;
  signal?: AbortSignal | null;
  priorCommandLabels?: Map<string, string> | Set<string> | null;
  extraEnv?: Record<string, string> | null;
  mcpRegistry?: LocalMcpRegistry | null;
  beforeToolExecute?: BeforeToolExecuteHook | null;
  skillFetcher?: (url: string, signal?: AbortSignal | null) => Promise<Buffer>;
  skillUploader?: (zipPath: string, bytes: Buffer, skillName: string) => Promise<{ blobId?: string; url?: string }>;
}

export type ToolExecuteResult =
  | { ok: true; result: unknown }
  | { ok: false; error: string; cancelled?: boolean };

interface BackgroundCommandRecord {
  proc: ChildProcess;
  stdout: string;
  stderr: string;
  done: boolean;
  procExited: boolean;
  exitCode: number | null;
  waiters: Array<() => void>;
}

interface ReplacementChunk {
  StartLine?: number;
  EndLine?: number;
  TargetContent?: string;
  ReplacementContent?: string;
  AllowMultiple?: boolean;
}

// Official Gemini.app (1.159.4.1815) FileType enum verified from SwiftProtobuf NameMap:
// 1=IMAGE, 2=VIDEO, 4=AUDIO, 7=EXCEL, 10=WORD, 11=PDF, 12=POWERPOINT
export const MEDIA_MIMES: Record<string, MediaMimeSpec> = {
  '.png': { mime: 'image/png', fileType: 1 },
  '.jpg': { mime: 'image/jpeg', fileType: 1 },
  '.jpeg': { mime: 'image/jpeg', fileType: 1 },
  '.webp': { mime: 'image/webp', fileType: 1 },
  '.gif': { mime: 'image/gif', fileType: 1 },
  '.bmp': { mime: 'image/bmp', fileType: 1 },
  '.heic': { mime: 'image/heic', fileType: 1 },
  '.mp4': { mime: 'video/mp4', fileType: 2 },
  '.mov': { mime: 'video/quicktime', fileType: 2 },
  '.webm': { mime: 'video/webm', fileType: 2 },
  '.m4v': { mime: 'video/x-m4v', fileType: 2 },
  '.mp3': { mime: 'audio/mpeg', fileType: 4 },
  '.wav': { mime: 'audio/wav', fileType: 4 },
  '.m4a': { mime: 'audio/mp4', fileType: 4 },
  '.ogg': { mime: 'audio/ogg', fileType: 4 },
  '.flac': { mime: 'audio/flac', fileType: 4 },
  '.aac': { mime: 'audio/aac', fileType: 4 },
  '.xlsx': { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', fileType: 7 },
  '.xls': { mime: 'application/vnd.ms-excel', fileType: 7 },
  '.docx': { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', fileType: 10 },
  '.doc': { mime: 'application/msword', fileType: 10 },
  '.pdf': { mime: 'application/pdf', fileType: 11 },
  '.pptx': { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', fileType: 12 },
  '.ppt': { mime: 'application/vnd.ms-powerpoint', fileType: 12 },
};

function killProcTree(proc: ChildProcess | null | undefined, sig: NodeJS.Signals = 'SIGTERM'): void {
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

function buildToolEnv(cwd: string, extraEnv: Record<string, string> | null = null): NodeJS.ProcessEnv {
  const home = homedir();
  const nodeBin = dirname(process.execPath);
  const extra = process.platform === 'win32'
    ? [nodeBin, join(home, '.local', 'bin')]
    : [nodeBin, join(home, '.local/bin'), '/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
  const cur = String(process.env.PATH || '').split(delimiter).filter(Boolean);
  const merged = [...new Set([...extra, ...cur])].join(delimiter);
  return { ...process.env, ...(extraEnv || {}), PATH: merged, GEMINI_WORKSPACE_DIR: cwd };
}

const DISABLED_TOOL_NAMES = new Set([
  'paste_to_cursor',
  'generate_and_paste',
  'close_stream',
]);

/** Load official Janus device_tools_agent schemas (minus disabled/GUI tools), adding dynamic_run_command schema. */
export function loadJanusToolSchemas(): JanusToolOperation[] {
  let ops: JanusToolOperation[] = [];
  if (existsSync(SCHEMAS_PATH)) {
    const raw = JSON.parse(readFileSync(SCHEMAS_PATH, 'utf8')) as { operations?: JanusToolOperation[] };
    ops = Array.isArray(raw.operations) ? raw.operations : [];
  }
  return ops
    .filter((op) => op?.name && !DISABLED_TOOL_NAMES.has(op.name))
    .map((op) => {
      if (op.name === 'run_command') {
        return {
          ...op,
          inputSchema: {
            type: 'object',
            properties: {
              CommandLine: { type: 'string', description: 'The exact bash command line string to execute.' },
              Cwd: { type: 'string', description: 'Optional working directory for the command.' },
              WaitMsBeforeAsync: { type: 'integer', description: 'Milliseconds to wait before returning background status (default 10000).' },
              intent: { type: 'string', description: 'Short explanation of what this command does.' },
            },
            required: ['CommandLine'],
          },
        };
      }
      return op;
    });
}

export function expandPath(rawPath: unknown, cwd?: string): string {
  let s = String(rawPath || '').trim();
  const home = homedir();
  s = s.replace(/\$HOME\b/g, home).replace(/\$GEMINI_WORKSPACE_DIR\b/g, cwd || home);
  if (s === '~') s = home;
  else if (s.startsWith('~/')) s = join(home, s.slice(2));
  return resolve(cwd || home, s);
}

function globToRegex(glob: string, caseInsensitive = true): RegExp {
  let re = '^';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === '*') re += '.*';
    else if (ch === '?') re += '.';
    else if (/[.+^${}()|[\]\\]/.test(ch)) re += '\\' + ch;
    else re += ch;
  }
  re += '$';
  return new RegExp(re, caseInsensitive ? 'i' : '');
}

export class LocalToolRuntime {
  root?: string;
  cwd: string;
  connectedFolders: Set<string>;
  onEvent: ((ev: LocalToolEvent) => void) | null;
  signal: AbortSignal | null;
  priorCommandLabels: Map<string, string> | Set<string> | null;
  extraEnv: Record<string, string> | null;
  mcpRegistry: LocalMcpRegistry;
  ownMcpRegistry: boolean;
  beforeToolExecute: BeforeToolExecuteHook | null;
  skillFetcher?: (url: string, signal?: AbortSignal | null) => Promise<Buffer>;
  skillUploader?: (zipPath: string, bytes: Buffer, skillName: string) => Promise<{ blobId?: string; url?: string }>;
  aborted: boolean;
  commands: Map<string, BackgroundCommandRecord>;

  constructor({
    root,
    cwd,
    connectedFolders = [],
    onEvent = null,
    signal = null,
    priorCommandLabels = null,
    extraEnv = null,
    mcpRegistry = null,
    beforeToolExecute = null,
    skillFetcher,
    skillUploader,
  }: LocalToolRuntimeOptions = {}) {
    this.root = root;
    this.cwd = resolve(cwd || process.cwd());
    this.connectedFolders = new Set([this.cwd, ...connectedFolders.map((p) => resolve(p))]);
    this.onEvent = onEvent;
    this.signal = signal;
    this.priorCommandLabels = priorCommandLabels;
    this.extraEnv = extraEnv || null;
    this.ownMcpRegistry = !mcpRegistry;
    this.mcpRegistry = mcpRegistry || new LocalMcpRegistry({ root, cwd: this.cwd });
    this.beforeToolExecute = beforeToolExecute || null;
    this.skillFetcher = skillFetcher;
    this.skillUploader = skillUploader;
    this.aborted = false;
    this.commands = new Map(); // cmdId -> { proc, stdout, stderr, done, exitCode, waiters }
    if (signal) {
      if (signal.aborted) this.aborted = true;
      else signal.addEventListener('abort', () => this.cleanup(), { once: true });
    }
  }

  async execute(toolName: string, args: Record<string, unknown> = {}): Promise<ToolExecuteResult> {
    if (this.aborted || this.signal?.aborted) {
      return { ok: false, error: 'aborted', cancelled: true };
    }
    const cleanName = String(toolName || '').replace(/^client:/, '');
    const callId = randomUUID();
    this.onEvent?.({ type: 'tool_start', callId, name: cleanName, args });
    if (this.beforeToolExecute) {
      let decision: BeforeToolExecuteDecision;
      try {
        decision = await this.beforeToolExecute({ callId, name: cleanName, args: args || {}, cwd: this.cwd });
      } catch (err) {
        const msg = (err as Error | null)?.message || String(err);
        this.onEvent?.({ type: 'tool_end', callId, name: cleanName, ok: false, error: msg, cancelled: true });
        return { ok: false, error: msg, cancelled: true };
      }
      if (!decision?.allowed) {
        const reason = decision?.reason || 'Tool execution cancelled by user permission policy';
        this.onEvent?.({ type: 'tool_end', callId, name: cleanName, ok: false, error: reason, cancelled: true });
        return { ok: false, error: reason, cancelled: true };
      }
    }
    try {
      const result = await this._dispatch(cleanName, args || {});
      const rec = result && typeof result === 'object' ? (result as Record<string, unknown>) : null;
      const publicResult = rec && rec._attachment
        ? { path: rec.path, mimeType: rec.mimeType, sizeBytes: rec.sizeBytes, attached: true, note: rec.note }
        : result;
      this.onEvent?.({ type: 'tool_end', callId, name: cleanName, ok: true, result: publicResult });
      return { ok: true, result };
    } catch (err) {
      const msg = (err as Error | null)?.message || String(err);
      this.onEvent?.({ type: 'tool_end', callId, name: cleanName, ok: false, error: msg });
      return { ok: false, error: msg };
    }
  }

  async _dispatch(name: string, a: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case 'list_dir': return this._listDir(a);
      case 'view_file':
      case 'read_file': return this._viewFile(a);
      case 'write_to_file':
      case 'write_file': return this._writeToFile(a);
      case 'replace_file_content':
      case 'edit_file': return this._replaceFileContent(a);
      case 'multi_replace_file_content': return this._multiReplaceFileContent(a);
      case 'find_by_name': return this._findByName(a);
      case 'grep_search': return this._grepSearch(a);
      case 'run_command': return this._runCommand(a);
      case 'command_status': return this._commandStatus(a);
      case 'send_command_input': return this._sendCommandInput(a);
      case 'run_python': return this._runPython(a);
      case 'connect_folders': return this._connectFolders(a);
      case 'find_folders': return this._findFolders(a);
      // Native Gemini.app Skills desktop tools
      case 'list_skills': return executeListSkills(a, { cwd: this.cwd, root: this.root, home: this.mcpRegistry.home });
      case 'lookup_skill':
      case 'lookup_skills': return executeLookupSkills(a, { cwd: this.cwd, root: this.root, home: this.mcpRegistry.home });
      case 'install_cloud_skill': return executeInstallCloudSkill(a, { root: this.root, signal: this.signal, fetcher: this.skillFetcher });
      case 'package_and_upload_skill': return executePackageAndUploadSkill(a, { cwd: this.cwd, signal: this.signal, uploader: this.skillUploader });
      // Local shared memory tools (read-on-demand)
      case 'list_local_memories': return executeListLocalMemories(a, { home: this.mcpRegistry.home });
      case 'read_local_memory': return executeReadLocalMemory(a, { home: this.mcpRegistry.home });
      // Native Gemini.app Local MCP desktop tools
      case 'list_mcp':
      case 'list_mcp_servers': return this.mcpRegistry.executeListMcp(a, { signal: this.signal });
      case 'execute_mcp':
      case 'run_mcp_tool': return this.mcpRegistry.executeMcpTool(a, { signal: this.signal });
      case 'start_mcp_server': return this.mcpRegistry.executeStartMcpServer(a, { signal: this.signal });
      default:
        if (this.mcpRegistry.parseDirectMcpToolName(name)) {
          return this.mcpRegistry.executeDirectMcpTool(name, a, { signal: this.signal });
        }
        throw new Error(`Unsupported local tool: ${name}`);
    }
  }

  _listDir(a: Record<string, unknown>) {
    const dir = expandPath(a.DirectoryPath || a.path || this.cwd, this.cwd);
    const entries = readdirSync(dir, { withFileTypes: true }).slice(0, 500);
    return entries.map((e) => {
      const full = join(dir, e.name);
      let size = 0;
      if (e.isFile()) {
        try { size = statSync(full).size; } catch {}
      }
      return { name: e.name, type: e.isDirectory() ? 'directory' : 'file', ...(e.isFile() ? { size } : {}) };
    });
  }

  _viewFile(a: Record<string, unknown>) {
    const filePath = expandPath(a.AbsolutePath || a.path, this.cwd);
    const st = statSync(filePath);
    if (st.isDirectory()) {
      throw new Error(`Path is a directory, not a file: ${filePath}. Use list_dir instead.`);
    }
    const ext = extname(filePath).toLowerCase();
    const media = MEDIA_MIMES[ext];
    if (media) {
      if (st.size > 24 * 1024 * 1024) {
        throw new Error(`Media file exceeds 24MB limit (${st.size} bytes): ${filePath}`);
      }
      const bytes = readFileSync(filePath);
      const attachment: ToolAttachmentPayload = {
        path: filePath,
        bytes,
        mimeType: media.mime,
        fileType: media.fileType,
        fileName: basename(filePath),
      };
      return {
        _attachment: attachment,
        path: filePath,
        mimeType: media.mime,
        sizeBytes: bytes.length,
        note: `Attached ${media.mime} (${bytes.length} bytes) for visual inspection.`,
      };
    }
    const MAX_TEXT_BYTES = 20 * 1024 * 1024;
    if (st.size > MAX_TEXT_BYTES) {
      throw new Error(`File too large for view_file (${st.size} bytes > 20MB): ${filePath}. Use run_command (head/tail/sed) instead.`);
    }
    if (st.size > 0) {
      const probeLen = Math.min(8192, st.size);
      const probeBuf = Buffer.allocUnsafe(probeLen);
      const fd = openSync(filePath, 'r');
      let got = 0;
      try { got = readSync(fd, probeBuf, 0, probeLen, 0); } finally { closeSync(fd); }
      if (probeBuf.subarray(0, got).includes(0)) {
        throw new Error(`Binary file cannot be viewed as text (${st.size} bytes): ${filePath}`);
      }
    }
    const raw = readFileSync(filePath, 'utf8');
    const lines = raw.split('\n');
    const start = Math.max(1, Number(a.StartLine) || 1);
    const end = Math.min(lines.length, Number(a.EndLine) || Math.min(lines.length, start + 799));
    const slice = lines.slice(start - 1, end).map((l, idx) => `${start + idx}: ${l.replace(/\r$/, '')}`).join('\n');
    const truncated = slice.length > 65536;
    return { path: filePath, totalLines: lines.length, startLine: start, endLine: end, ...(truncated ? { truncated: true } : {}), content: slice.slice(0, 65536) };
  }

  _writeToFile(a: Record<string, unknown>) {
    const filePath = expandPath(a.TargetFile || a.path, this.cwd);
    if (existsSync(filePath) && a.Overwrite === false) {
      throw new Error(`File already exists and Overwrite is false: ${filePath}`);
    }
    if (a.Base64Content !== undefined && a.Base64Content !== null) {
      const clean = String(a.Base64Content).replace(/\s+/g, '');
      if (!clean || clean.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) {
        throw new Error('Invalid Base64Content: failed to decode Base64 data.');
      }
      const buf = Buffer.from(clean, 'base64');
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, buf);
      return { path: filePath, bytesWritten: buf.length };
    }
    const rawContent = a.Content ?? a.CodeContent ?? a.content;
    if (rawContent === undefined) {
      throw new Error('Content is required for write_to_file');
    }
    const content = String(rawContent);
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, content, 'utf8');
    return { path: filePath, bytesWritten: Buffer.byteLength(content, 'utf8') };
  }

  _replaceFileContent(a: Record<string, unknown>) {
    const filePath = expandPath(a.TargetFile || a.path, this.cwd);
    const orig = readFileSync(filePath, 'utf8');
    let target = String(a.TargetContent ?? a.Target ?? '');
    let repl = String(a.ReplacementContent ?? a.Replacement ?? '');
    if (!target) throw new Error('TargetContent is empty');
    if (!orig.includes(target) && orig.includes('\r\n') && !target.includes('\r\n')) {
      const crlfTarget = target.replace(/\n/g, '\r\n');
      if (orig.includes(crlfTarget)) {
        target = crlfTarget;
        repl = repl.replace(/\r?\n/g, '\r\n');
      }
    }
    if (!orig.includes(target)) throw new Error(`TargetContent not found in ${filePath}`);
    let next: string;
    if (Number(a.StartLine) > 0 && Number(a.EndLine) >= Number(a.StartLine)) {
      const lines = orig.split('\n');
      const sIdx = Math.max(0, Number(a.StartLine) - 1);
      const eIdx = Math.min(lines.length, Number(a.EndLine));
      const before = lines.slice(0, sIdx).join('\n');
      const mid = lines.slice(sIdx, eIdx).join('\n');
      const after = lines.slice(eIdx).join('\n');
      if (mid.includes(target)) {
        const parts: string[] = [];
        if (sIdx > 0) parts.push(before);
        parts.push(a.AllowMultiple ? mid.split(target).join(repl) : mid.replace(target, () => repl));
        if (eIdx < lines.length) parts.push(after);
        next = parts.join('\n');
      } else {
        next = a.AllowMultiple ? orig.split(target).join(repl) : orig.replace(target, () => repl);
      }
    } else if (a.AllowMultiple) {
      next = orig.split(target).join(repl);
    } else {
      next = orig.replace(target, () => repl);
    }
    writeFileSync(filePath, next, 'utf8');
    return { path: filePath, replaced: true };
  }

  _multiReplaceFileContent(a: Record<string, unknown>) {
    const filePath = expandPath(a.TargetFile || a.path, this.cwd);
    let text = readFileSync(filePath, 'utf8');
    const parsedChunks: unknown = typeof a.ReplacementChunks === 'string'
      ? JSON.parse(a.ReplacementChunks)
      : a.ReplacementChunks;
    if (!Array.isArray(parsedChunks)) throw new Error('ReplacementChunks must be a JSON array');
    const chunks = parsedChunks as ReplacementChunk[];
    // Apply line-scoped chunks bottom-up so earlier insertions/deletions do not shift later StartLine/EndLine indices
    const ordered = chunks.every((ch) => Number(ch?.StartLine) > 0)
      ? [...chunks].sort((x, y) => Number(y.StartLine) - Number(x.StartLine))
      : chunks;
    for (const ch of ordered) {
      let target = String(ch.TargetContent ?? '');
      let repl = String(ch.ReplacementContent ?? '');
      if (target && !text.includes(target) && text.includes('\r\n') && !target.includes('\r\n')) {
        const crlfTarget = target.replace(/\n/g, '\r\n');
        if (text.includes(crlfTarget)) {
          target = crlfTarget;
          repl = repl.replace(/\r?\n/g, '\r\n');
        }
      }
      if (!target || !text.includes(target)) throw new Error(`Chunk target not found in ${filePath}`);
      if (Number(ch.StartLine) > 0 && Number(ch.EndLine) >= Number(ch.StartLine)) {
        const lines = text.split('\n');
        const sIdx = Math.max(0, Number(ch.StartLine) - 1);
        const eIdx = Math.min(lines.length, Number(ch.EndLine));
        const before = lines.slice(0, sIdx).join('\n');
        const mid = lines.slice(sIdx, eIdx).join('\n');
        const after = lines.slice(eIdx).join('\n');
        if (mid.includes(target)) {
          const parts: string[] = [];
          if (sIdx > 0) parts.push(before);
          parts.push(ch.AllowMultiple ? mid.split(target).join(repl) : mid.replace(target, () => repl));
          if (eIdx < lines.length) parts.push(after);
          text = parts.join('\n');
        } else {
          text = ch.AllowMultiple ? text.split(target).join(repl) : text.replace(target, () => repl);
        }
      } else if (ch.AllowMultiple) {
        text = text.split(target).join(repl);
      } else {
        text = text.replace(target, () => repl);
      }
    }
    writeFileSync(filePath, text, 'utf8');
    return { path: filePath, chunksApplied: chunks.length };
  }

  async _findByName(a: Record<string, unknown>) {
    const root = expandPath(a.SearchDirectory || this.cwd, this.cwd);
    const re = globToRegex(String(a.Pattern || '*'), true);
    const maxDepth = Math.min(20, Math.max(1, Number(a.MaxDepth) || 10));
    const typeFilter = String(a.Type || 'any').toLowerCase();
    const MAX_MATCHES = 50;
    const MAX_DIRS = 2000;
    const MAX_TIME_MS = 5000;
    const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', '__pycache__']);
    const matches: Array<{ path: string; type: 'directory' | 'file'; size: number }> = [];
    const deadline = Date.now() + MAX_TIME_MS;
    let dirsVisited = 0;
    let truncated = false;
    const queue: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 1 }];
    while (queue.length > 0 && matches.length < MAX_MATCHES) {
      if (this.signal?.aborted) throw new Error('aborted');
      if (dirsVisited >= MAX_DIRS || Date.now() > deadline) {
        truncated = true;
        break;
      }
      const nextItem = queue.shift();
      if (!nextItem) break;
      const { dir, depth } = nextItem;
      if (depth > maxDepth) continue;
      dirsVisited++;
      let entries;
      try { entries = await readdirAsync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (matches.length >= MAX_MATCHES) break;
        if (SKIP_DIRS.has(e.name)) continue;
        const full = join(dir, e.name);
        const isDir = e.isDirectory();
        if (re.test(e.name)) {
          if (typeFilter === 'any' || (typeFilter === 'directory' && isDir) || (typeFilter === 'file' && !isDir)) {
            let size = 0;
            if (!isDir) {
              try { size = (await statAsync(full)).size; } catch {}
            }
            matches.push({ path: relative(root, full), type: isDir ? 'directory' : 'file', size });
          }
        }
        if (isDir && depth < maxDepth) queue.push({ dir: full, depth: depth + 1 });
      }
    }
    return { directory: root, matches, ...(truncated ? { truncated: true, dirsVisited } : {}) };
  }

  async _grepSearch(a: Record<string, unknown>) {
    const searchPath = expandPath(a.SearchPath || this.cwd, this.cwd);
    const query = String(a.Query || '');
    if (!query) throw new Error('Query is required');
    const args = ['-n', '-m', '50', '--no-heading', '--color', 'never'];
    if (a.CaseInsensitive !== false) args.push('-i');
    if (!a.IsRegex) args.push('-F');
    args.push('--', query, searchPath);
    const trimMatches = (rawOut: unknown) =>
      String(rawOut || '').split('\n').filter(Boolean).slice(0, 50).map((l) => (l.length > 500 ? `${l.slice(0, 500)}…` : l));
    try {
      const { stdout } = await execFileAsync('/opt/homebrew/bin/rg', args, { maxBuffer: 2 * 1024 * 1024, timeout: 15000, signal: this.signal || undefined });
      return { matches: trimMatches(stdout) };
    } catch (e) {
      const errObj = e as { code?: number | string; name?: string };
      if (errObj.code === 1) return { matches: [] };
      if (errObj.name === 'AbortError' || this.signal?.aborted) throw new Error('aborted');
      const { stdout } = await execFileAsync(
        '/usr/bin/grep',
        ['-rn', ...(a.CaseInsensitive !== false ? ['-i'] : []), ...(a.IsRegex ? ['-E'] : ['-F']), '--', query, searchPath],
        { maxBuffer: 2 * 1024 * 1024, timeout: 15000, signal: this.signal || undefined },
      ).catch((ge: { stdout?: string }) => ({ stdout: ge.stdout || '' }));
      return { matches: trimMatches(stdout) };
    }
  }

  _runCommand(a: Record<string, unknown>) {
    const cmdLine = String(a.CommandLine || a.command || '');
    if (!cmdLine) throw new Error('CommandLine is required');
    let cwd = a.Cwd ? expandPath(a.Cwd, this.cwd) : this.cwd;
    if (!existsSync(cwd)) {
      if (a.Cwd) {
        throw new Error(`Working directory does not exist: ${cwd}. Pass an existing Cwd (e.g. ${this.cwd}) or create the directory first.`);
      }
      cwd = homedir();
    } else {
      let isDir = false;
      try { isDir = statSync(cwd).isDirectory(); } catch {}
      if (!isDir) throw new Error(`Working directory is not a directory: ${cwd}`);
    }
    const waitMs = Math.min(30000, Math.max(500, Number(a.WaitMsBeforeAsync) || 10000));
    const cmdId = randomUUID();
    const isWin = process.platform === 'win32';
    const shellBin = isWin ? 'powershell.exe' : '/bin/bash';
    const shellArgs = isWin ? ['-NoProfile', '-NonInteractive', '-Command', cmdLine] : ['-c', cmdLine];
    const proc = spawn(shellBin, shellArgs, {
      cwd,
      env: buildToolEnv(this.cwd, this.extraEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: !isWin,
      ...(isWin ? { windowsHide: true } : {}),
    });
    const rec: BackgroundCommandRecord = { proc, stdout: '', stderr: '', done: false, procExited: false, exitCode: null, waiters: [] };
    this.commands.set(cmdId, rec);
    if (this.commands.size > 80) {
      let pruned = 0;
      for (const [oldId, oldRec] of this.commands) {
        if (oldId === cmdId || !oldRec.done) continue;
        this.commands.delete(oldId);
        if (++pruned >= 40) break;
      }
    }
    const wakeAll = () => {
      for (const fn of rec.waiters.splice(0)) {
        try { fn(); } catch {}
      }
    };
    proc.stdin?.on('error', () => {});
    proc.stdout.on('data', (d: Buffer) => { rec.stdout = (rec.stdout + d.toString('utf8')).slice(-65536); });
    proc.stderr.on('data', (d: Buffer) => { rec.stderr = (rec.stderr + d.toString('utf8')).slice(-32768); });
    proc.on('error', (err) => {
      rec.done = true;
      rec.procExited = true;
      rec.exitCode = 1;
      rec.stderr = (rec.stderr + (rec.stderr ? '\n' : '') + (err?.message || String(err))).slice(-32768);
      wakeAll();
    });
    proc.on('close', (code) => {
      rec.done = true;
      rec.procExited = true;
      rec.exitCode = code ?? 0;
      wakeAll();
    });
    return new Promise((resolveDone) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (rec.done) {
          resolveDone({ command_id: cmdId, status: 'done', exit_code: rec.exitCode, stdout: rec.stdout, stderr: rec.stderr });
        } else {
          resolveDone({ command_id: cmdId, status: 'background', stdout: rec.stdout, stderr: rec.stderr });
        }
      };
      if (rec.done) return finish();
      const onWake = () => { clearTimeout(timer); finish(); };
      const timer = setTimeout(() => {
        const idx = rec.waiters.indexOf(onWake);
        if (idx >= 0) rec.waiters.splice(idx, 1);
        finish();
      }, waitMs);
      rec.waiters.push(onWake);
    });
  }

  _commandStatus(a: Record<string, unknown>) {
    const cmdId = String(a.CommandId || '');
    const rec = this.commands.get(cmdId);
    if (!rec) {
      if (this.priorCommandLabels?.has?.(cmdId) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cmdId)) {
        return {
          command_id: cmdId,
          status: 'terminated',
          note: 'This background command is no longer active (the previous turn ended, was interrupted, or the runner reloaded). Re-run the command if needed.',
        };
      }
      throw new Error(`Unknown CommandId: ${a.CommandId}`);
    }
    const waitSec = Math.min(45, Math.max(0, Number(a.WaitDurationSeconds) || 0));
    const maxChars = Math.min(65536, Math.max(256, Number(a.OutputCharacterCount) || 16000));
    const snap = () => ({
      command_id: a.CommandId,
      status: rec.done ? 'done' : 'running',
      ...(rec.done ? { exit_code: rec.exitCode } : {}),
      stdout: rec.stdout.slice(-maxChars),
      stderr: rec.stderr.slice(-maxChars),
    });
    if (rec.done || waitSec === 0 || this.signal?.aborted) return snap();
    return new Promise((res) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        this.signal?.removeEventListener?.('abort', onAbort);
        const idx = rec.waiters.indexOf(onWake);
        if (idx >= 0) rec.waiters.splice(idx, 1);
        res(snap());
      };
      const onWake = () => done();
      const onAbort = () => done();
      const t = setTimeout(done, waitSec * 1000);
      this.signal?.addEventListener?.('abort', onAbort, { once: true });
      rec.waiters.push(onWake);
    });
  }

  async _sendCommandInput(a: Record<string, unknown>) {
    const cmdId = String(a.CommandId || '');
    const rec = this.commands.get(cmdId);
    if (!rec) {
      if (this.priorCommandLabels?.has?.(cmdId) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cmdId)) {
        return {
          command_id: cmdId,
          status: 'terminated',
          note: 'This background command is no longer active (the previous turn ended, was interrupted, or the runner reloaded). Re-run the command if needed.',
        };
      }
      throw new Error(`Unknown CommandId: ${a.CommandId}`);
    }
    if (a.Terminate) {
      killProcTree(rec.proc, 'SIGTERM');
      setTimeout(() => { if (!rec.procExited) killProcTree(rec.proc, 'SIGKILL'); }, 400).unref?.();
    } else if (typeof a.Input === 'string' && !rec.procExited && rec.proc?.stdin?.writable) {
      try { rec.proc.stdin.write(a.Input); } catch {}
    }
    const waitMs = Math.min(10000, Math.max(500, Number(a.WaitMs) || 1000));
    if (!rec.done && !this.signal?.aborted) {
      await new Promise<void>((r) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(t);
          this.signal?.removeEventListener?.('abort', finish);
          const idx = rec.waiters.indexOf(finish);
          if (idx >= 0) rec.waiters.splice(idx, 1);
          r();
        };
        const t = setTimeout(finish, waitMs);
        this.signal?.addEventListener?.('abort', finish, { once: true });
        rec.waiters.push(finish);
      });
    }
    return { command_id: a.CommandId, status: rec.done ? 'done' : 'running', stdout: rec.stdout.slice(-16000), stderr: rec.stderr.slice(-8000) };
  }

  async _runPython(a: Record<string, unknown>) {
    const code = String(a.Code || '');
    if (!code) throw new Error('Code is required');
    const pyBin = existsSync('/opt/homebrew/bin/python3') ? '/opt/homebrew/bin/python3' : '/usr/bin/python3';
    try {
      const { stdout, stderr } = await execFileAsync(pyBin, ['-c', code], {
        cwd: existsSync(this.cwd) ? this.cwd : homedir(),
        env: buildToolEnv(this.cwd, this.extraEnv),
        timeout: 30000,
        maxBuffer: 4 * 1024 * 1024,
        signal: this.signal || undefined,
      });
      return { exit_code: 0, stdout: String(stdout || '').slice(-65536), stderr: String(stderr || '').slice(-32768) };
    } catch (e) {
      const errObj = e as { name?: string; code?: number | string; stdout?: string; stderr?: string; message?: string };
      if (errObj.name === 'AbortError' || this.signal?.aborted) throw new Error('aborted');
      return { exit_code: Number(errObj.code) || 1, stdout: String(errObj.stdout || '').slice(-65536), stderr: String(errObj.stderr || errObj.message || '').slice(-32768) };
    }
  }

  _connectFolders(a: Record<string, unknown>) {
    if (Array.isArray(a.Paths)) {
      for (const p of a.Paths) {
        const abs = expandPath(p, this.cwd);
        if (existsSync(abs)) this.connectedFolders.add(abs);
      }
    }
    return { connected_folders: [...this.connectedFolders] };
  }

  _findFolders(a: Record<string, unknown>) {
    const home = homedir();
    const folderPat = a.FolderPattern ? globToRegex(String(a.FolderPattern), true) : null;
    const filePat = a.FilePattern ? globToRegex(String(a.FilePattern), true) : null;
    const seen = new Set<string>();
    const found: string[] = [];
    const matchedFiles: Record<string, string[]> = {};
    const checkDir = (dirPath: string, name: string) => {
      if (seen.has(dirPath) || found.length >= 25) return;
      if (folderPat && !folderPat.test(name)) return;
      if (filePat) {
        const hits: string[] = [];
        try {
          for (const ce of readdirSync(dirPath, { withFileTypes: true })) {
            if (ce.isFile() && filePat.test(ce.name)) {
              hits.push(ce.name);
              if (hits.length >= 10) break;
            }
          }
        } catch {}
        if (!hits.length) return;
        matchedFiles[dirPath] = hits;
      }
      seen.add(dirPath);
      found.push(dirPath);
    };
    for (const base of [this.cwd, join(home, 'work'), join(home, 'Documents'), join(home, 'Projects')]) {
      if (!existsSync(base)) continue;
      if (filePat && !folderPat) checkDir(base, basename(base));
      try {
        for (const e of readdirSync(base, { withFileTypes: true })) {
          if (!e.isDirectory()) continue;
          checkDir(join(base, e.name), e.name);
          if (found.length >= 25) break;
        }
      } catch {}
    }
    return filePat ? { folders: found, matched_files: matchedFiles } : { folders: found };
  }

  cleanup(): void {
    this.aborted = true;
    for (const rec of this.commands.values()) {
      if (!rec.procExited) {
        killProcTree(rec.proc, 'SIGTERM');
        setTimeout(() => { if (!rec.procExited) killProcTree(rec.proc, 'SIGKILL'); }, 400).unref?.();
      }
      rec.done = true;
      for (const fn of rec.waiters.splice(0)) { try { fn(); } catch {} }
    }
    this.commands.clear();
    if (this.ownMcpRegistry) {
      this.mcpRegistry.cleanup();
    }
  }
}
