import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  resolveDshModulesDir,
  resolvePackageEntry,
  resetDshModulesDirCache,
} from '../../packages/dsh-hachimi/dsh-deps.mjs';

test('dsh-deps: prioritizes process.argv[1] walk-up for Windows Electron app.asar/dsh/node_modules with spaces', () => {
  const asarModules =
    'C:\\Users\\alice\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules';
  const acpEntry = `${asarModules}\\@deepseek-ai\\dsh-acp\\lib\\index.js`;
  const existing = new Set([acpEntry]);

  let whichCalled = false;
  const resolved = resolveDshModulesDir({
    platform: 'win32',
    env: {
      LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local',
      APPDATA: 'C:\\Users\\alice\\AppData\\Roaming',
    },
    argv: [
      'C:\\Users\\alice\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe',
      `${asarModules}\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js`,
      '--profile',
      'acp',
    ],
    execPath: 'C:\\Users\\alice\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe',
    homedir: 'C:\\Users\\alice',
    existsSync: (p) => existing.has(p),
    realpathSync: (p) => p,
    execFileSync: () => {
      whichCalled = true;
      return '';
    },
  });

  assert.equal(resolved, asarModules);
  assert.equal(whichCalled, false, 'should not spawn where/which when argv[1] already matches');
});

test('dsh-deps: resolves macOS DeepSeek Harness.app app.asar/dsh/node_modules via argv[1], execPath, and default desktop path', () => {
  const macAsarModules =
    '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules';
  const acpPkg = `${macAsarModules}/@deepseek-ai/dsh-acp/package.json`;
  const existing = new Set([acpPkg]);

  // 1. Via process.argv[1]
  assert.equal(
    resolveDshModulesDir({
      platform: 'darwin',
      env: {},
      argv: [
        '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
        `${macAsarModules}/@deepseek-ai/dsh-desktop-host/lib/cli.js`,
      ],
      execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
      homedir: '/Users/alice',
      existsSync: (p) => existing.has(p),
      realpathSync: (p) => p,
      execFileSync: () => '',
    }),
    macAsarModules
  );

  // 2. Via process.execPath when argv[1] is unrelated
  assert.equal(
    resolveDshModulesDir({
      platform: 'darwin',
      env: {},
      argv: ['/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness', '/tmp/plugin.mjs'],
      execPath: '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness',
      homedir: '/Users/alice',
      existsSync: (p) => existing.has(p),
      realpathSync: (p) => p,
      execFileSync: () => '',
    }),
    macAsarModules
  );

  // 3. Via default macOS desktop install path fallback
  assert.equal(
    resolveDshModulesDir({
      platform: 'darwin',
      env: {},
      argv: ['/usr/local/bin/node', '/tmp/script.mjs'],
      execPath: '/usr/local/bin/node',
      homedir: '/Users/alice',
      existsSync: (p) => existing.has(p),
      realpathSync: (p) => p,
      execFileSync: () => '',
    }),
    macAsarModules
  );
});

test('dsh-deps: resolves desktop dsh.cmd via PATH walk-up and preserves npm global fallback', () => {
  const winAsarModules =
    'C:\\Users\\alice\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules';
  const winDshCmd =
    'C:\\Users\\alice\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\cli\\bin\\dsh.cmd';
  const existingDesktop = new Set([
    winDshCmd,
    `${winAsarModules}\\@deepseek-ai\\dsh-acp\\lib\\index.js`,
  ]);

  assert.equal(
    resolveDshModulesDir({
      platform: 'win32',
      env: {},
      argv: ['C:\\nvm4w\\nodejs\\node.exe', 'C:\\tmp\\check.mjs'],
      execPath: 'C:\\nvm4w\\nodejs\\node.exe',
      homedir: 'C:\\Users\\alice',
      existsSync: (p) => existingDesktop.has(p),
      realpathSync: (p) => p,
      execFileSync: () => `${winDshCmd}\r\nC:\\nvm4w\\nodejs\\dsh.cmd\r\n`,
    }),
    winAsarModules
  );

  // Preserve npm global fallback when desktop app is absent
  const npmGlobalModules = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@deepseek-ai\\dsh\\node_modules';
  const existingNpm = new Set([`${npmGlobalModules}\\@deepseek-ai\\dsh-acp\\lib\\index.js`]);

  assert.equal(
    resolveDshModulesDir({
      platform: 'win32',
      env: { APPDATA: 'C:\\Users\\alice\\AppData\\Roaming' },
      argv: ['C:\\nvm4w\\nodejs\\node.exe', 'C:\\tmp\\check.mjs'],
      execPath: 'C:\\nvm4w\\nodejs\\node.exe',
      homedir: 'C:\\Users\\alice',
      existsSync: (p) => existingNpm.has(p),
      realpathSync: (p) => p,
      execFileSync: () => '',
    }),
    npmGlobalModules
  );
});

test('dsh-deps: resolves exports & imports ESM modules from directories with spaces and Unicode names', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hachimi-dsh-deps-'));
  try {
    const baseDir = join(root, 'DeepSeek Harness 测试', 'resources', 'app.asar', 'dsh', 'node_modules');
    const acpDir = join(baseDir, '@deepseek-ai', 'dsh-acp', 'lib');
    const schemaDir = join(baseDir, '@deepseek-ai', 'schemastery', 'lib');
    mkdirSync(acpDir, { recursive: true });
    mkdirSync(schemaDir, { recursive: true });

    writeFileSync(
      join(baseDir, '@deepseek-ai', 'dsh-acp', 'package.json'),
      JSON.stringify({
        name: '@deepseek-ai/dsh-acp',
        type: 'module',
        exports: { '.': { import: './lib/index.js' } },
      })
    );
    writeFileSync(join(acpDir, 'index.js'), 'export const name = "mock-dsh-acp";\n');

    writeFileSync(
      join(baseDir, '@deepseek-ai', 'schemastery', 'package.json'),
      JSON.stringify({
        name: '@deepseek-ai/schemastery',
        type: 'module',
        main: 'lib/index.cjs',
        exports: { '.': { import: './lib/index.mjs', require: './lib/index.cjs' } },
      })
    );
    writeFileSync(join(schemaDir, 'index.mjs'), 'export default { kind: "mock-schema" };\n');

    const cliPath = join(baseDir, '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js');
    mkdirSync(join(baseDir, '@deepseek-ai', 'dsh-desktop-host', 'lib'), { recursive: true });
    writeFileSync(cliPath, '// mock desktop host entry\n');

    resetDshModulesDirCache();
    const foundBase = resolveDshModulesDir({
      argv: [process.execPath, cliPath],
      execPath: process.execPath,
      env: {},
    });
    assert.equal(foundBase, baseDir);

    const acpEntry = resolvePackageEntry(foundBase, '@deepseek-ai/dsh-acp', ['@deepseek-ai/dsh-acp/lib/index.js']);
    const schemaEntry = resolvePackageEntry(foundBase, '@deepseek-ai/schemastery', [
      '@deepseek-ai/schemastery/lib/index.mjs',
      '@deepseek-ai/schemastery/lib/index.js',
    ]);
    assert.equal(acpEntry, join(acpDir, 'index.js'));
    assert.equal(schemaEntry, join(schemaDir, 'index.mjs'));

    const acpUrl = pathToFileURL(acpEntry).href;
    assert.ok(acpUrl.includes('DeepSeek%20Harness%20%E6%B5%8B%E8%AF%95'), `expected percent-encoded URL, got ${acpUrl}`);
    const acpMod = await import(acpUrl);
    const schemaMod = await import(pathToFileURL(schemaEntry).href);
    assert.equal(acpMod.name, 'mock-dsh-acp');
    assert.equal(schemaMod.default.kind, 'mock-schema');
  } finally {
    resetDshModulesDirCache();
    rmSync(root, { recursive: true, force: true });
  }
});
