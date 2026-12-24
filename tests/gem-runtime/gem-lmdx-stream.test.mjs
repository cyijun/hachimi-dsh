import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createGemEventMapper } from '../../packages/dsh-hachimi/events.mjs';
import { writeActiveAccount, writeGemAuth } from '../../packages/gem-runtime/gem/gem-auth.ts';
import {
  composeResponseWithMediaAndArtifacts,
  diffStreamTextTransition,
  LMDX_CONTENT_PLACEHOLDER_RE,
  stripActionCardPlaceholderLines,
  trimTextBeforePendingPlaceholder,
} from '../../packages/gem-runtime/gem/gem-client.ts';
import { computeAppendOnlyTailDelta, launchGem } from '../../packages/gem-runtime/gem/gem-runner.ts';

let tempRoot;
let workDir;

before(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'hachimi-lmdx-stream-'));
  workDir = join(tempRoot, 'cwd');
  writeGemAuth(tempRoot, 'test-lmdx@example.com', {
    account: 'test-lmdx@example.com',
    egressId: 'test-egress',
    refreshToken: 'dummy-refresh-token',
    accessToken: 'dummy-access-token',
    expiresAt: Date.now() + 3600_000,
  });
  writeActiveAccount(tempRoot, 'test-lmdx@example.com');
});

after(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true });
});

async function runSingleTurnWithEvents(runTurnImpl) {
  const runnerEvents = [];
  const mapper = createGemEventMapper({ cwd: workDir });
  const acpUpdates = [];

  let resolveResult;
  const resultPromise = new Promise((resolve) => {
    resolveResult = resolve;
  });

  const child = launchGem({
    root: tempRoot,
    cwd: workDir,
    sessionId: `sid_${Math.random().toString(36).slice(2, 10)}`,
    officialAuth: { account: 'test-lmdx@example.com', egressId: 'test-egress' },
    runTurnImpl,
    onEvent(ev) {
      runnerEvents.push(ev);
      acpUpdates.push(...mapper.mapEvent(ev));
      if (ev.type === 'result') resolveResult(ev);
    },
  });

  try {
    await child.startTurn({
      type: 'user',
      uuid: 'u_lmdx_1',
      message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    });
    await resultPromise;
  } finally {
    child.close();
  }

  const msgChunks = acpUpdates.filter((u) => u.sessionUpdate === 'agent_message_chunk');
  const messageIds = [...new Set(msgChunks.map((u) => u.messageId))];
  const combinedText = msgChunks.map((u) => u.content?.text || '').join('');
  return { runnerEvents, acpUpdates, msgChunks, messageIds, combinedText };
}

describe('gem-client.ts: lmdx_content placeholder stripping & stream transition hygiene', () => {
  it('strips standalone, inline bare, backtick, and Markdown link/image lmdx_content URLs while preserving normal prose & lh3 links', () => {
    const sample = [
      'http://googleusercontent.com/lmdx_content/OPENING_TOK_01',
      '',
      '第一段正常内容。',
      '',
      'http://googleusercontent.com/lmdx_content/ROTATING_tok-123_abc==',
      '',
      '行内裸链前 https://googleusercontent.com/lmdx_content/INLINE_99 行内裸链后。',
      '反引号包裹前 `http://googleusercontent.com/lmdx_content/BT_77` 反引号包裹后。',
      '链接包裹前 [卡片标题](https://googleusercontent.com/lmdx_content/MD_LINK_1) 链接包裹后。',
      '图片包裹前 ![富卡片](http://googleusercontent.com/lmdx_content/MD_IMG_2) 图片包裹后。',
      '保留正常 CDN：https://lh3.googleusercontent.com/public/avatar.png',
      '',
      'https://googleusercontent.com/lmdx_content/TRAILING_TOK_99',
    ].join('\n');

    assert.equal(LMDX_CONTENT_PLACEHOLDER_RE.test(sample), true);
    LMDX_CONTENT_PLACEHOLDER_RE.lastIndex = 0;

    const stripped = stripActionCardPlaceholderLines(sample);
    assert.ok(!stripped.includes('lmdx_content'), `Leaked lmdx_content: ${stripped}`);
    assert.ok(stripped.includes('第一段正常内容。'));
    assert.ok(stripped.includes('行内裸链前 行内裸链后。'));
    assert.ok(stripped.includes('反引号包裹前 反引号包裹后。'));
    assert.ok(stripped.includes('链接包裹前 链接包裹后。'));
    assert.ok(stripped.includes('图片包裹前 图片包裹后。'));
    assert.ok(stripped.includes('https://lh3.googleusercontent.com/public/avatar.png'));

    const composed = composeResponseWithMediaAndArtifacts(sample, [], []);
    assert.equal(composed, stripped);
  });

  it('holds back split half-formed lmdx_content URLs (bare & Markdown-wrapped) during streaming without leaking fragments', () => {
    const frames = [
      '第一段说明。\n\n',
      '第一段说明。\n\nhttp://googleuser',
      '第一段说明。\n\nhttp://googleusercontent.com/lmdx_con',
      '第一段说明。\n\nhttp://googleusercontent.com/lmdx_content/',
      '第一段说明。\n\nhttp://googleusercontent.com/lmdx_content/RAND_A1',
      '第一段说明。\n\nhttp://googleusercontent.com/lmdx_content/RAND_A2\n\n第二段继续。',
      '第一段说明。\n\nhttp://googleusercontent.com/lmdx_content/RAND_A3\n\n第二段继续。 ![card](http://googleusercontent.com/lmdx_con',
      '第一段说明。\n\nhttp://googleusercontent.com/lmdx_content/RAND_A4\n\n第二段继续。 ![card](http://googleusercontent.com/lmdx_content/RAND_B1) 结尾完成。',
    ];

    let lastText = '';
    const clientEvents = [];
    for (const raw of frames) {
      const safe = trimTextBeforePendingPlaceholder(raw);
      assert.ok(!safe.includes('googleusercontent.com'), `Leaked URL fragment in frame: ${safe}`);
      assert.ok(!safe.includes('![card]('), `Leaked unclosed markdown wrapper in frame: ${safe}`);
      if (safe) {
        const tr = diffStreamTextTransition(lastText, safe);
        if (tr.action === 'delta') {
          lastText = tr.full;
          clientEvents.push({ type: 'text_delta', delta: tr.delta, full: tr.full });
        } else if (tr.action === 'replace') {
          lastText = tr.full;
          clientEvents.push({ type: 'text_replace', full: tr.full });
        }
      }
    }

    assert.equal(clientEvents.filter((e) => e.type === 'text_replace').length, 0);
    assert.equal(clientEvents.map((e) => e.delta).join(''), '第一段说明。\n\n第二段继续。 结尾完成。');
  });
});

describe('gem-client.ts + gem-runner.ts + events.mjs: end-to-end anti-duplication regressions', () => {
  it('50-frame streaming with rotating mid-text lmdx_content + growing tail + final trailing lmdx_content produces 1 messageId, full text, 0 leaks, 0 text_replace', async () => {
    const clientEventsEmitted = [];
    const expectedTailParts = Array.from({ length: 50 }, (_, i) => `第${i + 1}步进展完成；`);
    const expectedFullClean = `开头总览段落。\n\n${expectedTailParts.join('')}`;

    const res = await runSingleTurnWithEvents(async ({ onEvent }) => {
      let lastText = '';
      let rawLastText = '';
      let grownTail = '';

      for (let i = 0; i < 50; i++) {
        grownTail += expectedTailParts[i];
        const midToken = `ROT_${String(i).padStart(2, '0')}_${Math.random().toString(36).slice(2, 10)}=`;
        const trailingCard = i === 49 ? '\n\nhttp://googleusercontent.com/lmdx_content/FINAL_CARD_Z99==' : '';
        rawLastText = `开头总览段落。\n\nhttp://googleusercontent.com/lmdx_content/${midToken}\n\n${grownTail}${trailingCard}`;

        const streamSafe = trimTextBeforePendingPlaceholder(rawLastText);
        if (streamSafe) {
          const tr = diffStreamTextTransition(lastText, streamSafe);
          if (tr.action === 'delta') {
            lastText = tr.full;
            const ev = { type: 'text_delta', delta: tr.delta, full: tr.full };
            clientEventsEmitted.push(ev);
            onEvent?.(ev);
          } else if (tr.action === 'replace') {
            lastText = tr.full;
            const ev = { type: 'text_replace', full: tr.full };
            clientEventsEmitted.push(ev);
            onEvent?.(ev);
          }
        }
      }

      // Mirror gem-client turn_done finalization (composeResponseWithMediaAndArtifacts trims trailing whitespace)
      const cleanedFinalText = composeResponseWithMediaAndArtifacts(rawLastText, [], []);
      const finalTr = diffStreamTextTransition(lastText, cleanedFinalText);
      if (finalTr.action === 'delta') {
        lastText = finalTr.full;
        const ev = { type: 'text_delta', delta: finalTr.delta, full: finalTr.full };
        clientEventsEmitted.push(ev);
        onEvent?.(ev);
      } else if (finalTr.action === 'replace') {
        lastText = finalTr.full;
        const ev = { type: 'text_replace', full: finalTr.full };
        clientEventsEmitted.push(ev);
        onEvent?.(ev);
      }

      return {
        text: cleanedFinalText,
        thoughts: '',
        conversationId: 'c_lmdx_50',
        requestId: 'r_lmdx_50',
        responseId: 'rc_lmdx_50',
        model: 'neon',
        exitIp: '127.0.0.1',
        toolConsents: [],
      };
    });

    assert.equal(clientEventsEmitted.filter((e) => e.type === 'text_replace').length, 0);
    assert.equal(res.messageIds.length, 1, `Expected 1 assistant messageId, got ${res.messageIds.length}`);
    assert.ok(!res.combinedText.includes('lmdx_content'), 'Must not leak lmdx_content URL');
    assert.equal(res.combinedText.trim(), expectedFullClean);
  });

  it('split half-formed lmdx_content across frames stays in 1 assistant message with zero fragment leakage', async () => {
    const frames = [
      '报告摘要：\n\n',
      '报告摘要：\n\nhttp://googleusercontent.com/lmdx_con',
      '报告摘要：\n\nhttp://googleusercontent.com/lmdx_content/TOKEN_HALF_1\n\n结论：全部通过。',
    ];

    const res = await runSingleTurnWithEvents(async ({ onEvent }) => {
      let lastText = '';
      for (const raw of frames) {
        const streamSafe = trimTextBeforePendingPlaceholder(raw);
        if (streamSafe) {
          const tr = diffStreamTextTransition(lastText, streamSafe);
          if (tr.action === 'delta') {
            lastText = tr.full;
            onEvent?.({ type: 'text_delta', delta: tr.delta, full: tr.full });
          } else if (tr.action === 'replace') {
            lastText = tr.full;
            onEvent?.({ type: 'text_replace', full: tr.full });
          }
        }
      }
      const cleaned = composeResponseWithMediaAndArtifacts(frames.at(-1), [], []);
      return {
        text: cleaned,
        thoughts: '',
        conversationId: 'c_half_1',
        requestId: 'r_half_1',
        responseId: 'rc_half_1',
        model: 'neon',
        exitIp: '127.0.0.1',
        toolConsents: [],
      };
    });

    assert.equal(res.messageIds.length, 1);
    assert.ok(!res.combinedText.includes('lmdx_con'));
    assert.equal(res.combinedText, '报告摘要：\n\n结论：全部通过。');
  });

  it('turn_done trimming trailing \\n\\n emits 0 text_replace and produces only 1 assistant message', async () => {
    const streamedWithTrailingBlank = '正文已经完整输出。\n\n';
    const trimmedFinal = '正文已经完整输出。';

    assert.deepEqual(diffStreamTextTransition(streamedWithTrailingBlank, trimmedFinal), { action: 'noop' });
    assert.equal(computeAppendOnlyTailDelta(streamedWithTrailingBlank, trimmedFinal), '');

    const res = await runSingleTurnWithEvents(async ({ onEvent }) => {
      onEvent?.({ type: 'text_delta', delta: streamedWithTrailingBlank, full: streamedWithTrailingBlank });
      // Even if a stray whitespace-trimmed text_replace arrived, gem-runner must silently skip it
      onEvent?.({ type: 'text_replace', full: trimmedFinal });
      return {
        text: trimmedFinal,
        thoughts: '',
        conversationId: 'c_trim_1',
        requestId: 'r_trim_1',
        responseId: 'rc_trim_1',
        model: 'neon',
        exitIp: '127.0.0.1',
        toolConsents: [],
      };
    });

    assert.equal(res.messageIds.length, 1);
    assert.equal(res.combinedText, streamedWithTrailingBlank);
  });

  it('defensive non-prefix text_replace (unknown mid-text mutation + growing tail) keeps 1 messageId, never duplicates prefix, and preserves all new tail chunks', async () => {
    const res = await runSingleTurnWithEvents(async ({ onEvent }) => {
      const f0 = '前置说明 [UNKNOWN_ROT_001]\n\n核心正文第一句。';
      const f1 = '前置说明 [UNKNOWN_ROT_002]\n\n核心正文第一句。追加第二句。';
      const f2 = '前置说明 [UNKNOWN_ROT_003]\n\n核心正文第一句。追加第二句。'; // rotation with zero growth
      const f3 = '前置说明 [UNKNOWN_ROT_004]\n\n核心正文第一句。追加第二句。最终第三句！';

      onEvent?.({ type: 'text_delta', delta: f0, full: f0 });
      onEvent?.({ type: 'text_replace', full: f1 });
      onEvent?.({ type: 'text_replace', full: f2 });
      onEvent?.({ type: 'text_replace', full: f3 });

      return {
        text: f3,
        thoughts: '',
        conversationId: 'c_def_1',
        requestId: 'r_def_1',
        responseId: 'rc_def_1',
        model: 'neon',
        exitIp: '127.0.0.1',
        toolConsents: [],
      };
    });

    assert.equal(res.messageIds.length, 1, `Expected 1 messageId, got ${res.messageIds.length}`);
    assert.equal(res.combinedText, '前置说明 [UNKNOWN_ROT_001]\n\n核心正文第一句。追加第二句。最终第三句！');
    assert.equal(res.combinedText.split('前置说明').length - 1, 1, 'Prefix must appear only once');
  });

  it('turn_done real appended suffix (e.g. materialized image link) appends ONLY the suffix in the same messageId without re-sending body', async () => {
    // 1. Direct diffStreamTextTransition check when trailing whitespace differs slightly
    assert.deepEqual(
      diffStreamTextTransition('图已生成：\n\n', '图已生成：\n\n![cat](/tmp/cat.png)'),
      { action: 'delta', delta: '![cat](/tmp/cat.png)', full: '图已生成：\n\n![cat](/tmp/cat.png)' },
    );
    assert.deepEqual(
      diffStreamTextTransition('图已生成：\n\n\n', '图已生成：\n\n![cat](/tmp/cat.png)'),
      { action: 'delta', delta: '![cat](/tmp/cat.png)', full: '图已生成：\n\n![cat](/tmp/cat.png)' },
    );

    // 2. End-to-end launchGem turn where res.text appends a media link after streamed body
    const res = await runSingleTurnWithEvents(async ({ onEvent }) => {
      onEvent?.({ type: 'text_delta', delta: '图片生成完成：\n\n', full: '图片生成完成：\n\n' });
      return {
        text: '图片生成完成：\n\n![Gemini Generated Image](/Users/USER/Pictures/hachimi-share/gem-gen/cat.png)',
        thoughts: '',
        conversationId: 'c_media_1',
        requestId: 'r_media_1',
        responseId: 'rc_media_1',
        model: 'neon',
        exitIp: '127.0.0.1',
        toolConsents: [],
      };
    });

    assert.equal(res.messageIds.length, 1);
    assert.equal(res.msgChunks.length, 2);
    assert.equal(res.msgChunks[0].content.text, '图片生成完成：\n\n');
    assert.equal(
      res.msgChunks[1].content.text,
      '![Gemini Generated Image](/Users/USER/Pictures/hachimi-share/gem-gen/cat.png)',
    );
    assert.equal(
      res.combinedText,
      '图片生成完成：\n\n![Gemini Generated Image](/Users/USER/Pictures/hachimi-share/gem-gen/cat.png)',
    );
  });
});
