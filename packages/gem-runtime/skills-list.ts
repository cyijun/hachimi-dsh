// Local skills scanner & usage-ranked ordering for Hachimi (`skills/list` RPC).
// Scans repo-level (.claude/.agents/.codex/skills) and user-level skill directories,
// parses SKILL.md YAML frontmatter, tracks real call/read counts in claude/state/skill-usage.json,
// and returns SkillsListResponse sorted by usage count DESC -> lastUsedAt DESC -> name ASC.
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type {
  CommandExecutionItem,
  JsonRpcNotification,
  McpToolCallItem,
  TurnItem,
  UserMessageItem,
  UserMessagePart,
} from './types/protocol.d.ts';
import { resolveHachimiRoot } from './config.ts';

export type SkillUsageKind = 'mention' | 'call' | 'read';

export interface SkillUsageEntry {
  count: number;
  mentions: number;
  calls: number;
  reads: number;
  lastUsedAt: number;
}

export interface SkillUsageStore {
  version: number;
  counts: Record<string, SkillUsageEntry>;
}

export interface SkillUsageRecord extends SkillUsageEntry {
  name: string;
  weight: number;
}

export interface ParsedSkillFrontmatter {
  name: string;
  description: string;
  shortDescription: string;
}

export interface SkillScanError {
  path: string;
  message: string;
}

export interface SkillEntry {
  name: string;
  description: string;
  shortDescription: string;
  usageCount: number;
  lastUsedAt: number;
  interface: {
    displayName: string;
    shortDescription: string;
  };
  path: string;
  scope: 'repo' | 'user';
  enabled: boolean;
  pluginId: string | null;
}

export interface SkillsListCwdData {
  cwd: string;
  skills: SkillEntry[];
  errors: SkillScanError[];
}

export interface SkillsListParams {
  cwds?: string[];
  forceReload?: boolean;
}

export interface SkillsListResponse {
  data: SkillsListCwdData[];
}

export type TurnSkillInputPart =
  | UserMessagePart
  | { type: 'skill'; name?: string; path?: string }
  | { type?: string; text?: string; name?: string; path?: string };

export interface SkillEventParams {
  threadId?: string;
  item?: TurnItem | { id?: string; type?: string; [key: string]: unknown };
  [key: string]: unknown;
}

export type SkillEventMessage = JsonRpcNotification<SkillEventParams>;

interface SkillGlobalState {
  __rgSkillTurnMentions?: Map<string, number>;
  __rgSkillSeenItems?: Set<string>;
}

const skillGlobal = globalThis as typeof globalThis & SkillGlobalState;

const CACHE_TTL_MS = 5000;
let cachedAt = 0;
let cachedKey = '';
let cachedResult: SkillsListResponse | null = null;

// Directory name -> canonical skill name map, refreshed during scans.
const dirToSkillName = new Map<string, string>();
const knownSkillNames = new Map<string, string>(); // lower -> canonical

function usageFilePath(): string {
  const base = join(resolveHachimiRoot(), 'state');
  return join(base, 'skill-usage.json');
}

let usageStore: SkillUsageStore | null = null;
let usageMtime = 0;

function loadUsageStore(): SkillUsageStore {
  const file = usageFilePath();
  try {
    const st = statSync(file);
    if (usageStore && st.mtimeMs === usageMtime) return usageStore;
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      counts?: Record<string, SkillUsageEntry>;
    } | null;
    usageStore = {
      version: 1,
      counts: parsed?.counts && typeof parsed.counts === 'object' ? parsed.counts : {},
    };
    usageMtime = st.mtimeMs;
    return usageStore;
  } catch {
    if (!usageStore) usageStore = { version: 1, counts: {} };
    return usageStore;
  }
}

function saveUsageStore(store: SkillUsageStore): void {
  const file = usageFilePath();
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
    renameSync(tmp, file);
    try {
      usageMtime = statSync(file).mtimeMs;
    } catch {}
  } catch {}
}

function ensureKnownIndex(): void {
  if (knownSkillNames.size === 0) {
    try {
      listSkills({}, homedir());
    } catch {}
  }
}

export function resolveSkillName(raw: unknown): string | null {
  if (!raw || typeof raw !== 'string') return null;
  ensureKnownIndex();
  const cleaned = raw.trim().replace(/^[$@/]+/, '').split(':').pop()?.trim() || '';
  if (!cleaned) return null;
  const low = cleaned.toLowerCase();
  if (knownSkillNames.has(low)) return knownSkillNames.get(low) ?? null;
  if (dirToSkillName.has(low)) return dirToSkillName.get(low) ?? null;
  return null;
}

const WEIGHT_BY_KIND: Readonly<Record<SkillUsageKind, number>> = { mention: 2, call: 1, read: 1 };

export function recordSkillUsage(
  rawName: unknown,
  kind: SkillUsageKind = 'call',
): SkillUsageRecord | null {
  const name = resolveSkillName(rawName);
  if (!name) return null;
  const weight = WEIGHT_BY_KIND[kind] ?? 1;
  const store = loadUsageStore();
  const prev = store.counts[name] || { count: 0, mentions: 0, calls: 0, reads: 0, lastUsedAt: 0 };
  const next: SkillUsageEntry = {
    count: (Number(prev.count) || 0) + weight,
    mentions: (Number(prev.mentions) || 0) + (kind === 'mention' ? 1 : 0),
    calls: (Number(prev.calls) || 0) + (kind === 'call' ? 1 : 0),
    reads: (Number(prev.reads) || 0) + (kind === 'read' ? 1 : 0),
    lastUsedAt: Date.now(),
  };
  store.counts[name] = next;
  saveUsageStore(store);
  cachedResult = null;
  cachedAt = 0;
  return { name, weight, ...next };
}

const SKILL_PATH_RE =
  /(?:^|[\s"'`(=:])[^\s"'`(=:]*\/(?:\.claude|\.agents|\.codex)\/skills\/([A-Za-z0-9_.-]+)\/SKILL\.md\b/gi;
const SKILL_LINK_RE = /\[[$@]([^\]?]+?)(?:\?[^\]]*)?\]\(([^)]+\/SKILL\.md)\)/gi;
const AT_SKILL_RE =
  /(?:^|[\s(（【\[])@([A-Za-z0-9][A-Za-z0-9_-]{1,63})(?=[\s.,!?;:）)】\]，。！？、；：]|$)/g;
const SLASH_CMD_RE = /(?:^|\s)\/([A-Za-z0-9][A-Za-z0-9_-]{1,63})(?=\s|$)/g;
const TURN_MENTION_DEDUP_MS = 15000;

function extractUserSkillMentions(items: unknown): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    const resolved = resolveSkillName(raw);
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    names.push(resolved);
  };
  for (const rawItem of Array.isArray(items) ? items : []) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const c = rawItem as TurnSkillInputPart;
    if (c.type === 'skill') {
      if (typeof c.name === 'string') push(c.name);
      if (typeof c.path === 'string') {
        let m: RegExpExecArray | null;
        SKILL_PATH_RE.lastIndex = 0;
        while ((m = SKILL_PATH_RE.exec(c.path)) !== null) push(m[1]);
      }
      continue;
    }
    const t = 'text' in c && typeof c.text === 'string' ? c.text : '';
    if (!t) continue;
    let m: RegExpExecArray | null;
    SKILL_LINK_RE.lastIndex = 0;
    while ((m = SKILL_LINK_RE.exec(t)) !== null) push(m[1]);
    SKILL_PATH_RE.lastIndex = 0;
    while ((m = SKILL_PATH_RE.exec(t)) !== null) push(m[1]);
    AT_SKILL_RE.lastIndex = 0;
    while ((m = AT_SKILL_RE.exec(t)) !== null) push(m[1]);
    SLASH_CMD_RE.lastIndex = 0;
    while ((m = SLASH_CMD_RE.exec(t)) !== null) push(m[1]);
  }
  return names;
}

function getRecentTurnMentions(): Map<string, number> {
  return (skillGlobal.__rgSkillTurnMentions ??= new Map<string, number>());
}

export function trackSkillFromTurnInput(
  threadId: string | null | undefined,
  input: TurnSkillInputPart[] | unknown,
): SkillUsageRecord[] {
  const names = extractUserSkillMentions(input);
  if (names.length === 0) return [];
  const recent = getRecentTurnMentions();
  const now = Date.now();
  for (const [k, ts] of recent) {
    if (now - ts > TURN_MENTION_DEDUP_MS) recent.delete(k);
  }
  const tid = threadId ? String(threadId) : '_';
  const results: SkillUsageRecord[] = [];
  for (const name of names) {
    recent.set(`${tid}:${name}`, now);
    const rec = recordSkillUsage(name, 'mention');
    if (rec) results.push(rec);
  }
  return results;
}

export function trackSkillFromEvent(msg: SkillEventMessage | null | undefined): SkillUsageRecord[] {
  if (!msg || (msg.method !== 'item/started' && msg.method !== 'item/completed')) return [];
  const item = msg.params?.item;
  if (!item || typeof item !== 'object') return [];
  const itemId = item.id ? String(item.id) : null;
  const seen = (skillGlobal.__rgSkillSeenItems ??= new Set<string>());
  if (itemId && seen.has(itemId)) return [];

  const hits: Array<[string, SkillUsageKind]> = [];
  const hitSet = new Set<string>();
  const addHit = (raw: string, kind: SkillUsageKind): void => {
    const resolved = resolveSkillName(raw);
    if (!resolved) return;
    const k = `${resolved}:${kind}`;
    if (hitSet.has(k)) return;
    hitSet.add(k);
    hits.push([resolved, kind]);
  };

  if (item.type === 'userMessage') {
    const userItem = item as UserMessageItem;
    const recent = getRecentTurnMentions();
    const now = Date.now();
    const tid = msg.params?.threadId ? String(msg.params.threadId) : '_';
    for (const name of extractUserSkillMentions(userItem.content)) {
      const dedupKey = `${tid}:${name}`;
      const ts = recent.get(dedupKey);
      if (ts && now - ts <= TURN_MENTION_DEDUP_MS) {
        recent.delete(dedupKey);
        continue;
      }
      addHit(name, 'mention');
    }
  } else if (item.type === 'mcpToolCall') {
    const mcpItem = item as McpToolCallItem;
    const tool = String(mcpItem.tool || '');
    const args =
      mcpItem.arguments && typeof mcpItem.arguments === 'object' ? mcpItem.arguments : {};
    if (tool === 'Skill' || tool === 'skill') {
      if (typeof args.skill === 'string') addHit(args.skill, 'call');
      if (typeof args.name === 'string') addHit(args.name, 'call');
    }
    const serialized = JSON.stringify(args);
    if (serialized.includes('SKILL.md')) {
      let m: RegExpExecArray | null;
      SKILL_PATH_RE.lastIndex = 0;
      while ((m = SKILL_PATH_RE.exec(serialized)) !== null) addHit(m[1], 'read');
    }
  } else if (item.type === 'commandExecution') {
    const cmdItem = item as CommandExecutionItem;
    const actions = Array.isArray(cmdItem.commandActions) ? cmdItem.commandActions : [];
    for (const a of actions) {
      if (typeof a?.path === 'string' && a.path.includes('SKILL.md')) {
        let m: RegExpExecArray | null;
        SKILL_PATH_RE.lastIndex = 0;
        while ((m = SKILL_PATH_RE.exec(a.path)) !== null) addHit(m[1], 'read');
      }
    }
    if (typeof cmdItem.command === 'string' && cmdItem.command.includes('SKILL.md')) {
      let m: RegExpExecArray | null;
      SKILL_PATH_RE.lastIndex = 0;
      while ((m = SKILL_PATH_RE.exec(cmdItem.command)) !== null) addHit(m[1], 'read');
    }
  }

  if (hits.length === 0) return [];
  if (itemId) {
    seen.add(itemId);
    if (seen.size > 2000) {
      const oldest = seen.values().next().value;
      if (oldest !== undefined) seen.delete(oldest);
    }
  }
  return hits
    .map(([name, kind]) => recordSkillUsage(name, kind))
    .filter((rec): rec is SkillUsageRecord => rec !== null);
}

function unquoteYaml(val: string): string {
  const s = val.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, ' ').trim();
  }
  return s;
}

export function parseSkillFrontmatter(text: string, fallbackName: string): ParsedSkillFrontmatter {
  let name = fallbackName;
  let description = '';
  let shortDescription = '';

  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (m) {
    const lines = m[1].split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) continue;
      const key = kv[1];
      let val = kv[2].trim();
      if (val === '|' || val === '>' || val === '|-' || val === '>-' || val === '') {
        const block: string[] = [];
        let j = i + 1;
        while (j < lines.length && (/^[ \t]+/.test(lines[j]) || lines[j].trim() === '')) {
          if (lines[j].trim() !== '') block.push(lines[j].trim());
          j++;
        }
        if (block.length) {
          val = block.join(' ');
          i = j - 1;
        } else {
          val = '';
        }
      } else {
        val = unquoteYaml(val);
      }
      if (key === 'name' && val) name = val;
      else if (key === 'description' && val) description = val;
      else if ((key === 'short_description' || key === 'shortDescription') && val) {
        shortDescription = val;
      }
    }
  }

  if (!description) {
    const body = m ? text.slice(m[0].length) : text;
    const firstPara = body
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('#') && !l.startsWith('<!--'));
    if (firstPara) description = firstPara.slice(0, 200);
  }
  if (!shortDescription) {
    shortDescription = description.length > 120 ? description.slice(0, 117) + '…' : description;
  }
  return { name, description, shortDescription };
}

function scanSkillDir(
  dir: string,
  scope: 'repo' | 'user',
  seenNames: Set<string>,
  out: SkillEntry[],
  errors: SkillScanError[],
  usageCounts: Record<string, SkillUsageEntry>,
): void {
  if (!dir || !existsSync(dir)) return;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (e: unknown) {
    const msg = (e as { message?: string } | null | undefined)?.message ?? e;
    errors.push({ path: dir, message: String(msg) });
    return;
  }
  entries.sort();
  for (const entry of entries) {
    if (entry.startsWith('.')) continue;
    const fullDir = join(dir, entry);
    let st;
    try {
      st = statSync(fullDir);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    const skillMd = join(fullDir, 'SKILL.md');
    if (!existsSync(skillMd)) continue;
    try {
      const content = readFileSync(skillMd, 'utf8');
      const { name, description, shortDescription } = parseSkillFrontmatter(content, entry);
      const norm = name.toLowerCase();
      knownSkillNames.set(norm, name);
      dirToSkillName.set(entry.toLowerCase(), name);
      if (seenNames.has(norm)) continue;
      seenNames.add(norm);
      const u = usageCounts[name] || usageCounts[entry] || null;
      const usageCount = Number(u?.count) || 0;
      const lastUsedAt = Number(u?.lastUsedAt) || 0;
      const displayShort = usageCount > 0 ? `×${usageCount} · ${shortDescription}` : shortDescription;
      out.push({
        name,
        description,
        shortDescription: displayShort,
        usageCount,
        lastUsedAt,
        interface: {
          displayName: name,
          shortDescription: displayShort,
        },
        path: skillMd,
        scope,
        enabled: true,
        pluginId: null,
      });
    } catch (e: unknown) {
      const msg = (e as { message?: string } | null | undefined)?.message ?? e;
      errors.push({ path: skillMd, message: String(msg) });
    }
  }
}

export function listSkills(params: SkillsListParams = {}, fallbackCwd = ''): SkillsListResponse {
  const home = homedir();
  const rawCwds =
    Array.isArray(params?.cwds) && params.cwds.length
      ? params.cwds.filter(Boolean)
      : [fallbackCwd || home];
  const cwds = [...new Set(rawCwds.map((c) => resolve(String(c))))];
  const forceReload = params?.forceReload === true;
  const usageCounts = loadUsageStore().counts || {};
  const key = cwds.join('\0') + ':' + usageMtime;
  const now = Date.now();
  if (!forceReload && cachedResult && cachedKey === key && now - cachedAt < CACHE_TTL_MS) {
    return cachedResult;
  }

  const userDirs = [
    join(home, '.claude', 'skills'),
    join(home, '.agents', 'skills'),
    join(home, '.codex', 'skills'),
  ];

  const data: SkillsListCwdData[] = cwds.map((cwd) => {
    const skills: SkillEntry[] = [];
    const errors: SkillScanError[] = [];
    const seen = new Set<string>();
    if (resolve(cwd) !== resolve(home)) {
      for (const rel of ['.claude/skills', '.agents/skills', '.codex/skills']) {
        scanSkillDir(join(cwd, rel), 'repo', seen, skills, errors, usageCounts);
      }
    }
    for (const udir of userDirs) {
      scanSkillDir(udir, 'user', seen, skills, errors, usageCounts);
    }
    skills.sort(
      (a, b) => b.usageCount - a.usageCount || b.lastUsedAt - a.lastUsedAt || a.name.localeCompare(b.name),
    );
    return { cwd, skills, errors };
  });

  const result: SkillsListResponse = { data };
  cachedAt = now;
  cachedKey = key;
  cachedResult = result;
  return result;
}
