// Native local Memory & Bootstrap runtime ported from Gemini.app (1.159.5.1849):
// - DesktopDeviceInfo.bootstrap_files (field 4): concise repo GEMINI.md / AGENTS.md / CLAUDE.md + lightweight Hachimi memory pointer
// - Read-on-demand local shared-memory tools (list_local_memories, read_local_memory) without bloating turn prompts
// - Official RobinService memory RPC helpers (ListMemories, ListRemyMemories, GetAgentInstructions) matching Gemini.app wire schema.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import {
  decodeFields,
  encodeMessage,
  fieldMessage,
  fieldString,
  fieldVarint,
  getBytes,
  getFields,
  getString,
  getVarint,
  WT_LEN,
} from './gem-proto.ts';
import { unaryGrpc, type ManagedHttp2Session } from './gem-rpc.ts';

export interface BootstrapFileSpec {
  filename: string;
  mtimeMs: number;
  content: string;
}

export interface BuildBootstrapFilesOptions {
  cwd?: string;
  home?: string;
  isDefaultSpace?: boolean;
  maxSingleBytes?: number;
  maxTotalBytes?: number;
}

export interface LocalMemoryEntry {
  name: string;
  path: string;
  sizeBytes: number;
  mtimeMs: number;
  title: string;
  description: string;
}

export interface SavedMemoryItem {
  id: string;
  fact: string;
  createdAtSec?: number;
}

export interface RemyMemoryItem {
  memoryId: string;
  content: string;
  memoryGroup: string;
  timestampMillis: number;
}

const DEFAULT_MAX_SINGLE_BOOTSTRAP_BYTES = 16 * 1024;
const DEFAULT_MAX_TOTAL_BOOTSTRAP_BYTES = 32 * 1024;
const REPO_BOOTSTRAP_FILENAMES = ['GEMINI.md', 'AGENTS.md', 'CLAUDE.md'];

export function sharedMemoryDirOf(home?: string): string {
  return join(resolve(home || homedir()), '.claude', 'shared-memory');
}

/**
 * Build DesktopDeviceInfo.bootstrap_files (field 4) matching official Gemini.app semantics:
 * - Includes concise repo-local GEMINI.md / AGENTS.md / CLAUDE.md (when cwd != HOME and file <= 16KB)
 * - In default space, includes a tiny pointer manifest (`HACHIMI_MEMORY_INDEX.md`, ~350 bytes) referencing
 *   ~/.claude/shared-memory/MEMORY.md and ~/.claude/CLAUDE.md so we never dump full memories into every turn.
 */
export function buildBootstrapFiles(opts: BuildBootstrapFilesOptions = {}): BootstrapFileSpec[] {
  const home = resolve(opts.home || homedir());
  const cwd = resolve(opts.cwd || home);
  const maxSingle = opts.maxSingleBytes ?? DEFAULT_MAX_SINGLE_BOOTSTRAP_BYTES;
  const maxTotal = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BOOTSTRAP_BYTES;
  const out: BootstrapFileSpec[] = [];
  let totalBytes = 0;

  // 1. Repo-local bootstrap instruction files (only if cwd is a specific project directory, not HOME)
  if (cwd !== home && existsSync(cwd)) {
    for (const fname of REPO_BOOTSTRAP_FILENAMES) {
      const full = join(cwd, fname);
      if (!existsSync(full)) continue;
      try {
        const st = statSync(full);
        if (!st.isFile() || st.size <= 0 || st.size > maxSingle) continue;
        const content = readFileSync(full, 'utf8');
        const bytes = Buffer.byteLength(content, 'utf8');
        if (totalBytes + bytes > maxTotal) continue;
        totalBytes += bytes;
        out.push({ filename: fname, mtimeMs: Math.round(st.mtimeMs), content });
      } catch {}
    }
  }

  // 2. Default-space ultra-lightweight local memory & rules pointer (never dumps full MEMORY.md)
  if (opts.isDefaultSpace !== false) {
    const memIndexPath = join(home, '.claude', 'shared-memory', 'MEMORY.md');
    const rulesPath = join(home, '.claude', 'CLAUDE.md');
    const lines: string[] = [
      '# Hachimi Local Reference Pointers (read on demand only when relevant)',
    ];
    let latestMtime = 0;
    if (existsSync(memIndexPath)) {
      try {
        const st = statSync(memIndexPath);
        latestMtime = Math.max(latestMtime, Math.round(st.mtimeMs));
        lines.push(`- Shared Memory Index: ${memIndexPath} (${st.size} bytes) — use view_file or read_local_memory when a task touches prior work.`);
      } catch {}
    }
    if (existsSync(rulesPath)) {
      try {
        const st = statSync(rulesPath);
        latestMtime = Math.max(latestMtime, Math.round(st.mtimeMs));
        lines.push(`- Standing User Rules: ${rulesPath} (${st.size} bytes) — use view_file on demand.`);
      } catch {}
    }
    if (lines.length > 1) {
      const content = lines.join('\n') + '\n';
      const bytes = Buffer.byteLength(content, 'utf8');
      if (totalBytes + bytes <= maxTotal) {
        out.push({ filename: 'HACHIMI_MEMORY_INDEX.md', mtimeMs: latestMtime || Date.now(), content });
      }
    }
  }

  return out;
}

function extractMemorySummary(text: string, fallbackName: string): { title: string; description: string } {
  let title = fallbackName;
  let description = '';
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (fm) {
    for (const line of fm[1].split(/\r?\n/)) {
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) continue;
      const k = kv[1].toLowerCase();
      const v = kv[2].trim().replace(/^['"]|['"]$/g, '').trim();
      if (k === 'name' && v) title = v;
      else if (k === 'description' && v) description = v;
    }
  }
  if (title === fallbackName) {
    const heading = text.match(/^#\s+(.+)$/m);
    if (heading?.[1]) title = heading[1].trim().slice(0, 120);
  }
  if (!description) {
    const body = fm ? text.slice(fm[0].length) : text;
    const first = body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#') && !l.startsWith('---'));
    if (first) description = first.slice(0, 180);
  }
  return { title, description };
}

/** List local shared memory files in ~/.claude/shared-memory/ (read-on-demand index). */
export function executeListLocalMemories(
  args: Record<string, unknown> = {},
  ctx: { home?: string; dir?: string } = {},
) {
  const dir = resolve(ctx.dir || sharedMemoryDirOf(ctx.home));
  const query = String(args.query || args.Query || '').trim().toLowerCase();
  const limit = Math.min(200, Math.max(1, Number(args.limit || args.Limit) || 80));
  if (!existsSync(dir)) {
    return { dir, total: 0, memories: [] as LocalMemoryEntry[] };
  }
  const entries: LocalMemoryEntry[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.md') || name.startsWith('.')) continue;
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      const head = readFileSync(full, 'utf8').slice(0, 2048);
      const { title, description } = extractMemorySummary(head, name);
      if (query && !name.toLowerCase().includes(query) && !title.toLowerCase().includes(query) && !description.toLowerCase().includes(query)) {
        continue;
      }
      entries.push({
        name,
        path: full,
        sizeBytes: st.size,
        mtimeMs: Math.round(st.mtimeMs),
        title,
        description,
      });
    } catch {}
  }
  entries.sort((a, b) => {
    if (a.name === 'MEMORY.md') return -1;
    if (b.name === 'MEMORY.md') return 1;
    return b.mtimeMs - a.mtimeMs;
  });
  return {
    dir,
    total: entries.length,
    memories: entries.slice(0, limit),
  };
}

/** Read a specific local shared memory file (defaults to MEMORY.md) with strict directory containment. */
export function executeReadLocalMemory(
  args: Record<string, unknown> = {},
  ctx: { home?: string; dir?: string } = {},
) {
  const dir = resolve(ctx.dir || sharedMemoryDirOf(ctx.home));
  const rawName = String(args.name || args.Name || args.filename || 'MEMORY.md').trim() || 'MEMORY.md';
  if (rawName.includes('\0') || rawName.includes('..') || rawName.includes('/') || rawName.includes('\\')) {
    throw new Error('read_local_memory failed: path traversal not allowed.');
  }
  const candidate = rawName.endsWith('.md') ? rawName : `${rawName}.md`;
  const full = resolve(dir, basename(candidate));
  if (full !== dir && !full.startsWith(dir + sep)) {
    throw new Error('read_local_memory failed: path traversal not allowed.');
  }
  if (!existsSync(full)) {
    throw new Error(`read_local_memory failed: '${candidate}' not found in ${dir}`);
  }
  const realDir = realpathSync(dir);
  const realFull = realpathSync(full);
  if (realFull !== realDir && !realFull.startsWith(realDir + sep)) {
    throw new Error('read_local_memory failed: path traversal not allowed.');
  }
  const st = statSync(realFull);
  if (!st.isFile()) {
    throw new Error(`read_local_memory failed: '${candidate}' is not a regular file.`);
  }
  const content = readFileSync(full, 'utf8');
  return {
    name: candidate,
    path: full,
    size_bytes: st.size,
    content: content.slice(0, 65536),
    truncated: content.length > 65536,
  };
}

/**
 * Official RobinService/ListMemories (Saved Info / Custom Instructions).
 * Note: BardMemoryService requires non-zero client_context.request_source (field 2 -> field 1 = 1).
 */
export async function listSavedMemories(
  h2: ManagedHttp2Session,
  { accessToken, reqMeta }: { accessToken: string; reqMeta: Buffer },
): Promise<{ ok: boolean; grpcStatus: number | null; memories: SavedMemoryItem[]; rawMessage?: string }> {
  const payload = encodeMessage([
    fieldMessage(1, reqMeta),
    fieldMessage(2, [fieldVarint(1, 1)]), // ClientContext { request_source = 1 }
  ]);
  const res = await unaryGrpc(h2, {
    path: '/assistant.mobile.robin.RobinService/ListMemories',
    payload,
    accessToken,
    timeoutMs: 15000,
  });
  if (res.grpcStatus !== 0) {
    return { ok: false, grpcStatus: res.grpcStatus, memories: [], rawMessage: res.grpcMessage };
  }
  const memories: SavedMemoryItem[] = [];
  if (res.payload?.length) {
    for (const f of getFields(decodeFields(res.payload), 1)) {
      if (f.wireType !== WT_LEN) continue;
      const mf = decodeFields(f.value);
      const id = getString(mf, 1);
      const fact = getString(mf, 2) || getString(mf, 3);
      if (id || fact) memories.push({ id, fact });
    }
  }
  return { ok: true, grpcStatus: 0, memories };
}

/** Official RobinService/ListRemyMemories (Remy Agent Task grouped memories). */
export async function listRemyMemories(
  h2: ManagedHttp2Session,
  { accessToken, reqMeta }: { accessToken: string; reqMeta: Buffer },
): Promise<{ ok: boolean; grpcStatus: number | null; memories: RemyMemoryItem[]; availableGroups: string[]; rawMessage?: string }> {
  const payload = encodeMessage([fieldMessage(1, reqMeta)]);
  const res = await unaryGrpc(h2, {
    path: '/assistant.mobile.robin.RobinService/ListRemyMemories',
    payload,
    accessToken,
    timeoutMs: 15000,
  });
  if (res.grpcStatus !== 0) {
    return { ok: false, grpcStatus: res.grpcStatus, memories: [], availableGroups: [], rawMessage: res.grpcMessage };
  }
  const memories: RemyMemoryItem[] = [];
  const availableGroups: string[] = [];
  if (res.payload?.length) {
    const top = decodeFields(res.payload);
    for (const f of getFields(top, 1)) {
      if (f.wireType !== WT_LEN) continue;
      const mf = decodeFields(f.value);
      const memoryId = getString(mf, 1);
      const content = getString(mf, 2);
      const memoryGroup = getString(mf, 3);
      const timestampMillis = getVarint(mf, 4, 0);
      if (memoryId || content) memories.push({ memoryId, content, memoryGroup, timestampMillis });
    }
    for (const g of getFields(top, 2)) {
      if (g.wireType === WT_LEN) availableGroups.push(g.value.toString('utf8'));
    }
  }
  return { ok: true, grpcStatus: 0, memories, availableGroups };
}

/** Official RobinService/GetAgentInstructions. */
export async function getAgentInstructions(
  h2: ManagedHttp2Session,
  { accessToken, reqMeta }: { accessToken: string; reqMeta: Buffer },
): Promise<{ ok: boolean; grpcStatus: number | null; instructions: string; rawMessage?: string }> {
  const payload = encodeMessage([fieldMessage(1, reqMeta)]);
  const res = await unaryGrpc(h2, {
    path: '/assistant.mobile.robin.RobinService/GetAgentInstructions',
    payload,
    accessToken,
    timeoutMs: 15000,
  });
  if (res.grpcStatus !== 0) {
    return { ok: false, grpcStatus: res.grpcStatus, instructions: '', rawMessage: res.grpcMessage };
  }
  let instructions = '';
  if (res.payload?.length) {
    const top = decodeFields(res.payload);
    instructions = getString(top, 1);
    if (!instructions) {
      const nested = getBytes(top, 2);
      if (nested) instructions = getString(decodeFields(nested), 1);
    }
  }
  return { ok: true, grpcStatus: 0, instructions };
}
