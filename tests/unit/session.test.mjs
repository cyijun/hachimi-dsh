import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { createSessionStore, resolveSessionStateDir } from '../../packages/dsh-hachimi/session.mjs';

describe('session.mjs: atomic 0600 session persistence', () => {
  it('writes session files atomically with 0600 mode and preserves all Janus mapping fields', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-sess-'));
    try {
      const storeDir = join(dir, 'state', 'hachimi-sessions');
      const store = createSessionStore(storeDir);

      const saved = store.save('acp-sess-001', {
        gemConvId: 'c_abc123',
        lastReqId: 'r_req1',
        lastRespId: 'rc_resp1',
        account: 'alice@example.com',
        egressId: 'jp-17',
        model: 'carbon',
        effort: 'high',
        permissionMode: 'ask',
        cwd: '/tmp/demo',
        usedCtx: 1234,
      });

      assert.equal(saved.acpSessionId, 'acp-sess-001');
      assert.equal(saved.gemConvId, 'c_abc123');

      const fp = store.filePath('acp-sess-001');
      const fileMode = statSync(fp).mode & 0o777;
      const dirMode = statSync(storeDir).mode & 0o777;
      assert.equal(fileMode, 0o600, `expected 0600 file mode, got 0${fileMode.toString(8)}`);
      assert.equal(dirMode, 0o700, `expected 0700 dir mode, got 0${dirMode.toString(8)}`);

      // No leftover .tmp files
      const files = readdirSync(storeDir);
      assert.deepEqual(files, ['acp-sess-001.json']);

      // Merge-update preserves prior fields
      const updated = store.save('acp-sess-001', { model: 'neon', lastRespId: 'rc_resp2' });
      assert.equal(updated.gemConvId, 'c_abc123');
      assert.equal(updated.lastReqId, 'r_req1');
      assert.equal(updated.lastRespId, 'rc_resp2');
      assert.equal(updated.model, 'neon');
      assert.equal(updated.cwd, '/tmp/demo');

      // Re-open with a fresh store instance (simulating session/load or session/resume after restart)
      const reloaded = createSessionStore(storeDir).get('acp-sess-001');
      assert.equal(reloaded.gemConvId, 'c_abc123');
      assert.equal(reloaded.account, 'alice@example.com');
      assert.equal(reloaded.egressId, 'jp-17');
      assert.equal(reloaded.model, 'neon');
      assert.equal(reloaded.effort, 'high');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prevents path traversal on unusual session IDs and respects HACHIMI_DSH_STATE_DIR', () => {
    const dir = mkdtempSync(join(tmpdir(), 'hachimi-sess-env-'));
    const prev = process.env.HACHIMI_DSH_STATE_DIR;
    try {
      process.env.HACHIMI_DSH_STATE_DIR = dir;
      assert.equal(resolveSessionStateDir(), dir);

      const store = createSessionStore();
      const trickyId = '../../etc/evil';
      store.save(trickyId, { model: 'helium', cwd: '/tmp' });
      const fp = store.filePath(trickyId);
      assert.equal(fp.startsWith(dir + '/'), true);
      assert.equal(store.get(trickyId)?.model, 'helium');
      assert.equal(store.list().length, 1);
      assert.equal(store.delete(trickyId), true);
      assert.equal(store.get(trickyId), null);
    } finally {
      if (prev === undefined) delete process.env.HACHIMI_DSH_STATE_DIR;
      else process.env.HACHIMI_DSH_STATE_DIR = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
