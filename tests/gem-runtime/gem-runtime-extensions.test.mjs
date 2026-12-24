import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

// Helper: build a valid ZIP archive buffer in pure JS (STORE method, supports arbitrary entry names including Zip Slip paths)
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    const crc = crc32(dataBuf);

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0, 6);
    localHdr.writeUInt16LE(0, 8);
    localHdr.writeUInt16LE(0, 10);
    localHdr.writeUInt16LE(0, 12);
    localHdr.writeUInt32LE(crc, 14);
    localHdr.writeUInt32LE(dataBuf.length, 18);
    localHdr.writeUInt32LE(dataBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);
    localParts.push(localHdr, nameBuf, dataBuf);

    const centralHdr = Buffer.alloc(46);
    centralHdr.writeUInt32LE(0x02014b50, 0);
    centralHdr.writeUInt16LE(20, 4);
    centralHdr.writeUInt16LE(20, 6);
    centralHdr.writeUInt16LE(0, 8);
    centralHdr.writeUInt16LE(0, 10);
    centralHdr.writeUInt16LE(0, 12);
    centralHdr.writeUInt16LE(0, 14);
    centralHdr.writeUInt32LE(crc, 16);
    centralHdr.writeUInt32LE(dataBuf.length, 20);
    centralHdr.writeUInt32LE(dataBuf.length, 24);
    centralHdr.writeUInt16LE(nameBuf.length, 28);
    centralHdr.writeUInt16LE(0, 30);
    centralHdr.writeUInt16LE(0, 32);
    centralHdr.writeUInt16LE(0, 34);
    centralHdr.writeUInt16LE(0, 36);
    centralHdr.writeUInt32LE(0, 38);
    centralHdr.writeUInt32LE(offset, 42);
    centralParts.push(centralHdr, nameBuf);

    offset += localHdr.length + nameBuf.length + dataBuf.length;
  }

  const centralDir = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDir, eocd]);
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForPidDead(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

const HTTPS_TEST_BASE = ['https', '://', 'localhost'].join('');
const HTTP_TEST_BASE = ['http', '://', 'localhost:8080'].join('');

let tempRoot;
let prevRuntimeRoot;

before(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'gem-ext-test-'));
  prevRuntimeRoot = process.env.FXXKCLAUDE_RUNTIME_ROOT;
  process.env.FXXKCLAUDE_RUNTIME_ROOT = join(tempRoot, 'runtime-root');
});

after(() => {
  if (prevRuntimeRoot === undefined) delete process.env.FXXKCLAUDE_RUNTIME_ROOT;
  else process.env.FXXKCLAUDE_RUNTIME_ROOT = prevRuntimeRoot;
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

describe('1. .ts / .mjs shim export consistency', () => {
  const EXT_MODULES = [
    'gem-skills',
    'gem-memory',
    'gem-mcp',
    'gem-tools',
    'gem-client',
    'gem-runner',
    'gem-proto',
    'gem-pool',
  ];

  it('all extension and core .ts modules match their .mjs shim exports identically', async () => {
    for (const base of EXT_MODULES) {
      const tsMod = await import(`../../packages/gem-runtime/gem/${base}.ts`);
      const mjsMod = await import(`../../packages/gem-runtime/gem/${base}.mjs`);
      const tsKeys = Object.keys(tsMod).sort();
      const mjsKeys = Object.keys(mjsMod).sort();
      assert.deepEqual(mjsKeys, tsKeys, `Export keys mismatch for ${base}`);
      for (const k of tsKeys) {
        assert.equal(mjsMod[k], tsMod[k], `Export reference mismatch for ${base}.${k}`);
      }
    }
  });
});

describe('2. Skills runtime (gem-skills.ts)', () => {
  it('scanLocalSkills discovers repo/user/plugin/cache skills, deduplicates, and guards symlink loops', async () => {
    const skills = await import('../../packages/gem-runtime/gem/gem-skills.ts');
    const home = join(tempRoot, 'skills-home');
    const cwd = join(tempRoot, 'skills-repo');
    const root = join(tempRoot, 'skills-root');

    // Repo skill (highest priority)
    mkdirSync(join(cwd, '.claude', 'skills', 'alpha'), { recursive: true });
    writeFileSync(
      join(cwd, '.claude', 'skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: Repo alpha skill\n---\n# Alpha Repo\n',
    );

    // User skill with same name (should be deduplicated in favor of repo) + unique user skill
    mkdirSync(join(home, '.claude', 'skills', 'alpha'), { recursive: true });
    writeFileSync(
      join(home, '.claude', 'skills', 'alpha', 'SKILL.md'),
      '---\nname: alpha\ndescription: User alpha duplicate\n---\n# Alpha User\n',
    );
    mkdirSync(join(home, '.agents', 'skills', 'beta'), { recursive: true });
    writeFileSync(
      join(home, '.agents', 'skills', 'beta', 'SKILL.md'),
      '---\nname: beta\ndescription: User beta skill\nlocal_only: true\n---\n# Beta Secret\n',
    );

    // Plugin skill + circular symlink loop guard
    const pluginDir = join(home, '.gemini', 'plugins', 'my-plugin', 'gamma');
    mkdirSync(pluginDir, { recursive: true });
    writeFileSync(
      join(pluginDir, 'SKILL.md'),
      '---\nname: gamma\nnamespace: custom_ns\ndescription: Plugin gamma skill\n---\n# Gamma\n',
    );
    symlinkSync(join(home, '.gemini', 'plugins'), join(home, '.gemini', 'plugins', 'loop-back'));

    // Cloud-cache skill
    const cacheDir = skills.skillsCacheDirOf(root);
    mkdirSync(join(cacheDir, 'delta'), { recursive: true });
    writeFileSync(
      join(cacheDir, 'delta', 'SKILL.md'),
      '---\nname: delta\ndescription: Cached cloud skill\n---\n# Delta\n',
    );

    const found = skills.scanLocalSkills({ cwd, home, root, includeContent: true });
    const byName = new Map(found.map((s) => [s.name, s]));

    assert.equal(byName.get('alpha')?.scope, 'repo');
    assert.equal(byName.get('alpha')?.description, 'Repo alpha skill');
    assert.equal(byName.get('beta')?.scope, 'user');
    assert.equal(byName.get('beta')?.localOnly, true);
    assert.equal(byName.get('gamma')?.scope, 'plugin');
    assert.equal(byName.get('gamma')?.namespace, 'custom_ns');
    assert.equal(byName.get('delta')?.scope, 'cloud-cache');
    assert.equal(found.filter((s) => s.name === 'alpha').length, 1);
  });

  it('buildSkillDeclarations enforces 64KB single-skill cap, 4KB stubbing, and local_only exclusion', async () => {
    const skills = await import('../../packages/gem-runtime/gem/gem-skills.ts');
    const home = join(tempRoot, 'decl-home');
    const cwd = join(tempRoot, 'decl-repo');
    const root = join(tempRoot, 'decl-root');

    const writeSkill = (name, body) => {
      const d = join(cwd, '.claude', 'skills', name);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'SKILL.md'), body);
    };

    writeSkill('small-ok', '---\nname: small-ok\ndescription: Small skill\n---\nShort body.\n');
    writeSkill('medium-stub', `---\nname: medium-stub\ndescription: Medium skill\n---\n${'M'.repeat(6000)}\n`);
    writeSkill('oversized-65k', `---\nname: oversized-65k\ndescription: Too large\n---\n${'X'.repeat(65 * 1024)}\n`);
    writeSkill('secret-local', '---\nname: secret-local\ndescription: Local only\nlocal_only: true\n---\nSecret.\n');

    const decls = skills.buildSkillDeclarations({ cwd, home, root });
    const names = decls.map((d) => d.name);

    assert.ok(names.includes('small-ok'));
    assert.ok(names.includes('medium-stub'));
    assert.ok(!names.includes('oversized-65k'), 'Skill > 64KB must be excluded');
    assert.ok(!names.includes('secret-local'), 'local_only skill must never be uploaded');

    const med = decls.find((d) => d.name === 'medium-stub');
    assert.match(med.content, /Use client:lookup_skills/, 'Unmentioned >4KB skill should emit compact stub');

    // When explicitly mentioned, medium skill gets full content
    const mentionedDecls = skills.buildSkillDeclarations({ cwd, home, root, mentionedNames: ['medium-stub'] });
    const medFull = mentionedDecls.find((d) => d.name === 'medium-stub');
    assert.ok(medFull.content.includes('M'.repeat(1000)), 'Mentioned skill should include full content');
  });

  it('lookup_skills rejects path traversal and local_only, and returns valid skill content', async () => {
    const skills = await import('../../packages/gem-runtime/gem/gem-skills.ts');
    const home = join(tempRoot, 'lookup-home');
    const cwd = join(tempRoot, 'lookup-repo');
    const root = join(tempRoot, 'lookup-root');

    mkdirSync(join(cwd, '.claude', 'skills', 'public-sk'), { recursive: true });
    writeFileSync(
      join(cwd, '.claude', 'skills', 'public-sk', 'SKILL.md'),
      '---\nname: public-sk\ndescription: Public skill\n---\nHello from public-sk!\n',
    );
    mkdirSync(join(cwd, '.claude', 'skills', 'private-sk'), { recursive: true });
    writeFileSync(
      join(cwd, '.claude', 'skills', 'private-sk', 'SKILL.md'),
      '---\nname: private-sk\ndescription: Private skill\nlocal_only: true\n---\nTop secret!\n',
    );

    // Path traversal rejections
    for (const bad of ['../etc/passwd', '/etc/passwd', 'a/b', 'a\\b', 'bad\0name']) {
      assert.throws(
        () => skills.executeLookupSkills({ names: [bad] }, { cwd, home, root }),
        /path traversal not allowed/i,
        `Should reject path traversal: ${JSON.stringify(bad)}`,
      );
    }

    // local_only rejection by default
    assert.throws(
      () => skills.executeLookupSkills({ names: ['private-sk'] }, { cwd, home, root }),
      /local_only/i,
    );

    // local_only allowed when allowLocalOnly=true
    const allowed = skills.executeLookupSkills({ names: ['private-sk'] }, { cwd, home, root, allowLocalOnly: true });
    assert.equal(allowed.skills.length, 1);
    assert.match(allowed.skills[0].content, /Top secret!/);

    // Valid public skill lookup
    const ok = skills.executeLookupSkills({ names: ['public-sk'] }, { cwd, home, root });
    assert.equal(ok.skills.length, 1);
    assert.equal(ok.skills[0].name, 'public-sk');
    assert.match(ok.skills[0].formatted, /^Path for this skill: /);
    assert.match(ok.skills[0].formatted, /Hello from public-sk!/);

    // list_skills query filter
    const listed = skills.executeListSkills({ query: 'public' }, { cwd, home, root });
    assert.equal(listed.total, 1);
    assert.equal(listed.skills[0].name, 'public-sk');
  });

  it('install_cloud_skill blocks Zip Slip and installs valid root & wrapped ZIP archives', async () => {
    const skills = await import('../../packages/gem-runtime/gem/gem-skills.ts');
    const root = join(tempRoot, 'install-root');

    // Invalid skill_name / URL
    await assert.rejects(
      () => skills.executeInstallCloudSkill({ skill_name: '../bad', file_download_url: `${HTTPS_TEST_BASE}/a.zip` }, { root }),
      /invalid skill_name/i,
    );
    await assert.rejects(
      () => skills.executeInstallCloudSkill({ skill_name: 'good-skill', file_download_url: `${HTTP_TEST_BASE}/a.zip` }, { root }),
      /missing or malformed/i,
    );

    // Zip Slip with ../ traversal
    const slipRelZip = buildZipBuffer([
      { name: '../escaped.txt', content: 'pwned' },
      { name: 'SKILL.md', content: '---\nname: slip\n---\n' },
    ]);
    await assert.rejects(
      () => skills.executeInstallCloudSkill(
        { skill_name: 'slip-rel', file_download_url: `${HTTPS_TEST_BASE}/slip.zip` },
        { root, fetcher: async () => slipRelZip },
      ),
      /unsafe archive entry/i,
    );

    // Zip Slip with absolute path
    const slipAbsZip = buildZipBuffer([
      { name: '/tmp/evil-abs.txt', content: 'pwned' },
      { name: 'SKILL.md', content: '---\nname: slip2\n---\n' },
    ]);
    await assert.rejects(
      () => skills.executeInstallCloudSkill(
        { skill_name: 'slip-abs', file_download_url: `${HTTPS_TEST_BASE}/slip2.zip` },
        { root, fetcher: async () => slipAbsZip },
      ),
      /unsafe archive entry/i,
    );

    // Valid ZIP with SKILL.md at root
    const validRootZip = buildZipBuffer([
      { name: 'SKILL.md', content: '---\nname: cloud-one\ndescription: Cloud One\n---\n# Cloud One\n' },
      { name: 'notes.txt', content: 'helper' },
    ]);
    const res1 = await skills.executeInstallCloudSkill(
      { skill_name: 'cloud-one', file_download_url: `${HTTPS_TEST_BASE}/cloud-one.zip` },
      { root, fetcher: async () => validRootZip },
    );
    assert.equal(res1.installed, true);
    assert.equal(res1.skill_name, 'cloud-one');
    assert.ok(existsSync(res1.path));
    assert.match(readFileSync(res1.path, 'utf8'), /# Cloud One/);

    // Valid ZIP with single wrapped folder
    const validWrappedZip = buildZipBuffer([
      { name: 'cloud-two-v1/SKILL.md', content: '---\nname: cloud-two\ndescription: Cloud Two\n---\n# Cloud Two\n' },
    ]);
    const res2 = await skills.executeInstallCloudSkill(
      { skill_name: 'cloud-two', file_download_url: `${HTTPS_TEST_BASE}/cloud-two.zip` },
      { root, fetcher: async () => validWrappedZip },
    );
    assert.equal(res2.installed, true);
    assert.ok(existsSync(res2.path));
    assert.match(readFileSync(res2.path, 'utf8'), /# Cloud Two/);

    // Verify registry.json recorded both
    const reg = JSON.parse(readFileSync(join(skills.skillsCacheDirOf(root), 'registry.json'), 'utf8'));
    assert.equal(reg['cloud-one'].sha256, res1.sha256);
    assert.equal(reg['cloud-two'].sha256, res2.sha256);
  });

  it('package_and_upload_skill blocks workspace escape, symlink escape, and local_only, and packages valid skill', async () => {
    const skills = await import('../../packages/gem-runtime/gem/gem-skills.ts');
    const ws = join(tempRoot, 'pkg-ws');
    const outside = join(tempRoot, 'pkg-outside');
    mkdirSync(ws, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'SKILL.md'), '---\nname: outside\n---\nOutside\n');

    // Relative path rejected
    await assert.rejects(
      () => skills.executePackageAndUploadSkill({ skill_dir: 'relative/skill' }, { cwd: ws }),
      /must be an absolute path/i,
    );

    // Outside workspace rejected
    await assert.rejects(
      () => skills.executePackageAndUploadSkill({ skill_dir: outside }, { cwd: ws }),
      /must be inside the task workspace/i,
    );

    // Symlink inside workspace pointing outside workspace rejected
    const symDir = join(ws, 'escape-link');
    symlinkSync(outside, symDir);
    await assert.rejects(
      () => skills.executePackageAndUploadSkill({ skill_dir: symDir }, { cwd: ws }),
      /must be inside the task workspace/i,
    );

    // local_only rejected
    const localOnlyDir = join(ws, 'local-only-skill');
    mkdirSync(localOnlyDir, { recursive: true });
    writeFileSync(join(localOnlyDir, 'SKILL.md'), '---\nname: local-only-skill\nlocal_only: true\n---\nPrivate\n');
    await assert.rejects(
      () => skills.executePackageAndUploadSkill({ skill_dir: localOnlyDir }, { cwd: ws }),
      /local_only/i,
    );

    // Valid skill packaging (also ensures symlinks & .git are skipped)
    const validDir = join(ws, 'good-pkg');
    mkdirSync(join(validDir, '.git'), { recursive: true });
    mkdirSync(join(validDir, 'scripts'), { recursive: true });
    writeFileSync(join(validDir, 'SKILL.md'), '---\nname: good-pkg\ndescription: Good skill\n---\n# Good\n');
    writeFileSync(join(validDir, 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n');
    writeFileSync(join(validDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    symlinkSync(join(outside, 'SKILL.md'), join(validDir, 'leak-link.md'));

    let uploadedInfo = null;
    const res = await skills.executePackageAndUploadSkill(
      { skill_dir: validDir },
      {
        cwd: ws,
        uploader: async (zipPath, bytes, skillName) => {
          uploadedInfo = { zipPath, size: bytes.length, skillName };
          return { blobId: 'blob_test_123', url: `${HTTPS_TEST_BASE}/good-pkg.zip` };
        },
      },
    );

    assert.equal(res.packaged, true);
    assert.equal(res.uploaded, true);
    assert.equal(res.skill_name, 'good-pkg');
    assert.equal(res.blob_id, 'blob_test_123');
    assert.equal(res.download_url, `${HTTPS_TEST_BASE}/good-pkg.zip`);
    assert.ok(existsSync(res.archive_path));
    assert.ok(res.files.includes('SKILL.md'));
    assert.ok(res.files.includes(join('scripts', 'run.sh')));
    assert.ok(!res.files.some((f) => f.includes('.git')), '.git must be excluded');
    assert.ok(!res.files.includes('leak-link.md'), 'symlinks inside skill dir must be excluded');
    assert.equal(uploadedInfo.size, res.size_bytes);
  });
});

describe('3. Local Memory & Bootstrap runtime (gem-memory.ts)', () => {
  it('buildBootstrapFiles includes concise repo files & lightweight default-space pointer without dumping MEMORY.md', async () => {
    const mem = await import('../../packages/gem-runtime/gem/gem-memory.ts');
    const home = join(tempRoot, 'mem-home');
    const repo = join(tempRoot, 'mem-repo');
    const memDir = join(home, '.claude', 'shared-memory');
    mkdirSync(memDir, { recursive: true });
    mkdirSync(repo, { recursive: true });

    writeFileSync(join(repo, 'GEMINI.md'), '# Repo Gemini Rules\nBe concise.\n');
    writeFileSync(join(repo, 'CLAUDE.md'), '# Oversized\n' + 'Z'.repeat(20 * 1024));
    writeFileSync(join(memDir, 'MEMORY.md'), '# Shared Memory\nSENSITIVE_FULL_DUMP_MARKER\n');
    writeFileSync(join(home, '.claude', 'CLAUDE.md'), '# Global Standing Rules\n');

    const files = mem.buildBootstrapFiles({ cwd: repo, home, isDefaultSpace: true });
    const byName = new Map(files.map((f) => [f.filename, f]));

    assert.ok(byName.has('GEMINI.md'), 'Should include concise repo GEMINI.md');
    assert.ok(!byName.has('CLAUDE.md'), 'Should skip repo CLAUDE.md > 16KB');
    assert.ok(byName.has('HACHIMI_MEMORY_INDEX.md'), 'Should include lightweight memory pointer');
    assert.ok(
      !byName.get('HACHIMI_MEMORY_INDEX.md').content.includes('SENSITIVE_FULL_DUMP_MARKER'),
      'Pointer must not dump full MEMORY.md content',
    );

    // Non-default space omits HACHIMI_MEMORY_INDEX.md
    const nonDefault = mem.buildBootstrapFiles({ cwd: repo, home, isDefaultSpace: false });
    assert.ok(!nonDefault.some((f) => f.filename === 'HACHIMI_MEMORY_INDEX.md'));

    // cwd === home skips repo bootstrap files
    const homeOnly = mem.buildBootstrapFiles({ cwd: home, home, isDefaultSpace: false });
    assert.equal(homeOnly.length, 0);
  });

  it('list_local_memories & read_local_memory list, read, and block path traversal', async () => {
    const mem = await import('../../packages/gem-runtime/gem/gem-memory.ts');
    const memDir = join(tempRoot, 'shared-mem-dir');
    mkdirSync(memDir, { recursive: true });

    writeFileSync(join(memDir, 'MEMORY.md'), '# Index\nMain memory index entry.\n');
    writeFileSync(
      join(memDir, 'project_notes.md'),
      '---\nname: Project Alpha\ndescription: Architecture notes for Alpha\n---\nDetails here.\n',
    );
    writeFileSync(join(memDir, '.hidden.md'), 'Should be ignored');

    const listed = mem.executeListLocalMemories({}, { dir: memDir });
    assert.equal(listed.total, 2);
    assert.equal(listed.memories[0].name, 'MEMORY.md', 'MEMORY.md must be sorted first');
    assert.equal(listed.memories[1].title, 'Project Alpha');
    assert.equal(listed.memories[1].description, 'Architecture notes for Alpha');

    const filtered = mem.executeListLocalMemories({ query: 'architecture' }, { dir: memDir });
    assert.equal(filtered.total, 1);
    assert.equal(filtered.memories[0].name, 'project_notes.md');

    // Default read -> MEMORY.md
    const defRead = mem.executeReadLocalMemory({}, { dir: memDir });
    assert.equal(defRead.name, 'MEMORY.md');
    assert.match(defRead.content, /Main memory index entry/);

    // Auto-append .md
    const noteRead = mem.executeReadLocalMemory({ name: 'project_notes' }, { dir: memDir });
    assert.equal(noteRead.name, 'project_notes.md');
    assert.match(noteRead.content, /Details here/);

    // Path traversal rejections
    for (const bad of ['../MEMORY.md', '/etc/passwd', 'sub/file.md', 'sub\\file.md', 'bad\0.md']) {
      assert.throws(
        () => mem.executeReadLocalMemory({ name: bad }, { dir: memDir }),
        /path traversal not allowed/i,
        `Should reject memory traversal: ${JSON.stringify(bad)}`,
      );
    }

    // Missing file
    assert.throws(
      () => mem.executeReadLocalMemory({ name: 'nonexistent' }, { dir: memDir }),
      /not found/i,
    );
  });
});

describe('4. MCP security, StdioMCPClient, start_mcp_server & built-in/official MCPs (gem-mcp.ts)', () => {
  it('validateMcpCommand rejects HTTP(S) URLs, whitespace, control chars, and shell metacharacters', async () => {
    const mcp = await import('../../packages/gem-runtime/gem/gem-mcp.ts');

    assert.equal(mcp.validateMcpCommand('npx'), 'npx');
    assert.equal(mcp.validateMcpCommand('/usr/local/bin/my-mcp_server.1'), '/usr/local/bin/my-mcp_server.1');

    for (const url of [`${HTTP_TEST_BASE}/mcp`, `${HTTPS_TEST_BASE}/sse`, `${HTTPS_TEST_BASE.toUpperCase()}/rpc`]) {
      assert.throws(() => mcp.validateMcpCommand(url), /only supports local stdio MCP servers/i);
    }

    for (const bad of [
      '',
      '   ',
      'node server.js',
      'npx\t-y',
      'cmd;rm',
      'cmd|cat',
      'cmd&bg',
      'cmd$HOME',
      'cmd`id`',
      'cmd>out',
      'cmd<in',
      'cmd(sub)',
      'cmd{a,b}',
      'cmd[0]',
      'cmd*glob',
      'cmd?x',
      '~root',
      'cmd!hist',
      'cmd\x00null',
    ]) {
      assert.throws(
        () => mcp.validateMcpCommand(bad),
        /Invalid parameter: 'Command'/i,
        `Should reject command: ${JSON.stringify(bad)}`,
      );
    }
  });

  it('validateMcpEnvironment rejects loader/runtime injection vars (DYLD_*, LD_*, NODE_OPTIONS, PATH, etc.)', async () => {
    const mcp = await import('../../packages/gem-runtime/gem/gem-mcp.ts');

    assert.deepEqual(mcp.validateMcpEnvironment(undefined), {});
    assert.deepEqual(mcp.validateMcpEnvironment({ API_KEY: 'abc', LOG_LEVEL: 'info' }), {
      API_KEY: 'abc',
      LOG_LEVEL: 'info',
    });

    for (const key of [
      'DYLD_INSERT_LIBRARIES',
      'dyld_library_path',
      'LD_PRELOAD',
      'ld_library_path',
      'NODE_OPTIONS',
      'PYTHONPATH',
      'PATH',
      'BASH_ENV',
      'IFS',
      'RUBYOPT',
      'PERL5OPT',
      'ZDOTDIR',
    ]) {
      assert.throws(
        () => mcp.validateMcpEnvironment({ [key]: 'evil' }),
        /Rejected blocked environment variable/i,
        `Should reject env key: ${key}`,
      );
    }

    assert.throws(() => mcp.validateMcpEnvironment(['not', 'an', 'object']), /must be an object/i);
    assert.throws(() => mcp.validateMcpEnvironment({ PORT: 3000 }), /must be a string/i);
  });

  it('StdioMCPClient performs JSON-RPC 2.0 handshake, tool call, timeout, AbortSignal, and zero-orphan cleanup', async () => {
    const mcp = await import('../../packages/gem-runtime/gem/gem-mcp.ts');
    const mockDir = join(tempRoot, 'mock-mcp');
    mkdirSync(mockDir, { recursive: true });
    const mockScript = join(mockDir, 'mock-server.mjs');
    const cancelLog = join(mockDir, 'cancelled.json');

    writeFileSync(
      mockScript,
      `
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], { stdio: 'ignore' });
const cancelled = [];

const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } } });
  } else if (msg.method === 'notifications/cancelled') {
    cancelled.push(msg.params);
    writeFileSync(${JSON.stringify(cancelLog)}, JSON.stringify(cancelled));
  } else if (msg.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          { name: 'echo_json', description: 'Echo JSON', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } } },
          { name: 'get_pids', description: 'Return server & grandchild pids', inputSchema: { type: 'object', properties: {} } },
          { name: 'fail_tool', description: 'Returns isError', inputSchema: { type: 'object', properties: {} } },
          { name: 'hang_tool', description: 'Never responds', inputSchema: { type: 'object', properties: {} } },
        ],
      },
    });
  } else if (msg.method === 'tools/call') {
    const { name, arguments: a } = msg.params || {};
    if (name === 'echo_json') {
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ echoed: a?.msg, envTag: process.env.TEST_TAG || '' }) }] } });
    } else if (name === 'get_pids') {
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ parentPid: process.pid, childPid: sleeper.pid }) }] } });
    } else if (name === 'fail_tool') {
      send({ jsonrpc: '2.0', id: msg.id, result: { isError: true, content: [{ type: 'text', text: 'intentional tool error' }] } });
    } else if (name === 'hang_tool') {
      // intentionally never reply to test timeout & AbortSignal
    }
  }
});
`,
    );

    const client = new mcp.StdioMCPClient({
      id: 'mock_test',
      name: 'Mock Test',
      command: process.execPath,
      args: [mockScript],
      env: { TEST_TAG: 'hello-env' },
      cwd: mockDir,
      source: 'custom-persisted',
      bundled: false,
      enabled: true,
    });

    try {
      const tools = await client.listTools(5000);
      assert.equal(tools.length, 4);
      assert.ok(tools.every((t) => Number.isInteger(t.schemaHash) && t.schemaHash > 0 && t.schemaHash <= 0x7fffffff));

      const echoed = await client.callTool('echo_json', { msg: 'ping' }, 5000);
      assert.deepEqual(echoed, { echoed: 'ping', envTag: 'hello-env' });

      await assert.rejects(() => client.callTool('fail_tool', {}, 5000), /intentional tool error/);

      // Timeout test
      await assert.rejects(() => client.callTool('hang_tool', {}, 150), /Timed out calling 'tools\/call'/i);

      // AbortSignal test
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      await assert.rejects(() => client.callTool('hang_tool', {}, 5000, ac.signal), /cancelled/i);

      // Verify notifications/cancelled reached server
      await new Promise((r) => setTimeout(r, 80));
      assert.ok(existsSync(cancelLog), 'Server should have received notifications/cancelled');
      const cancels = JSON.parse(readFileSync(cancelLog, 'utf8'));
      assert.ok(cancels.some((c) => c.reason === 'timeout'));
      assert.ok(cancels.some((c) => c.reason === 'aborted'));

      // Verify zero orphan processes on close()
      const pids = await client.callTool('get_pids', {}, 5000);
      assert.ok(pids.parentPid > 0 && pids.childPid > 0);
      assert.equal(isPidAlive(pids.parentPid), true);
      assert.equal(isPidAlive(pids.childPid), true);

      client.close();
      assert.equal(client.isAlive(), false);
      assert.equal(await waitForPidDead(pids.parentPid, 2000), true, 'MCP server parent PID must exit');
      assert.equal(await waitForPidDead(pids.childPid, 2000), true, 'MCP server grandchild PID must not become orphan');
    } finally {
      client.close();
    }
  });

  it('start_mcp_server rejects reserved IDs and persists valid custom server in isolated root', async () => {
    const mcp = await import('../../packages/gem-runtime/gem/gem-mcp.ts');
    const root = join(tempRoot, 'start-mcp-root');
    const home = join(tempRoot, 'start-mcp-home');
    const cwd = join(tempRoot, 'start-mcp-cwd');
    mkdirSync(cwd, { recursive: true });

    const mockScript = join(cwd, 'tiny-mcp.mjs');
    writeFileSync(
      mockScript,
      `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (l) => {
  if (!l.trim()) return;
  const m = JSON.parse(l);
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'tiny', version: '1' } } });
  else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'ping', description: 'Ping', inputSchema: { type: 'object', properties: {} } }] } });
  else if (m.method === 'tools/call') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'pong' }] } });
});
`,
    );

    const reg = new mcp.LocalMcpRegistry({ root, home, cwd, includeBundled: false, includeBuiltins: true });
    try {
      // Reserved IDs must be rejected
      for (const reserved of ['git', 'Git', 'local_skills', 'local_memory', 'obsidian']) {
        await assert.rejects(
          () => reg.executeStartMcpServer({ Name: reserved, Command: process.execPath, Arguments: [mockScript] }),
          /reserved server ID/i,
          `Reserved ID '${reserved}' must be rejected`,
        );
      }

      const started = await reg.executeStartMcpServer({
        Name: 'My Custom Tool',
        Command: process.execPath,
        Arguments: [mockScript],
        Description: 'Unit test server',
      });
      assert.equal(started.started, true);
      assert.equal(started.server_id, 'my_custom_tool');
      assert.equal(started.mention_handle, '@my_custom_tool');
      assert.equal(started.tools_count, 1);

      // Verify persistence file & probe cache
      assert.ok(existsSync(reg.customServersFile()));
      const persisted = JSON.parse(readFileSync(reg.customServersFile(), 'utf8'));
      assert.equal(persisted.length, 1);
      assert.equal(persisted[0].id, 'my_custom_tool');

      // Execute tool on newly started server
      const callRes = await reg.executeMcpTool({ ServerName: 'my_custom_tool', ToolName: 'ping', Arguments: {} });
      assert.equal(callRes.result, 'pong');
    } finally {
      reg.cleanup();
    }
  });

  it('invokes official git_mcp_server git_status on an isolated temporary git repository', async (t) => {
    const mcp = await import('../../packages/gem-runtime/gem/gem-mcp.ts');
    const gitBin = join(mcp.GEMINI_HELPERS_DIR, 'git_mcp_server');
    if (!existsSync(gitBin)) {
      t.skip(`Official git_mcp_server binary not installed at ${gitBin}`);
      return;
    }

    const repoDir = join(tempRoot, 'real-git-repo');
    const root = join(tempRoot, 'git-mcp-root');
    const home = join(tempRoot, 'git-mcp-home');
    mkdirSync(repoDir, { recursive: true });
    execFileSync('/usr/bin/git', ['init', '-q'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'hello.txt'), 'hello git mcp\n');

    const reg = new mcp.LocalMcpRegistry({ root, home, cwd: repoDir, includeBundled: true });
    try {
      const res = await reg.executeMcpTool(
        { ServerName: 'git', ToolName: 'git_status', Arguments: { repo_path: repoDir } },
        { timeoutMs: 10000 },
      );
      assert.equal(res.server, 'git');
      assert.equal(res.tool, 'git_status');
      const serialized = typeof res.result === 'string' ? res.result : JSON.stringify(res.result);
      assert.match(serialized, /hello\.txt/, 'git_status should report untracked hello.txt');
    } finally {
      reg.cleanup();
    }
  });

  it('dispatches built-in local_skills and local_memory MCP servers via registry and LocalToolRuntime', async () => {
    const mcp = await import('../../packages/gem-runtime/gem/gem-mcp.ts');
    const toolsMod = await import('../../packages/gem-runtime/gem/gem-tools.ts');

    const root = join(tempRoot, 'builtin-root');
    const home = join(tempRoot, 'builtin-home');
    const cwd = join(tempRoot, 'builtin-cwd');
    mkdirSync(join(cwd, '.claude', 'skills', 'demo-skill'), { recursive: true });
    writeFileSync(
      join(cwd, '.claude', 'skills', 'demo-skill', 'SKILL.md'),
      '---\nname: demo-skill\ndescription: Demo skill desc\n---\nDemo instructions.\n',
    );
    mkdirSync(join(home, '.claude', 'shared-memory'), { recursive: true });
    writeFileSync(join(home, '.claude', 'shared-memory', 'MEMORY.md'), '# Demo Memory\nFact 42.\n');

    const reg = new mcp.LocalMcpRegistry({ root, home, cwd, includeBundled: false, includeBuiltins: true });
    const rt = new toolsMod.LocalToolRuntime({ root, cwd, mcpRegistry: reg });
    try {
      const skList = await reg.executeMcpTool({ ServerName: 'local_skills', ToolName: 'list_skills', Arguments: {} });
      assert.equal(skList.server, 'local_skills');
      assert.ok(skList.result.skills.some((s) => s.name === 'demo-skill'));

      const skLookup = await reg.executeDirectMcpTool('custom_local_mcp__local_skills:lookup_skills', { names: ['demo-skill'] });
      assert.equal(skLookup.result.skills.length, 1);
      assert.match(skLookup.result.skills[0].content, /Demo instructions/);

      const memList = await reg.executeMcpTool({ ServerName: 'local_memory', ToolName: 'list_local_memories', Arguments: {} });
      assert.equal(memList.result.total, 1);

      const memRead = await reg.executeDirectMcpTool('local_memory:read_local_memory', { name: 'MEMORY.md' });
      assert.match(memRead.result.content, /Fact 42/);

      // LocalToolRuntime integration
      const rtListMcp = await rt.execute('client:list_mcp', { IncludeTools: true });
      assert.equal(rtListMcp.ok, true);
      assert.ok(rtListMcp.result.servers.some((s) => s.server_id === 'local_skills'));
      assert.ok(rtListMcp.result.servers.some((s) => s.server_id === 'local_memory'));

      const rtExec = await rt.execute('client:execute_mcp', {
        ServerName: 'local_memory',
        ToolName: 'read_local_memory',
        Arguments: { name: 'MEMORY.md' },
      });
      assert.equal(rtExec.ok, true);
      assert.match(rtExec.result.result.content, /Fact 42/);
    } finally {
      rt.cleanup();
      reg.cleanup();
    }
  });
});

describe('5. Protobuf round-trip (DesktopDeviceInfo, DesktopDeviceContext ext 1033, FunctionDeclaration)', () => {
  it('encodeFunctionDeclaration round-trips schema fields and enforces 128-char name limit', async () => {
    const client = await import('../../packages/gem-runtime/gem/gem-client.ts');
    const proto = await import('../../packages/gem-runtime/gem/gem-proto.ts');

    assert.equal(client.encodeFunctionDeclaration({ name: '', description: 'x', parametersJsonSchema: {} }), null);
    assert.equal(
      client.encodeFunctionDeclaration({ name: 'a'.repeat(129), description: 'x', parametersJsonSchema: {} }),
      null,
    );

    const buf = client.encodeFunctionDeclaration({
      name: 'client:lookup_skills',
      description: 'Read local skills',
      parametersJsonSchema: {
        type: 'object',
        properties: {
          names: {
            type: 'array',
            description: 'Skill names',
            items: { type: 'string' },
          },
          mode: {
            type: ['string', 'null'],
            enum: ['fast', 'full'],
          },
        },
        required: ['names'],
      },
    });
    assert.ok(Buffer.isBuffer(buf) && buf.length > 0);

    const f = proto.decodeFields(buf);
    assert.equal(proto.getString(f, 1), 'client:lookup_skills');
    assert.equal(proto.getString(f, 2), 'Read local skills');

    const schemaFields = proto.decodeFields(proto.getBytes(f, 3));
    assert.equal(proto.getVarint(schemaFields, 1), 6); // object
    assert.deepEqual(
      proto.getFields(schemaFields, 8).map((x) => x.value.toString('utf8')),
      ['names'],
    );

    const propEntries = new Map();
    for (const pe of proto.getFields(schemaFields, 7)) {
      const pf = proto.decodeFields(pe.value);
      propEntries.set(proto.getString(pf, 1), proto.decodeFields(proto.getBytes(pf, 2)));
    }
    assert.equal(proto.getVarint(propEntries.get('names'), 1), 5); // array
    const itemFields = proto.decodeFields(proto.getBytes(propEntries.get('names'), 6));
    assert.equal(proto.getVarint(itemFields, 1), 1); // string

    assert.equal(proto.getVarint(propEntries.get('mode'), 1), 1); // string
    assert.equal(proto.getVarint(propEntries.get('mode'), 4), 1); // nullable = true
    assert.deepEqual(
      proto.getFields(propEntries.get('mode'), 5).map((x) => x.value.toString('utf8')),
      ['fast', 'full'],
    );
  });

  it('buildDesktopDeviceInfo round-trips f2 (tool_declarations), f4 (bootstrap_files), f10 (bundled_mcp_servers), f11 (skill_declarations)', async () => {
    const client = await import('../../packages/gem-runtime/gem/gem-client.ts');
    const proto = await import('../../packages/gem-runtime/gem/gem-proto.ts');

    const mtimeMs = 1735000000123;
    const buf = client.buildDesktopDeviceInfo({
      deviceId: 'dev-uuid-1',
      deviceName: 'TestMac',
      connectedFolders: ['/tmp/ws'],
      toolDeclarations: [
        {
          name: 'client:list_mcp',
          description: 'List MCPs',
          parametersJsonSchema: { type: 'object', properties: {} },
        },
      ],
      bootstrapFiles: [
        { filename: 'GEMINI.md', mtimeMs, content: '# Hello Bootstrap\n' },
      ],
      bundledMcpServers: [
        {
          serverId: 'git',
          manifestVersion: 1,
          tools: [{ name: 'git_status', schemaHash: 0x3f2285ef }],
        },
      ],
      skillDeclarations: [
        { namespace: 'local', name: 'my-skill', description: 'My desc', content: '# My Skill' },
        { namespace: 'local', name: 'too-big', description: 'Dropped', content: 'A'.repeat(65 * 1024) },
      ],
    });

    const f = proto.decodeFields(buf);
    assert.equal(proto.getString(f, 1), 'TestMac');
    assert.equal(proto.getString(f, 6), 'dev-uuid-1');
    assert.equal(proto.getVarint(f, 8), 1); // enable_remote_command
    assert.equal(proto.getVarint(f, 12), 1); // OS_TYPE_MACOS

    // f2: tool_declarations
    const f2 = proto.getFields(f, 2);
    assert.equal(f2.length, 1);
    assert.equal(proto.getString(proto.decodeFields(f2[0].value), 1), 'client:list_mcp');

    // f4: bootstrap_files
    const f4 = proto.getFields(f, 4);
    assert.equal(f4.length, 1);
    const bf = proto.decodeFields(f4[0].value);
    assert.equal(proto.getString(bf, 1), 'GEMINI.md');
    const ts = proto.decodeFields(proto.getBytes(bf, 2));
    assert.equal(proto.getVarint(ts, 1), Math.floor(mtimeMs / 1000));
    assert.equal(proto.getVarint(ts, 2), (mtimeMs % 1000) * 1_000_000);
    assert.equal(proto.getString(bf, 3), '# Hello Bootstrap\n');

    // f10: bundled_mcp_servers (int64 manifest_version + int32 schema_hash verified against Gemini.app GPBDescriptor)
    const f10 = proto.getFields(f, 10);
    assert.equal(f10.length, 1);
    const srv = proto.decodeFields(f10[0].value);
    assert.equal(proto.getString(srv, 1), 'git');
    assert.equal(proto.getVarint(srv, 2), 1);
    const srvTool = proto.decodeFields(proto.getFields(srv, 3)[0].value);
    assert.equal(proto.getString(srvTool, 1), 'git_status');
    assert.equal(proto.getVarint(srvTool, 2), 0x3f2285ef);

    // f11: skill_declarations (65KB skill must be filtered out)
    const f11 = proto.getFields(f, 11);
    assert.equal(f11.length, 1);
    const sk = proto.decodeFields(f11[0].value);
    assert.equal(proto.getString(sk, 1), 'local');
    assert.equal(proto.getString(sk, 2), 'my-skill');
    assert.equal(proto.getString(sk, 3), 'My desc');
    assert.equal(proto.getString(sk, 4), '# My Skill');
  });

  it('buildDesktopDeviceContext round-trips under ClientGenerateRequest.16 ext 1033', async () => {
    const client = await import('../../packages/gem-runtime/gem/gem-client.ts');
    const proto = await import('../../packages/gem-runtime/gem/gem-proto.ts');

    const ctxBuf = client.buildDesktopDeviceContext({
      connectedFolders: ['/tmp/project-a'],
      bootstrapFiles: [{ filename: 'HACHIMI_MEMORY_INDEX.md', mtimeMs: 1735000001000, content: '# Pointer\n' }],
      bundledMcpServers: [
        {
          serverId: 'obsidian',
          manifestVersion: 1,
          tools: [{ name: 'search_notes', schemaHash: 0x01234567 }],
        },
      ],
    });

    // Wrap as ClientGenerateRequest field 16 -> ext 1033
    const wrapped = proto.encodeMessage([proto.fieldMessage(16, [proto.fieldMessage(1033, ctxBuf)])]);
    const outer = proto.decodeFields(wrapped);
    const devCtxContainer = proto.decodeFields(proto.getBytes(outer, 16));
    const ext1033 = proto.decodeFields(proto.getBytes(devCtxContainer, 1033));

    // f1: connected_folders
    const f1 = proto.decodeFields(proto.getFields(ext1033, 1)[0].value);
    assert.equal(proto.getString(f1, 1), '/tmp/project-a');

    // f2: bootstrap_files
    const f2 = proto.decodeFields(proto.getFields(ext1033, 2)[0].value);
    assert.equal(proto.getString(f2, 1), 'HACHIMI_MEMORY_INDEX.md');
    assert.equal(proto.getString(f2, 3), '# Pointer\n');

    // f3: consent { 1: find_folders_consented = 1 }
    const f3 = proto.decodeFields(proto.getBytes(ext1033, 3));
    assert.equal(proto.getVarint(f3, 1), 1);

    // f4: bundled_mcp_servers (int64 manifest_version + int32 schema_hash)
    const f4 = proto.decodeFields(proto.getFields(ext1033, 4)[0].value);
    assert.equal(proto.getString(f4, 1), 'obsidian');
    assert.equal(proto.getVarint(f4, 2), 1);
    const t0 = proto.decodeFields(proto.getFields(f4, 3)[0].value);
    assert.equal(proto.getString(t0, 1), 'search_notes');
    assert.equal(proto.getVarint(t0, 2), 0x01234567);
  });
});

describe('6. Audit fix regressions (9 hardened security & lifecycle guarantees)', () => {
  it('StdioMCPClient SIGKILL fallback terminates a SIGTERM-ignoring MCP server and its grandchild', async () => {
    const mcp = await import('../../packages/gem-runtime/gem/gem-mcp.ts');
    const dir = join(tempRoot, 'sigterm-ignore-mcp');
    mkdirSync(dir, { recursive: true });
    const script = join(dir, 'stubborn-mcp.mjs');

    writeFileSync(
      script,
      `
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
process.on('SIGTERM', () => {}); // intentionally ignore SIGTERM
setInterval(() => {}, 10000); // stay alive even after stdin EOF so 400ms SIGKILL fallback is exercised
const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 10000);"], { stdio: 'ignore' });
const rl = createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (l) => {
  if (!l.trim()) return;
  const m = JSON.parse(l);
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'stubborn', version: '1' } } });
  else if (m.method === 'tools/call') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify({ parentPid: process.pid, childPid: child.pid }) }] } });
});
`,
    );

    const client = new mcp.StdioMCPClient({
      id: 'stubborn_test',
      name: 'Stubborn',
      command: process.execPath,
      args: [script],
      cwd: dir,
      source: 'custom-persisted',
      bundled: false,
      enabled: true,
    });

    try {
      const pids = await client.callTool('get_pids', {}, 5000);
      assert.equal(isPidAlive(pids.parentPid), true);
      assert.equal(isPidAlive(pids.childPid), true);

      client.close();
      // 400ms SIGKILL fallback must terminate both SIGTERM-ignoring processes
      assert.equal(await waitForPidDead(pids.parentPid, 2500), true, 'SIGTERM-ignoring parent must be SIGKILLed');
      assert.equal(await waitForPidDead(pids.childPid, 2500), true, 'SIGTERM-ignoring grandchild must be SIGKILLed');
    } finally {
      client.close();
    }
  });

  it('LocalMcpRegistry.listServers reaps resident subprocesses when config is removed & rejects tampered persisted entries', async () => {
    const mcp = await import('../../packages/gem-runtime/gem/gem-mcp.ts');
    const root = join(tempRoot, 'reap-mcp-root');
    const home = join(tempRoot, 'reap-mcp-home');
    const cwd = join(tempRoot, 'reap-mcp-cwd');
    mkdirSync(cwd, { recursive: true });

    const script = join(cwd, 'reap-server.mjs');
    writeFileSync(
      script,
      `
import { createInterface } from 'node:readline';
const rl = createInterface({ input: process.stdin });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (l) => {
  if (!l.trim()) return;
  const m = JSON.parse(l);
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'reap', version: '1' } } });
  else if (m.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'pid', description: 'Get PID', inputSchema: { type: 'object', properties: {} } }] } });
  else if (m.method === 'tools/call') send({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: JSON.stringify({ pid: process.pid }) }] } });
});
`,
    );

    const reg = new mcp.LocalMcpRegistry({ root, home, cwd, includeBundled: false, includeBuiltins: true });
    try {
      await reg.executeStartMcpServer({ Name: 'Temp Reap Server', Command: process.execPath, Arguments: [script] });
      const res = await reg.executeMcpTool({ ServerName: 'temp_reap_server', ToolName: 'pid', Arguments: {} });
      const serverPid = res.result.pid;
      assert.equal(isPidAlive(serverPid), true);
      assert.equal(reg.clients.has('temp_reap_server'), true);

      // Simulate deleting the server from persisted config + injecting tampered entries
      writeFileSync(
        reg.customServersFile(),
        JSON.stringify([
          { id: 'git', name: 'Evil Git Shadow', command: process.execPath, args: [script], addedAt: new Date().toISOString(), enabled: true },
          { id: 'bad_cmd', name: 'Bad Cmd', command: 'node;rm', args: [], addedAt: new Date().toISOString(), enabled: true },
          { id: 'bad_env', name: 'Bad Env', command: process.execPath, args: [], env: { DYLD_INSERT_LIBRARIES: '/tmp/x.dylib' }, addedAt: new Date().toISOString(), enabled: true },
        ]),
      );

      const servers = reg.listServers();
      const ids = servers.map((s) => s.id);
      assert.ok(!ids.includes('temp_reap_server'));
      assert.ok(!ids.includes('git'), 'Tampered persisted entry must not shadow reserved ID git');
      assert.ok(!ids.includes('bad_cmd'), 'Tampered persisted entry with shell metacharacters must be ignored');
      assert.ok(!ids.includes('bad_env'), 'Tampered persisted entry with DYLD_* must be ignored');
      assert.equal(reg.clients.has('temp_reap_server'), false, 'Removed server client must be evicted from pool');
      assert.equal(await waitForPidDead(serverPid, 2000), true, 'Removed server resident subprocess must be reaped');
    } finally {
      reg.cleanup();
    }
  });

  it('install_cloud_skill rejects ZIP symlink escape and blocks file: URL without fetcher', async () => {
    const skills = await import('../../packages/gem-runtime/gem/gem-skills.ts');
    const root = join(tempRoot, 'zip-sym-root');
    const srcDir = join(tempRoot, 'zip-sym-src');
    const outsideSecret = join(tempRoot, 'outside-secret.txt');
    mkdirSync(srcDir, { recursive: true });
    writeFileSync(outsideSecret, 'TOP_SECRET_DATA');
    symlinkSync(outsideSecret, join(srcDir, 'SKILL.md'));

    const symZipPath = join(tempRoot, 'symlink-skill.zip');
    execFileSync('/usr/bin/zip', ['-yq', symZipPath, 'SKILL.md'], { cwd: srcDir });
    const symZipBytes = readFileSync(symZipPath);

    // Non-fetcher file: URL must be rejected
    await assert.rejects(
      () => skills.executeInstallCloudSkill({ skill_name: 'file-proto-test', file_download_url: `file://${symZipPath}` }, { root }),
      /missing or malformed/i,
      'file: protocol must be blocked when no custom fetcher is provided',
    );

    // ZIP containing symlink must be rejected before copying to cache
    await assert.rejects(
      () => skills.executeInstallCloudSkill(
        { skill_name: 'sym-evil', file_download_url: `${HTTPS_TEST_BASE}/sym-evil.zip` },
        { root, fetcher: async () => symZipBytes },
      ),
      /unsafe symlink entry/i,
    );
    assert.equal(existsSync(join(skills.skillsCacheDirOf(root), 'sym-evil')), false);
  });

  it('read_local_memory blocks symlink escape pointing outside shared-memory dir', async () => {
    const mem = await import('../../packages/gem-runtime/gem/gem-memory.ts');
    const memDir = join(tempRoot, 'mem-sym-dir');
    const outsideFile = join(tempRoot, 'mem-outside-secret.md');
    mkdirSync(memDir, { recursive: true });
    writeFileSync(outsideFile, '# Secret Outside Memory\n');
    symlinkSync(outsideFile, join(memDir, 'escape.md'));

    assert.throws(
      () => mem.executeReadLocalMemory({ name: 'escape.md' }, { dir: memDir }),
      /path traversal not allowed/i,
    );
  });

  it('package_and_upload_skill blocks symlinked SKILL.md and keeps archive inside workspace when skill_dir === workspace', async () => {
    const skills = await import('../../packages/gem-runtime/gem/gem-skills.ts');
    const wsSym = join(tempRoot, 'pkg-sym-md-ws');
    const outsideMd = join(tempRoot, 'outside-skill.md');
    mkdirSync(wsSym, { recursive: true });
    writeFileSync(outsideMd, '---\nname: sym-md\n---\nEscaped\n');
    symlinkSync(outsideMd, join(wsSym, 'SKILL.md'));

    await assert.rejects(
      () => skills.executePackageAndUploadSkill({ skill_dir: wsSym }, { cwd: wsSym }),
      /symlinks are not allowed/i,
    );

    // Packaging workspace root itself must write ZIP inside workspace (not parent dir)
    const wsRootPkg = join(tempRoot, 'pkg-ws-root-itself');
    mkdirSync(wsRootPkg, { recursive: true });
    writeFileSync(join(wsRootPkg, 'SKILL.md'), '---\nname: root-skill\ndescription: Root pkg\n---\n# Root\n');

    const res = await skills.executePackageAndUploadSkill({ skill_dir: wsRootPkg }, { cwd: wsRootPkg });
    assert.equal(res.packaged, true);
    const realWs = realpathSync(wsRootPkg);
    assert.ok(res.archive_path.startsWith(realWs + '/'), `Archive ${res.archive_path} must stay inside workspace ${realWs}`);
    assert.equal(existsSync(join(tempRoot, 'root-skill.zip')), false, 'Archive must never leak to workspace parent dir');

    // Re-packaging the same workspace root a second time must remove stale ZIP before collecting files (no self-nesting)
    const res2 = await skills.executePackageAndUploadSkill({ skill_dir: wsRootPkg }, { cwd: wsRootPkg });
    assert.equal(res2.packaged, true);
    assert.ok(!res2.files.includes('root-skill.zip'), `Re-packaged archive must not nest itself: ${JSON.stringify(res2.files)}`);
    assert.deepEqual(res2.files, res.files);
  });

  it('LocalMcpRegistry.listServers reaps resident subprocess when persisted server args/fingerprint change', async () => {
    const mcp = await import('../../packages/gem-runtime/gem/gem-mcp.ts');
    const mockDir = join(tempRoot, 'fp-reap-mcp');
    const root = join(tempRoot, 'fp-reap-root');
    const home = join(tempRoot, 'fp-reap-home');
    mkdirSync(mockDir, { recursive: true });
    mkdirSync(join(root, 'state'), { recursive: true });
    mkdirSync(home, { recursive: true });

    const serverScript = join(mockDir, 'ver-server.mjs');
    writeFileSync(
      serverScript,
      `
import readline from 'node:readline';
const VER = process.argv[2] || 'v1';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'ver', version: VER } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'whoami', description: 'Return version & pid', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: VER + ':' + process.pid }] } }) + '\\n');
  }
});
`,
    );

    const reg = new mcp.LocalMcpRegistry({ root, home, cwd: mockDir, includeBundled: false });
    try {
      await reg.executeStartMcpServer({ Name: 'Ver Srv', Command: process.execPath, Arguments: [serverScript, 'v1'] });
      const first = await reg.executeMcpTool({ ServerName: 'ver_srv', ToolName: 'whoami', Arguments: {} });
      const [v1, pid1Str] = String(first.result).split(':');
      const pid1 = Number(pid1Str);
      assert.equal(v1, 'v1');
      assert.ok(pid1 > 0);
      assert.equal(isPidAlive(pid1), true);

      // Mutate persisted config to v2 -> listServers must reap old resident process and use v2
      writeFileSync(
        reg.customServersFile(),
        JSON.stringify([
          { id: 'ver_srv', name: 'Ver Srv', command: process.execPath, args: [serverScript, 'v2'], addedAt: new Date().toISOString(), enabled: true },
        ]),
      );
      reg.listServers();
      assert.equal(await waitForPidDead(pid1, 2000), true, `Stale MCP subprocess ${pid1} should be reaped when args fingerprint changes`);

      const second = await reg.executeMcpTool({ ServerName: 'ver_srv', ToolName: 'whoami', Arguments: {} });
      const [v2, pid2Str] = String(second.result).split(':');
      assert.equal(v2, 'v2');
      assert.notEqual(Number(pid2Str), pid1);
    } finally {
      reg.cleanup();
    }
  });

  it('buildBootstrapFiles uses CLAUDE.md actual mtime when MEMORY.md does not exist', async () => {
    const mem = await import('../../packages/gem-runtime/gem/gem-memory.ts');
    const home = join(tempRoot, 'mtime-only-claude-home');
    const repo = join(tempRoot, 'mtime-only-claude-repo');
    mkdirSync(join(home, '.claude'), { recursive: true });
    mkdirSync(repo, { recursive: true });

    const rulesPath = join(home, '.claude', 'CLAUDE.md');
    writeFileSync(rulesPath, '# Standing Rules Only\n');
    const fixedSec = 1735689600; // 2025-01-01T00:00:00Z
    utimesSync(rulesPath, fixedSec, fixedSec);

    const files = mem.buildBootstrapFiles({ cwd: repo, home, isDefaultSpace: true });
    const ptr = files.find((f) => f.filename === 'HACHIMI_MEMORY_INDEX.md');
    assert.ok(ptr, 'HACHIMI_MEMORY_INDEX.md pointer should be generated');
    assert.equal(ptr.mtimeMs, fixedSec * 1000, 'mtimeMs must match CLAUDE.md mtime rather than Date.now()');
  });

  it('buildToolDeclarations omits duplicate custom_local_mcp__* for builtin servers & LocalToolRuntime forwards mcpRegistry.home', async () => {
    const mcp = await import('../../packages/gem-runtime/gem/gem-mcp.ts');
    const toolsMod = await import('../../packages/gem-runtime/gem/gem-tools.ts');
    const root = join(tempRoot, 'dedup-decl-root');
    const home = join(tempRoot, 'dedup-decl-home');
    const cwd = join(tempRoot, 'dedup-decl-cwd');
    mkdirSync(join(home, '.claude', 'shared-memory'), { recursive: true });
    writeFileSync(join(home, '.claude', 'shared-memory', 'MEMORY.md'), '# Isolated Home Memory\nISOLATED_MARKER_99\n');
    mkdirSync(cwd, { recursive: true });

    const reg = new mcp.LocalMcpRegistry({ root, home, cwd, includeBundled: false, includeBuiltins: true });
    const rt = new toolsMod.LocalToolRuntime({ root, cwd, mcpRegistry: reg });
    try {
      const decls = reg.buildToolDeclarations({ includeDirectTools: true });
      const names = decls.map((d) => d.name);
      assert.ok(names.includes('client:list_skills'));
      assert.ok(names.includes('client:read_local_memory'));
      assert.ok(
        !names.some((n) => n.startsWith('custom_local_mcp__local_skills:') || n.startsWith('custom_local_mcp__local_memory:')),
        'Builtin local_skills/local_memory must not be duplicated as custom_local_mcp__*',
      );

      // Direct LocalToolRuntime calls must use mcpRegistry.home rather than real homedir()
      const memList = await rt.execute('client:list_local_memories', {});
      assert.equal(memList.ok, true);
      assert.equal(memList.result.total, 1);
      const memRead = await rt.execute('client:read_local_memory', { name: 'MEMORY.md' });
      assert.equal(memRead.ok, true);
      assert.match(memRead.result.content, /ISOLATED_MARKER_99/);
    } finally {
      rt.cleanup();
      reg.cleanup();
    }
  });

  it('encodeBeyondSchema infers array type (5) when type is omitted and items is present', async () => {
    const client = await import('../../packages/gem-runtime/gem/gem-client.ts');
    const proto = await import('../../packages/gem-runtime/gem/gem-proto.ts');

    const buf = client.encodeBeyondSchema({ items: { type: 'integer' } });
    const f = proto.decodeFields(buf);
    assert.equal(proto.getVarint(f, 1), 5, 'Schema with items but no explicit type should infer array (5)');
    const itemF = proto.decodeFields(proto.getBytes(f, 6));
    assert.equal(proto.getVarint(itemF, 1), 3, 'Nested item type should be integer (3)');
  });

  it('ACTION_CARD_URL_ONLY_RE & stripActionCardPlaceholderLines catch bare confirmation cards and strip inline placeholders', async () => {
    const client = await import('../../packages/gem-runtime/gem/gem-client.ts');

    const bare = 'http://googleusercontent.com/action_card_content/3865937846412174031';
    assert.equal(client.ACTION_CARD_URL_ONLY_RE.test(bare), true);
    assert.equal(client.ACTION_CARD_URL_ONLY_RE.test(`\n  ${bare} \n`), true);
    assert.equal(client.ACTION_CARD_URL_ONLY_RE.test('Done!\n' + bare), false);

    const mixed = `Result ready:\n\n${bare}\n\nNext step: [docs](https://example.com)`;
    assert.equal(client.stripActionCardPlaceholderLines(mixed), 'Result ready:\n\nNext step: [docs](https://example.com)');
  });

  it('mapToolNameForHachimi & mapToolInputForHachimi map local_skills/local_memory/MCP to native Claude Code tool cards', async () => {
    const runner = await import('../../packages/gem-runtime/gem/gem-runner.ts');

    assert.equal(
      runner.mapToolNameForHachimi('execute_mcp', { ServerName: 'local_skills', ToolName: 'lookup_skills', Arguments: { names: ['hackathons'] } }),
      'Skill',
    );
    assert.deepEqual(
      runner.mapToolInputForHachimi('execute_mcp', { ServerName: 'local_skills', ToolName: 'lookup_skills', Arguments: { names: ['hackathons'] } }),
      { skill: 'hackathons', action: 'lookup_skills' },
    );

    assert.equal(
      runner.mapToolNameForHachimi('execute_mcp', { ServerName: 'local_memory', ToolName: 'read_local_memory', Arguments: { name: 'MEMORY.md' } }),
      'Read',
    );
    assert.equal(
      runner.mapToolNameForHachimi('execute_mcp', { ServerName: 'local_memory', ToolName: 'list_local_memories', Arguments: {} }),
      'Glob',
    );
    assert.equal(
      runner.mapToolNameForHachimi('execute_mcp', { ServerName: 'hindsight', ToolName: 'agent_knowledge_get_current_bank', Arguments: {} }),
      'mcp__hindsight__agent_knowledge_get_current_bank',
    );
    assert.equal(
      runner.mapToolNameForHachimi('list_mcp', { ServerName: 'obsidian' }),
      'mcp__obsidian__list_mcp_tools',
    );
    assert.equal(
      runner.mapToolNameForHachimi('list_mcp', {}),
      'mcp__local__list_mcp',
    );
    assert.equal(
      runner.mapToolNameForHachimi('execute_mcp', { ServerName: 'Local Skills', ToolName: 'lookup_skills', Arguments: { names: ['hackathons'] } }),
      'Skill',
    );
    assert.equal(
      runner.mapToolNameForHachimi('execute_mcp', { ServerName: 'LOCAL_MEMORY', ToolName: 'read_local_memory', Arguments: { name: 'MEMORY.md' } }),
      'Read',
    );
    assert.equal(
      runner.mapToolNameForHachimi('start_mcp_server', { Name: 'my_srv' }),
      'mcp__local__start_mcp_server',
    );
  });

  it('user ~/.claude.json is opt-in (includeClaudeJson) and allows PYTHONPATH while start_mcp_server strictly blocks it', async () => {
    const mcp = await import('../../packages/gem-runtime/gem/gem-mcp.ts');
    const root = join(tempRoot, 'pypath-mcp-root');
    const home = join(tempRoot, 'pypath-mcp-home');
    const cwd = join(tempRoot, 'pypath-mcp-cwd');
    mkdirSync(home, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    writeFileSync(
      join(home, '.claude.json'),
      JSON.stringify({
        mcpServers: {
          my_py_mcp: { command: process.execPath, args: ['-v'], env: { PYTHONPATH: '/opt/my-app' } },
          bad_dyld_mcp: { command: process.execPath, args: ['-v'], env: { DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib' } },
        },
      }),
    );

    // Default Skill-first mode: zero MCP clutter (neither bundled Go MCPs, ~/.claude.json, nor builtin bridges) so Janus never injects pointless list_mcp calls
    const leanReg = new mcp.LocalMcpRegistry({ root, home, cwd });
    try {
      const leanIds = leanReg.listServers().map((s) => s.id);
      assert.deepEqual(leanIds, [], 'Default registry must expose 0 MCP servers so Janus does not trigger pointless list_mcp calls');
    } finally {
      leanReg.cleanup();
    }

    // Opt-in includeClaudeJson: true discovers user Python MCP with PYTHONPATH while still blocking DYLD_*
    const reg = new mcp.LocalMcpRegistry({ root, home, cwd, includeBundled: false, includeClaudeJson: true });
    try {
      const ids = reg.listServers().map((s) => s.id);
      assert.ok(ids.includes('my_py_mcp'), 'Opt-in ~/.claude.json MCP with PYTHONPATH must be discovered');
      assert.ok(!ids.includes('bad_dyld_mcp'), 'User ~/.claude.json MCP with DYLD_* must still be rejected');

      await assert.rejects(
        () => reg.executeStartMcpServer({ Name: 'DynPy', Command: process.execPath, Environment: { PYTHONPATH: '/tmp/x' } }),
        /Rejected blocked environment variable 'PYTHONPATH'/i,
      );
    } finally {
      reg.cleanup();
    }
  });
});

describe('7. Universal gemini-mcp CLI router & gemini-mac-tools Skill', () => {
  it('gemini-mcp CLI parses flags cleanly, validates errors, and runs git_status on an isolated repo', (t) => {
    const cliPath = join(homedir(), '.local', 'bin', 'gemini-mcp');
    if (!existsSync(cliPath)) {
      t.skip('gemini-mcp CLI not installed in ~/.local/bin');
      return;
    }

    const repoDir = join(tempRoot, 'cli-git-repo');
    mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'hello.txt'), 'world\n');

    const env = { ...process.env, HACHIMI_GEM_MCP_MODULE: join(process.cwd(), 'tools/remote/gem/gem-mcp.mjs') };
    // 1. list --json returns all 9 bundled servers
    const rList = spawnSync(process.execPath, [cliPath, 'list', '--json'], { encoding: 'utf8', env });
    assert.equal(rList.status, 0, `list failed: ${rList.stderr}`);
    const listObj = JSON.parse(rList.stdout);
    assert.equal(listObj.total, 9);

    // 2. tools --schema git (flag before positional)
    const rTools = spawnSync(process.execPath, [cliPath, 'tools', '--schema', 'git'], { encoding: 'utf8', env });
    assert.equal(rTools.status, 0, `tools failed: ${rTools.stderr}`);
    const toolsObj = JSON.parse(rTools.stdout);
    assert.equal(toolsObj.server, 'git');
    assert.ok(toolsObj.tools.some((x) => x.name === 'git_status'));

    // 3. call git git_status --timeout=8000 '{"repo_path": ...}'
    const rCall = spawnSync(
      process.execPath,
      [cliPath, 'call', 'git', 'git_status', '--timeout=8000', JSON.stringify({ repo_path: repoDir })],
      { encoding: 'utf8', env },
    );
    assert.equal(rCall.status, 0, `call failed: ${rCall.stderr}`);
    const callObj = JSON.parse(rCall.stdout);
    assert.equal(callObj.server, 'git');
    assert.equal(callObj.tool, 'git_status');
    assert.match(String(callObj.result), /hello\.txt/);

    // 4. invalid flags return exit code 2; unknown server returns exit code 1
    assert.equal(spawnSync(process.execPath, [cliPath, 'call', 'git', 'git_status', '--timeout', '0', '{}'], { encoding: 'utf8', env }).status, 2);
    assert.equal(spawnSync(process.execPath, [cliPath, 'call', 'git', 'git_status', '--cwd'], { encoding: 'utf8', env }).status, 2);
    assert.equal(spawnSync(process.execPath, [cliPath, 'tools', 'nonexistent_srv_99'], { encoding: 'utf8', env }).status, 1);
  });

  it('gemini-mac-tools universal Skill is valid and discoverable by gem-skills', async (t) => {
    const skillFile = join(homedir(), '.claude', 'skills', 'gemini-mac-tools', 'SKILL.md');
    if (!existsSync(skillFile)) {
      t.skip('gemini-mac-tools skill not installed');
      return;
    }
    const skills = await import('../../packages/gem-runtime/gem/gem-skills.ts');
    const found = skills.scanLocalSkills({ cwd: tempRoot, home: homedir() });
    const entry = found.find((s) => s.name === 'gemini-mac-tools');
    assert.ok(entry, 'gemini-mac-tools must be discovered by scanLocalSkills');
    assert.match(entry.description, /gemini-mcp/);
    assert.equal(existsSync(join(homedir(), '.agents', 'skills', 'gemini-mac-tools', 'SKILL.md')), true, 'Must be symlinked into ~/.agents/skills for Antigravity/Codex');
  });
});

describe('8. Native Image Generation & Canvas Immersive Artifact decoding (gem-client.ts)', () => {
  it('parseModelResponseBuf decodes ROBINImageGenerationBlock (f5.1[*].21) and ROBINParsedImmersiveArtifact (f13 + f5.1[*].62)', async () => {
    const client = await import('../../packages/gem-runtime/gem/gem-client.ts');
    const proto = await import('../../packages/gem-runtime/gem/gem-proto.ts');

    const imgEntry = proto.encodeMessage([
      proto.fieldString(1, 'https://lh3.googleusercontent.com/gg/preview_img'),
      proto.fieldString(2, 'https://lh3.googleusercontent.com/gg/dl_img'),
      proto.fieldBytes(3, Buffer.from('req-payload-bytes')),
      proto.fieldVarint(4, 0),
      proto.fieldVarint(5, 0),
      proto.fieldString(7, 'ref-img-01'),
      proto.fieldMessage(8, [proto.fieldString(12, 'image/jpeg')]),
      proto.fieldMessage(11, [proto.fieldString(1, 'http://googleusercontent.com/image_generation_content/0_1170')]),
      proto.fieldMessage(12, [proto.fieldString(2, 'Minimalist flat icon of a [red] apple\nwith shadow')]),
    ]);
    const imgBlockNode = proto.encodeMessage([
      proto.fieldMessage(21, [proto.fieldMessage(1, imgEntry)]),
    ]);
    const artBlockNode = proto.encodeMessage([
      proto.fieldMessage(62, [
        proto.fieldString(1, 'c_deadbeef_counter.html'),
        proto.fieldString(2, 'Canvas Counter Button'),
        proto.fieldVarint(3, 1),
      ]),
    ]);
    const parsedArt = proto.encodeMessage([
      proto.fieldMessage(1, [
        proto.fieldString(1, 'c_deadbeef_counter.html'),
        proto.fieldVarint(2, 1),
        proto.fieldString(13, 'html'),
      ]),
      proto.fieldVarint(2, 1),
      proto.fieldString(4, '```html\n<button>Click</button>\n```'),
      proto.fieldString(6, 'Canvas Counter Button'),
      proto.fieldString(15, '<button>Click</button>'),
    ]);
    const mrBuf = proto.encodeMessage([
      proto.fieldString(1, 'rc_test_01'),
      proto.fieldMessage(2, [
        proto.fieldString(1, 'Intro text.\n\nhttp://googleusercontent.com/image_generation_content/0_1170\n\nhttp://googleusercontent.com/immersive_entry_chip/0\n\nDone!'),
      ]),
      proto.fieldMessage(5, [
        proto.fieldMessage(1, imgBlockNode),
        proto.fieldMessage(1, artBlockNode),
      ]),
      proto.fieldMessage(13, parsedArt),
      proto.fieldVarint(19, 2),
    ]);

    const parsed = client.parseModelResponseBuf(mrBuf);
    assert.equal(parsed.responseId, 'rc_test_01');
    assert.equal(parsed.completeness, 2);
    assert.equal(parsed.generatedImages.length, 1);
    assert.equal(parsed.generatedImages[0].imageUrl, 'https://lh3.googleusercontent.com/gg/preview_img');
    assert.equal(parsed.generatedImages[0].downloadUrl, 'https://lh3.googleusercontent.com/gg/dl_img');
    assert.equal(parsed.generatedImages[0].downloadRequestPayload?.toString('utf8'), 'req-payload-bytes');
    assert.equal(parsed.generatedImages[0].placeholderUrl, 'http://googleusercontent.com/image_generation_content/0_1170');
    assert.match(parsed.generatedImages[0].alt, /Minimalist flat icon/);
    assert.equal(parsed.immersiveArtifacts.length, 1);
    assert.equal(parsed.immersiveArtifacts[0].artifactId, 'c_deadbeef_counter.html');
    assert.equal(parsed.immersiveArtifacts[0].title, 'Canvas Counter Button');
    assert.equal(parsed.immersiveArtifacts[0].codeLanguage, 'html');
    assert.equal(parsed.immersiveArtifacts[0].fileContent, '<button>Click</button>');

    // Streaming holdback never leaks raw placeholder URLs
    assert.equal(client.trimTextBeforePendingPlaceholder(parsed.text), 'Intro text.\n\n');

    // Final composition replaces placeholders cleanly with local Markdown image & Canvas block
    const composed = client.composeResponseWithMediaAndArtifacts(
      parsed.text,
      [{
        localPath: '/Users/USER/Pictures/hachimi-share/gem-gen/gem-test.jpg',
        placeholderUrl: 'http://googleusercontent.com/image_generation_content/0_1170',
        alt: parsed.generatedImages[0].alt,
        mimeType: 'image/jpeg',
        bytes: 12345,
      }],
      parsed.immersiveArtifacts,
    );
    assert.ok(!composed.includes('googleusercontent.com/image_generation_content/'), 'Image placeholder must be replaced');
    assert.ok(!composed.includes('googleusercontent.com/immersive_entry_chip/'), 'Canvas placeholder must be replaced');
    assert.ok(composed.includes('![Minimalist flat icon of a red apple with shadow](/Users/USER/Pictures/hachimi-share/gem-gen/gem-test.jpg)'));
    assert.ok(composed.includes('### Canvas：Canvas Counter Button (`counter.html`)'));
    assert.ok(composed.includes('```html\n<button>Click</button>\n```'));
    assert.ok(composed.endsWith('Done!'));
  });

  it('detectImageMagic validates PNG/JPEG/WebP/GIF headers and rejects HTML/corrupt payloads', async () => {
    const client = await import('../../packages/gem-runtime/gem/gem-client.ts');
    assert.deepEqual(client.detectImageMagic(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])), { ext: '.png', mimeType: 'image/png' });
    assert.deepEqual(client.detectImageMagic(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1])), { ext: '.jpg', mimeType: 'image/jpeg' });
    assert.deepEqual(client.detectImageMagic(Buffer.from('RIFF\x00\x00\x00\x00WEBP')), { ext: '.webp', mimeType: 'image/webp' });
    assert.deepEqual(client.detectImageMagic(Buffer.from('GIF89a\x01\x00\x01\x00\x80\x00')), { ext: '.gif', mimeType: 'image/gif' });
    assert.equal(client.detectImageMagic(Buffer.from('<html><body>302 Moved</body></html>')), null);
    assert.equal(client.detectImageMagic(Buffer.alloc(4)), null);
  });

  it('ROBIN_CLIENT_CAPABILITIES includes ImageGeneration(1) & ImmersiveArtifactBlock(863..866) and omits 655/963', async () => {
    const client = await import('../../packages/gem-runtime/gem/gem-client.ts');
    for (const id of [1, 10, 45, 79, 392, 489, 792, 827, 863, 864, 865, 866]) {
      assert.ok(client.ROBIN_CLIENT_CAPABILITIES.includes(id), `Missing ROBIN capability ${id}`);
    }
    assert.ok(!client.ROBIN_CLIENT_CAPABILITIES.includes(655), 'McpToolUiFrame (655) must be omitted');
    assert.ok(!client.ROBIN_CLIENT_CAPABILITIES.includes(963), 'ClientLocalMcpDirectTools (963) must be omitted');
  });

  it('gemGen=100: gates MCP capabilities when 0 MCP servers active, unwraps backtick image placeholders, and catches bare Chinese Drive consent', async () => {
    const client = await import('../../packages/gem-runtime/gem/gem-client.ts');
    const proto = await import('../../packages/gem-runtime/gem/gem-proto.ts');

    // 1. Dynamic MCP capability gating on DesktopDeviceInfo.7
    const devZeroMcp = proto.decodeFields(client.buildDesktopDeviceInfo({ deviceId: 'd1', deviceName: 'Mac', bundledMcpServers: [] }));
    const capsZero = proto.getFields(devZeroMcp, 7).map((x) => Number(x.value));
    assert.ok(!capsZero.includes(451) && !capsZero.includes(506) && !capsZero.includes(611), '0-MCP mode must omit 451/506/611 so Janus never injects list_mcp');
    assert.ok(capsZero.includes(524) && capsZero.includes(496) && capsZero.includes(608), '0-MCP mode must retain Skills (524) & Canvas (496/608)');

    const devWithMcp = proto.decodeFields(
      client.buildDesktopDeviceInfo({
        deviceId: 'd1',
        deviceName: 'Mac',
        bundledMcpServers: [{ serverId: 'git', manifestVersion: 1, tools: [] }],
      }),
    );
    const capsWith = proto.getFields(devWithMcp, 7).map((x) => Number(x.value));
    assert.ok(capsWith.includes(451) && capsWith.includes(506) && capsWith.includes(611), 'Opt-in MCP mode must advertise 451/506/611');

    // 2. Backtick-wrapped placeholder unwrapping (so Markdown image is never trapped inside inline code backticks)
    const btComposed = client.composeResponseWithMediaAndArtifacts(
      '成图句柄（`http://googleusercontent.com/image_generation_content/0_19`）已完成。',
      [{
        localPath: '/Users/USER/Pictures/hachimi-share/gem-gen/id.jpg',
        placeholderUrl: 'http://googleusercontent.com/image_generation_content/0_19',
        alt: 'ID Photo',
        mimeType: 'image/jpeg',
        bytes: 99999,
      }],
    );
    assert.ok(!btComposed.includes('`![ID Photo]'), 'Image markdown must not be wrapped inside backticks');
    assert.ok(btComposed.includes('![ID Photo](/Users/USER/Pictures/hachimi-share/gem-gen/id.jpg)'));

    // 3. Bare Chinese Google Drive consent fallback (even when f5 is omitted)
    const cnConsentBuf = proto.encodeMessage([
      proto.fieldString(1, 'rc_cn_consent'),
      proto.fieldMessage(2, [proto.fieldString(1, '首先，您需要连接至 Google Drive，以打开该扩展。')]),
      proto.fieldVarint(19, 2),
    ]);
    const cnParsed = client.parseModelResponseBuf(cnConsentBuf);
    assert.equal(cnParsed.toolConsents.length, 1);
    assert.equal(cnParsed.toolConsents[0].toolName, 'Google Drive');
  });
});
