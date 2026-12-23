import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  detectRequestedMode,
  LocalToolRuntime,
  resolveHachimiRoot,
} from '../../packages/gem-runtime/index.ts';
import {
  decodeProtoStruct,
  encodeProtoStruct,
  GrpcFrameParser,
  grpcFrame,
} from '../../packages/gem-runtime/gem/gem-proto.ts';
import { loadGuardConfigFor } from '../../packages/gem-runtime/guard-config.ts';
import { assertLiteralIpv4 } from '../../packages/gem-runtime/guard-manifest.ts';

let tmpDir;

before(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'hachimi-gem-reg-'));
});

after(() => {
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

describe('gem-runtime offline regression suite (adapted from test_gem_regression.mjs)', () => {
  it('guards nonexistent Cwd without unhandled spawn ENOENT', async () => {
    const rt = new LocalToolRuntime({ cwd: tmpDir });
    const res = await rt.execute('run_command', {
      CommandLine: 'echo hi',
      Cwd: join(tmpDir, 'does_not_exist_xyz'),
    });
    assert.equal(res.ok, false);
    assert.match(String(res.error), /does not exist/i);
  });

  it('guards missing content in write_to_file and supports CodeContent + replace/multi_replace $ patterns', async () => {
    const rt = new LocalToolRuntime({ cwd: tmpDir });
    const wf = join(tmpDir, 'w.txt');

    const rMissing = await rt.execute('write_to_file', { TargetFile: wf });
    assert.equal(rMissing.ok, false);
    assert.equal(existsSync(wf), false);

    const rWrite = await rt.execute('write_to_file', {
      TargetFile: wf,
      CodeContent: 'line1\nalpha\nline3\nalpha\nline5\n',
    });
    assert.equal(rWrite.ok, true);
    assert.equal(readFileSync(wf, 'utf8'), 'line1\nalpha\nline3\nalpha\nline5\n');

    const rRep = await rt.execute('replace_file_content', {
      TargetFile: wf,
      TargetContent: 'alpha',
      ReplacementContent: '$body$ $$ $&',
      StartLine: 4,
      EndLine: 4,
    });
    assert.equal(rRep.ok, true);
    assert.equal(readFileSync(wf, 'utf8'), 'line1\nalpha\nline3\n$body$ $$ $&\nline5\n');

    const rMulti = await rt.execute('multi_replace_file_content', {
      TargetFile: wf,
      ReplacementChunks: [
        { TargetContent: 'alpha', ReplacementContent: 'FIRST_$$', StartLine: 2, EndLine: 2 },
        { TargetContent: 'line5', ReplacementContent: 'END_$&', StartLine: 5, EndLine: 5 },
      ],
    });
    assert.equal(rMulti.ok, true);
    assert.equal(readFileSync(wf, 'utf8'), 'line1\nFIRST_$$\nline3\n$body$ $$ $&\nEND_$&\n');
  });

  it('correlates out-of-order parallel tool callIds and cleans up background process groups with zero orphans', async () => {
    const evs = [];
    const rt = new LocalToolRuntime({ cwd: tmpDir, onEvent: (e) => evs.push(e) });
    const [rBash, rPy] = await Promise.all([
      rt.execute('run_command', { CommandLine: 'sleep 0.15; echo bash_ok' }),
      rt.execute('run_python', { Code: 'print("py_ok")' }),
    ]);
    assert.equal(rBash.ok, true);
    assert.match(String(rBash.result.stdout), /bash_ok/);
    assert.equal(rPy.ok, true);
    assert.match(String(rPy.result.stdout), /py_ok/);

    const sBash = evs.find((e) => e.type === 'tool_start' && e.name === 'run_command');
    const eBash = evs.find((e) => e.type === 'tool_end' && e.name === 'run_command');
    const sPy = evs.find((e) => e.type === 'tool_start' && e.name === 'run_python');
    const ePy = evs.find((e) => e.type === 'tool_end' && e.name === 'run_python');
    assert.equal(sBash.callId, eBash.callId);
    assert.equal(sPy.callId, ePy.callId);
    assert.notEqual(sBash.callId, sPy.callId);

    // Background process-group cleanup leaves zero orphan processes
    const tag = `HACHIMI_DSH_ORPHAN_${process.pid}_${Date.now()}`;
    const rBg = await rt.execute('run_command', {
      CommandLine: `bash -c 'exec -a ${tag} sleep 60' & wait`,
      WaitMsBeforeAsync: 350,
    });
    assert.equal(rBg.ok, true);
    assert.equal(rBg.result.status, 'background');
    rt.cleanup();
    await new Promise((r) => setTimeout(r, 400));
    const pgrepOut = (() => {
      try {
        return execFileSync('/usr/bin/pgrep', ['-f', tag], { encoding: 'utf8' }).trim();
      } catch {
        return '';
      }
    })();
    assert.equal(pgrepOut, '', `Orphan process survived cleanup: ${pgrepOut}`);
  });

  it('round-trips Protobuf Struct + GrpcFrameParser and validates mode detection, config root, and guard IPv4', () => {
    const origObj = { a: 42, b: 'hello 中文', c: true, d: null, e: [1, 'two', { nested: false }] };
    assert.deepEqual(decodeProtoStruct(encodeProtoStruct(origObj)), origObj);

    const f1 = grpcFrame(Buffer.from('abc'));
    const f2 = grpcFrame(Buffer.from('defgh'), true);
    const parser = new GrpcFrameParser();
    const frames = [...parser.push(Buffer.concat([f1, f2]).subarray(0, 4)), ...parser.push(Buffer.concat([f1, f2]).subarray(4))];
    assert.equal(frames.length, 2);
    assert.equal(frames[0].payload.toString('utf8'), 'abc');
    assert.equal(frames[1].compressed, true);

    const modeRes = detectRequestedMode('切换到云端沙盒执行', 'task');
    assert.equal(modeRes.mode, 'cloud-task');

    // resolveHachimiRoot honors explicit > HACHIMI_ROOT > ~/.hachimi
    assert.equal(resolveHachimiRoot('/custom/explicit'), '/custom/explicit');

    // guard-manifest & guard-config strict IPv4 + 0600 checks
    assert.equal(assertLiteralIpv4('1.2.3.4'), '1.2.3.4');
    assert.throws(() => assertLiteralIpv4('proxy.example.com'));
    assert.throws(() => assertLiteralIpv4('01.2.3.4'));

    const gRoot = join(tmpDir, 'guard-root');
    mkdirSync(join(gRoot, 'private'), { recursive: true, mode: 0o700 });
    assert.equal(loadGuardConfigFor(gRoot, 'jp-1'), null);
    const guardFile = join(gRoot, 'private', 'guard.json');
    writeFileSync(
      guardFile,
      JSON.stringify({
        egressId: 'custom-1',
        host: '203.0.113.10',
        port: 1080,
        expectedIp: '203.0.113.10',
        locale: 'en-US',
        timezone: 'UTC',
        username: 'u',
        password: 'p',
      }),
      { mode: 0o600 },
    );
    const loaded = loadGuardConfigFor(gRoot, 'custom-1');
    assert.equal(loaded?.egress.expectedIp, '203.0.113.10');
  });
});
