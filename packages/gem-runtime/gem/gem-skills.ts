// Native local Skills runtime ported from Gemini.app (1.159.5.1849):
// - LocalSkillLoader: scans repo/user/plugin/cached SKILL.md directories with YAML frontmatter & symlink cycle guard
// - DesktopDeviceInfo.skill_declarations (field 11): 64KB per-skill cap + smart total budget
// - Runtime desktop tools: list_skills, lookup_skill / lookup_skills, install_cloud_skill, package_and_upload_skill
// - Integrates with Hachimi's skills-list.ts usage tracking so Gem shares skill rankings with Claude & Antigravity.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { resolveGeminiAppDir, resolveHachimiRoot } from '../config.ts';
import { listSkills as listHachimiSkills, parseSkillFrontmatter, recordSkillUsage } from '../skills-list.ts';

const execFileAsync = promisify(execFile);

export const SKILL_DECLARATION_MAX_BYTES = 64 * 1024; // Official Gemini.app 64KB device cap per skill
export const DEFAULT_SKILL_DECL_TOTAL_BYTES = 128 * 1024;
export const DEFAULT_SKILL_DECL_MAX_COUNT = 20;
const BUNDLED_FIRST_PARTY_SKILLS_DIR =
  process.env.GEMINI_APP_SKILLS_DIR ||
  join(resolveGeminiAppDir(), 'Contents', 'Resources', 'FirstPartyToolSkills.bundle');

export interface LocalSkillRecord {
  name: string;
  namespace: string;
  description: string;
  shortDescription: string;
  path: string;
  dir: string;
  scope: 'repo' | 'user' | 'plugin' | 'cloud-cache' | 'bundled';
  localOnly: boolean;
  usageCount: number;
  lastUsedAt: number;
  byteSize: number;
  content?: string;
}

export interface SkillDeclarationSpec {
  namespace: string;
  name: string;
  description: string;
  content: string;
}

export interface ScanLocalSkillsOptions {
  cwd?: string;
  root?: string;
  home?: string;
  includeBundled?: boolean;
  includeContent?: boolean;
}

export interface BuildSkillDeclarationsOptions {
  cwd?: string;
  root?: string;
  home?: string;
  maxCount?: number;
  maxTotalBytes?: number;
  maxSingleBytes?: number;
  mentionedNames?: string[];
  includeBundled?: boolean;
}

export interface CachedSkillRegistryEntry {
  name: string;
  downloadUrl: string;
  installedAt: string;
  dir: string;
  skillMdPath: string;
  sha256: string;
}

interface ParsedExtendedFrontmatter {
  name: string;
  description: string;
  shortDescription: string;
  localOnly: boolean;
  namespace: string;
}

function defaultRuntimeRoot(): string {
  return resolveHachimiRoot();
}

export function skillsCacheDirOf(root?: string): string {
  return join(root || defaultRuntimeRoot(), 'state', 'gem-skills-cache');
}

export function parseExtendedSkillFrontmatter(text: string, fallbackName: string): ParsedExtendedFrontmatter {
  const base = parseSkillFrontmatter(text, fallbackName);
  let localOnly = false;
  let namespace = '';
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line);
      if (!kv) continue;
      const key = kv[1].trim().toLowerCase();
      const val = kv[2].trim().replace(/^['"]|['"]$/g, '').trim();
      if (key === 'local_only' || key === 'localonly') {
        localOnly = /^(true|1|yes)$/i.test(val);
      } else if (key === 'namespace' || key === 'skill_namespace') {
        if (val) namespace = val;
      }
    }
  }
  return {
    name: base.name,
    description: base.description,
    shortDescription: base.shortDescription,
    localOnly,
    namespace,
  };
}

function safeRealpath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

function getUsageIndex(cwd: string): Map<string, { usageCount: number; lastUsedAt: number }> {
  const idx = new Map<string, { usageCount: number; lastUsedAt: number }>();
  try {
    const res = listHachimiSkills({ cwds: [cwd] }, cwd);
    for (const entry of res?.data?.[0]?.skills || []) {
      idx.set(entry.name.toLowerCase(), {
        usageCount: Number(entry.usageCount) || 0,
        lastUsedAt: Number(entry.lastUsedAt) || 0,
      });
    }
  } catch {}
  return idx;
}

function scanDirectoryForSkills(
  baseDir: string,
  scope: LocalSkillRecord['scope'],
  defaultNamespace: string,
  visitedRealDirs: Set<string>,
  seenNames: Set<string>,
  usageIdx: Map<string, { usageCount: number; lastUsedAt: number }>,
  out: LocalSkillRecord[],
  includeContent: boolean,
  maxDepth = 2,
  depth = 0,
): void {
  if (!baseDir || depth > maxDepth || !existsSync(baseDir)) return;
  const realBase = safeRealpath(baseDir);
  if (!realBase || visitedRealDirs.has(realBase)) return;
  visitedRealDirs.add(realBase);

  let entries: string[];
  try {
    entries = readdirSync(baseDir).sort();
  } catch {
    return;
  }

  // Direct SKILL.md inside baseDir (e.g., plugin skill leaf)
  if (depth > 0 && entries.includes('SKILL.md')) {
    const skillMd = join(baseDir, 'SKILL.md');
    try {
      const st = statSync(skillMd);
      if (st.isFile()) {
        const content = readFileSync(skillMd, 'utf8');
        const fallback = basename(baseDir);
        const fm = parseExtendedSkillFrontmatter(content, fallback);
        const norm = fm.name.toLowerCase();
        if (!seenNames.has(norm)) {
          seenNames.add(norm);
          const u = usageIdx.get(norm) || usageIdx.get(fallback.toLowerCase()) || { usageCount: 0, lastUsedAt: 0 };
          out.push({
            name: fm.name,
            namespace: fm.namespace || defaultNamespace,
            description: fm.description,
            shortDescription: fm.shortDescription,
            path: skillMd,
            dir: baseDir,
            scope,
            localOnly: fm.localOnly,
            usageCount: u.usageCount,
            lastUsedAt: u.lastUsedAt,
            byteSize: Buffer.byteLength(content, 'utf8'),
            ...(includeContent ? { content } : {}),
          });
        }
      }
    } catch {}
    return;
  }

  for (const name of entries) {
    if (name.startsWith('.') || name === 'node_modules') continue;
    const child = join(baseDir, name);
    let st: Stats;
    try {
      st = statSync(child);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    const skillMd = join(child, 'SKILL.md');
    if (existsSync(skillMd)) {
      try {
        const mdStat = statSync(skillMd);
        if (mdStat.isFile()) {
          const content = readFileSync(skillMd, 'utf8');
          const fm = parseExtendedSkillFrontmatter(content, name);
          const norm = fm.name.toLowerCase();
          if (!seenNames.has(norm)) {
            seenNames.add(norm);
            const u = usageIdx.get(norm) || usageIdx.get(name.toLowerCase()) || { usageCount: 0, lastUsedAt: 0 };
            out.push({
              name: fm.name,
              namespace: fm.namespace || defaultNamespace,
              description: fm.description,
              shortDescription: fm.shortDescription,
              path: skillMd,
              dir: child,
              scope,
              localOnly: fm.localOnly,
              usageCount: u.usageCount,
              lastUsedAt: u.lastUsedAt,
              byteSize: Buffer.byteLength(content, 'utf8'),
              ...(includeContent ? { content } : {}),
            });
          }
          continue;
        }
      } catch {}
    }
    if (depth < maxDepth) {
      scanDirectoryForSkills(
        child,
        scope,
        defaultNamespace,
        visitedRealDirs,
        seenNames,
        usageIdx,
        out,
        includeContent,
        maxDepth,
        depth + 1,
      );
    }
  }
}

/**
 * Scan all locally installed skills matching Gemini.app LocalSkillLoader + Hachimi skill directories:
 * - Repo: <cwd>/.claude/skills, .agents/skills, .codex/skills, .gemini/skills
 * - User: ~/.claude/skills, ~/.agents/skills, ~/.codex/skills, ~/.gemini/skills
 * - Plugins: ~/.gemini/plugins (recursive with symlink-loop guard)
 * - Cloud cache: <root>/state/gem-skills-cache
 */
export function scanLocalSkills(opts: ScanLocalSkillsOptions = {}): LocalSkillRecord[] {
  const home = resolve(opts.home || homedir());
  const cwd = resolve(opts.cwd || home);
  const visited = new Set<string>();
  const seenNames = new Set<string>();
  const usageIdx = getUsageIndex(cwd);
  const out: LocalSkillRecord[] = [];
  const includeContent = opts.includeContent === true;

  if (cwd !== home) {
    for (const rel of ['.claude/skills', '.agents/skills', '.codex/skills', '.gemini/skills']) {
      scanDirectoryForSkills(join(cwd, rel), 'repo', 'local', visited, seenNames, usageIdx, out, includeContent, 1);
    }
  }

  for (const rel of ['.claude/skills', '.agents/skills', '.codex/skills', '.gemini/skills']) {
    scanDirectoryForSkills(join(home, rel), 'user', 'local', visited, seenNames, usageIdx, out, includeContent, 1);
  }

  // Official Gemini.app local plugins folder (~/.gemini/plugins)
  scanDirectoryForSkills(join(home, '.gemini', 'plugins'), 'plugin', 'plugin', visited, seenNames, usageIdx, out, includeContent, 3);

  // Cached skills installed via install_cloud_skill
  scanDirectoryForSkills(skillsCacheDirOf(opts.root), 'cloud-cache', 'user', visited, seenNames, usageIdx, out, includeContent, 1);

  // Optional FirstPartyToolSkills.bundle (*.md files)
  if (opts.includeBundled && existsSync(BUNDLED_FIRST_PARTY_SKILLS_DIR)) {
    try {
      for (const f of readdirSync(BUNDLED_FIRST_PARTY_SKILLS_DIR).sort()) {
        if (!f.endsWith('.md')) continue;
        // Skip in-app-browser unless explicitly requested because Hachimi has no embedded Gemini browser
        if (f === 'in-app-browser.md') continue;
        const full = join(BUNDLED_FIRST_PARTY_SKILLS_DIR, f);
        const content = readFileSync(full, 'utf8');
        const fallback = f.replace(/\.md$/i, '');
        const fm = parseExtendedSkillFrontmatter(content, fallback);
        const norm = fm.name.toLowerCase();
        if (seenNames.has(norm)) continue;
        seenNames.add(norm);
        out.push({
          name: fm.name,
          namespace: fm.namespace || 'system',
          description: fm.description,
          shortDescription: fm.shortDescription,
          path: full,
          dir: BUNDLED_FIRST_PARTY_SKILLS_DIR,
          scope: 'bundled',
          localOnly: fm.localOnly,
          usageCount: 0,
          lastUsedAt: 0,
          byteSize: Buffer.byteLength(content, 'utf8'),
          ...(includeContent ? { content } : {}),
        });
      }
    } catch {}
  }

  const scopeRank: Record<LocalSkillRecord['scope'], number> = {
    repo: 0,
    'cloud-cache': 1,
    plugin: 2,
    user: 3,
    bundled: 4,
  };
  out.sort(
    (a, b) =>
      scopeRank[a.scope] - scopeRank[b.scope] ||
      b.usageCount - a.usageCount ||
      b.lastUsedAt - a.lastUsedAt ||
      a.name.localeCompare(b.name),
  );
  return out;
}

/**
 * Build compact DesktopDeviceInfo.skill_declarations (field 11) honoring Gemini.app's 64KB single-skill cap
 * and a bounded total byte budget so RegisterDevice stays fast and never bloats turn payloads.
 * Full catalog remains accessible on-demand via client:list_skills & client:lookup_skills.
 */
export function buildSkillDeclarations(opts: BuildSkillDeclarationsOptions = {}): SkillDeclarationSpec[] {
  const maxSingle = opts.maxSingleBytes ?? SKILL_DECLARATION_MAX_BYTES;
  const maxTotal = opts.maxTotalBytes ?? DEFAULT_SKILL_DECL_TOTAL_BYTES;
  const maxCount = opts.maxCount ?? DEFAULT_SKILL_DECL_MAX_COUNT;
  const mentioned = new Set((opts.mentionedNames || []).map((n) => String(n).trim().toLowerCase()).filter(Boolean));

  const all = scanLocalSkills({
    cwd: opts.cwd,
    root: opts.root,
    home: opts.home,
    includeBundled: opts.includeBundled,
    includeContent: true,
  }).filter((s) => !s.localOnly); // Never upload local_only skills to cloud Gemini!

  // Prioritize explicitly mentioned skills, then repo skills, then usage-ranked skills
  const ordered = [...all].sort((a, b) => {
    const am = mentioned.has(a.name.toLowerCase()) ? 0 : 1;
    const bm = mentioned.has(b.name.toLowerCase()) ? 0 : 1;
    if (am !== bm) return am - bm;
    const ar = a.scope === 'repo' ? 0 : 1;
    const br = b.scope === 'repo' ? 0 : 1;
    if (ar !== br) return ar - br;
    return b.usageCount - a.usageCount || b.lastUsedAt - a.lastUsedAt || a.name.localeCompare(b.name);
  });

  const decls: SkillDeclarationSpec[] = [];
  let totalBytes = 0;

  for (const skill of ordered) {
    if (decls.length >= maxCount) break;
    const content = skill.content || '';
    const bytes = Buffer.byteLength(content, 'utf8');
    // Match official Gemini.app cap: skip any single skill exceeding 64KB
    if (bytes > maxSingle) continue;
    const isMentioned = mentioned.has(skill.name.toLowerCase());
    // Send full content if mentioned or small; otherwise compact stub pointing to lookup_skills
    const effectiveContent =
      isMentioned || bytes <= 4096
        ? content
        : `Path for this skill: ${skill.path}\nDescription: ${skill.description}\n(Use client:lookup_skills with names=["${skill.name}"] to load full instructions.)`;
    const entryBytes = Buffer.byteLength(effectiveContent, 'utf8') + Buffer.byteLength(skill.description, 'utf8') + 64;
    if (totalBytes + entryBytes > maxTotal && decls.length > 0) break;
    totalBytes += entryBytes;
    decls.push({
      namespace: skill.namespace || 'local',
      name: skill.name,
      description: skill.description.slice(0, 500),
      content: effectiveContent,
    });
  }
  return decls;
}

export function isUnsafeSkillIdentifier(raw: string): boolean {
  const s = String(raw || '').trim();
  if (!s) return true;
  if (s.includes('\0') || s.includes('..') || s.includes('/') || s.includes('\\')) return true;
  return false;
}

/** Official `list_skills` desktop tool implementation. */
export function executeListSkills(args: Record<string, unknown> = {}, ctx: { cwd?: string; root?: string; home?: string } = {}) {
  const query = String(args.query || args.Query || args.filter || '').trim().toLowerCase();
  const scopeFilter = String(args.scope || args.Scope || '').trim().toLowerCase();
  const limit = Math.min(300, Math.max(1, Number(args.limit || args.Limit) || 200));
  const skills = scanLocalSkills({ cwd: ctx.cwd, root: ctx.root, home: ctx.home, includeContent: false });
  const filtered = skills.filter((s) => {
    if (scopeFilter && s.scope !== scopeFilter) return false;
    if (!query) return true;
    return (
      s.name.toLowerCase().includes(query) ||
      s.description.toLowerCase().includes(query) ||
      s.namespace.toLowerCase().includes(query)
    );
  });
  return {
    total: filtered.length,
    skills: filtered.slice(0, limit).map((s) => ({
      name: s.name,
      namespace: s.namespace,
      description: s.shortDescription || s.description.slice(0, 200),
      path: s.path,
      scope: s.scope,
      local_only: s.localOnly,
      usage_count: s.usageCount,
    })),
  };
}

/** Official `lookup_skill` / `lookup_skills` desktop tool implementation matching Gemini.app SkillTools.swift. */
export function executeLookupSkills(
  args: Record<string, unknown> = {},
  ctx: { cwd?: string; root?: string; home?: string; allowLocalOnly?: boolean } = {},
) {
  let rawNames: string[] = [];
  if (Array.isArray(args.names)) {
    rawNames = args.names.map((v) => String(v ?? '').trim()).filter(Boolean);
  } else if (typeof args.names === 'string' && args.names.trim()) {
    rawNames = args.names.split(',').map((s) => s.trim()).filter(Boolean);
  } else if (typeof args.name === 'string' && args.name.trim()) {
    rawNames = [args.name.trim()];
  } else if (typeof args.Name === 'string' && args.Name.trim()) {
    rawNames = [args.Name.trim()];
  } else if (typeof args.skill === 'string' && args.skill.trim()) {
    rawNames = [args.skill.trim()];
  }

  if (rawNames.length === 0) {
    throw new Error("Missing required parameter: names. Parameter 'names' must not be empty.");
  }

  const skills = scanLocalSkills({ cwd: ctx.cwd, root: ctx.root, home: ctx.home, includeContent: false });
  const byName = new Map<string, LocalSkillRecord>();
  const byDir = new Map<string, LocalSkillRecord>();
  for (const s of skills) {
    byName.set(s.name.toLowerCase(), s);
    byName.set(`${s.namespace.toLowerCase()}:${s.name.toLowerCase()}`, s);
    byDir.set(basename(s.dir).toLowerCase(), s);
  }

  const results: Array<{ name: string; namespace: string; path: string; content: string; formatted: string }> = [];
  const errors: Array<{ name: string; error: string }> = [];

  for (const raw of rawNames) {
    const cleaned = raw.replace(/^[$@]/, '').trim();
    const withoutNs = cleaned.includes(':') ? cleaned.split(':').slice(1).join(':') : cleaned;
    if (isUnsafeSkillIdentifier(withoutNs) || isUnsafeSkillIdentifier(cleaned.replace(/:/g, '_'))) {
      errors.push({ name: raw, error: 'lookup_skill failed: path traversal not allowed.' });
      continue;
    }
    const low = cleaned.toLowerCase();
    const lowNoNs = withoutNs.toLowerCase();
    const match = byName.get(low) || byName.get(lowNoNs) || byDir.get(lowNoNs);
    if (!match) {
      errors.push({ name: raw, error: `lookup_skill failed: skill '${raw}' not found. Use list_skills to inspect available local skills.` });
      continue;
    }
    if (match.localOnly && !ctx.allowLocalOnly) {
      errors.push({
        name: match.name,
        error: `lookup_skill failed: ${match.name} is marked local_only and only available to on-device Gemma.`,
      });
      continue;
    }
    try {
      const content = readFileSync(match.path, 'utf8');
      try { recordSkillUsage(match.name, 'call'); } catch {}
      results.push({
        name: match.name,
        namespace: match.namespace,
        path: match.path,
        content,
        formatted: `Path for this skill: ${match.path}\n\n${content}`,
      });
    } catch {
      errors.push({ name: match.name, error: `lookup_skill failed: could not read ${match.path}` });
    }
  }

  // If a single skill was requested and failed with security/local_only/not-found error, surface clear error
  if (rawNames.length === 1 && results.length === 0 && errors.length === 1) {
    throw new Error(errors[0].error);
  }

  return {
    skills: results,
    ...(errors.length ? { errors } : {}),
  };
}

/** Official `install_cloud_skill` desktop tool implementation matching InstallCloudSkillTool.swift. */
export async function executeInstallCloudSkill(
  args: Record<string, unknown> = {},
  ctx: {
    root?: string;
    signal?: AbortSignal | null;
    fetcher?: (url: string, signal?: AbortSignal | null) => Promise<Buffer>;
  } = {},
) {
  const skillName = String(args.skill_name || args.skillName || args.name || '').trim();
  const downloadUrl = String(args.file_download_url || args.fileDownloadUrl || args.url || '').trim();

  if (!skillName || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(skillName) || skillName.includes('..')) {
    throw new Error(`install_cloud_skill failed: invalid skill_name '${skillName}'`);
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(downloadUrl);
  } catch {
    throw new Error('install_cloud_skill failed: file_download_url is missing or malformed.');
  }
  if (parsedUrl.protocol !== 'https:' && !(ctx.fetcher && parsedUrl.protocol === 'file:')) {
    throw new Error('install_cloud_skill failed: file_download_url is missing or malformed.');
  }

  const cacheRoot = skillsCacheDirOf(ctx.root);
  try {
    mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  } catch {
    throw new Error(`install_cloud_skill failed: could not open the skills cache for ${skillName}`);
  }

  let archiveBytes: Buffer;
  if (ctx.fetcher) {
    archiveBytes = await ctx.fetcher(downloadUrl, ctx.signal);
  } else {
    const resp = await fetch(downloadUrl, { signal: ctx.signal || undefined });
    if (!resp.ok) {
      throw new Error(`install_cloud_skill failed: could not install ${skillName} (HTTP ${resp.status})`);
    }
    archiveBytes = Buffer.from(await resp.arrayBuffer());
  }

  if (!archiveBytes || archiveBytes.length === 0) {
    throw new Error(`install_cloud_skill failed: could not install ${skillName} (empty archive)`);
  }
  const sha256 = createHash('sha256').update(archiveBytes).digest('hex');

  const stageDir = join(tmpdir(), `hachimi-skill-install-${process.pid}-${Date.now()}`);
  const zipPath = join(stageDir, 'skill.zip');
  const extractDir = join(stageDir, 'extracted');
  mkdirSync(extractDir, { recursive: true, mode: 0o700 });

  try {
    writeFileSync(zipPath, archiveBytes);
    // Inspect archive entry paths & modes BEFORE extraction to block Zip Slip and symlink entries
    const { stdout: detailOut } = await execFileAsync('/usr/bin/unzip', ['-Z', zipPath], {
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
      signal: ctx.signal || undefined,
    });
    for (const line of String(detailOut || '').split(/\r?\n/)) {
      if (/^l[rwxstST-]{9}\s/.test(line)) {
        throw new Error(`install_cloud_skill failed: unsafe symlink entry in archive`);
      }
    }
    const { stdout: listOut } = await execFileAsync('/usr/bin/unzip', ['-Z1', zipPath], {
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
      signal: ctx.signal || undefined,
    });
    const entries = String(listOut || '').split(/\r?\n/).filter(Boolean);
    for (const ent of entries) {
      if (isAbsolute(ent) || ent.split(/[\\/]/).includes('..')) {
        throw new Error(`install_cloud_skill failed: unsafe archive entry '${ent}'`);
      }
    }
    await execFileAsync('/usr/bin/unzip', ['-oq', zipPath, '-d', extractDir], {
      timeout: 20000,
      maxBuffer: 4 * 1024 * 1024,
      signal: ctx.signal || undefined,
    });

    // Reject any symlinks or realpath escapes inside the extracted archive (Zip Symlink Slip guard)
    const realExtractRoot = safeRealpath(extractDir);
    if (!realExtractRoot) {
      throw new Error(`install_cloud_skill failed: could not verify extracted directory for ${skillName}`);
    }
    const verifyNoSymlinks = (dirPath: string): void => {
      for (const entryName of readdirSync(dirPath)) {
        const full = join(dirPath, entryName);
        const lst = lstatSync(full);
        if (lst.isSymbolicLink()) {
          throw new Error(`install_cloud_skill failed: unsafe symlink entry '${relative(extractDir, full)}'`);
        }
        const realFull = safeRealpath(full);
        if (!realFull || (realFull !== realExtractRoot && !realFull.startsWith(realExtractRoot + sep))) {
          throw new Error(`install_cloud_skill failed: path escape detected at '${relative(extractDir, full)}'`);
        }
        if (lst.isDirectory()) verifyNoSymlinks(full);
      }
    };
    verifyNoSymlinks(extractDir);

    // Support either SKILL.md at archive root OR single wrapped directory containing SKILL.md
    let sourceDir = extractDir;
    if (!existsSync(join(extractDir, 'SKILL.md'))) {
      const children = readdirSync(extractDir).filter((n) => !n.startsWith('.') && n !== '__MACOSX');
      if (children.length === 1 && existsSync(join(extractDir, children[0], 'SKILL.md'))) {
        sourceDir = join(extractDir, children[0]);
      }
    }
    if (!existsSync(join(sourceDir, 'SKILL.md'))) {
      throw new Error(`install_cloud_skill failed: could not install ${skillName} (SKILL.md missing at skill root)`);
    }

    const destDir = join(cacheRoot, skillName);
    const tmpDest = join(cacheRoot, `.${skillName}.${process.pid}.${Date.now()}.tmp`);
    cpSync(sourceDir, tmpDest, { recursive: true });
    rmSync(destDir, { recursive: true, force: true });
    renameSync(tmpDest, destDir);

    const regFile = join(cacheRoot, 'registry.json');
    let registry: Record<string, CachedSkillRegistryEntry> = {};
    try {
      if (existsSync(regFile)) {
        const parsed = JSON.parse(readFileSync(regFile, 'utf8'));
        if (parsed && typeof parsed === 'object') registry = parsed as Record<string, CachedSkillRegistryEntry>;
      }
    } catch {}
    const entry: CachedSkillRegistryEntry = {
      name: skillName,
      downloadUrl,
      installedAt: new Date().toISOString(),
      dir: destDir,
      skillMdPath: join(destDir, 'SKILL.md'),
      sha256,
    };
    registry[skillName] = entry;
    writeFileSync(regFile + '.tmp', JSON.stringify(registry, null, 2), { mode: 0o600 });
    renameSync(regFile + '.tmp', regFile);

    return {
      installed: true,
      skill_name: skillName,
      path: entry.skillMdPath,
      dir: destDir,
      sha256,
    };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }
}

function collectPackageableFiles(rootDir: string, curDir = rootDir, out: string[] = []): string[] {
  for (const name of readdirSync(curDir)) {
    if (name === '.git' || name === 'node_modules' || name === '.DS_Store') continue;
    const full = join(curDir, name);
    let st: Stats;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      collectPackageableFiles(rootDir, full, out);
    } else if (st.isFile()) {
      out.push(relative(rootDir, full));
    }
  }
  return out;
}

/** Official `package_and_upload_skill` desktop tool implementation matching PackageAndUploadSkillTool.swift. */
export async function executePackageAndUploadSkill(
  args: Record<string, unknown> = {},
  ctx: {
    cwd: string;
    signal?: AbortSignal | null;
    uploader?: (zipPath: string, bytes: Buffer, skillName: string) => Promise<{ blobId?: string; url?: string }>;
  },
) {
  if (ctx.signal?.aborted) {
    throw new Error('package_and_upload_skill failed: cancelled before the upload started.');
  }
  const rawDir = String(args.skill_dir || args.skillDir || '').trim();
  if (!rawDir) {
    throw new Error('Missing required parameter: skill_dir');
  }
  if (!isAbsolute(rawDir)) {
    throw new Error('package_and_upload_skill failed: skill_dir must be an absolute path.');
  }
  if (!existsSync(rawDir)) {
    throw new Error('package_and_upload_skill failed: skill_dir is not an existing directory.');
  }
  let st: Stats;
  try {
    st = statSync(rawDir);
  } catch {
    throw new Error('package_and_upload_skill failed: skill_dir is not an existing directory.');
  }
  if (!st.isDirectory()) {
    throw new Error('package_and_upload_skill failed: skill_dir is not an existing directory.');
  }

  const workspaceReal = safeRealpath(ctx.cwd);
  const skillDirReal = safeRealpath(rawDir);
  if (!workspaceReal || !skillDirReal) {
    throw new Error('package_and_upload_skill failed: skill_dir is not an existing directory.');
  }
  const insideWorkspace =
    skillDirReal === workspaceReal || skillDirReal.startsWith(workspaceReal + sep);
  if (!insideWorkspace) {
    throw new Error(
      'package_and_upload_skill failed: skill_dir must be inside the task workspace ($GEMINI_WORKSPACE_DIR). Write the skill files there and try again.',
    );
  }

  const skillMdPath = join(skillDirReal, 'SKILL.md');
  if (!existsSync(skillMdPath)) {
    throw new Error('package_and_upload_skill failed: SKILL.md is required at the top level of skill_dir.');
  }
  const mdLstat = lstatSync(skillMdPath);
  if (mdLstat.isSymbolicLink() || !mdLstat.isFile()) {
    throw new Error('package_and_upload_skill failed: SKILL.md must be a regular file inside skill_dir (symlinks are not allowed).');
  }
  const mdText = readFileSync(skillMdPath, 'utf8');
  const fm = parseExtendedSkillFrontmatter(mdText, basename(skillDirReal));
  if (fm.localOnly) {
    throw new Error('package_and_upload_skill failed: this skill is marked local_only and cannot be uploaded to the cloud.');
  }

  const zipName = `${fm.name.replace(/[^A-Za-z0-9._-]/g, '_') || 'skill'}.zip`;
  // Never write the output archive outside workspaceReal when skillDirReal === workspaceReal
  const zipParent = skillDirReal === workspaceReal ? workspaceReal : dirname(skillDirReal);
  const zipPath = join(zipParent, zipName);
  // Remove any stale output archive BEFORE collecting files so re-packaging workspaceRoot never lists zipName itself
  rmSync(zipPath, { force: true });

  const files = collectPackageableFiles(skillDirReal);
  if (files.length === 0) {
    throw new Error('package_and_upload_skill failed: skill_dir contains no files to package.');
  }

  try {
    await execFileAsync('/usr/bin/zip', ['-rq', zipPath, ...files], {
      cwd: skillDirReal,
      timeout: 20000,
      maxBuffer: 4 * 1024 * 1024,
      signal: ctx.signal || undefined,
    });
  } catch (err) {
    throw new Error(`package_and_upload_skill failed: could not package the skill directory. ${(err as Error)?.message || ''}`.trim());
  }

  const bytes = readFileSync(zipPath);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  let uploadResult: { blobId?: string; url?: string } | null = null;
  if (ctx.uploader) {
    try {
      uploadResult = await ctx.uploader(zipPath, bytes, fm.name);
    } catch {
      throw new Error('package_and_upload_skill failed: could not upload the skill archive.');
    }
  }

  return {
    packaged: true,
    uploaded: !!uploadResult,
    skill_name: fm.name,
    archive_path: zipPath,
    size_bytes: bytes.length,
    sha256,
    files,
    ...(uploadResult?.blobId ? { blob_id: uploadResult.blobId } : {}),
    ...(uploadResult?.url ? { download_url: uploadResult.url } : {}),
  };
}
