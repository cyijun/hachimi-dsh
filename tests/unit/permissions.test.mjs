import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { LocalToolRuntime } from '../../packages/gem-runtime/index.ts';
import {
  classifyTool,
  createPermissionGate,
  normalizePermissionMode,
  PERMISSION_MODES,
} from '../../packages/dsh-hachimi/permissions.mjs';

describe('permissions.mjs: tool classification and mode normalization', () => {
  it('normalizes known permission modes and fails closed on unknown values', () => {
    assert.equal(normalizePermissionMode('ask'), PERMISSION_MODES.ASK);
    assert.equal(normalizePermissionMode('default'), PERMISSION_MODES.ASK);
    assert.equal(normalizePermissionMode('acceptEdits'), PERMISSION_MODES.ACCEPT_EDITS);
    assert.equal(normalizePermissionMode('auto_edit'), PERMISSION_MODES.ACCEPT_EDITS);
    assert.equal(normalizePermissionMode('full-access'), PERMISSION_MODES.BYPASS);
    assert.equal(normalizePermissionMode('bypassPermissions'), PERMISSION_MODES.BYPASS);
    assert.equal(normalizePermissionMode('plan'), PERMISSION_MODES.READONLY);
    assert.equal(normalizePermissionMode('readonly'), PERMISSION_MODES.READONLY);
    assert.equal(normalizePermissionMode('weird_unknown_mode'), PERMISSION_MODES.ASK);
    assert.equal(normalizePermissionMode(''), PERMISSION_MODES.ASK);
  });

  it('distinguishes readonly tools from mutating/execution/MCP/unknown tools', () => {
    const cwd = '/tmp/project-a';
    for (const ro of ['view_file', 'read_file', 'list_dir', 'grep_search', 'find_by_name', 'list_skills', 'lookup_skills', 'list_local_memories', 'read_local_memory', 'list_mcp', 'command_status']) {
      assert.equal(classifyTool(ro, {}, cwd).risk, 'readonly', `${ro} should be readonly`);
    }
    assert.equal(
      classifyTool('execute_mcp', { ServerName: 'local_skills', ToolName: 'lookup_skills' }, cwd).risk,
      'readonly',
    );
    assert.equal(
      classifyTool('execute_mcp', { ServerName: 'local_memory', ToolName: 'read_local_memory' }, cwd).risk,
      'readonly',
    );

    // Mutating MCP tools MUST require permission
    assert.equal(
      classifyTool('execute_mcp', { ServerName: 'git', ToolName: 'git_commit' }, cwd).risk,
      'mcp_mutating',
    );
    assert.equal(
      classifyTool('custom_local_mcp__postgres:drop_table', {}, cwd).risk,
      'mcp_mutating',
    );
    assert.equal(classifyTool('install_cloud_skill', {}, cwd).risk, 'mcp_mutating');
    assert.equal(classifyTool('start_mcp_server', {}, cwd).risk, 'mcp_mutating');

    // Shell / Python / file edits
    assert.equal(classifyTool('run_command', { CommandLine: 'rm -rf foo' }, cwd).risk, 'execute');
    assert.equal(classifyTool('run_python', { Code: 'print(1)' }, cwd).risk, 'execute');
    assert.equal(classifyTool('write_to_file', { TargetFile: join(cwd, 'a.txt') }, cwd).insideCwd, true);
    assert.equal(classifyTool('write_to_file', { TargetFile: '/etc/passwd' }, cwd).insideCwd, false);

    // Unknown tool fails closed
    assert.equal(classifyTool('totally_new_tool', {}, cwd).risk, 'unknown');
  });
});

describe('permissions.mjs: gate decisions and LocalToolRuntime enforcement', () => {
  it('allows readonly tools without prompting in ask mode, but prompts for mutating tools', async () => {
    const prompts = [];
    const gate = createPermissionGate({
      sessionId: 'sess-1',
      getMode: () => 'ask',
      async requestPermission(params) {
        prompts.push(params);
        return { outcome: { outcome: 'selected', optionId: 'allow-once' } };
      },
    });

    const r1 = await gate({ callId: 'c1', name: 'view_file', args: { AbsolutePath: '/tmp/x' }, cwd: '/tmp' });
    assert.equal(r1.allowed, true);
    assert.equal(prompts.length, 0);

    const r2 = await gate({ callId: 'c2', name: 'run_command', args: { CommandLine: 'echo ok' }, cwd: '/tmp' });
    assert.equal(r2.allowed, true);
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].toolCall.toolCallId, 'c2');
    assert.equal(prompts[0].toolCall.kind, 'execute');
  });

  it('denies cleanly when user rejects, cancels, or no approval channel exists (never auto-approves)', async () => {
    const gateNoChannel = createPermissionGate({
      sessionId: 'sess-2',
      getMode: () => 'ask',
    });
    const rNoChan = await gateNoChannel({ callId: 'c1', name: 'write_to_file', args: { TargetFile: '/tmp/a' }, cwd: '/tmp' });
    assert.equal(rNoChan.allowed, false);
    assert.equal(rNoChan.cancelled, true);

    const gateReject = createPermissionGate({
      sessionId: 'sess-2',
      getMode: () => 'ask',
      async requestPermission() {
        return { outcome: { outcome: 'selected', optionId: 'reject-once' } };
      },
    });
    const rRej = await gateReject({ callId: 'c2', name: 'run_python', args: { Code: '1+1' }, cwd: '/tmp' });
    assert.equal(rRej.allowed, false);
    assert.equal(rRej.cancelled, true);

    const gateCancel = createPermissionGate({
      sessionId: 'sess-2',
      getMode: () => 'ask',
      async requestPermission() {
        return { outcome: { outcome: 'cancelled' } };
      },
    });
    const rCan = await gateCancel({ callId: 'c3', name: 'replace_file_content', args: { TargetFile: '/tmp/a' }, cwd: '/tmp' });
    assert.equal(rCan.allowed, false);
    assert.equal(rCan.cancelled, true);
  });

  it('honors acceptEdits (inside cwd only), full-access, readonly, and allow-always caching', async () => {
    let mode = 'acceptEdits';
    const asked = [];
    const gate = createPermissionGate({
      sessionId: 'sess-3',
      getMode: () => mode,
      async requestPermission(params) {
        asked.push(params.toolCall.toolCallId);
        return { outcome: { outcome: 'selected', optionId: 'allow-always' } };
      },
    });

    // In acceptEdits: file edit inside cwd auto-allowed, outside cwd asks, shell asks
    assert.equal((await gate({ callId: 'e1', name: 'write_to_file', args: { TargetFile: '/work/a.txt' }, cwd: '/work' })).allowed, true);
    assert.equal(asked.length, 0);

    assert.equal((await gate({ callId: 'e2', name: 'write_to_file', args: { TargetFile: '/outside/b.txt' }, cwd: '/work' })).allowed, true);
    assert.deepEqual(asked, ['e2']);

    // allow-always caches write_to_file for subsequent asks in same session
    mode = 'ask';
    assert.equal((await gate({ callId: 'e3', name: 'write_to_file', args: { TargetFile: '/work/c.txt' }, cwd: '/work' })).allowed, true);
    assert.deepEqual(asked, ['e2']);

    // readonly denies even previously cached mutating tools
    mode = 'readonly';
    const roRes = await gate({ callId: 'e4', name: 'run_command', args: { CommandLine: 'ls' }, cwd: '/work' });
    assert.equal(roRes.allowed, false);

    // full-access allows without asking
    mode = 'full-access';
    const faRes = await gate({ callId: 'e5', name: 'run_command', args: { CommandLine: 'ls' }, cwd: '/work' });
    assert.equal(faRes.allowed, true);
    assert.deepEqual(asked, ['e2']);
  });

  it('blocks real LocalToolRuntime disk writes and shell execution when denied', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-perm-'));
    try {
      const target = join(dir, 'secret.txt');
      let allowNext = false;
      const events = [];
      const gate = createPermissionGate({
        sessionId: 'sess-rt',
        getMode: () => 'ask',
        async requestPermission() {
          return {
            outcome: {
              outcome: 'selected',
              optionId: allowNext ? 'allow-once' : 'reject-once',
            },
          };
        },
      });

      const rt = new LocalToolRuntime({
        cwd: dir,
        beforeToolExecute: gate,
        onEvent: (e) => events.push(e),
      });

      // Denied write NEVER creates the file
      const denied = await rt.execute('write_to_file', { TargetFile: target, Content: 'blocked' });
      assert.equal(denied.ok, false);
      assert.equal(denied.cancelled, true);
      assert.equal(existsSync(target), false);
      assert.equal(events.at(-1)?.type, 'tool_end');
      assert.equal(events.at(-1)?.ok, false);

      // Allowed write succeeds
      allowNext = true;
      const allowed = await rt.execute('write_to_file', { TargetFile: target, Content: 'permitted' });
      assert.equal(allowed.ok, true);
      assert.equal(readFileSync(target, 'utf8'), 'permitted');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
