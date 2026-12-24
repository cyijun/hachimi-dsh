import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { runGemCli } from '../../packages/gem-runtime/gem/gem-cli.ts';
import {
  decodeFields,
  encodeMessage,
  fieldMessage,
  fieldString,
  fieldVarint,
  getBytes,
  getString,
  getVarint,
} from '../../packages/gem-runtime/gem/gem-proto.ts';
import {
  decodeListConversationsPage,
  decodeListConversationTurnsResponse,
  decodeListDevicesResponse,
  listGemConversations,
  listGemDevices,
  writeGemAuth,
} from '../../packages/gem-runtime/index.ts';

function encodeTs(ms) {
  const sec = Math.floor(ms / 1000);
  const nanos = Math.floor((ms % 1000) * 1e6);
  return encodeMessage([fieldVarint(1, sec), nanos ? fieldVarint(2, nanos) : null]);
}

function encodeConvItem({ cid, title, updatedAtMs, responseId = '', isAgentChat = false, statusCode = 2, flags12 = 0 }) {
  return encodeMessage([
    fieldString(1, cid),
    fieldString(2, title),
    fieldVarint(3, 0),
    fieldVarint(4, 0),
    fieldString(5, ''),
    updatedAtMs ? fieldMessage(6, encodeTs(updatedAtMs)) : null,
    fieldMessage(7, [fieldVarint(1, statusCode)]),
    fieldVarint(12, flags12),
    isAgentChat ? fieldVarint(15, 1) : null,
    responseId ? fieldString(16, responseId) : null,
    isAgentChat ? fieldVarint(22, 2) : null,
  ]);
}

function encodeListPage(items, nextPageToken = '') {
  return encodeMessage([
    ...items.map((it) => fieldMessage(1, encodeConvItem(it))),
    nextPageToken ? fieldString(2, nextPageToken) : null,
  ]);
}

function encodeTurnResp({ cid, requestId, responseId, completeness, deviceId = '', deviceHost = '' }) {
  return encodeMessage([
    fieldMessage(1, [
      fieldMessage(1, [fieldString(1, cid), fieldString(2, requestId)]),
      fieldMessage(3, [
        deviceId || deviceHost
          ? fieldMessage(8, [
              deviceId ? fieldString(1, deviceId) : null,
              deviceHost ? fieldString(2, deviceHost) : null,
            ])
          : null,
      ]),
      fieldMessage(4, [
        fieldMessage(1, [
          fieldString(1, responseId),
          fieldVarint(19, completeness),
        ]),
      ]),
    ]),
  ]);
}

function encodeDeviceEntry({ host, deviceId, updatedAtMs, toolCount = 0, folders = [], enableRemote = true, osType = 1, wrapped = true }) {
  const inner = encodeMessage([
    fieldString(1, host),
    ...Array.from({ length: toolCount }, (_, i) => fieldMessage(2, [fieldString(1, `tool_${i}`)])),
    ...folders.map((dir) => fieldMessage(3, [fieldString(1, dir)])),
    updatedAtMs ? fieldMessage(5, encodeTs(updatedAtMs)) : null,
    fieldString(6, deviceId),
    fieldVarint(8, enableRemote ? 1 : 0),
    fieldVarint(12, osType),
  ]);
  if (!wrapped) return inner;
  return encodeMessage([fieldMessage(1, Buffer.alloc(0)), fieldMessage(2, inner)]);
}

function okRpc(payload) {
  return {
    httpStatus: 200,
    rstCode: 0,
    grpcStatus: 0,
    grpcMessage: '',
    headers: {},
    trailers: {},
    messages: payload.length ? [payload] : [],
    payload,
    raw: payload,
  };
}

describe('ListConversations / ListConversationTurns / ListDevices protobuf decoding', () => {
  it('decodes ListConversations page items and nextPageToken', () => {
    const payload = encodeListPage(
      [
        { cid: 'c_agent_1', title: 'Build Worker', updatedAtMs: 1798124900123, responseId: 'rc_1', isAgentChat: true },
        { cid: 'c_chat_1', title: 'TLS Guide', updatedAtMs: 1798108800500, responseId: 'rc_2', isAgentChat: false },
      ],
      'tok_page_2',
    );
    const decoded = decodeListConversationsPage(payload);
    assert.equal(decoded.nextPageToken, 'tok_page_2');
    assert.equal(decoded.items.length, 2);
    assert.equal(decoded.items[0].cid, 'c_agent_1');
    assert.equal(decoded.items[0].title, 'Build Worker');
    assert.equal(decoded.items[0].updatedAtMs, 1798124900123);
    assert.equal(decoded.items[0].responseId, 'rc_1');
    assert.equal(decoded.items[0].isAgentChat, true);
    assert.equal(decoded.items[0].statusCode, 2);
    assert.equal(decoded.items[1].cid, 'c_chat_1');
    assert.equal(decoded.items[1].isAgentChat, false);
  });

  it('decodes ListConversationTurns completeness and device metadata', () => {
    const payload = encodeTurnResp({
      cid: 'c_live_1',
      requestId: 'r_req_1',
      responseId: 'rc_resp_1',
      completeness: 1,
      deviceId: 'dev-uuid-1',
      deviceHost: 'dev-mac-1',
    });
    const turns = decodeListConversationTurnsResponse(payload);
    assert.equal(turns.length, 1);
    assert.deepEqual(turns[0], {
      cid: 'c_live_1',
      requestId: 'r_req_1',
      responseId: 'rc_resp_1',
      completeness: 1,
      deviceId: 'dev-uuid-1',
      deviceHost: 'dev-mac-1',
    });
  });

  it('decodes ListDevices entries (wrapped and unwrapped) and sorts newest first', () => {
    const payload = encodeMessage([
      fieldMessage(1, encodeDeviceEntry({ host: 'old-box', deviceId: 'id-old', updatedAtMs: 1798100000000, toolCount: 2, wrapped: true })),
      fieldMessage(1, encodeDeviceEntry({ host: 'new-mac', deviceId: 'id-new', updatedAtMs: 1798125000456, toolCount: 8, folders: ['/tmp', '/work'], wrapped: true })),
      fieldMessage(1, encodeDeviceEntry({ host: 'direct-mac', deviceId: 'id-dir', updatedAtMs: 1798120000000, toolCount: 3, wrapped: false })),
    ]);
    const devices = decodeListDevicesResponse(payload);
    assert.equal(devices.length, 3);
    assert.equal(devices[0].host, 'new-mac');
    assert.equal(devices[0].deviceId, 'id-new');
    assert.equal(devices[0].updatedAtMs, 1798125000456);
    assert.equal(devices[0].toolDeclCount, 8);
    assert.equal(devices[0].connectedFolderCount, 2);
    assert.equal(devices[1].host, 'direct-mac');
    assert.equal(devices[2].host, 'old-box');
  });
});

describe('listGemConversations & listGemDevices orchestration (offline mocked RPC)', () => {
  it('paginates agent + chat views, deduplicates, checks recent turns with concurrency cap, and respects truncation', async () => {
    const nowMs = 1798125000000;
    const turnCalls = [];
    let inflightTurns = 0;
    let maxInflightTurns = 0;

    const unaryRpc = async ({ path, payload }) => {
      const f = decodeFields(payload);
      if (path === '/assistant.mobile.robin.RobinService/ListConversations') {
        const pageToken = getString(f, 2);
        const f3 = getBytes(f, 3);
        const isAgent = Boolean(f3 && getVarint(decodeFields(f3), 5, 0) === 1);
        if (isAgent) {
          if (!pageToken) {
            return okRpc(encodeListPage([
              { cid: 'c_run_1', title: 'Running Task 1', updatedAtMs: nowMs - 30_000, responseId: 'rc_run_1', isAgentChat: true },
              { cid: 'c_done_1', title: 'Finished Task 1', updatedAtMs: nowMs - 120_000, responseId: 'rc_done_1', isAgentChat: true },
              { cid: 'c_run_2', title: 'Running Task 2', updatedAtMs: nowMs - 240_000, responseId: 'rc_run_2', isAgentChat: true },
            ], 'agent_p2'));
          }
          return okRpc(encodeListPage([
            { cid: 'c_old_agent', title: 'Old Agent Task', updatedAtMs: nowMs - 3600_000, responseId: 'rc_old_a', isAgentChat: true },
          ], 'agent_p3_more'));
        }
        // Standard chat view (includes one duplicate cid to verify deduplication)
        return okRpc(encodeListPage([
          { cid: 'c_done_1', title: 'Duplicate Entry', updatedAtMs: nowMs - 120_000, responseId: 'rc_done_1', isAgentChat: false },
          { cid: 'c_chat_old', title: 'Regular Chat', updatedAtMs: nowMs - 7200_000, responseId: 'rc_chat_old', isAgentChat: false },
        ], ''));
      }

      if (path === '/assistant.mobile.robin.RobinService/ListConversationTurns') {
        const cid = getString(f, 1);
        turnCalls.push(cid);
        inflightTurns++;
        maxInflightTurns = Math.max(maxInflightTurns, inflightTurns);
        await new Promise((r) => setTimeout(r, 15));
        inflightTurns--;
        if (cid === 'c_run_1') {
          return okRpc(encodeTurnResp({ cid, requestId: 'r_1', responseId: 'rc_run_1', completeness: 1, deviceHost: 'mac-a' }));
        }
        if (cid === 'c_done_1') {
          return okRpc(encodeTurnResp({ cid, requestId: 'r_2', responseId: 'rc_done_1', completeness: 2, deviceHost: 'mac-a' }));
        }
        return okRpc(encodeTurnResp({ cid, requestId: 'r_3', responseId: 'rc_run_2', completeness: 1, deviceHost: '' }));
      }
      throw new Error(`Unexpected RPC path: ${path}`);
    };

    const res = await listGemConversations({
      root: '/tmp/unused',
      account: 'user@example.com',
      egressId: 'eg-1',
      pageSize: 3,
      maxPages: 2,
      limit: 4,
      recentWindowMs: 10 * 60 * 1000,
      includeActiveCheck: true,
      activeCheckConcurrency: 2,
      nowMs,
      unaryRpc,
    });

    assert.equal(res.ok, true);
    assert.equal(res.totalCount, 5);
    assert.equal(res.agentCount, 4);
    assert.equal(res.chatCount, 1);
    assert.equal(res.truncated, true);
    assert.equal(res.recentActiveCount, 3);
    assert.equal(res.activeCount, 2);
    assert.equal(res.activeCheckedCount, 3);
    assert.equal(res.activeCandidateCount, 3);
    assert.equal(res.activeCheckMethod, 'list_conversation_turns_completeness');
    assert.deepEqual(turnCalls.sort(), ['c_done_1', 'c_run_1', 'c_run_2']);
    assert.ok(maxInflightTurns <= 2, `concurrency exceeded limit: ${maxInflightTurns}`);
    assert.equal(res.sessions.length, 4);
    assert.equal(res.sessions[0].cid, 'c_run_1');
    assert.equal(res.sessions[0].status, 'in_progress');
    assert.equal(res.sessions[0].deviceHost, 'mac-a');
    assert.equal(res.sessions[1].cid, 'c_done_1');
    assert.equal(res.sessions[1].status, 'complete');
    assert.equal(res.sessions[2].cid, 'c_run_2');
    assert.equal(res.sessions[2].status, 'in_progress');
    assert.equal(res.sessions[3].cid, 'c_old_agent');
    assert.equal(res.sessions[3].status, 'idle');
  });

  it('marks partial method when activeCheckLimit caps candidates and skips turn RPC when includeActiveCheck=false', async () => {
    const nowMs = 1798125000000;
    let turnRpcCalls = 0;
    const unaryRpc = async ({ path, payload }) => {
      const f = decodeFields(payload);
      if (path === '/assistant.mobile.robin.RobinService/ListConversations') {
        const f3 = getBytes(f, 3);
        const isAgent = Boolean(f3 && getVarint(decodeFields(f3), 5, 0) === 1);
        if (!isAgent) return okRpc(encodeListPage([], ''));
        return okRpc(encodeListPage([
          { cid: 'c_1', title: 'T1', updatedAtMs: nowMs - 10_000, responseId: 'rc_1', isAgentChat: true },
          { cid: 'c_2', title: 'T2', updatedAtMs: nowMs - 20_000, responseId: 'rc_2', isAgentChat: true },
          { cid: 'c_3', title: 'T3', updatedAtMs: nowMs - 30_000, responseId: 'rc_3', isAgentChat: true },
        ]));
      }
      if (path === '/assistant.mobile.robin.RobinService/ListConversationTurns') {
        turnRpcCalls++;
        const cid = getString(f, 1);
        return okRpc(encodeTurnResp({ cid, requestId: 'r_x', responseId: 'rc_x', completeness: 1 }));
      }
      throw new Error(`Unexpected path ${path}`);
    };

    const partial = await listGemConversations({
      root: '/tmp/unused',
      account: 'user@example.com',
      includeActiveCheck: true,
      activeCheckLimit: 2,
      nowMs,
      unaryRpc,
    });
    assert.equal(turnRpcCalls, 2);
    assert.equal(partial.activeCount, 2);
    assert.equal(partial.activeCheckedCount, 2);
    assert.equal(partial.activeCandidateCount, 3);
    assert.equal(partial.activeCheckMethod, 'list_conversation_turns_completeness_partial');

    turnRpcCalls = 0;
    const noCheck = await listGemConversations({
      root: '/tmp/unused',
      account: 'user@example.com',
      includeActiveCheck: false,
      nowMs,
      unaryRpc,
    });
    assert.equal(turnRpcCalls, 0);
    assert.equal(noCheck.activeCount, 3);
    assert.equal(noCheck.recentActiveCount, 3);
    assert.equal(noCheck.activeCheckMethod, 'recent_updated_window');
    assert.equal(noCheck.sessions[0].status, 'recent');
  });

  it('listGemDevices calls GeminiNotifyService/ListDevices and returns structured devices', async () => {
    const res = await listGemDevices({
      root: '/tmp/unused',
      account: 'user@example.com',
      egressId: 'eg-1',
      unaryRpc: async ({ path }) => {
        assert.equal(path, '/assistant.mobile.robin.notify.GeminiNotifyService/ListDevices');
        return okRpc(encodeMessage([
          fieldMessage(1, encodeDeviceEntry({ host: 'studio-mac', deviceId: 'uuid-1', updatedAtMs: 1798124000000, toolCount: 6 })),
          fieldMessage(1, encodeDeviceEntry({ host: 'linux-node', deviceId: 'uuid-2', updatedAtMs: 1798124500000, toolCount: 0 })),
        ]));
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.deviceCount, 2);
    assert.equal(res.devices[0].host, 'linux-node');
    assert.equal(res.devices[1].host, 'studio-mac');
    assert.equal(res.devices[1].toolDeclCount, 6);
  });
});

describe('gem CLI sessions & devices subcommands', () => {
  it('supports gem sessions and gem devices in both JSON and text modes, plus flag validation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gem-cli-sessions-'));
    try {
      writeGemAuth(root, 'alice@example.com', {
        account: 'alice@example.com',
        access_token: 'dummy-access',
        refresh_token: 'dummy-refresh',
        egressId: 'eg-alice',
      });

      const receivedSessOpts = [];
      const receivedDevOpts = [];
      const fakeSessions = async (opts) => {
        receivedSessOpts.push(opts);
        return {
          ok: true,
          account: opts.account,
          egressId: 'eg-alice',
          exitIp: '203.0.113.10',
          totalCount: 42,
          agentCount: 30,
          chatCount: 12,
          truncated: false,
          activeCount: 2,
          activeCheckMethod: 'list_conversation_turns_completeness',
          activeCheckedCount: 3,
          activeCandidateCount: 3,
          recentActiveCount: 3,
          recentWindowMs: 600000,
          sessions: [
            { cid: 'c_1', title: 'Alpha Task', updatedAtMs: 1798124900000, status: 'in_progress', responseId: 'rc_1', deviceHost: 'mac-pro' },
          ],
        };
      };
      const fakeDevices = async (opts) => {
        receivedDevOpts.push(opts);
        return {
          ok: true,
          account: opts.account,
          egressId: 'eg-alice',
          exitIp: '203.0.113.10',
          deviceCount: 2,
          devices: [
            { host: 'mac-pro', deviceId: 'd-1', updatedAtMs: 1798124900000, toolDeclCount: 8 },
            { host: 'cloud-host', deviceId: 'd-2', updatedAtMs: 1798124000000, toolDeclCount: 0 },
          ],
        };
      };

      // 1. gem sessions --json
      let out = '';
      let err = '';
      const code1 = await runGemCli(
        ['sessions', '--root', root, '--account', 'alice@example.com', '--limit', '5', '--max-pages', '3', '--no-active-check', '--json'],
        { stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, listConversations: fakeSessions, listDevices: fakeDevices },
      );
      assert.equal(code1, 0, err);
      const parsed1 = JSON.parse(out);
      assert.equal(parsed1.totalCount, 42);
      assert.equal(parsed1.activeCount, 2);
      assert.equal(receivedSessOpts[0].limit, 5);
      assert.equal(receivedSessOpts[0].maxPages, 3);
      assert.equal(receivedSessOpts[0].includeActiveCheck, false);

      // 2. gem sessions text mode
      out = '';
      err = '';
      const code2 = await runGemCli(
        ['sessions', '--root', root],
        { stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, listConversations: fakeSessions, listDevices: fakeDevices },
      );
      assert.equal(code2, 0, err);
      assert.match(out, /total=42 \(agent=30, chat=12\)/);
      assert.match(out, /active=2 \[list_conversation_turns_completeness\]/);
      assert.match(out, /\[in_progress\] c_1/);

      // 3. Invalid --limit returns exit code 2
      out = '';
      err = '';
      const codeBad = await runGemCli(
        ['sessions', '--root', root, '--limit', 'abc'],
        { stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, listConversations: fakeSessions },
      );
      assert.equal(codeBad, 2);
      assert.match(err, /Invalid --limit/);

      // 4. gem devices --json and text
      out = '';
      err = '';
      const code3 = await runGemCli(
        ['devices', '--root', root, '--account', 'alice@example.com', '--json'],
        { stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, listDevices: fakeDevices },
      );
      assert.equal(code3, 0, err);
      const parsedDev = JSON.parse(out);
      assert.equal(parsedDev.deviceCount, 2);
      assert.equal(parsedDev.devices[0].host, 'mac-pro');
      assert.equal(receivedDevOpts[0].account, 'alice@example.com');

      out = '';
      const code4 = await runGemCli(
        ['devices', '--root', root],
        { stdout: (s) => { out += s; }, stderr: (s) => { err += s; }, listDevices: fakeDevices },
      );
      assert.equal(code4, 0);
      assert.match(out, /devices=2/);
      assert.match(out, /mac-pro\s+id=d-1/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
