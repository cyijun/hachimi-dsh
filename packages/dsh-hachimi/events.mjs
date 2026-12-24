import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createStatusThoughtFormatter,
  mapToolInputForHachimi,
  mapToolNameForHachimi,
  MEDIA_MIMES,
} from '../gem-runtime/index.ts';

export const SUPPORTED_IMAGE_MIME_TYPES = Object.freeze([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

const CANONICAL_BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export class AcpPromptValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AcpPromptValidationError';
  }
}

function validateImageBlock(block) {
  if (!SUPPORTED_IMAGE_MIME_TYPES.includes(block.mimeType)) {
    throw new AcpPromptValidationError(
      `image mimeType must be one of ${SUPPORTED_IMAGE_MIME_TYPES.join(', ')}`,
    );
  }
  if (typeof block.data !== 'string' || !block.data.length || !CANONICAL_BASE64.test(block.data)) {
    throw new AcpPromptValidationError('image data must be non-empty canonical base64');
  }
  const decoded = Buffer.from(block.data, 'base64');
  if (decoded.toString('base64') !== block.data) {
    throw new AcpPromptValidationError('image data must be canonical base64');
  }
  return {
    type: 'image',
    source: {
      type: 'base64',
      media_type: block.mimeType,
      data: block.data,
    },
  };
}

function formatResourceLinkBlock(block) {
  const name = String(block.name || 'resource');
  const uri = String(block.uri || '');
  const lines = [`[resource_link name=${JSON.stringify(name)} uri=${JSON.stringify(uri)}]`];
  if (uri.startsWith('file://')) {
    try {
      const localPath = fileURLToPath(uri);
      const ext = extname(localPath).toLowerCase();
      if (MEDIA_MIMES[ext] && existsSync(localPath)) {
        lines.push(`## ${name}: ${localPath}`);
      }
    } catch {}
  }
  return `\n${lines.join('\n')}\n`;
}

/**
 * Convert ACP `session/prompt` content blocks (`text`, `image`, `resource_link`)
 * into a Janus `gem-runner` `UserMessageEnvelope`.
 */
export function acpPromptToGemEnvelope(promptBlocks, { uuid = randomUUID() } = {}) {
  if (!Array.isArray(promptBlocks) || promptBlocks.length === 0) {
    throw new AcpPromptValidationError('prompt must be a non-empty array of content blocks');
  }

  const content = [];
  let pendingText = '';
  let hasUsableContent = false;

  const flushText = () => {
    if (!pendingText.length) return;
    if (pendingText.trim().length > 0) hasUsableContent = true;
    content.push({ type: 'text', text: pendingText });
    pendingText = '';
  };

  for (const block of promptBlocks) {
    if (!block || typeof block !== 'object') {
      throw new AcpPromptValidationError('prompt contains an invalid content block');
    }
    switch (block.type) {
      case 'text':
        if (typeof block.text !== 'string') {
          throw new AcpPromptValidationError('text block requires string text');
        }
        pendingText += block.text;
        break;
      case 'resource_link':
        pendingText += formatResourceLinkBlock(block);
        hasUsableContent = true;
        break;
      case 'image':
        flushText();
        content.push(validateImageBlock(block));
        hasUsableContent = true;
        break;
      case 'audio':
        throw new AcpPromptValidationError('audio prompt content is not supported');
      case 'resource':
        throw new AcpPromptValidationError('embedded resource prompt content is not supported');
      default:
        throw new AcpPromptValidationError(`unsupported ACP prompt content type: ${String(block.type)}`);
    }
  }
  flushText();

  if (!hasUsableContent) {
    throw new AcpPromptValidationError('empty prompt');
  }

  return {
    type: 'user',
    uuid,
    message: {
      role: 'user',
      content,
    },
  };
}

/**
 * Extract plain text from ACP prompt blocks (used for slash-command detection).
 */
export function extractPlainPromptText(promptBlocks) {
  if (!Array.isArray(promptBlocks)) return '';
  return promptBlocks
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

export function mapAcpToolKind(toolName) {
  switch (toolName) {
    case 'Read':
    case 'view_file':
    case 'read_file':
    case 'read_local_memory':
      return 'read';
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
    case 'write_to_file':
    case 'write_file':
    case 'replace_file_content':
    case 'edit_file':
    case 'multi_replace_file_content':
      return 'edit';
    case 'Bash':
    case 'run_command':
    case 'command_status':
    case 'send_command_input':
    case 'run_python':
      return 'execute';
    case 'Glob':
    case 'Grep':
    case 'list_dir':
    case 'find_by_name':
    case 'find_folders':
    case 'grep_search':
      return 'search';
    case 'WebSearch':
      return 'fetch';
    default:
      return 'other';
  }
}

function formatToolTitle(name, input) {
  const inp = input && typeof input === 'object' ? input : {};
  if (name === 'WebSearch') {
    const q = String(inp.query || '').trim();
    return q ? `WebSearch: ${q}` : 'WebSearch';
  }
  if (name === 'Bash') {
    const label = String(inp.description || inp.command || '').trim().split('\n')[0].slice(0, 100);
    return label ? `Bash: ${label}` : 'Bash';
  }
  if (name === 'Read' || name === 'Write' || name === 'Edit' || name === 'MultiEdit') {
    const fp = String(inp.file_path || inp.TargetFile || inp.AbsolutePath || inp.path || '').trim();
    return fp ? `${name}: ${fp}` : name;
  }
  if (name === 'Grep' || name === 'Glob') {
    const pat = String(inp.pattern || inp.Query || '').trim();
    return pat ? `${name}: ${pat}` : name;
  }
  return name;
}

function extractToolLocations(input) {
  const inp = input && typeof input === 'object' ? input : {};
  const fp = inp.file_path || inp.TargetFile || inp.AbsolutePath || inp.path;
  if (typeof fp !== 'string' || !fp.trim()) return undefined;
  const loc = { path: fp.trim() };
  if (Number.isInteger(inp.offset) && inp.offset > 0) loc.line = inp.offset;
  return [loc];
}

/**
 * Reconstruct updated file text by applying single/multi structuredPatch hunks
 * to `originalFile`. Falls back cleanly if a hunk cannot be aligned.
 */
export function reconstructTextFromPatch(originalFile, structuredPatch) {
  if (typeof originalFile !== 'string' || !Array.isArray(structuredPatch) || structuredPatch.length === 0) {
    return null;
  }
  const origLines = originalFile.replace(/\r\n/g, '\n').split('\n');
  const hadTrailingNewline = originalFile.endsWith('\n');
  if (hadTrailingNewline && origLines.at(-1) === '') origLines.pop();

  const out = [];
  let cursor = 0;
  for (const hunk of structuredPatch) {
    const startIdx = Math.max(0, Number(hunk.oldStart || 1) - 1);
    while (cursor < startIdx && cursor < origLines.length) {
      out.push(origLines[cursor++]);
    }
    const lines = Array.isArray(hunk.lines) ? hunk.lines : [];
    for (const line of lines) {
      if (line.startsWith(' ')) {
        out.push(line.slice(1));
        cursor++;
      } else if (line.startsWith('-')) {
        cursor++;
      } else if (line.startsWith('+')) {
        out.push(line.slice(1));
      }
    }
  }
  while (cursor < origLines.length) {
    out.push(origLines[cursor++]);
  }
  return out.join('\n') + (hadTrailingNewline ? '\n' : '');
}

export function formatStructuredPatchDiff(filePath, structuredPatch) {
  if (!Array.isArray(structuredPatch) || structuredPatch.length === 0) return '';
  const chunks = [`--- ${filePath}`, `+++ ${filePath}`];
  for (const h of structuredPatch) {
    chunks.push(`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`);
    if (Array.isArray(h.lines)) chunks.push(...h.lines);
  }
  return chunks.join('\n');
}

/**
 * Stateful per-turn mapper converting `gem-runner` / `gem-client` events into
 * ordered ACP `session/update` objects.
 */
export function createGemEventMapper({ cwd = '' } = {}) {
  let currentMessageId = null;
  let rawThoughtMessageId = null;
  const streamedMessageIds = new Set();
  const seenToolCalls = new Map(); // toolCallId -> { name, input }
  const statusFormatter = createStatusThoughtFormatter();

  const ensureThoughtMessageId = () => {
    if (currentMessageId) return currentMessageId;
    if (!rawThoughtMessageId) {
      rawThoughtMessageId = `gem_th_${randomUUID().slice(0, 12)}`;
    }
    return rawThoughtMessageId;
  };

  const resetRawThoughtBoundary = () => {
    rawThoughtMessageId = null;
    statusFormatter.onMessageBoundary();
  };

  function mapEvent(ev) {
    if (!ev || typeof ev !== 'object') return [];
    const updates = [];

    // 1. Streaming deltas from gem-runner (`stream_event`)
    if (ev.type === 'stream_event' && ev.event && typeof ev.event === 'object') {
      const se = ev.event;
      if (se.type === 'message_start') {
        resetRawThoughtBoundary();
        currentMessageId = se.message?.id || `gem_msg_${randomUUID().slice(0, 12)}`;
        streamedMessageIds.add(currentMessageId);
        return updates;
      }
      if (se.type === 'message_stop') {
        currentMessageId = null;
        resetRawThoughtBoundary();
        return updates;
      }
      if (se.type === 'content_block_delta' && se.delta) {
        if (se.delta.type === 'text_delta' && typeof se.delta.text === 'string' && se.delta.text.length > 0) {
          updates.push({
            sessionUpdate: 'agent_message_chunk',
            ...(currentMessageId ? { messageId: currentMessageId } : {}),
            content: { type: 'text', text: se.delta.text },
          });
        } else if (
          se.delta.type === 'thinking_delta' &&
          typeof se.delta.thinking === 'string' &&
          se.delta.thinking.length > 0
        ) {
          updates.push({
            sessionUpdate: 'agent_thought_chunk',
            messageId: ensureThoughtMessageId(),
            content: { type: 'text', text: se.delta.thinking },
          });
        }
      }
      return updates;
    }

    // 2. Assistant messages (tool_use cards, or unstreamed final text/thinking)
    if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
      const msgId = ev.message.id || null;
      const alreadyStreamed = Boolean(msgId && streamedMessageIds.has(msgId));
      for (const block of ev.message.content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'tool_use') {
          const toolCallId = String(block.id || `toolu_${randomUUID().slice(0, 12)}`);
          const name = String(block.name || 'tool');
          const input = block.input && typeof block.input === 'object' ? block.input : {};
          seenToolCalls.set(toolCallId, { name, input });
          const locations = extractToolLocations(input);
          updates.push({
            sessionUpdate: 'tool_call',
            toolCallId,
            title: formatToolTitle(name, input),
            kind: mapAcpToolKind(name),
            status: 'in_progress',
            rawInput: input,
            ...(locations ? { locations } : {}),
          });
        } else if (!alreadyStreamed && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
          updates.push({
            sessionUpdate: 'agent_message_chunk',
            ...(msgId ? { messageId: msgId } : {}),
            content: { type: 'text', text: block.text },
          });
        } else if (!alreadyStreamed && block.type === 'thinking' && typeof block.thinking === 'string' && block.thinking.length > 0) {
          updates.push({
            sessionUpdate: 'agent_thought_chunk',
            ...(msgId ? { messageId: msgId } : {}),
            content: { type: 'text', text: block.thinking },
          });
        }
      }
      return updates;
    }

    // 3. Tool results (including structured diff hunks, terminal output, and WebSearch cards)
    if (ev.type === 'user' && ev.message && Array.isArray(ev.message.content)) {
      const toolUseResult = ev.tool_use_result && typeof ev.tool_use_result === 'object' ? ev.tool_use_result : null;
      const webSearchQuery = typeof ev.web_search_query === 'string' ? ev.web_search_query : null;

      for (const block of ev.message.content) {
        if (!block || block.type !== 'tool_result') continue;
        const toolCallId = String(block.tool_use_id || '');
        const prior = seenToolCalls.get(toolCallId);
        const contentItems = [];

        if (toolUseResult && typeof toolUseResult.filePath === 'string') {
          if (toolUseResult.type === 'create' && typeof toolUseResult.content === 'string') {
            contentItems.push({
              type: 'diff',
              path: toolUseResult.filePath,
              oldText: null,
              newText: toolUseResult.content,
            });
          } else if (toolUseResult.type === 'update') {
            const newText =
              typeof toolUseResult.content === 'string'
                ? toolUseResult.content
                : reconstructTextFromPatch(toolUseResult.originalFile, toolUseResult.structuredPatch);
            if (newText !== null) {
              contentItems.push({
                type: 'diff',
                path: toolUseResult.filePath,
                oldText: typeof toolUseResult.originalFile === 'string' ? toolUseResult.originalFile : null,
                newText,
              });
            }
            const unified = formatStructuredPatchDiff(toolUseResult.filePath, toolUseResult.structuredPatch);
            if (unified) {
              contentItems.push({
                type: 'content',
                content: { type: 'text', text: unified },
              });
            }
          }
        }

        const rawText =
          typeof block.content === 'string'
            ? block.content
            : block.content != null
              ? JSON.stringify(block.content, null, 2)
              : '';

        if (webSearchQuery || prior?.name === 'WebSearch') {
          const q = webSearchQuery || prior?.input?.query || '';
          const summary = rawText || 'Completed';
          contentItems.push({
            type: 'content',
            content: {
              type: 'text',
              text: q ? `[WebSearch] ${q}\n${summary}` : summary,
            },
          });
        } else if (rawText.length > 0 && contentItems.length === 0) {
          contentItems.push({
            type: 'content',
            content: { type: 'text', text: rawText },
          });
        } else if (rawText.length > 0 && block.is_error) {
          contentItems.push({
            type: 'content',
            content: { type: 'text', text: rawText },
          });
        }

        updates.push({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: block.is_error ? 'failed' : 'completed',
          content: contentItems,
        });
      }
      return updates;
    }

    // 4. Context window / token usage updates
    if (ev.type === 'opusex_usage_update' && ev.usage && typeof ev.contextWindow === 'number') {
      const used = Number(ev.usage.input_tokens || 0) + Number(ev.usage.output_tokens || 0);
      updates.push({
        sessionUpdate: 'usage_update',
        used,
        size: ev.contextWindow,
      });
      return updates;
    }

    // 5. Raw gem-client / LocalToolRuntime events (for direct/injected harnesses)
    if (ev.type === 'status') {
      const delta = statusFormatter.format(ev);
      if (delta) {
        updates.push({
          sessionUpdate: 'agent_thought_chunk',
          messageId: ensureThoughtMessageId(),
          content: { type: 'text', text: delta },
        });
      }
      return updates;
    }
    if (ev.type === 'text_delta' && typeof ev.delta === 'string' && ev.delta.length > 0) {
      resetRawThoughtBoundary();
      updates.push({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: ev.delta },
      });
      return updates;
    }
    if (ev.type === 'thinking' && typeof ev.delta === 'string' && ev.delta.length > 0) {
      updates.push({
        sessionUpdate: 'agent_thought_chunk',
        messageId: ensureThoughtMessageId(),
        content: { type: 'text', text: ev.delta },
      });
      return updates;
    }
    if (ev.type === 'tool_start') {
      resetRawThoughtBoundary();
      const toolCallId = String(ev.callId || `toolu_${randomUUID().slice(0, 12)}`);
      const mappedName = mapToolNameForHachimi(String(ev.name || 'tool'), ev.args);
      const mappedInput = mapToolInputForHachimi(String(ev.name || 'tool'), ev.args, null, cwd);
      seenToolCalls.set(toolCallId, { name: mappedName, input: mappedInput });
      const locations = extractToolLocations(mappedInput);
      updates.push({
        sessionUpdate: 'tool_call',
        toolCallId,
        title: formatToolTitle(mappedName, mappedInput),
        kind: mapAcpToolKind(mappedName),
        status: 'in_progress',
        rawInput: mappedInput,
        ...(locations ? { locations } : {}),
      });
      return updates;
    }
    if (ev.type === 'tool_end') {
      const toolCallId = String(ev.callId || '');
      const text = ev.ok
        ? typeof ev.result === 'string'
          ? ev.result
          : JSON.stringify(ev.result ?? {}, null, 2)
        : `Error: ${ev.error || 'tool failed'}`;
      updates.push({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: ev.ok ? 'completed' : 'failed',
        content: [{ type: 'content', content: { type: 'text', text } }],
      });
      return updates;
    }
    if (ev.type === 'web_search_start') {
      resetRawThoughtBoundary();
      const toolCallId = String(ev.callId || `toolu_${randomUUID().slice(0, 12)}`);
      const query = String(ev.query || '').trim();
      seenToolCalls.set(toolCallId, { name: 'WebSearch', input: { query } });
      updates.push({
        sessionUpdate: 'tool_call',
        toolCallId,
        title: formatToolTitle('WebSearch', { query }),
        kind: 'fetch',
        status: 'in_progress',
        rawInput: { query },
      });
      return updates;
    }
    if (ev.type === 'web_search_end') {
      const toolCallId = String(ev.callId || '');
      const prior = seenToolCalls.get(toolCallId);
      const q = String(ev.query || prior?.input?.query || '').trim();
      const summary = String(ev.summary || 'Completed');
      updates.push({
        sessionUpdate: 'tool_call_update',
        toolCallId,
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: q ? `[WebSearch] ${q}\n${summary}` : summary } }],
      });
      return updates;
    }

    return updates;
  }

  return { mapEvent };
}
