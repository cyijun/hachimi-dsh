import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

const MODULES = [
  'gem-proto',
  'gem-state',
  'gem-quota',
  'gem-auth',
  'gem-rpc',
  'gem-skills',
  'gem-memory',
  'gem-mcp',
  'gem-tools',
  'gem-client',
  'gem-runner',
  'gem-cli',
];

describe('TS-03: tools/remote/gem TypeScript migration & .mjs shim parity', () => {
  it('all 12 .ts modules and .mjs shims import cleanly with identical export names', async () => {
    for (const base of MODULES) {
      const tsMod = await import(`../../packages/gem-runtime/gem/${base}.ts`);
      const mjsMod = await import(`../../packages/gem-runtime/gem/${base}.mjs`);
      const tsKeys = Object.keys(tsMod).sort();
      const mjsKeys = Object.keys(mjsMod).sort();
      assert.deepEqual(
        mjsKeys,
        tsKeys,
        `Export mismatch between ${base}.mjs and ${base}.ts`,
      );
      for (const k of tsKeys) {
        assert.equal(
          mjsMod[k],
          tsMod[k],
          `Export reference mismatch for ${base}.${k}`,
        );
      }
    }
  });
});

describe('gem-proto.ts wire codec & gRPC framing', () => {
  it('encodes and decodes varints (including negative 64-bit & bigint)', async () => {
    const proto = await import('../../packages/gem-runtime/gem/gem-proto.ts');
    for (const v of [0, 1, 127, 128, 300, 16384, 1_000_000]) {
      const buf = proto.encodeVarint(v);
      const dec = proto.decodeVarint(buf, 0);
      assert.equal(dec.value, BigInt(v));
      assert.equal(dec.next, buf.length);
    }
    const negBuf = proto.encodeVarint(-1);
    const negDec = proto.decodeVarint(negBuf, 0);
    assert.equal(negDec.value, BigInt.asUintN(64, -1n));
  });

  it('encodes and decodes fields, structs, and nested values without loss', async () => {
    const proto = await import('../../packages/gem-runtime/gem/gem-proto.ts');
    const msg = proto.encodeMessage([
      proto.fieldVarint(1, 42),
      proto.fieldString(2, 'hello-janus'),
      proto.fieldBytes(3, Buffer.from([1, 2, 3, 4])),
      proto.fieldDouble(4, 3.14159),
      proto.fieldI32(5, 0x12345678),
      proto.fieldI64(6, 9876543210n),
      proto.fieldMessage(7, [proto.fieldString(1, 'nested')]),
    ]);
    const fields = proto.decodeFields(msg);
    assert.equal(proto.getVarint(fields, 1), 42);
    assert.equal(proto.getString(fields, 2), 'hello-janus');
    assert.deepEqual(proto.getBytes(fields, 3), Buffer.from([1, 2, 3, 4]));
    assert.equal(proto.getField(fields, 4).wireType, proto.WT_I64);
    assert.ok(Math.abs(proto.getField(fields, 4).value.readDoubleLE(0) - 3.14159) < 1e-9);
    assert.equal(proto.getField(fields, 5).value.readUInt32LE(0), 0x12345678);
    assert.equal(proto.getField(fields, 6).value.readBigUInt64LE(0), 9876543210n);
    assert.equal(proto.getString(proto.decodeFields(proto.getBytes(fields, 7)), 1), 'nested');

    const obj = {
      str: 'abc',
      num: 12.5,
      ok: true,
      empty: null,
      list: [1, 'two', false, { deep: 'yes' }],
      nested: { a: 'b' },
    };
    const structBuf = proto.encodeProtoStruct(obj);
    assert.deepEqual(proto.decodeProtoStruct(structBuf), obj);
  });

  it('frames and incrementally parses split gRPC length-prefixed messages', async () => {
    const proto = await import('../../packages/gem-runtime/gem/gem-proto.ts');
    const p1 = Buffer.from('frame-one', 'utf8');
    const p2 = Buffer.from('frame-two-longer', 'utf8');
    const combined = Buffer.concat([proto.grpcFrame(p1, false), proto.grpcFrame(p2, true)]);
    const parser = new proto.GrpcFrameParser();
    const out = [];
    for (let i = 0; i < combined.length; i += 3) {
      out.push(...parser.push(combined.subarray(i, i + 3)));
    }
    assert.equal(out.length, 2);
    assert.equal(out[0].compressed, false);
    assert.deepEqual(out[0].payload, p1);
    assert.equal(out[1].compressed, true);
    assert.deepEqual(out[1].payload, p2);
  });
});

describe('gem-state.ts pure helpers & session store', () => {
  it('validates tokens, resolves models & efforts, and builds model view', async () => {
    const state = await import('../../packages/gem-runtime/gem/gem-state.ts');
    assert.equal(state.GEM_PROVIDER, 'gem');
    assert.equal(state.GEM_CONTEXT_WINDOW, 1048576);
    assert.equal(state.isGemToken('gem:acct_1'), true);
    assert.equal(state.isGemToken('gemini-web:legacy.user'), true);
    assert.equal(state.isGemToken('bad:x'), false);
    assert.equal(state.gemToken('abc'), 'gem:abc');
    assert.equal(state.gemProfileOf('gem:acct_1'), 'acct_1');
    assert.equal(state.gemProfileOf('gemini-web:legacy.user'), 'legacy.user');
    assert.equal(state.gemProfileOf('invalid'), null);
    assert.equal(state.isGemAuthor({ provider: 'gem' }), true);
    assert.equal(state.isGemAuthor({ provider: 'gemini-web' }), true);
    assert.equal(state.isGemAuthor({ provider: 'anthropic' }), false);

    assert.equal(state.resolveGemModelChoice(null, 'carbon').id, 'carbon');
    assert.equal(state.resolveGemModelChoice(null, '95a4c0abcba24364').id, 'carbon');
    assert.equal(state.resolveGemModelChoice(null, 'fast').id, 'helium');
    assert.equal(state.resolveGemModelChoice(null, 'auto').id, 'auto');
    assert.equal(state.resolveGemModelChoice(null, 'unknown').id, 'neon');

    assert.equal(state.resolveGemEffortChoice('medium').level, 4);
    assert.equal(state.resolveGemEffortChoice('LOW').level, 1);
    assert.equal(state.resolveGemEffortChoice('invalid').id, 'high');

    const autoView = state.gemModelView(null, 'auto', 'high');
    assert.equal(autoView.model, 'auto');
    assert.equal(autoView.effort, null);
    assert.equal(autoView.effortLabel, null);

    const neonView = state.gemModelView(null, 'neon', 'medium');
    assert.equal(neonView.model, 'neon');
    assert.equal(neonView.effort, 'medium');
    assert.equal(neonView.effortLabel, 'Medium');
  });

  it('persists and reads gem sessions in isolated temp root', async () => {
    const state = await import('../../packages/gem-runtime/gem/gem-state.ts');
    const dir = mkdtempSync(join(tmpdir(), 'gem-state-test-'));
    try {
      assert.equal(state.getGemSession(dir, 'sid-1'), null);
      state.setGemSession(dir, 'sid-1', { cid: 'c_123', rid: 'r_1', usedCtx: 420 });
      const saved = state.getGemSession(dir, 'sid-1');
      assert.equal(saved.cid, 'c_123');
      assert.equal(saved.rid, 'r_1');
      assert.equal(saved.usedCtx, 420);
      assert.equal(typeof saved.at, 'number');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('gem-client.ts protocol decoding & ToolConsentBlock parity', () => {
  it('decodes ModelResponse including ToolConsentBlock, thoughts, and span stripping', async () => {
    const proto = await import('../../packages/gem-runtime/gem/gem-proto.ts');
    const client = await import('../../packages/gem-runtime/gem/gem-client.ts');

    assert.equal(client.CLIENT_TYPE_MACOS, 21);
    assert.equal(client.TARGET_SURFACE_GEMINI_MACOS, 9);
    assert.equal(client.FEATURE_MODE_JANUS_REMY, 41);
    assert.ok(client.JANUS_LOCAL_CAPABILITIES.includes(379));

    // Construct a ModelResponse with responseId, markdown text with span tags, thoughts, completeness=2, and a ToolConsentBlock
    const consentData = proto.encodeMessage([
      proto.fieldString(1, 'workspace_tool'),
      proto.fieldString(2, 'Google Workspace'),
      proto.fieldMessage(11, [proto.fieldMessage(1, [proto.fieldString(2, 'Enable Workspace')])]),
    ]);
    const consentBlock = proto.encodeMessage([
      proto.fieldMessage(1, [proto.fieldString(3, 'gmail_ext')]),
      proto.fieldMessage(3, consentData),
    ]);
    const responseContent = proto.encodeMessage([
      proto.fieldMessage(1, [proto.fieldMessage(13, consentBlock)]),
    ]);
    const modelRespBuf = proto.encodeMessage([
      proto.fieldString(1, 'rc_999'),
      proto.fieldString(4, 'Hello [span_0](start_span)world[span_0](end_span)!'),
      proto.fieldMessage(5, responseContent),
      proto.fieldMessage(12, [proto.fieldString(1, 'Step 1 thinking')]),
      proto.fieldMessage(16, [proto.fieldString(1, 'Analyzing')]),
      proto.fieldVarint(19, 2),
    ]);

    const parsed = client.parseModelResponseBuf(modelRespBuf);
    assert.equal(parsed.responseId, 'rc_999');
    assert.equal(parsed.text, 'Hello world!');
    assert.equal(parsed.thoughts, 'Step 1 thinking');
    assert.equal(parsed.thoughtHeader, 'Analyzing');
    assert.equal(parsed.completeness, 2);
    assert.deepEqual(parsed.toolConsents, [
      { toolId: 'gmail_ext', toolName: 'Google Workspace', title: 'Enable Workspace' },
    ]);

    // Streaming partial span tag suppression
    assert.equal(client.stripJanusSpanTags('abc [span_1](start_sp', { streaming: true }), 'abc ');
    assert.equal(client.cleanSearchHint('Searching Google for $\\pi_1$ topology.'), 'π_1 topology');
    assert.equal(client.detectRequestedMode('切到云端 Linux 环境', 'task').mode, 'cloud-task');
    assert.equal(client.detectRequestedMode('切回本机 Mac 环境', 'cloud-task').mode, 'task');
  });
});

describe('gem-tools.ts & gem-runner.ts pure helpers', () => {
  it('supports LocalToolRuntime file ops in isolated temp dir and runner helpers', async () => {
    const tools = await import('../../packages/gem-runtime/gem/gem-tools.ts');
    const runner = await import('../../packages/gem-runtime/gem/gem-runner.ts');

    assert.equal(tools.MEDIA_MIMES['.png'].fileType, 1);
    assert.equal(tools.MEDIA_MIMES['.pdf'].fileType, 11);
    assert.ok(runner.estimateTokens('你好 world') > 0);

    const dir = mkdtempSync(join(tmpdir(), 'gem-tools-test-'));
    try {
      const rt = new tools.LocalToolRuntime({ cwd: dir });
      const target = join(dir, 'sample.txt');
      const wRes = await rt.execute('write_to_file', { TargetFile: target, Content: 'line1\nline2\n' });
      assert.equal(wRes.ok, true);
      const rRes = await rt.execute('view_file', { AbsolutePath: target });
      assert.equal(rRes.ok, true);
      assert.match(rRes.result.content, /1: line1/);
      const eRes = await rt.execute('replace_file_content', {
        TargetFile: target,
        TargetContent: 'line2',
        ReplacementContent: 'line2-edited',
      });
      assert.equal(eRes.ok, true);
      const lRes = await rt.execute('list_dir', { DirectoryPath: dir });
      assert.equal(lRes.ok, true);
      assert.ok(lRes.result.some((e) => e.name === 'sample.txt'));
      rt.cleanup();

      // extractUserAttachments with base64 image block
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const imgPath = join(dir, 'pic.png');
      writeFileSync(imgPath, pngBytes);
      const atts = runner.extractUserAttachments({
        message: {
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngBytes.toString('base64') } },
            { type: 'text', text: `## File: ${imgPath}` },
          ],
        },
      });
      // Same hash should be deduplicated to 1 attachment
      assert.equal(atts.length, 1);
      assert.equal(atts[0].mimeType, 'image/png');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
