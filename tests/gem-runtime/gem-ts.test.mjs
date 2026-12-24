import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

  it('preserves narration, goalStepText, title, subtitle alongside step1 in parseStatusUpdateBuf and deduplicates thoughts', async () => {
    const proto = await import('../../packages/gem-runtime/gem/gem-proto.ts');
    const client = await import('../../packages/gem-runtime/gem/gem-client.ts');

    const step1Buf = proto.encodeMessage([
      proto.fieldString(1, 'Inspecting package.json scripts'),
      proto.fieldVarint(4, 1),
      proto.fieldString(5, 'Viewing file'),
      proto.fieldString(9, 'step_1'),
      proto.fieldString(10, 'call_1'),
    ]);
    const step3Buf = proto.encodeMessage([
      proto.fieldVarint(2, 1),
      proto.fieldString(3, 'Check repository test scripts'),
    ]);
    const remyStateBuf = proto.encodeMessage([
      proto.fieldMessage(1, step1Buf),
      proto.fieldMessage(3, step3Buf),
      proto.fieldString(4, 'Reading package.json to see how tests are configured.'),
      proto.fieldString(9, 'Test Script Audit'),
      proto.fieldString(10, 'Verifying package scripts'),
    ]);
    const statusBuf = proto.encodeMessage([proto.fieldMessage(13, remyStateBuf)]);
    const parsed = client.parseStatusUpdateBuf(statusBuf);

    assert.ok(parsed);
    assert.equal(parsed.narration, 'Reading package.json to see how tests are configured.');
    assert.equal(parsed.goalStepText, 'Check repository test scripts');
    assert.equal(parsed.goalStepStatus, 1);
    assert.equal(parsed.stepTitle, 'Inspecting package.json scripts');
    assert.equal(parsed.title, 'Test Script Audit');
    assert.equal(parsed.subtitle, 'Verifying package scripts');
    assert.equal(parsed.text, 'Reading package.json to see how tests are configured.');

    // Fallback narration from f13.f6.f1 when f13.f4 is empty
    const f6Status = client.parseStatusUpdateBuf(
      proto.encodeMessage([
        proto.fieldMessage(13, [
          proto.fieldMessage(6, [proto.fieldString(1, 'Fallback narration via f6')]),
        ]),
      ]),
    );
    assert.equal(f6Status?.narration, 'Fallback narration via f6');

    // Formatter deduplication, incremental narration, and spinner suppression
    const fmt = client.createStatusThoughtFormatter();
    assert.equal(fmt.format({ text: 'Running command', toolLabel: 'Running command' }), '');
    const c1 = fmt.format({
      title: 'Test Script Audit',
      subtitle: 'Verifying package scripts',
      narration: 'Reading package.json',
      goalStepText: 'Check repository test scripts',
      goalStepStatus: 1,
      stepTitle: 'Inspecting package.json scripts',
    });
    assert.match(c1, /Test Script Audit — Verifying package scripts/);
    assert.match(c1, /Reading package\.json/);
    assert.match(c1, /Check repository test scripts/);
    assert.match(c1, /Inspecting package\.json scripts/);

    // Exact duplicate suppressed
    assert.equal(
      fmt.format({
        title: 'Test Script Audit',
        subtitle: 'Verifying package scripts',
        narration: 'Reading package.json',
        goalStepText: 'Check repository test scripts',
        stepTitle: 'Inspecting package.json scripts',
      }),
      '',
    );

    // Prefix-extended narration emits only the incremental suffix
    const c2 = fmt.format({ narration: 'Reading package.json and lockfile.' });
    assert.equal(c2, ' and lockfile.');

    // Completed goalStepText skipped if subtitle already summarizes completion
    fmt.onMessageBoundary();
    const c3 = fmt.format({
      subtitle: 'Finished checking scripts.',
      goalStepText: 'Completed repository script check',
      goalStepStatus: 2,
    });
    assert.equal(c3, 'Finished checking scripts.');
  });

  it('decodes GetConversationTurn thoughts and encodes/decodes RECONNECT_TO_EXISTING_TURN', async () => {
    const proto = await import('../../packages/gem-runtime/gem/gem-proto.ts');
    const client = await import('../../packages/gem-runtime/gem/gem-client.ts');

    // 1. GetConversationTurn payload decoding with thoughts + thoughtHeader + text
    const mrBuf = proto.encodeMessage([
      proto.fieldString(1, 'rc_turn_42'),
      proto.fieldString(4, 'Final answer text.'),
      proto.fieldMessage(12, [proto.fieldString(1, 'Recovered thought summary')]),
      proto.fieldMessage(16, [proto.fieldString(1, 'Synthesizing')]),
      proto.fieldVarint(19, 2),
    ]);
    const getTurnPayload = proto.encodeMessage([
      proto.fieldMessage(1, [
        proto.fieldMessage(4, [proto.fieldMessage(1, mrBuf)]),
      ]),
    ]);
    const snap = client.decodeConversationTurnResponse(getTurnPayload);
    assert.ok(snap);
    assert.equal(snap.responseId, 'rc_turn_42');
    assert.equal(snap.text, 'Final answer text.');
    assert.equal(snap.thoughts, 'Recovered thought summary');
    assert.equal(snap.thoughtHeader, 'Synthesizing');
    assert.equal(snap.completeness, 2);

    // 2. ProcessQueryInitialRequest construction (attempt=0 vs attempt>=1)
    const reqMeta = proto.encodeMessage([proto.fieldString(2, 'en-US')]);
    const clientGenReq = proto.encodeMessage([proto.fieldVarint(26, 41)]);
    const contBuf = proto.encodeMessage([proto.fieldString(1, 'c_abc123')]);
    const routingBuf = proto.encodeMessage([proto.fieldString(1, 'route_tok_xyz')]);

    const init0 = proto.decodeFields(
      client.buildProcessQueryInitReq({
        reqMeta,
        turnToken: '11111111-2222-3333-4444-555555555555',
        clientGenReq,
        reconnectAttempt: 0,
        contBuf,
        routingBuf,
      }),
    );
    assert.equal(proto.getVarint(init0, 7, 0), 1);
    assert.equal(proto.getVarint(init0, 8, 0), 1);
    assert.equal(proto.getBytes(init0, 6), null);
    assert.equal(proto.getField(init0, 9), null);
    assert.equal(proto.getBytes(init0, 11), null);
    assert.ok(proto.getBytes(init0, 1001));
    assert.ok(proto.getBytes(init0, 1004) !== null);

    const init2 = proto.decodeFields(
      client.buildProcessQueryInitReq({
        reqMeta,
        turnToken: '11111111-2222-3333-4444-555555555555',
        clientGenReq,
        reconnectAttempt: 2,
        contBuf,
        routingBuf,
      }),
    );
    assert.equal(proto.getVarint(init2, 7, 0), 1);
    assert.equal(proto.getVarint(init2, 8, 0), 2);
    assert.equal(proto.getVarint(init2, 9, 0), 2);
    assert.equal(proto.getString(proto.decodeFields(proto.getBytes(init2, 2)), 1), '11111111-2222-3333-4444-555555555555');
    assert.equal(proto.getString(proto.decodeFields(proto.getBytes(init2, 6)), 1), 'c_abc123');
    assert.equal(proto.getString(proto.decodeFields(proto.getBytes(init2, 11)), 1), 'route_tok_xyz');

    // 3. Reconnect status decoding from ext1000 & gRPC 9 ResQue errors
    assert.deepEqual(
      client.parseProcessQueryReconnectStatus(proto.encodeMessage([proto.fieldVarint(2, 1)])),
      { reconnectStatus: 1, errorKind: 'none' },
    );
    assert.deepEqual(
      client.parseProcessQueryReconnectStatus(proto.encodeMessage([proto.fieldVarint(2, 2)])),
      { reconnectStatus: 2, errorKind: 'session_not_found' },
    );
    assert.deepEqual(
      client.parseProcessQueryReconnectStatus(proto.encodeMessage([proto.fieldVarint(2, 3)])),
      { reconnectStatus: 3, errorKind: 'already_completed' },
    );
    assert.deepEqual(
      client.parseProcessQueryReconnectStatus(null, 9, 'ResQue: reconnect requested but turn has already completed.'),
      { reconnectStatus: 3, errorKind: 'already_completed' },
    );
    assert.deepEqual(
      client.parseProcessQueryReconnectStatus(null, 9, 'BardErrorCode::RECONNECT_SESSION_UNKNOWN: no session found'),
      { reconnectStatus: 2, errorKind: 'session_not_found' },
    );
    assert.deepEqual(
      client.parseProcessQueryReconnectStatus(null, 9, 'LiveFailedPreconditionException: Prefetch response for unknown prefetchId'),
      { reconnectStatus: 0, errorKind: 'prefetch_mismatch' },
    );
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

  it('launchGem forwards conversation_id, converts status & recovered thoughts to thinking_delta, and resumes via initialConv', async () => {
    const auth = await import('../../packages/gem-runtime/gem/gem-auth.ts');
    const runner = await import('../../packages/gem-runtime/gem/gem-runner.ts');

    const root = mkdtempSync(join(tmpdir(), 'gem-runner-unit-'));
    const cwd = join(root, 'cwd');
    mkdirSync(cwd, { recursive: true });
    try {
      auth.writeGemAuth(root, 'tester@example.com', {
        account: 'tester@example.com',
        egressId: 'test-egress',
        refreshToken: 'dummy-refresh',
        accessToken: 'dummy-access',
        expiresAt: Date.now() + 3600_000,
      });

      const emitted = [];
      const seenTurns = [];
      const child = runner.launchGem({
        root,
        cwd,
        sessionId: 'acp-unit-1',
        resume: true,
        initialConv: { cid: 'c_prev_1', rid: 'r_prev_1', rcid: 'rc_prev_1' },
        officialAuth: { accountEmail: 'tester@example.com', egressId: 'test-egress', gemModel: 'neon', gemEffort: 'high' },
        onEvent(ev) {
          emitted.push(ev);
        },
        runTurnImpl: async (opts) => {
          seenTurns.push({
            conversationId: opts.conversationId,
            parentRequestId: opts.parentRequestId,
            parentResponseId: opts.parentResponseId,
          });
          opts.onEvent?.({ type: 'conversation_id', conversationId: 'c_live_99', requestId: 'r_live_99', responseId: '' });
          opts.onEvent?.({
            type: 'status',
            text: 'Checking repo layout',
            toolLabel: 'Viewing file',
            title: 'Repo Audit',
            subtitle: 'Scanning workspace files',
            narration: 'Checking repo layout',
            goalStepText: 'Inspect repository structure',
            goalStepStatus: 1,
            stepTitle: 'Reading package.json',
          });
          // Duplicate status should be deduplicated
          opts.onEvent?.({
            type: 'status',
            text: 'Checking repo layout',
            toolLabel: 'Viewing file',
            narration: 'Checking repo layout',
          });
          opts.onEvent?.({ type: 'tool_start', callId: 'call_1', name: 'view_file', args: { AbsolutePath: join(cwd, 'a.txt') } });
          opts.onEvent?.({ type: 'tool_end', callId: 'call_1', name: 'view_file', ok: true, result: { content: 'ok' } });
          // Recovered thought from GetConversationTurn
          opts.onEvent?.({ type: 'thinking', delta: 'Post-tool recovered thought', full: 'Post-tool recovered thought', header: 'Reviewing' });
          opts.onEvent?.({ type: 'text_delta', delta: 'All checks passed.', full: 'All checks passed.' });
          return {
            text: 'All checks passed.',
            thoughts: 'Post-tool recovered thought',
            conversationId: 'c_live_99',
            requestId: 'r_live_99',
            responseId: 'rc_live_99',
            model: 'Neon High',
            exitIp: '203.0.113.1',
            toolConsents: [],
          };
        },
      });

      await new Promise((resolveDone, rejectDone) => {
        const timer = setTimeout(() => rejectDone(new Error('launchGem turn timed out')), 5000);
        const orig = child.startTurn;
        void orig;
        const poll = setInterval(() => {
          if (emitted.some((e) => e.type === 'result')) {
            clearInterval(poll);
            clearTimeout(timer);
            resolveDone();
          }
        }, 20);
        child.startTurn({ type: 'user', message: { role: 'user', content: 'run check' } });
      });
      child.close();

      // Resumed from initialConv even without pre-existing gem-sessions.json entry
      assert.deepEqual(seenTurns[0], {
        conversationId: 'c_prev_1',
        parentRequestId: 'r_prev_1',
        parentResponseId: 'rc_prev_1',
      });

      // conversation_id events forwarded to host (both mid-turn and final responseId update)
      const convEvents = emitted.filter((e) => e.type === 'conversation_id');
      assert.ok(convEvents.length >= 2);
      assert.equal(convEvents[0].conversationId, 'c_live_99');
      assert.equal(convEvents[0].requestId, 'r_live_99');
      assert.equal(convEvents.at(-1).responseId, 'rc_live_99');

      // Status & recovered thoughts converted into stream_event thinking_delta blocks separated by tool call
      const thinkingDeltas = emitted
        .filter((e) => e.type === 'stream_event' && e.event?.type === 'content_block_delta' && e.event?.delta?.type === 'thinking_delta')
        .map((e) => e.event.delta.thinking);
      assert.equal(thinkingDeltas.length, 2);
      assert.match(thinkingDeltas[0], /Repo Audit — Scanning workspace files/);
      assert.match(thinkingDeltas[0], /Checking repo layout/);
      assert.match(thinkingDeltas[0], /Inspect repository structure/);
      assert.match(thinkingDeltas[0], /Reading package\.json/);
      assert.equal(thinkingDeltas[1], 'Post-tool recovered thought');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
