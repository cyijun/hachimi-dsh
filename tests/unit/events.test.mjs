import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AcpPromptValidationError,
  acpPromptToGemEnvelope,
  createGemEventMapper,
  reconstructTextFromPatch,
} from '../../packages/dsh-hachimi/events.mjs';

const TINY_PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');

describe('events.mjs: ACP multimodal prompt -> gem-runner envelope', () => {
  it('maps text, canonical base64 image, and resource_link blocks', () => {
    const env = acpPromptToGemEnvelope([
      { type: 'text', text: 'Inspect this screenshot:' },
      { type: 'image', mimeType: 'image/png', data: TINY_PNG_B64 },
      { type: 'resource_link', name: 'spec.md', uri: 'file:///tmp/spec.md' },
    ]);

    assert.equal(env.type, 'user');
    assert.equal(env.message.role, 'user');
    assert.equal(env.message.content.length, 3);
    assert.deepEqual(env.message.content[0], { type: 'text', text: 'Inspect this screenshot:' });
    assert.deepEqual(env.message.content[1], {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: TINY_PNG_B64 },
    });
    assert.match(env.message.content[2].text, /\[resource_link name="spec\.md" uri="file:\/\/\/tmp\/spec\.md"\]/);
  });

  it('rejects empty prompts, unsupported MIME types, non-canonical base64, and audio blocks', () => {
    assert.throws(() => acpPromptToGemEnvelope([]), AcpPromptValidationError);
    assert.throws(() => acpPromptToGemEnvelope([{ type: 'text', text: '   ' }]), AcpPromptValidationError);
    assert.throws(
      () => acpPromptToGemEnvelope([{ type: 'image', mimeType: 'image/svg+xml', data: TINY_PNG_B64 }]),
      AcpPromptValidationError,
    );
    assert.throws(
      () => acpPromptToGemEnvelope([{ type: 'image', mimeType: 'image/png', data: 'not valid base64!!' }]),
      AcpPromptValidationError,
    );
    assert.throws(
      () => acpPromptToGemEnvelope([{ type: 'audio', mimeType: 'audio/wav', data: TINY_PNG_B64 }]),
      AcpPromptValidationError,
    );
  });
});

describe('events.mjs: gem-runner events -> ACP session/update notifications', () => {
  it('maps thought deltas, text deltas, deduplicates committed streamed messages, and maps usage', () => {
    const mapper = createGemEventMapper();
    assert.deepEqual(
      mapper.mapEvent({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1' } } }),
      [],
    );
    const th = mapper.mapEvent({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'planning...' } },
    });
    assert.deepEqual(th, [
      { sessionUpdate: 'agent_thought_chunk', messageId: 'm1', content: { type: 'text', text: 'planning...' } },
    ]);

    const tx = mapper.mapEvent({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } },
    });
    assert.deepEqual(tx, [
      { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text: 'hello' } },
    ]);

    mapper.mapEvent({ type: 'stream_event', event: { type: 'message_stop' } });

    // Committed assistant with same message ID is deduplicated (no duplicate text!)
    const dup = mapper.mapEvent({
      type: 'assistant',
      message: { id: 'm1', content: [{ type: 'thinking', thinking: 'planning...' }, { type: 'text', text: 'hello' }] },
    });
    assert.deepEqual(dup, []);

    // Usage update
    const usage = mapper.mapEvent({
      type: 'opusex_usage_update',
      usage: { input_tokens: 100, output_tokens: 50 },
      contextWindow: 1048576,
    });
    assert.deepEqual(usage, [{ sessionUpdate: 'usage_update', used: 150, size: 1048576 }]);
  });

  it('maps Edit structuredPatch hunks into ACP diff content and WebSearch into fetch tool cards', () => {
    const mapper = createGemEventMapper();
    const editStart = mapper.mapEvent({
      type: 'assistant',
      message: {
        id: 'm2',
        content: [{ type: 'tool_use', id: 'toolu_edit1', name: 'Edit', input: { file_path: '/tmp/a.js' } }],
      },
    });
    assert.equal(editStart[0].sessionUpdate, 'tool_call');
    assert.equal(editStart[0].kind, 'edit');
    assert.deepEqual(editStart[0].locations, [{ path: '/tmp/a.js' }]);

    const orig = 'line1\noldLine\nline3\n';
    const patch = [{ oldStart: 1, oldLines: 3, newStart: 1, newLines: 3, lines: [' line1', '-oldLine', '+newLine', ' line3'] }];
    assert.equal(reconstructTextFromPatch(orig, patch), 'line1\nnewLine\nline3\n');

    const editEnd = mapper.mapEvent({
      type: 'user',
      tool_use_result: { type: 'update', filePath: '/tmp/a.js', originalFile: orig, structuredPatch: patch },
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_edit1', content: 'ok', is_error: false }],
      },
    });
    assert.equal(editEnd[0].sessionUpdate, 'tool_call_update');
    assert.equal(editEnd[0].status, 'completed');
    assert.equal(editEnd[0].content[0].type, 'diff');
    assert.equal(editEnd[0].content[0].oldText, orig);
    assert.equal(editEnd[0].content[0].newText, 'line1\nnewLine\nline3\n');

    // WebSearch card
    const wsStart = mapper.mapEvent({
      type: 'assistant',
      message: {
        id: 'm3',
        content: [{ type: 'tool_use', id: 'toolu_ws1', name: 'WebSearch', input: { query: 'ACP spec' } }],
      },
    });
    assert.equal(wsStart[0].kind, 'fetch');
    assert.match(wsStart[0].title, /WebSearch: ACP spec/);

    const wsEnd = mapper.mapEvent({
      type: 'user',
      web_search_query: 'ACP spec',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_ws1', content: 'Found 3 results', is_error: false }],
      },
    });
    assert.equal(wsEnd[0].status, 'completed');
    assert.match(wsEnd[0].content[0].content.text, /\[WebSearch\] ACP spec/);
  });

  it('maps raw status/narration and thinking events into deduplicated agent_thought_chunk updates with messageId', () => {
    const mapper = createGemEventMapper();

    // Generic spinner alone is filtered out
    assert.deepEqual(mapper.mapEvent({ type: 'status', text: 'Running command', toolLabel: 'Running command' }), []);

    // Structured status produces agent_thought_chunk with non-empty messageId
    const s1 = mapper.mapEvent({
      type: 'status',
      title: 'Workspace Check',
      subtitle: 'Inspecting repository files',
      narration: 'Reading configuration files',
      goalStepText: 'Inspect config',
      goalStepStatus: 1,
      stepTitle: 'Opening package.json',
      text: 'Reading configuration files',
      toolLabel: 'Viewing file',
    });
    assert.equal(s1.length, 1);
    assert.equal(s1[0].sessionUpdate, 'agent_thought_chunk');
    assert.ok(typeof s1[0].messageId === 'string' && s1[0].messageId.length > 0);
    assert.match(s1[0].content.text, /Workspace Check — Inspecting repository files/);
    assert.match(s1[0].content.text, /Reading configuration files/);

    // Duplicate status is deduplicated
    assert.deepEqual(
      mapper.mapEvent({
        type: 'status',
        narration: 'Reading configuration files',
        goalStepText: 'Inspect config',
        stepTitle: 'Opening package.json',
      }),
      [],
    );

    // Tool call resets thought messageId boundary so post-tool thinking gets a new messageId
    const tool = mapper.mapEvent({ type: 'tool_start', callId: 'c1', name: 'view_file', args: { AbsolutePath: '/tmp/x' } });
    assert.equal(tool[0].sessionUpdate, 'tool_call');

    const postThink = mapper.mapEvent({ type: 'thinking', delta: 'Recovered post-tool thought' });
    assert.equal(postThink.length, 1);
    assert.equal(postThink[0].sessionUpdate, 'agent_thought_chunk');
    assert.ok(typeof postThink[0].messageId === 'string' && postThink[0].messageId.length > 0);
    assert.notEqual(postThink[0].messageId, s1[0].messageId);
    assert.equal(postThink[0].content.text, 'Recovered post-tool thought');
  });
});
