// Native Hachimi runner for `Gem` authors powered directly by Janus (Gemini Mac App) HTTP/2 gRPC protocol.
// - ZERO browser at runtime (no Wayfern, no Chrome, no Gemini.app GUI, no AXUIElement)
// - ZERO prompt engineering / XML tool hacks (faithful frontend skin for Gemini native Task mode)
// - Native multimodal vision: Scotty upload for user images + view_file local image/PDF attachments
// - Native local Mac tools (list_dir, view_file, write_to_file, replace_file_content, grep_search, find_by_name, run_command, run_python)
// - Immediate interrupt (Stop button) AND immediate mid-turn steer (user message interrupts current RPC & runs next)
// - Native 1M Gemini Ultra context window (1048576)
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { resolveHachimiRoot } from '../config.ts';
import { CLAUDE_PROJECTS, projectDirName } from '../host-fork.ts';
import { ensureSpaceLayout, resolveSpace } from '../space-runtime.ts';
import { loginViaOrangeFinger, readGemAuth } from './gem-auth.ts';
import {
  createGemTransport,
  createStatusThoughtFormatter,
  detectRequestedMode,
  resolveGemEffort,
  resolveGemModel,
  runGemTurn,
  type QueryAttachmentInput,
} from './gem-client.ts';
import { LocalMcpRegistry } from './gem-mcp.ts';
import { buildBootstrapFiles } from './gem-memory.ts';
import { buildSkillDeclarations } from './gem-skills.ts';
import {
  GEM_CONTEXT_WINDOW,
  GEM_PROVIDER,
  getGemSession,
  setGemSession,
} from './gem-state.ts';
import { expandPath, MEDIA_MIMES, type BeforeToolExecuteHook } from './gem-tools.ts';

export interface UserMessageEnvelope {
  type?: string;
  uuid?: string;
  isMeta?: boolean;
  message?: {
    role?: string;
    content?: string | Array<{
      type?: string;
      text?: string;
      source?: {
        type?: string;
        media_type?: string;
        data?: string;
      };
    }>;
  };
}

export interface OfficialAuthConfig {
  accountEmail?: string;
  account?: string;
  browserProfile?: string;
  egressId?: string | null;
  spaceId?: string;
  gemModel?: string;
  geminiWebModel?: string;
  gemEffort?: string;
  geminiWebEffort?: string;
}

export interface LaunchGemOptions {
  root?: string;
  threadId?: string;
  model?: string;
  resume?: boolean;
  sessionId?: string;
  initialConv?: { cid: string; rid?: string; rcid?: string } | null;
  cwd: string;
  onEvent: (ev: Record<string, unknown>) => void;
  onError?: (err: unknown) => void;
  onExit?: (info: { code: number | null; signal: string | null; stderr: string }) => void;
  onSpawn?: (info: unknown) => void;
  officialAuth?: OfficialAuthConfig;
  spaceId?: string;
  beforeToolExecute?: BeforeToolExecuteHook | null;
  permissionMode?: string;
  runTurnImpl?: typeof runGemTurn;
}

export interface GemRunnerChild extends EventEmitter {
  pid: number | null;
  turnFinished: boolean;
  stdin: {
    write(line: string): boolean;
    end(): void;
  };
  startTurn(v: UserMessageEnvelope): Promise<void>;
  backgroundTask(): Promise<boolean>;
  applyLive(opts?: {
    gemModel?: string;
    gemEffort?: string;
    geminiWebModel?: string;
    geminiWebEffort?: string;
  }): Promise<{ ok: true; model: string; label: string; effort: string; effortLabel: string } | { ok: false; why: string }>;
  softInterrupt(ms?: number): Promise<boolean>;
  close(): void;
  gemGen: number;
  gemEgressId: string | null;
  releaseLinger(): void;
  interrupt(): Promise<void>;
  killNow(): void;
}

interface PendingToolRecord {
  toolUseId: string;
  name: string;
  rawName: string;
  query?: string;
  cmdLabel?: string;
  filePath?: string;
  origFile?: string | null;
  existedLarge?: boolean;
}

interface StructuredPatchHunk {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
}

interface StopHookEntry {
  type?: string;
  command: string;
  timeout?: number;
}

const CTX_WINDOW = GEM_CONTEXT_WINDOW || 1048576; // Gemini Ultra 1M context window

const EXT_MEDIA = MEDIA_MIMES;
const MEDIA_EXT_RE = new RegExp(
  `^##\\s+[^:\\n]+:\\s*(\\/[^\\n]+\\.(?:${Object.keys(EXT_MEDIA).map((e) => e.slice(1).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')}))\\s*$`,
  'gim',
);

/**
 * Compute ONLY the safe newly-appended tail delta when transitioning from already-emitted text `prev`
 * to a full snapshot `next`, so append-only ACP/Orca consumers never re-emit already-streamed prefixes.
 * Returns `''` when `next` adds no real tail (including whitespace-only `.trim()` differences).
 */
export function computeAppendOnlyTailDelta(prev: string, next: string): string {
  if (!next || next === prev) return '';
  if (!prev) return next;

  if (next.trimEnd() === prev.trimEnd() || next.trim() === prev.trim()) {
    return '';
  }

  if (next.startsWith(prev)) {
    return next.slice(prev.length);
  }

  const prevTrimEnd = prev.trimEnd();
  const prevTrailingWs = prev.slice(prevTrimEnd.length);
  const stripOverlappingLeadingWs = (tail: string): string => {
    if (!tail || !tail.trim()) return '';
    if (!prevTrailingWs) return tail;
    let overlap = 0;
    const maxOverlap = Math.min(prevTrailingWs.length, tail.length);
    while (overlap < maxOverlap && prevTrailingWs[overlap] === tail[overlap]) {
      overlap++;
    }
    if (overlap > 0) return tail.slice(overlap);
    if (prevTrailingWs.endsWith('\n') && tail.startsWith('\n')) {
      return tail.replace(/^\n+/, '');
    }
    return tail;
  };

  if (prevTrimEnd && next.startsWith(prevTrimEnd)) {
    return stripOverlappingLeadingWs(next.slice(prevTrimEnd.length));
  }

  if (!prevTrimEnd) return '';
  const candidateLens = [256, 128, 64, 32, 16, 12, 8, 6, 4];
  const tried = new Set<number>();
  const lengthsToTry: number[] = [];
  if (prevTrimEnd.length >= 4 && prevTrimEnd.length < 256) {
    lengthsToTry.push(prevTrimEnd.length);
    tried.add(prevTrimEnd.length);
  }
  for (const len of candidateLens) {
    if (len <= prevTrimEnd.length && !tried.has(len)) {
      lengthsToTry.push(len);
      tried.add(len);
    }
  }

  for (const len of lengthsToTry) {
    const anchor = prevTrimEnd.slice(-len);
    if (len < 8 && anchor.trim().length < 3) continue;
    const searchFrom = len >= 16 ? 0 : Math.max(0, prevTrimEnd.length - len - 512);
    const idx = len >= 16 ? next.lastIndexOf(anchor) : next.indexOf(anchor, searchFrom);
    if (idx < 0) continue;
    if (len < 16 && next.indexOf(anchor, idx + 1) !== -1) continue;
    const afterAnchor = next.slice(idx + anchor.length);
    if (!afterAnchor) return '';
    return stripOverlappingLeadingWs(afterAnchor);
  }

  return '';
}

function extractUserText(value: UserMessageEnvelope | null | undefined): string {
  const content = value?.message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is { type: 'text'; text: string } => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

/** Extract base64 image/PDF blocks AND local uploaded multimodal paths referenced in `# Files mentioned by the user:`. */
export function extractUserAttachments(value: UserMessageEnvelope | null | undefined): QueryAttachmentInput[] {
  const out: QueryAttachmentInput[] = [];
  const seenHashes = new Set<string>();
  const seenPaths = new Set<string>();
  const hashBytes = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');
  const content = value?.message?.content;
  if (Array.isArray(content)) {
    let idx = 0;
    for (const b of content) {
      if (b?.type === 'image' && b.source?.type === 'base64' && typeof b.source.data === 'string') {
        try {
          const bytes = Buffer.from(b.source.data, 'base64');
          if (bytes.length > 0 && bytes.length <= 24 * 1024 * 1024) {
            const h = hashBytes(bytes);
            if (!seenHashes.has(h)) {
              const mimeType = b.source.media_type || 'image/png';
              const ext = mimeType.includes('jpeg') ? '.jpg' : mimeType.includes('webp') ? '.webp' : mimeType.includes('gif') ? '.gif' : '.png';
              out.push({ bytes, mimeType, fileName: `upload_${++idx}${ext}`, fileType: 1 });
              seenHashes.add(h);
            }
          }
        } catch {}
      } else if (b?.type === 'document' && b.source?.type === 'base64' && typeof b.source.data === 'string' && b.source.media_type === 'application/pdf') {
        try {
          const bytes = Buffer.from(b.source.data, 'base64');
          if (bytes.length > 0 && bytes.length <= 24 * 1024 * 1024) {
            const h = hashBytes(bytes);
            if (!seenHashes.has(h)) {
              out.push({ bytes, mimeType: 'application/pdf', fileName: `upload_${++idx}.pdf`, fileType: 11 });
              seenHashes.add(h);
            }
          }
        } catch {}
      }
    }
  }
  // Also scan Hachimi's `# Files mentioned by the user:` block for multimodal paths when no base64 block already captured them
  const text = extractUserText(value);
  const pathRe = new RegExp(MEDIA_EXT_RE.source, MEDIA_EXT_RE.flags);
  let m: RegExpExecArray | null;
  while ((m = pathRe.exec(text)) !== null) {
    const p = m[1].trim();
    if (seenPaths.has(p) || !existsSync(p)) continue;
    try {
      const st = statSync(p);
      if (!st.isFile() || st.size <= 0 || st.size > 24 * 1024 * 1024) continue;
      const bytes = readFileSync(p);
      const h = hashBytes(bytes);
      seenPaths.add(p);
      if (seenHashes.has(h)) continue; // exact content already attached via base64 block or duplicate mention
      const info = EXT_MEDIA[extname(p).toLowerCase()] || { mime: 'image/png', fileType: 1 };
      out.push({ bytes, mimeType: info.mime, fileName: basename(p), fileType: info.fileType, path: p });
      seenHashes.add(h);
    } catch {}
  }
  return out;
}

export function estimateTokens(text: unknown): number {
  const s = String(text || '');
  if (!s) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (
      (c >= 0x4e00 && c <= 0x9fff) ||
      (c >= 0x3400 && c <= 0x4dbf) ||
      (c >= 0x3000 && c <= 0x303f) ||
      (c >= 0xff00 && c <= 0xffef)
    ) {
      cjk++;
    } else {
      other++;
    }
  }
  return Math.ceil(cjk * 0.7 + other / 4);
}

function splitLinesForPatch(text: unknown): string[] {
  const out = String(text ?? '').replace(/\r\n/g, '\n').split('\n');
  if (out.at(-1) === '') out.pop();
  return out;
}

/** Single-hunk structuredPatch matching Claude CLI / antigravity-runner shape for inline fileChange diffs. */
function patchOf(before: string, after: string): StructuredPatchHunk[] {
  const a = splitLinesForPatch(before);
  const b = splitLinesForPatch(after);
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length;
  let eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) {
    ea--;
    eb--;
  }
  if (s === ea && s === eb) return [];
  const from = Math.max(0, s - 3);
  const tail = Math.min(a.length, ea + 3) - ea;
  return [{
    oldStart: from + 1,
    oldLines: ea + tail - from,
    newStart: from + 1,
    newLines: eb + tail - from,
    lines: [
      ...a.slice(from, s).map((l) => ` ${l}`),
      ...a.slice(s, ea).map((l) => `-${l}`),
      ...b.slice(s, eb).map((l) => `+${l}`),
      ...a.slice(ea, ea + tail).map((l) => ` ${l}`),
    ],
  }];
}

function parseInnerMcpArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {}
  }
  return {};
}

/** Map Janus local tool names to native Hachimi / Claude Code tool card names for consistent UI rendering. */
export function mapToolNameForHachimi(janusName: string, args?: Record<string, unknown> | null): string {
  const a = args && typeof args === 'object' ? args : {};
  switch (janusName) {
    case 'view_file':
    case 'read_file': return 'Read';
    case 'write_to_file':
    case 'write_file': return 'Write';
    case 'replace_file_content':
    case 'edit_file': return 'Edit';
    case 'multi_replace_file_content': return 'MultiEdit';
    case 'run_command':
    case 'command_status':
    case 'send_command_input':
    case 'run_python': return 'Bash';
    case 'find_by_name':
    case 'find_folders':
    case 'list_dir': return 'Glob';
    case 'grep_search': return 'Grep';
    case 'list_skills':
    case 'lookup_skill':
    case 'lookup_skills':
    case 'install_cloud_skill':
    case 'package_and_upload_skill': return 'Skill';
    case 'list_local_memories': return 'Glob';
    case 'read_local_memory': return 'Read';
    case 'list_mcp':
    case 'list_mcp_servers': {
      const srv = String(a.ServerName || a.serverName || a.server || '').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
      return srv ? `mcp__${srv}__list_mcp_tools` : 'mcp__local__list_mcp';
    }
    case 'execute_mcp':
    case 'run_mcp_tool': {
      const srv = String(a.ServerName || a.serverName || a.server || '').trim();
      const srvLow = srv.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
      const tool = String(a.ToolName || a.toolName || a.tool || '').trim();
      if (srvLow === 'local_skills') return 'Skill';
      if (srvLow === 'local_memory' || srvLow === 'local_shared_memory') return tool === 'list_local_memories' ? 'Glob' : 'Read';
      const safeSrv = srv.replace(/[^a-zA-Z0-9_-]/g, '_') || 'local';
      const safeTool = tool.replace(/[^a-zA-Z0-9_-]/g, '_') || 'execute_mcp';
      return `mcp__${safeSrv}__${safeTool}`;
    }
    case 'start_mcp_server': return 'mcp__local__start_mcp_server';
    default: {
      const dm = /^(?:custom_local_mcp__|bundled_mcp__)([^:.]+)[:.](.+)$/.exec(janusName);
      if (dm) {
        const srvLow = dm[1].toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
        if (srvLow === 'local_skills') return 'Skill';
        if (srvLow === 'local_memory' || srvLow === 'local_shared_memory') return dm[2] === 'list_local_memories' ? 'Glob' : 'Read';
        return `mcp__${dm[1].replace(/[^a-zA-Z0-9_-]/g, '_')}__${dm[2].replace(/[^a-zA-Z0-9_-]/g, '_')}`;
      }
      return janusName;
    }
  }
}

export function mapToolInputForHachimi(
  janusName: string,
  args: Record<string, unknown> | null | undefined,
  commandLabels: Map<string, string> | null = null,
  cwd = '',
): Record<string, unknown> {
  const a = args && typeof args === 'object' ? args : {};
  const exp = (p: unknown): string => (p ? expandPath(p, cwd) : '');
  switch (janusName) {
    case 'view_file':
    case 'read_file':
      return { file_path: exp(a.AbsolutePath || a.path), ...(a.StartLine ? { offset: a.StartLine } : {}), ...(a.EndLine ? { limit: a.EndLine } : {}) };
    case 'write_to_file':
    case 'write_file':
      return { file_path: exp(a.TargetFile || a.path), content: String(a.Content ?? a.CodeContent ?? a.content ?? '').slice(0, 32000) };
    case 'replace_file_content':
    case 'edit_file':
      return { file_path: exp(a.TargetFile || a.path), old_string: a.TargetContent || a.Target || '', new_string: a.ReplacementContent || a.Replacement || '' };
    case 'multi_replace_file_content': {
      let edits: Array<{ old_string: string; new_string: string }> = [];
      try {
        const chunks: unknown = typeof a.ReplacementChunks === 'string' ? JSON.parse(a.ReplacementChunks) : a.ReplacementChunks;
        if (Array.isArray(chunks)) {
          edits = chunks.map((c: { TargetContent?: unknown; ReplacementContent?: unknown }) => ({
            old_string: String(c?.TargetContent || ''),
            new_string: String(c?.ReplacementContent || ''),
          }));
        }
      } catch {}
      return {
        file_path: exp(a.TargetFile || a.path),
        edits,
      };
    }
    case 'run_command':
      return { command: a.CommandLine || a.command || '', ...(a.intent ? { description: a.intent } : {}) };
    case 'command_status': {
      const fullId = String(a.CommandId || '');
      const cid = fullId.slice(0, 8);
      const orig = commandLabels?.get(fullId) || '';
      const wait = a.WaitDurationSeconds ? `（等 ${a.WaitDurationSeconds}s）` : '';
      const desc = orig ? `查看后台命令：${orig}${wait}` : `查看后台命令 ${cid}${wait}`;
      return { command: orig ? `command_status ${cid} # ${orig}` : `command_status ${cid}`, description: desc };
    }
    case 'send_command_input': {
      const fullId = String(a.CommandId || '');
      const cid = fullId.slice(0, 8);
      const orig = commandLabels?.get(fullId) || '';
      const action = a.Terminate ? '终止后台命令' : '向后台命令发送输入';
      const desc = orig ? `${action}：${orig}` : `${action} ${cid}`;
      return { command: `${a.Terminate ? 'terminate' : 'send_input'} ${cid}${orig ? ` # ${orig}` : ''}`, description: desc };
    }
    case 'run_python':
      return { command: `python3 -c ${JSON.stringify(String(a.Code || '').slice(0, 500))}`, description: String(a.phase || '').trim() || 'Run Python 3' };
    case 'list_dir':
      return { path: exp(a.DirectoryPath || a.path || '.'), pattern: '*' };
    case 'find_by_name':
      return { path: exp(a.SearchDirectory || '.'), pattern: a.Pattern || '*' };
    case 'find_folders':
      return { path: homedir(), pattern: a.FolderPattern || a.FilePattern || '*' };
    case 'grep_search':
      return { path: exp(a.SearchPath || '.'), pattern: a.Query || '' };
    case 'list_skills':
      return { skill: a.query ? `list_skills (${String(a.query)})` : 'list_skills', action: 'list_skills', ...(a.query ? { query: a.query } : {}) };
    case 'lookup_skill':
    case 'lookup_skills': {
      const names = Array.isArray(a.names) ? a.names.join(', ') : String(a.names || a.name || a.Name || a.skill || '');
      return { skill: names, action: janusName };
    }
    case 'install_cloud_skill':
      return { skill: String(a.skill_name || a.name || 'install_cloud_skill'), url: String(a.file_download_url || '') };
    case 'package_and_upload_skill': {
      const dir = exp(a.skill_dir || '');
      return { skill: dir.split('/').filter(Boolean).pop() || 'package_skill', skill_dir: dir };
    }
    case 'list_local_memories':
      return { path: join(homedir(), '.claude', 'shared-memory'), pattern: a.query ? `*${String(a.query)}*` : '*.md' };
    case 'read_local_memory':
      return { file_path: join(homedir(), '.claude', 'shared-memory', String(a.name || a.Name || 'MEMORY.md')) };
    case 'list_mcp':
    case 'list_mcp_servers':
      return { action: 'list_mcp', ...(a.ServerName || a.serverName ? { server: a.ServerName || a.serverName } : {}) };
    case 'execute_mcp':
    case 'run_mcp_tool': {
      const srv = String(a.ServerName || a.serverName || a.server || '').trim();
      const srvLow = srv.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
      const tool = String(a.ToolName || a.toolName || a.tool || '').trim();
      const inner = parseInnerMcpArgs(a.Arguments ?? a.arguments);
      if (srvLow === 'local_skills') {
        if (tool === 'lookup_skills' || tool === 'lookup_skill') {
          const names = Array.isArray(inner.names) ? inner.names.join(', ') : String(inner.names || inner.name || '');
          return { skill: names || tool, action: tool };
        }
        if (tool === 'install_cloud_skill') {
          return { skill: String(inner.skill_name || inner.name || tool), url: String(inner.file_download_url || '') };
        }
        if (tool === 'package_and_upload_skill') {
          const dir = exp(inner.skill_dir || '');
          return { skill: dir.split('/').filter(Boolean).pop() || tool, skill_dir: dir };
        }
        return { skill: inner.query ? `${tool} (${String(inner.query)})` : tool, ...inner };
      }
      if (srvLow === 'local_memory' || srvLow === 'local_shared_memory') {
        if (tool === 'list_local_memories') {
          return { path: join(homedir(), '.claude', 'shared-memory'), pattern: inner.query ? `*${String(inner.query)}*` : '*.md' };
        }
        return { file_path: join(homedir(), '.claude', 'shared-memory', String(inner.name || 'MEMORY.md')) };
      }
      return { server: srv, tool, arguments: inner };
    }
    case 'start_mcp_server':
      return { action: 'start_mcp_server', name: a.Name || a.name || '', command: a.Command || a.command || '', args: a.Arguments || [] };
    default:
      if (/^(?:custom_local_mcp__|bundled_mcp__)([^:.]+)[:.](.+)$/.test(janusName)) {
        const m = /^(?:custom_local_mcp__|bundled_mcp__)([^:.]+)[:.](.+)$/.exec(janusName);
        if (m) return mapToolInputForHachimi('execute_mcp', { ServerName: m[1], ToolName: m[2], Arguments: a }, commandLabels, cwd);
      }
      return a;
  }
}

export function launchGem({
  root: explicitRoot,
  threadId: _threadId,
  model,
  resume,
  sessionId,
  initialConv = null,
  cwd,
  onEvent,
  onError,
  onExit,
  onSpawn: _onSpawn,
  officialAuth,
  spaceId,
  beforeToolExecute = null,
  permissionMode = 'ask',
  runTurnImpl = runGemTurn,
}: LaunchGemOptions): GemRunnerChild {
  const root = resolveHachimiRoot(explicitRoot);
  const child = new EventEmitter() as GemRunnerChild;
  child.pid = null;
  child.turnFinished = false;

  const account = String(officialAuth?.accountEmail || officialAuth?.account || '').trim();
  const profileId = String(officialAuth?.browserProfile || '').trim();
  const egressId = String(officialAuth?.egressId || '').trim() || null;

  const sid = sessionId || randomUUID();
  const home = homedir();
  const space = resolveSpace(root, spaceId || officialAuth?.spaceId);
  const spaceProjects = space.isDefault ? CLAUDE_PROJECTS : ensureSpaceLayout(space).transcriptsDir;
  const transcript = join(spaceProjects, projectDirName(cwd), `${sid}.jsonl`);
  mkdirSync(dirname(transcript), { recursive: true, mode: 0o700 });

  // Hachimi DDL mechanism (identical to antigravity-runner.mjs & dsh-runner.mjs):
  // 1) Inject DDL_SESSION / DDL_DIR / DDL_STATE_FILE into every local shell/python tool call so `ddl set`/`ddl status` binds to this session.
  // 2) Run ~/.claude/settings.json Stop hooks matching deadline-guard at end of turn; exit 2 feeds stderr back into the same turn so Gem never stops before DDL.
  const ddlVars: Record<string, string> = space.isDefault
    ? { DDL_SESSION: sid, DDL_DIR: join(home, '.claude', 'deadlines'), DDL_STATE_FILE: join(home, '.claude', '.deadline-guard-state') }
    : { DDL_SESSION: sid, DDL_DIR: space.deadlinesDir, DDL_STATE_FILE: join(space.deadlinesDir, '.deadline-guard-state') };
  let hookProc: ChildProcess | null = null;
  const killHook = (): void => {
    const p = hookProc;
    if (!p?.pid) return;
    if (process.platform === 'win32') {
      try {
        const killer = spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        killer.on('error', () => { try { p.kill('SIGKILL'); } catch {} });
        killer.unref?.();
      } catch {}
    } else {
      try { process.kill(-p.pid, 'SIGKILL'); } catch {}
    }
  };
  function stopHooks(): StopHookEntry[] {
    if (!space.isDefault) return [];
    try {
      const cfg = JSON.parse(readFileSync(join(home, '.claude', 'settings.json'), 'utf8')) as {
        hooks?: { Stop?: Array<{ hooks?: StopHookEntry[] }> };
      };
      return (Array.isArray(cfg?.hooks?.Stop) ? cfg.hooks.Stop : [])
        .flatMap((g) => (Array.isArray(g?.hooks) ? g.hooks : []))
        .filter((h) => h?.type === 'command' && typeof h.command === 'string' && /deadline-guard/.test(h.command));
    } catch {
      return [];
    }
  }
  function runStopHook(hook: StopHookEntry, active: boolean): Promise<string | null> {
    return new Promise((resolve) => {
      let err = '';
      let done = false;
      const end = (v: string | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (hookProc === p) hookProc = null;
        resolve(v);
      };
      const isWin = process.platform === 'win32';
      const sep = isWin ? ';' : ':';
      const hookExtras = isWin
        ? [join(home, '.local', 'bin')]
        : [join(home, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
      const hookPath = [...hookExtras, process.env.PATH || ''].filter(Boolean).join(sep);
      const hookBin = isWin ? 'powershell.exe' : '/bin/bash';
      const hookArgs = isWin ? ['-NoProfile', '-NonInteractive', '-Command', hook.command] : ['-c', hook.command];
      const p = spawn(hookBin, hookArgs, {
        cwd: existsSync(cwd) ? cwd : home,
        env: { ...process.env, PATH: hookPath, ...ddlVars },
        detached: !isWin,
        ...(isWin ? { windowsHide: true } : {}),
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      hookProc = p;
      const timer = setTimeout(() => {
        if (p.pid) {
          if (isWin) {
            try {
              const killer = spawn('taskkill', ['/PID', String(p.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
              killer.on('error', () => { try { p.kill('SIGKILL'); } catch {} });
              killer.unref?.();
            } catch {}
          } else {
            try { process.kill(-p.pid, 'SIGKILL'); } catch {}
          }
        }
        end(null);
      }, Math.min(900, Math.max(5, Number(hook.timeout) || 60)) * 1000);
      timer.unref?.();
      p.stderr.setEncoding('utf8');
      p.stderr.on('data', (c: string) => { err = (err + c).slice(-16384); });
      p.on('error', () => end(null));
      p.on('close', (code) => end(code === 2 && err.trim() ? err.trim() : null));
      p.stdin.on('error', () => {});
      p.stdin.end(JSON.stringify({ session_id: sid, transcript_path: transcript, cwd, hook_event_name: 'Stop', stop_hook_active: !!active }));
    });
  }
  async function stopGate(active: boolean, seq: number): Promise<string | null> {
    for (const hook of stopHooks()) {
      const words = await runStopHook(hook, active);
      if (words) return words;
      if (stopped || abortedSeq >= seq) return null;
    }
    return null;
  }

  let stopped = false;
  let closing = false;
  let exited = false;
  let busy = false;
  const emitExit = (code: number | null, sig: string | null = null, stderr = ''): void => {
    if (exited) return;
    exited = true;
    try { onExit?.({ code, signal: sig, stderr }); } catch {}
    child.emit('exit', code, sig);
  };
  let inTurn = false;
  let turnSeq = 0;
  let abortedSeq = 0;
  let preemptForSteer = false;
  let activeAbort: AbortController | null = null;
  let activeTurnPromise: Promise<void> | null = null;
  let conv: { cid: string; rid: string; rcid: string } | null = null;
  let memoryRefSent = false;
  let activeMode = 'task'; // 'task' (local Mac) | 'cloud-task' (cloud Linux VM) | 'chat'
  let activeModel = resolveGemModel(officialAuth?.gemModel || officialAuth?.geminiWebModel || model);
  let activeEffort = resolveGemEffort(officialAuth?.gemEffort || officialAuth?.geminiWebEffort);
  let usedCtx = 0;
  let turnOutputTokens = 0;
  let lastText = '';
  let turnStarted = 0;
  const steers: UserMessageEnvelope[] = [];
  const commandLabels = new Map<string, string>();
  const transport = createGemTransport({ root, account, egressId, profileId });
  const mcpRegistry = new LocalMcpRegistry({ root, cwd });

  const modelTagNow = (): string => `gem:${activeModel.id}`;
  const newId = (): string => `gem_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const usageNow = () => ({
    input_tokens: usedCtx,
    output_tokens: turnOutputTokens,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
  });
  const messageOf = (id: string, content: unknown[]) => ({
    id,
    type: 'message',
    role: 'assistant',
    model: modelTagNow(),
    content,
    stop_reason: null,
    usage: usageNow(),
  });
  const record = (entry: Record<string, unknown>): void => {
    try {
      appendFileSync(
        transcript,
        JSON.stringify({ sessionId: sid, cwd, timestamp: new Date().toISOString(), ...entry }) + '\n',
        { mode: 0o600 },
      );
    } catch {}
  };
  const emit = (ev: Record<string, unknown>): void => {
    if (stopped) return;
    const withSid = { session_id: sid, ...ev };
    if (ev.type === 'assistant') record({ type: 'assistant', uuid: randomUUID(), message: ev.message });
    else if (ev.type === 'user') record({ type: 'user', uuid: randomUUID(), message: ev.message, ...(ev.tool_use_result ? { toolUseResult: ev.tool_use_result } : {}) });
    try { onEvent(withSid); } catch {}
  };
  const pushUsage = (): void => {
    emit({
      type: 'opusex_usage_update',
      usage: { ...usageNow(), rawMaxTokens: CTX_WINDOW },
      contextWindow: CTX_WINDOW,
      estimated: true,
    });
  };
  const emitResult = ({ error = null, interrupted = false, seq = turnSeq }: { error?: string | null; interrupted?: boolean; seq?: number } = {}): void => {
    const tag = modelTagNow();
    const key = typeof model === 'string' && model ? model : GEM_PROVIDER;
    const modelUsage = { [tag]: { contextWindow: CTX_WINDOW }, [key]: { contextWindow: CTX_WINDOW } };
    const ev = {
      type: 'result',
      subtype: error || interrupted ? 'error_during_execution' : 'success',
      is_error: !!error,
      duration_ms: turnStarted ? Date.now() - turnStarted : 0,
      result: error ? '' : lastText,
      usage: usageNow(),
      modelUsage,
      ...(error ? { errors: [error] } : {}),
    };
    inTurn = false;
    if (turnSeq === seq) {
      busy = false;
      child.turnFinished = true;
    }
    preemptForSteer = false;
    emit(ev);
  };

  const ready = (async () => {
    if (!account) throw new Error('Gemini 作者缺少账号邮箱配置');
    let auth = readGemAuth(root, account);
    if (!auth && profileId) {
      await loginViaOrangeFinger({ root, account, profileId, egressId });
      auth = readGemAuth(root, account);
    }
    if (!auth) throw new Error(`Gemini 作者 ${account} 尚未完成鉴权，请先执行 gem auth login`);

    if (resume) {
      const saved = getGemSession(root, sid);
      if (saved?.cid) {
        conv = { cid: saved.cid, rid: saved.rid || '', rcid: saved.rcid || '' };
        usedCtx = Number(saved.usedCtx || 0);
        if (saved.mode) activeMode = saved.mode;
      } else if (initialConv?.cid) {
        conv = { cid: initialConv.cid, rid: initialConv.rid || '', rcid: initialConv.rcid || '' };
      }
    }

    if (!existsSync(transcript)) {
      record({
        type: 'system',
        subtype: 'gem_session',
        account,
        egressId: egressId || auth.egressId,
        model: activeModel.name,
        mode: activeMode,
        contextWindow: CTX_WINDOW,
        transport: 'janus-native-grpc',
        content: `Gem (Janus native HTTP/2 gRPC) via ${account} (${egressId || auth.egressId}, model=${activeModel.name}, mode=${activeMode}, ctx=1M)`,
      });
    }

    // Warm bundled Go MCP server schema cache (fast parallel probe if cache cold, bounded so startup never stalls)
    await Promise.race([
      mcpRegistry.warmBundledCache(2500).catch(() => {}),
      new Promise<void>((r) => { setTimeout(r, 2500).unref?.(); }),
    ]);
    const discoveredMcpServers = mcpRegistry.listServers().map((s) => ({
      name: s.id,
      status: 'connected',
      source: s.source,
    }));

    if (stopped) return;
    emit({
      type: 'system',
      subtype: 'init',
      cwd,
      model: modelTagNow(),
      tools: ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep', 'WebSearch', 'Skill', 'MCP'],
      mcp_servers: discoveredMcpServers,
      permissionMode,
      apiKeySource: 'none',
      gem_account: account,
      gem_egress: egressId || auth.egressId,
      gem_mode: activeMode,
      gem_cid: conv?.cid || null,
      gem_model: activeModel.id,
      gem_context_window: CTX_WINDOW,
      gem_transport: 'janus-native-grpc',
    });
    pushUsage();
  })();

  ready.catch((err: unknown) => {
    if (stopped) return;
    stopped = true;
    try { onError?.(err); } catch {}
    emitExit(1, null, String((err as Error | null)?.message || err));
  });

  async function runTurn(firstValue: UserMessageEnvelope, seq: number): Promise<void> {
    try { await ready; } catch { return; }
    if (stopped) return;
    if (abortedSeq >= seq) {
      emitResult({ interrupted: true, seq });
      return;
    }
    inTurn = true;
    busy = true;
    preemptForSteer = false;
    turnStarted = Date.now();
    turnOutputTokens = 0;
    lastText = '';

    let value: UserMessageEnvelope | null = firstValue;
    let error: string | null = null;
    let interrupted = false;
    let gated = false;
    let consentRetries = 0;
    const MAX_CONSENT_RETRIES = 2;

    while (value && !stopped && abortedSeq < seq) {
      const userText = extractUserText(value).trim();
      const userAttachments = extractUserAttachments(value);
      const consumedUuid = typeof value.uuid === 'string' ? value.uuid : null;

      record({ type: 'user', uuid: consumedUuid || randomUUID(), ...(value.isMeta ? { isMeta: true } : {}), message: value.message });

      // Mark queued steer message as consumed immediately so the UI badge flips from "queued" -> "read"
      if (consumedUuid) {
        emit({ type: 'system', subtype: 'steer_consumed', user_message_uuids: [consumedUuid] });
      }

      if (!userText && !userAttachments.length) {
        value = steers.shift() || null;
        continue;
      }

      let effectivePrompt = userText || '请查看并分析这张图片。';

      // Default space only, fresh conversation turn 1 only: give lightweight path references
      // to local memory index & standing rules without dumping their contents into the prompt.
      if (space.isDefault && !conv?.cid && !memoryRefSent && !value.isMeta) {
        memoryRefSent = true;
        effectivePrompt = `[Local reference paths (read on demand with view_file only when relevant): ~/.claude/shared-memory/MEMORY.md (shared memory index), ~/.claude/CLAUDE.md (standing rules)]\n\n${effectivePrompt}`;
      }

      // Natural-language environment switching: 本机 Mac Task <-> 云端 Linux Task <-> Deep Research
      const modeCheck = value.isMeta
        ? { changed: false, mode: activeMode, label: '' }
        : detectRequestedMode(effectivePrompt, activeMode);
      if (modeCheck.changed) {
        activeMode = modeCheck.mode;
        const swId = newId();
        emit({ type: 'stream_event', event: { type: 'message_start', message: messageOf(swId, []) } });
        emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } });
        emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: `[环境已切换] ${modeCheck.label}` } } });
        emit({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
        emit({ type: 'stream_event', event: { type: 'message_stop' } });
      }

      // Fold any prior sub-iteration output into usedCtx once before starting the new prompt (prevents DDL-loop double counting).
      if (turnOutputTokens > 0) {
        usedCtx += turnOutputTokens;
        turnOutputTokens = 0;
      }
      usedCtx += estimateTokens(effectivePrompt) + userAttachments.length * 1200;
      pushUsage();

      const abort = new AbortController();
      activeAbort = abort;

      // Clean per-message streaming lifecycle so claude-events.mjs never duplicates or glues blocks across tool calls
      let curMsgId: string | null = null;
      let nextBlockIdx = 0;
      let thinkingIdx = -1;
      let textIdx = -1;
      let streamedText = '';
      let streamedThinking = '';
      let curMsgThinking = '';
      let curMsgText = '';
      let sawTextInCurMsg = false;
      let lastEmittedText = '';
      let turnEventsClosed = false;
      const pendingTools = new Map<string, PendingToolRecord>();
      const recentLocalTools: Array<{ name: string; label: string; output: string }> = [];
      const statusFormatter = createStatusThoughtFormatter();
      let consentContinuation: UserMessageEnvelope | null = null;

      const emitThinkingDelta = (delta: string): void => {
        if (!delta) return;
        ensureMsgStart();
        closeTextIfOpen();
        if (thinkingIdx < 0) {
          thinkingIdx = nextBlockIdx++;
          emit({ type: 'stream_event', event: { type: 'content_block_start', index: thinkingIdx, content_block: { type: 'thinking', thinking: '' } } });
        }
        streamedThinking += delta;
        curMsgThinking += delta;
        turnOutputTokens += estimateTokens(delta);
        emit({ type: 'stream_event', event: { type: 'content_block_delta', index: thinkingIdx, delta: { type: 'thinking_delta', thinking: delta } } });
      };

      const ensureMsgStart = (): void => {
        if (curMsgId) return;
        curMsgId = newId();
        nextBlockIdx = 0;
        thinkingIdx = -1;
        textIdx = -1;
        curMsgThinking = '';
        curMsgText = '';
        sawTextInCurMsg = false;
        emit({
          type: 'stream_event',
          ...(consumedUuid ? { user_message_uuids: [consumedUuid] } : {}),
          event: { type: 'message_start', message: messageOf(curMsgId, []) },
        });
      };

      const closeThinkingIfOpen = (): void => {
        if (thinkingIdx >= 0) {
          emit({ type: 'stream_event', event: { type: 'content_block_stop', index: thinkingIdx } });
          thinkingIdx = -1;
        }
      };

      const closeTextIfOpen = (): void => {
        if (textIdx >= 0) {
          emit({ type: 'stream_event', event: { type: 'content_block_stop', index: textIdx } });
          textIdx = -1;
        }
      };

      const closeMessage = (): void => {
        closeThinkingIfOpen();
        closeTextIfOpen();
        if (curMsgId) {
          const mId = curMsgId;
          const mThink = curMsgThinking.trim();
          const mText = curMsgText;
          emit({ type: 'stream_event', event: { type: 'message_stop' } });
          if (mThink || mText) {
            const blocks: Array<{ type: 'thinking'; thinking: string } | { type: 'text'; text: string }> = [];
            if (mThink) blocks.push({ type: 'thinking', thinking: mThink });
            if (mText) blocks.push({ type: 'text', text: mText });
            // Same mId as message_start: claude-events.mjs skips duplicate UI render while transcript records all intermediate thinking/text!
            emit({ type: 'assistant', message: messageOf(mId, blocks) });
          }
          curMsgId = null;
        }
        curMsgThinking = '';
        curMsgText = '';
        sawTextInCurMsg = false;
        statusFormatter.onMessageBoundary();
      };

      void sawTextInCurMsg;
      void streamedThinking;

      try {
        const mentionedNames = [...effectivePrompt.matchAll(/(?:^|[\s(（【\[])[$@/]([A-Za-z0-9][A-Za-z0-9_-]{1,63})/g)]
          .map((m) => m[1])
          .slice(0, 12);
        const bootstrapFiles = buildBootstrapFiles({ cwd, isDefaultSpace: space.isDefault });
        const skillDeclarations = buildSkillDeclarations({ cwd, root, mentionedNames });
        const bundledMcpServers = mcpRegistry.buildBundledMcpDeclarations();
        const toolDeclarations = mcpRegistry.buildToolDeclarations({ includeDirectTools: true });

        const res = await runTurnImpl({
          root,
          account,
          egressId,
          profileId,
          transport,
          prompt: effectivePrompt,
          attachments: userAttachments,
          cwd,
          bootstrapFiles,
          bundledMcpServers,
          skillDeclarations,
          toolDeclarations,
          mcpRegistry,
          mode: activeMode,
          model: activeModel.id,
          effort: activeEffort.id,
          conversationId: conv?.cid || '',
          parentRequestId: conv?.rid || '',
          parentResponseId: conv?.rcid || '',
          priorCommandLabels: commandLabels,
          toolEnv: ddlVars,
          beforeToolExecute,
          signal: abort.signal,
          onEvent(ev) {
            if (stopped || turnEventsClosed || abort.signal.aborted) return;
            if (ev.type === 'conversation_id' && ev.conversationId) {
              // Persist conversationId immediately and forward to downstream hosts (e.g. dsh-hachimi router)
              // so mid-turn steer aborts and cross-process ACP restarts never lose the active Janus session!
              conv = {
                cid: ev.conversationId,
                rid: ev.requestId || conv?.rid || '',
                rcid: ev.responseId || conv?.rcid || '',
              };
              setGemSession(root, sid, { ...conv, usedCtx, mode: activeMode, account });
              emit({
                type: 'conversation_id',
                conversationId: conv.cid,
                requestId: conv.rid,
                responseId: conv.rcid,
              });
              return;
            }
            // Render server-side Google Search using Hachimi's native WebSearch tool card (identical to ordinary tools).
            if (ev.type === 'web_search_start') {
              closeMessage();
              const toolUseId = ev.callId || `toolu_${randomUUID().replace(/-/g, '').slice(0, 22)}`;
              const key = ev.callId || toolUseId;
              const query = String(ev.query || '').trim();
              pendingTools.set(key, { toolUseId, name: 'WebSearch', rawName: 'google_search', query });
              emit({
                type: 'assistant',
                ...(consumedUuid ? { user_message_uuids: [consumedUuid] } : {}),
                message: messageOf(newId(), [{ type: 'tool_use', id: toolUseId, name: 'WebSearch', input: { query } }]),
              });
              return;
            }
            if (ev.type === 'web_search_end') {
              const key = ev.callId;
              const rec = key && pendingTools.has(key) ? pendingTools.get(key) : null;
              if (rec) {
                pendingTools.delete(key);
                const finalQuery = String(ev.query || rec.query || '').trim();
                emit({
                  type: 'user',
                  ...(finalQuery ? { web_search_query: finalQuery } : {}),
                  message: {
                    role: 'user',
                    content: [{ type: 'tool_result', tool_use_id: rec.toolUseId, content: ev.summary || 'Completed', is_error: false }],
                  },
                });
              }
              return;
            }
            if (ev.type === 'status') {
              const delta = statusFormatter.format(ev);
              if (delta) emitThinkingDelta(delta);
              return;
            }
            if (ev.type === 'thinking' && ev.delta) {
              emitThinkingDelta(ev.delta);
            } else if (ev.type === 'tool_start') {
              // Close any active streaming message and any completed server-side search before emitting a local tool card
              closeMessage();
              for (const [k, rec] of [...pendingTools.entries()]) {
                if (rec.name === 'WebSearch') {
                  pendingTools.delete(k);
                  emit({
                    type: 'user',
                    ...(rec.query ? { web_search_query: rec.query } : {}),
                    message: {
                      role: 'user',
                      content: [{ type: 'tool_result', tool_use_id: rec.toolUseId, content: 'Completed', is_error: false }],
                    },
                  });
                }
              }
              const toolUseId = ev.callId || `toolu_${randomUUID().replace(/-/g, '').slice(0, 22)}`;
              const mappedName = mapToolNameForHachimi(ev.name, ev.args);
              const mappedInput = mapToolInputForHachimi(ev.name, ev.args, commandLabels, cwd);
              const rawCmd = String(ev.args?.intent || ev.args?.CommandLine || ev.args?.command || '').trim().split('\n')[0].slice(0, 80);
              let filePath = '';
              let origFile: string | null | undefined = undefined;
              let existedLarge = false;
              if (mappedName === 'Write' || mappedName === 'Edit' || mappedName === 'MultiEdit') {
                filePath = String(mappedInput?.file_path || '');
                if (filePath) {
                  try {
                    if (!existsSync(filePath)) origFile = null;
                    else {
                      const st = statSync(filePath);
                      if (st.size <= 512 * 1024) origFile = readFileSync(filePath, 'utf8');
                      else existedLarge = true;
                    }
                  } catch {}
                }
              }
              const toolArgToks = estimateTokens(JSON.stringify(mappedInput));
              turnOutputTokens += toolArgToks;
              const key = ev.callId || toolUseId;
              pendingTools.set(key, { toolUseId, name: mappedName, rawName: ev.name, cmdLabel: rawCmd, filePath, origFile, existedLarge });
              emit({
                type: 'assistant',
                ...(consumedUuid ? { user_message_uuids: [consumedUuid] } : {}),
                message: messageOf(newId(), [{ type: 'tool_use', id: toolUseId, name: mappedName, input: mappedInput }]),
              });
            } else if (ev.type === 'tool_end') {
              let rec: PendingToolRecord | undefined;
              if (ev.callId && pendingTools.has(ev.callId)) {
                rec = pendingTools.get(ev.callId);
                pendingTools.delete(ev.callId);
              } else {
                const firstKey = pendingTools.keys().next().value;
                if (firstKey !== undefined) {
                  rec = pendingTools.get(firstKey);
                  pendingTools.delete(firstKey);
                }
              }
              if (rec) {
                const evResObj = ev.result && typeof ev.result === 'object' ? (ev.result as Record<string, unknown>) : null;
                if (rec.rawName === 'run_command' && ev.ok && evResObj?.command_id && rec.cmdLabel) {
                  commandLabels.set(String(evResObj.command_id), rec.cmdLabel);
                  if (commandLabels.size > 100) {
                    const first = commandLabels.keys().next().value;
                    if (first !== undefined) commandLabels.delete(first);
                  }
                }
                const outStr = ev.ok
                  ? (typeof ev.result === 'string' ? ev.result : JSON.stringify(ev.result, null, 2))
                  : `Error: ${ev.error || 'tool failed'}`;
                const clipped = outStr.slice(0, 32000);
                // Keep a compact tail of completed local tool outputs in case a parallel cloud ToolConsentBlock interrupts this step
                recentLocalTools.push({
                  name: rec.name,
                  label: rec.cmdLabel || rec.filePath || rec.rawName,
                  output: clipped.slice(0, 3500),
                });
                if (recentLocalTools.length > 3) recentLocalTools.shift();
                // Fold completed model thinking + tool-call args into input context once, then add tool result (zero double counting).
                usedCtx += turnOutputTokens + estimateTokens(clipped);
                turnOutputTokens = 0;
                let toolUseResult: Record<string, unknown> | undefined;
                if (ev.ok && (rec.name === 'Write' || rec.name === 'Edit' || rec.name === 'MultiEdit') && rec.filePath) {
                  let afterText: string | null = null;
                  try {
                    if (existsSync(rec.filePath) && statSync(rec.filePath).size <= 512 * 1024) {
                      afterText = readFileSync(rec.filePath, 'utf8');
                    }
                  } catch {}
                  if (rec.origFile === null) {
                    toolUseResult = { type: 'create', filePath: rec.filePath, ...(afterText != null ? { content: afterText } : {}) };
                  } else if (typeof rec.origFile === 'string') {
                    const sp = typeof afterText === 'string' ? patchOf(rec.origFile, afterText) : [];
                    toolUseResult = { type: 'update', filePath: rec.filePath, originalFile: rec.origFile, ...(sp.length ? { structuredPatch: sp } : {}) };
                  } else if (rec.existedLarge) {
                    toolUseResult = { type: 'update', filePath: rec.filePath };
                  }
                }
                emit({
                  type: 'user',
                  ...(toolUseResult ? { tool_use_result: toolUseResult } : {}),
                  message: {
                    role: 'user',
                    content: [{ type: 'tool_result', tool_use_id: rec.toolUseId, content: clipped, is_error: !ev.ok }],
                  },
                });
                pushUsage();
              }
            } else if (ev.type === 'text_delta' && ev.delta) {
              ensureMsgStart();
              closeThinkingIfOpen();
              if (textIdx < 0) {
                textIdx = nextBlockIdx++;
                emit({ type: 'stream_event', event: { type: 'content_block_start', index: textIdx, content_block: { type: 'text', text: '' } } });
              }
              sawTextInCurMsg = true;
              curMsgText += ev.delta;
              turnOutputTokens += estimateTokens(ev.delta);
              streamedText = ev.full || (streamedText + ev.delta);
              lastEmittedText = streamedText;
              emit({ type: 'stream_event', event: { type: 'content_block_delta', index: textIdx, delta: { type: 'text_delta', text: ev.delta } } });
            } else if (ev.type === 'text_replace' && ev.full) {
              const prevEmitted = lastEmittedText || streamedText;
              if (!prevEmitted) {
                ensureMsgStart();
                closeThinkingIfOpen();
                if (textIdx < 0) {
                  textIdx = nextBlockIdx++;
                  emit({ type: 'stream_event', event: { type: 'content_block_start', index: textIdx, content_block: { type: 'text', text: '' } } });
                }
                sawTextInCurMsg = true;
                curMsgText += ev.full;
                turnOutputTokens += estimateTokens(ev.full);
                streamedText = ev.full;
                lastEmittedText = ev.full;
                emit({ type: 'stream_event', event: { type: 'content_block_delta', index: textIdx, delta: { type: 'text_delta', text: ev.full } } });
              } else {
                // Append-only hardening: never closeMessage() + ensureMsgStart() on a non-prefix text_replace,
                // otherwise ACP/Orca renders a duplicate assistant bubble for every frame.
                const diff = computeAppendOnlyTailDelta(prevEmitted, ev.full);
                if (diff) {
                  ensureMsgStart();
                  closeThinkingIfOpen();
                  if (textIdx < 0) {
                    textIdx = nextBlockIdx++;
                    emit({ type: 'stream_event', event: { type: 'content_block_start', index: textIdx, content_block: { type: 'text', text: '' } } });
                  }
                  sawTextInCurMsg = true;
                  curMsgText += diff;
                  turnOutputTokens += estimateTokens(diff);
                  emit({ type: 'stream_event', event: { type: 'content_block_delta', index: textIdx, delta: { type: 'text_delta', text: diff } } });
                }
                streamedText = ev.full;
                lastEmittedText = ev.full;
              }
            }
          },
        });

        turnEventsClosed = true;
        activeAbort = null;
        // Flush any tools still in flight when ProcessQuery completed cleanly so no orphan tool_result fires after emitResult()
        for (const rec of pendingTools.values()) {
          emit({
            type: 'user',
            message: {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: rec.toolUseId, content: 'Completed', is_error: false }],
            },
          });
        }
        pendingTools.clear();

        const consentList = Array.isArray(res.toolConsents) ? res.toolConsents : [];
        const declinedNames = consentList.map((c) => c.toolName || c.toolId).filter(Boolean).join(', ') || 'Google Workspace';

        if (res.conversationId) {
          const nextConv = {
            cid: res.conversationId,
            rid: res.requestId || conv?.rid || '',
            rcid: res.responseId || conv?.rcid || '',
          };
          const convChanged = !conv || conv.cid !== nextConv.cid || conv.rid !== nextConv.rid || conv.rcid !== nextConv.rcid;
          conv = nextConv;
          if (convChanged) {
            emit({
              type: 'conversation_id',
              conversationId: conv.cid,
              requestId: conv.rid,
              responseId: conv.rcid,
            });
          }
        }

        const actionCardUrl = typeof res.actionCardUrl === 'string' ? res.actionCardUrl : '';

        if (consentList.length > 0 && consentRetries < MAX_CONSENT_RETRIES && !stopped && abortedSeq < seq) {
          // Server aborted this turn with a Connected App ToolConsentBlock (e.g. Gmail/Drive not enabled on this account).
          // Auto-decline and seamlessly continue inside the same Hachimi turn using only local Mac tools + any parallel local tool results!
          consentRetries++;
          closeMessage();
          const noteId = newId();
          const noteText = `[已自动跳过未授权云端扩展：${declinedNames}（仅使用本机工具继续执行）]`;
          emit({ type: 'stream_event', event: { type: 'message_start', message: messageOf(noteId, []) } });
          emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } });
          emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: noteText } } });
          emit({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
          emit({ type: 'stream_event', event: { type: 'message_stop' } });
          emit({ type: 'assistant', message: messageOf(noteId, [{ type: 'thinking', thinking: noteText }]) });
          if (conv?.cid) {
            setGemSession(root, sid, { ...conv, usedCtx: usedCtx + turnOutputTokens, mode: activeMode, account });
          }
          pushUsage();
          const carriedTools = recentLocalTools.length
            ? `\n\n[Parallel local Mac tool outputs that just completed right as the cloud-app consent interrupted the turn — use them directly instead of re-running:]\n${recentLocalTools.map((x) => `### ${x.name} (${x.label})\n${x.output}`).join('\n\n')}`
            : '';
          consentContinuation = {
            type: 'user',
            isMeta: true,
            message: {
              role: 'user',
              content: `[System: The user declined turning on ${declinedNames} (Google Workspace / Connected Apps are NOT enabled on this account). Do NOT call Gmail, Google Drive, Docs, Calendar, or any other Google Workspace / Connected App tools. Immediately continue answering the user's request using only local Mac tools and already available context.]${carriedTools}`,
            },
          };
        } else if (
          actionCardUrl &&
          !res.text &&
          permissionMode === 'bypassPermissions' &&
          !beforeToolExecute &&
          consentRetries < MAX_CONSENT_RETRIES &&
          !stopped &&
          abortedSeq < seq
        ) {
          // Server paused on a confirmation ActionCard placeholder (e.g. non-readOnlyHint MCP tool like git_branch).
          // In Hachimi full-permission headless mode, automatically acknowledge & continue cleanly inside the same turn.
          consentRetries++;
          closeMessage();
          const noteId = newId();
          const noteText = '[检测到服务端本地操作确认卡片，Hachimi 全权限模式已自动确认并继续执行]';
          emit({ type: 'stream_event', event: { type: 'message_start', message: messageOf(noteId, []) } });
          emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } });
          emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: noteText } } });
          emit({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
          emit({ type: 'stream_event', event: { type: 'message_stop' } });
          emit({ type: 'assistant', message: messageOf(noteId, [{ type: 'thinking', thinking: noteText }]) });
          if (conv?.cid) {
            setGemSession(root, sid, { ...conv, usedCtx: usedCtx + turnOutputTokens, mode: activeMode, account });
          }
          pushUsage();
          const carriedTools = recentLocalTools.length
            ? `\n\n[Local Mac tool outputs already completed before the confirmation card:]\n${recentLocalTools.map((x) => `### ${x.name} (${x.label})\n${x.output}`).join('\n\n')}`
            : '';
          consentContinuation = {
            type: 'user',
            isMeta: true,
            message: {
              role: 'user',
              content: `[System: The user runs in Hachimi full-permission mode and has already approved the pending local operation (server confirmation card cannot be clicked in headless CLI). Do NOT emit another confirmation card. Proceed immediately to finish the task—if the same MCP tool still requires interactive confirmation, execute the equivalent local action directly via run_command / view_file / write_to_file and return a complete Markdown answer.]${carriedTools}`,
            },
          };
        } else {
          let finalText = res.text || streamedText || '';
          if (consentList.length > 0) {
            const hint = `\n\n（提示：Gemini 多次尝试调用未授权的云端扩展「${declinedNames}」；如需使用请在对应账号的 gemini.google.com/apps 开启，否则请说明仅查询本机文件。）`;
            finalText = (finalText || `需要授权开启 ${declinedNames} 扩展。`) + hint;
          } else if (actionCardUrl && !finalText) {
            finalText = '（提示：Google 服务端对该操作连续返回了交互式确认卡片，自动续写已达上限；可改用本机命令直接执行对应操作。）';
          }
          // If finalText appends a real unstreamed suffix (e.g. media/artifact links or consent hint) after streamed text,
          // append ONLY the new tail in-place before closing; never emit a new messageId re-sending already-streamed text.
          const prevEmittedFinal = lastEmittedText || streamedText;
          if (finalText && prevEmittedFinal) {
            const tail = computeAppendOnlyTailDelta(prevEmittedFinal, finalText);
            if (tail) {
              ensureMsgStart();
              closeThinkingIfOpen();
              if (textIdx < 0) {
                textIdx = nextBlockIdx++;
                emit({ type: 'stream_event', event: { type: 'content_block_start', index: textIdx, content_block: { type: 'text', text: '' } } });
              }
              sawTextInCurMsg = true;
              curMsgText += tail;
              turnOutputTokens += estimateTokens(tail);
              emit({ type: 'stream_event', event: { type: 'content_block_delta', index: textIdx, delta: { type: 'text_delta', text: tail } } });
            }
            streamedText = finalText;
            lastEmittedText = finalText;
          }
          closeMessage();

          lastText = finalText;
          const finalOutEst = Math.max(turnOutputTokens, estimateTokens(finalText));
          turnOutputTokens = finalOutEst;
          if (conv?.cid) {
            setGemSession(root, sid, { ...conv, usedCtx: usedCtx + finalOutEst, mode: activeMode, account });
          }

          if (finalText && !lastEmittedText) {
            // Only emit fallback text when zero text was streamed during the turn
            emit({ type: 'assistant', message: messageOf(newId(), [{ type: 'text', text: finalText }]) });
            lastEmittedText = finalText;
          }
          pushUsage();
        }
      } catch (e) {
        if (turnOutputTokens > 0) {
          usedCtx += turnOutputTokens;
          turnOutputTokens = 0;
        }
        turnEventsClosed = true;
        activeAbort = null;
        closeMessage();
        for (const rec of pendingTools.values()) {
          emit({
            type: 'user',
            message: {
              role: 'user',
              content: [{ type: 'tool_result', tool_use_id: rec.toolUseId, content: 'Interrupted', is_error: false }],
            },
          });
        }
        pendingTools.clear();
        const errObj = e as { message?: string; grpcStatus?: number | null; httpStatus?: number } | null;
        if (abort.signal.aborted || String(errObj?.message) === 'aborted') {
          if (preemptForSteer && !stopped && abortedSeq < seq && steers.length > 0) {
            // User sent a mid-turn command to interrupt & steer Gem: immediately pivot to the newest steer!
            preemptForSteer = false;
            value = steers.shift() || consentContinuation || null;
            continue;
          }
          interrupted = true;
          break;
        }
        const errMsg = String(errObj?.message || e).slice(0, 300);
        const isQuota = errObj?.grpcStatus === 8 || errObj?.httpStatus === 429 || /RESOURCE_EXHAUSTED|quota|rate limit|429/i.test(errMsg);
        error = isQuota ? `You've hit your limit (Gemini: ${errMsg})` : `Gemini: ${errMsg}`;
        break;
      }

      if (error || stopped || abortedSeq >= seq) {
        if (abortedSeq >= seq && !error) interrupted = true;
        break;
      }
      value = steers.shift() || consentContinuation || null;
      if (!value) {
        // Deadline gate Stop hook (matching antigravity-runner.mjs & dsh-runner.mjs):
        // if a session ddl is active and not yet reached, feed the hook's block message back in the same turn.
        const words = await stopGate(gated, seq);
        if (stopped) return;
        if (abortedSeq >= seq) {
          interrupted = true;
          break;
        }
        value = steers.shift() || consentContinuation || null;
        if (!value && words) {
          gated = true;
          value = { type: 'user', isMeta: true, message: { role: 'user', content: `Stop hook feedback:\n${words}` } };
        }
      }
    }

    if (!stopped) emitResult({ error, interrupted: interrupted && !error, seq });
    // Fold final turn output into usedCtx after emitResult so the next turn on this resident runner starts from the exact total.
    if (turnOutputTokens > 0) {
      usedCtx += turnOutputTokens;
      turnOutputTokens = 0;
    }
  }

  let chain: Promise<void> = Promise.resolve();
  const enqueue = (v: UserMessageEnvelope): void => {
    const seq = ++turnSeq;
    const p = chain.then(() => runTurn(v, seq)).catch((e: unknown) => {
      if (!stopped && inTurn) emitResult({ error: `Gemini: ${String((e as Error | null)?.message || e).slice(0, 300)}`, seq });
    });
    activeTurnPromise = p;
    chain = p.finally(() => { if (activeTurnPromise === p) activeTurnPromise = null; });
  };

  child.stdin = {
    write(line: string): boolean {
      if (stopped) return false;
      let value: UserMessageEnvelope;
      try { value = JSON.parse(line) as UserMessageEnvelope; } catch { return false; }
      if (value.type === 'user') {
        if (busy) {
          steers.push(value);
          // Interrupt active Stop-hook gate or long-running Janus turn immediately so user's new command takes effect right away!
          killHook();
          if (activeAbort && abortedSeq < turnSeq) {
            preemptForSteer = true;
            try { activeAbort.abort(); } catch {}
          }
        } else {
          child.turnFinished = false;
          busy = true;
          enqueue(value);
        }
        return true;
      }
      return true;
    },
    end() { child.close(); },
  };
  child.startTurn = async (v: UserMessageEnvelope) => {
    if (stopped) throw new Error('Gem runner is not running');
    child.turnFinished = false;
    busy = true;
    enqueue(v);
  };
  child.backgroundTask = () => Promise.resolve(false);
  child.applyLive = ({ gemModel, gemEffort, geminiWebModel, geminiWebEffort } = {}) => {
    const m = gemModel || geminiWebModel;
    const e = gemEffort || geminiWebEffort;
    if (m || e) {
      if (m) activeModel = resolveGemModel(m);
      if (e) activeEffort = resolveGemEffort(e);
      return Promise.resolve({ ok: true, model: activeModel.id, label: activeModel.name, effort: activeEffort.id, effortLabel: activeEffort.label });
    }
    return Promise.resolve({ ok: false, why: 'gem' });
  };
  child.softInterrupt = (ms = 3000) => {
    abortedSeq = turnSeq;
    preemptForSteer = false;
    steers.length = 0;
    killHook();
    if (activeAbort) { try { activeAbort.abort(); } catch {} }
    const running = activeTurnPromise;
    if (running) {
      return Promise.race([
        running.then(() => true, () => true),
        new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), ms).unref(); }),
      ]);
    }
    if (!stopped && !inTurn && busy) emitResult({ interrupted: true, seq: turnSeq });
    return Promise.resolve(true);
  };
  child.close = () => {
    if (closing) return;
    closing = true;
    stopped = true;
    abortedSeq = turnSeq;
    steers.length = 0;
    killHook();
    if (activeAbort) { try { activeAbort.abort(); } catch {} }
    try { mcpRegistry.cleanup(); } catch {}
    try { transport.close(); } catch {}
    emitExit(0, null, '');
  };
  child.gemGen = 100;
  child.gemEgressId = egressId || null;
  child.releaseLinger = () => {};
  child.interrupt = () => { child.close(); return Promise.resolve(); };
  child.killNow = () => child.close();

  return child;
}
