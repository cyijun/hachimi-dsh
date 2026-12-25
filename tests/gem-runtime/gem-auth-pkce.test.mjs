import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  activeAccountPath,
  buildOpenUrlSpawnSpec,
  clearActiveAccount,
  gemAuthPath,
  listGemAccounts,
  loginViaPkce,
  parsePkceCallbackInput,
  readActiveAccount,
  readGemAuth,
  removeGemAccount,
  resolveGemAccount,
  writeActiveAccount,
  writeGemAuth,
} from '../../packages/gem-runtime/gem/gem-auth.ts';
import { runGemCli } from '../../packages/gem-runtime/gem/gem-cli.ts';

function createTempRootWithOAuthClient() {
  const root = mkdtempSync(join(tmpdir(), 'hachimi-pkce-test-'));
  mkdirSync(join(root, 'private'), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(root, 'private', 'gem-oauth-client.json'),
    JSON.stringify({
      client_id: 'test-client-id.apps.googleusercontent.com',
      client_secret: 'test-client-secret-value',
      auth_uri: 'https://accounts.google.com/o/oauth2/auth',
      token_uri: 'https://www.googleapis.com/oauth2/v4/token',
      scopes: ['openid', 'https://www.googleapis.com/auth/userinfo.email'],
    }),
    { mode: 0o600 },
  );
  return root;
}

function base64urlSha256(str) {
  return createHash('sha256')
    .update(str)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

describe('gem-auth.ts: standalone S256 PKCE login', () => {
  it('completes loopback browser callback, validates S256 PKCE challenge, writes 0600 auth.json, and never prints secrets', async () => {
    const root = createTempRootWithOAuthClient();
    try {
      let openedUrl = '';
      let capturedTokenReq = null;
      const outputLines = [];

      const res = await loginViaPkce({
        root,
        account: 'alice@example.com',
        egressId: 'test-egress',
        onOutput: (line) => outputLines.push(line),
        openUrl: async (url) => {
          openedUrl = url;
          const u = new URL(url);
          assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
          assert.equal(u.searchParams.get('login_hint'), 'alice@example.com');
          assert.equal(u.searchParams.get('access_type'), 'offline');
          const redirectUri = u.searchParams.get('redirect_uri');
          const state = u.searchParams.get('state');
          assert.match(redirectUri, /^http:\/\/127\.0\.0\.1:\d+$/);
          // Simulate browser redirect back to loopback callback server
          const cbRes = await fetch(`${redirectUri}/?state=${encodeURIComponent(state)}&code=pkce_code_123`);
          assert.equal(cbRes.status, 200);
        },
        fetchToken: async (req) => {
          capturedTokenReq = req;
          return {
            access_token: 'fake-access-token-secret',
            refresh_token: 'fake-refresh-token-secret',
            token_type: 'Bearer',
            expires_in: 3600,
          };
        },
      });

      assert.equal(res.ok, true);
      assert.equal(res.mode, 'pkce-browser');
      assert.equal(res.account, 'alice@example.com');
      assert.equal(res.egressId, 'test-egress');
      assert.equal(res.hasRefreshToken, true);
      assert.ok(res.deviceId);

      // Verify S256 code_challenge === sha256(code_verifier)
      const authUrl = new URL(openedUrl);
      assert.ok(capturedTokenReq);
      assert.equal(capturedTokenReq.params.code, 'pkce_code_123');
      assert.equal(capturedTokenReq.params.grant_type, 'authorization_code');
      assert.equal(
        base64urlSha256(capturedTokenReq.params.code_verifier),
        authUrl.searchParams.get('code_challenge'),
      );

      // Verify 0600 file permissions and persisted contents
      const authFile = gemAuthPath(root, 'alice@example.com');
      assert.equal(statSync(authFile).mode & 0o777, 0o600);
      const saved = readGemAuth(root, 'alice@example.com');
      assert.equal(saved.access_token, 'fake-access-token-secret');
      assert.equal(saved.refresh_token, 'fake-refresh-token-secret');

      // Never print tokens or client_secret
      const serialized = JSON.stringify(res) + '\n' + outputLines.join('\n');
      assert.ok(outputLines.some((l) => l.startsWith('AUTH_URL=https://accounts.google.com/')));
      assert.equal(serialized.includes('fake-access-token-secret'), false);
      assert.equal(serialized.includes('fake-refresh-token-secret'), false);
      assert.equal(serialized.includes('test-client-secret-value'), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects loopback callback with mismatched or missing state before token exchange', async () => {
    const root = createTempRootWithOAuthClient();
    try {
      let tokenExchangeCalls = 0;
      await assert.rejects(
        () =>
          loginViaPkce({
            root,
            account: 'alice@example.com',
            onOutput: () => {},
            openUrl: async (url) => {
              const u = new URL(url);
              const redirectUri = u.searchParams.get('redirect_uri');
              const cbRes = await fetch(`${redirectUri}/?state=wrong-state&code=pkce_code_bad`);
              assert.equal(cbRes.status, 400);
            },
            fetchToken: async () => {
              tokenExchangeCalls++;
              return { access_token: 'should-not-run' };
            },
          }),
        /OAuth state mismatch/i,
      );
      assert.equal(tokenExchangeCalls, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('supports --no-browser mode with pasted redirect URL, bare code re-login preservation, and state mismatch detection', async () => {
    const root = createTempRootWithOAuthClient();
    try {
      // 1. Pasted full redirect URL
      const printed = [];
      let capturedChallenge = '';
      let capturedVerifier = '';
      const first = await loginViaPkce({
        root,
        account: 'bob@example.com',
        egressId: 'eg-1',
        noBrowser: true,
        onOutput: (line) => printed.push(line),
        promptInput: async () => {
          const authUrlLine = printed.find((l) => l.startsWith('https://accounts.google.com/'));
          assert.ok(authUrlLine);
          const u = new URL(authUrlLine);
          capturedChallenge = u.searchParams.get('code_challenge');
          const state = u.searchParams.get('state');
          const redirectUri = u.searchParams.get('redirect_uri');
          return `${redirectUri}/?state=${encodeURIComponent(state)}&code=nobrowser_code_1`;
        },
        fetchToken: async ({ params }) => {
          capturedVerifier = params.code_verifier;
          assert.equal(params.code, 'nobrowser_code_1');
          return {
            access_token: 'tok-v1',
            refresh_token: 'ref-keep-me',
            expires_in: 3600,
          };
        },
      });
      assert.equal(first.mode, 'pkce-no-browser');
      assert.equal(base64urlSha256(capturedVerifier), capturedChallenge);

      const saved1 = readGemAuth(root, 'bob@example.com');
      const origDeviceId = saved1.deviceId;
      const origClientInstanceId = saved1.clientInstanceId;
      writeGemAuth(root, 'bob@example.com', { ...saved1, tosAccepted: true });

      // 2. Re-login with bare code and no refresh_token returned -> preserves deviceId, clientInstanceId, refresh_token, tosAccepted
      const second = await loginViaPkce({
        root,
        account: 'bob@example.com',
        noBrowser: true,
        onOutput: () => {},
        promptInput: async () => 'bare_auth_code_2',
        fetchToken: async ({ params }) => {
          assert.equal(params.code, 'bare_auth_code_2');
          return {
            access_token: 'tok-v2',
            expires_in: 7200,
          };
        },
      });
      assert.equal(second.ok, true);
      assert.equal(second.deviceId, origDeviceId);
      assert.equal(second.hasRefreshToken, true);
      const saved2 = readGemAuth(root, 'bob@example.com');
      assert.equal(saved2.access_token, 'tok-v2');
      assert.equal(saved2.refresh_token, 'ref-keep-me');
      assert.equal(saved2.deviceId, origDeviceId);
      assert.equal(saved2.clientInstanceId, origClientInstanceId);
      assert.equal(saved2.tosAccepted, true);
      assert.equal(saved2.egressId, 'eg-1');

      // 3. State mismatch in --no-browser pasted URL
      let tokenCalls = 0;
      await assert.rejects(
        () =>
          loginViaPkce({
            root,
            account: 'bob@example.com',
            noBrowser: true,
            onOutput: () => {},
            promptInput: async () => 'http://127.0.0.1:54321/?state=tampered&code=bad_code',
            fetchToken: async () => {
              tokenCalls++;
              return { access_token: 'never' };
            },
          }),
        /OAuth state mismatch/i,
      );
      assert.equal(tokenCalls, 0);

      // Direct pure helper check
      assert.equal(parsePkceCallbackInput('plain_code_xyz', 's1'), 'plain_code_xyz');
      assert.equal(parsePkceCallbackInput('http://127.0.0.1:9999/?code=c1&state=s1', 's1'), 'c1');
      assert.throws(() => parsePkceCallbackInput('http://127.0.0.1:9999/?code=c1&state=s2', 's1'), /state mismatch/i);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('flushes AUTH_URL immediately in non-TTY spawned child process (--no-browser), completes login via piped stdin, and exits cleanly on EOF without leaking secrets', async () => {
    const root = createTempRootWithOAuthClient();
    const gemAuthUrl = new URL('../../packages/gem-runtime/gem/gem-auth.ts', import.meta.url).href;
    const script = `
      import { loginViaPkce } from ${JSON.stringify(gemAuthUrl)};
      const res = await loginViaPkce({
        root: process.env.TEST_ROOT,
        account: 'subproc@example.com',
        egressId: 'eg-subproc',
        noBrowser: true,
        fetchToken: async ({ params }) => ({
          access_token: 'SUBPROC_SECRET_ACCESS_' + params.code,
          refresh_token: 'SUBPROC_SECRET_REFRESH',
          token_type: 'Bearer',
          expires_in: 3600,
        }),
      });
      process.stdout.write(JSON.stringify(res) + '\\n');
    `;

    const runSubproc = (mode) =>
      new Promise((resolveExit, rejectExit) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
          stdio: ['pipe', 'pipe', 'pipe'],
          env: { ...process.env, TEST_ROOT: root },
        });
        let stdout = '';
        let stderr = '';
        let authUrl = '';
        let acted = false;
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          rejectExit(new Error(`non-TTY child hung in mode=${mode}`));
        }, 8000);
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8');
          const m = stderr.match(/^AUTH_URL=(https:\/\/accounts\.google\.com\/[^\r\n]+)/m);
          if (m && !acted) {
            acted = true;
            authUrl = m[1];
            if (mode === 'paste') {
              const u = new URL(authUrl);
              const state = u.searchParams.get('state');
              const redirectUri = u.searchParams.get('redirect_uri');
              child.stdin.write(`${redirectUri}/?state=${encodeURIComponent(state)}&code=piped_code_ok\n`);
              child.stdin.end();
            } else {
              child.stdin.end();
            }
          }
        });
        child.on('error', (err) => {
          clearTimeout(timer);
          rejectExit(err);
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolveExit({ code, stdout, stderr, authUrl });
        });
      });

    try {
      // 1. Pasting callback URL via piped stdin completes login cleanly with zero secret leaks
      const okRun = await runSubproc('paste');
      assert.equal(okRun.code, 0, `expected exit 0, stderr=${okRun.stderr}`);
      assert.ok(okRun.authUrl.startsWith('https://accounts.google.com/'));
      const parsedOut = JSON.parse(okRun.stdout);
      assert.equal(parsedOut.ok, true);
      assert.equal(parsedOut.account, 'subproc@example.com');
      assert.equal(parsedOut.egressId, 'eg-subproc');
      assert.equal(parsedOut.hasRefreshToken, true);
      const saved = readGemAuth(root, 'subproc@example.com');
      assert.equal(saved.access_token, 'SUBPROC_SECRET_ACCESS_piped_code_ok');
      const combinedOk = okRun.stdout + okRun.stderr;
      assert.equal(combinedOk.includes('SUBPROC_SECRET_ACCESS'), false);
      assert.equal(combinedOk.includes('SUBPROC_SECRET_REFRESH'), false);
      assert.equal(combinedOk.includes('test-client-secret-value'), false);

      // 2. Closing stdin without pasting exits cleanly (no hang)
      const eofRun = await runSubproc('eof');
      assert.notEqual(eofRun.code, 0);
      assert.ok(eofRun.authUrl.startsWith('https://accounts.google.com/'));
      assert.equal((eofRun.stdout + eofRun.stderr).includes('test-client-secret-value'), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('gem-auth.ts & gem-cli.ts: active-account.json and auth list/use/remove/login', () => {
  it('persists active-account.json with 0600 mode and enforces account resolution precedence', () => {
    const root = mkdtempSync(join(tmpdir(), 'hachimi-active-acct-'));
    try {
      assert.equal(readActiveAccount(root), null);
      writeGemAuth(root, 'first@example.com', {
        account: 'first@example.com',
        egressId: 'eg-a',
        access_token: 'secret-tok-1',
        refresh_token: 'secret-ref-1',
        expires_at: Date.now() + 3600_000,
      });

      // Fallback to first discovered when nothing else is set
      assert.equal(resolveGemAccount(root, { envAccount: '' }), 'first@example.com');
      // Env beats discovered
      assert.equal(resolveGemAccount(root, { envAccount: 'env@example.com' }), 'env@example.com');
      // Config beats env
      assert.equal(
        resolveGemAccount(root, { configAccount: 'cfg@example.com', envAccount: 'env@example.com' }),
        'cfg@example.com',
      );

      // active-account.json beats config & env
      writeActiveAccount(root, 'active@example.com');
      assert.equal(statSync(activeAccountPath(root)).mode & 0o777, 0o600);
      assert.equal(readActiveAccount(root), 'active@example.com');
      assert.equal(
        resolveGemAccount(root, { configAccount: 'cfg@example.com', envAccount: 'env@example.com' }),
        'active@example.com',
      );

      // Explicit override beats active-account.json
      assert.equal(
        resolveGemAccount(root, {
          explicitAccount: 'explicit@example.com',
          configAccount: 'cfg@example.com',
          envAccount: 'env@example.com',
        }),
        'explicit@example.com',
      );

      assert.equal(clearActiveAccount(root), true);
      assert.equal(readActiveAccount(root), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('handles gem auth list/status/use/remove/login safely in isolated temp root', async () => {
    const root = mkdtempSync(join(tmpdir(), 'hachimi-cli-auth-'));
    try {
      writeGemAuth(root, 'alice@example.com', {
        account: 'alice@example.com',
        egressId: 'eg-1',
        deviceId: 'dev-alice',
        access_token: 'TOP_SECRET_ACCESS_ALICE',
        refresh_token: 'TOP_SECRET_REFRESH_ALICE',
        tosAccepted: true,
        expires_at: Date.now() + 3600_000,
      });
      writeGemAuth(root, 'bob@example.com', {
        account: 'bob@example.com',
        egressId: 'eg-2',
        deviceId: 'dev-bob',
        access_token: 'TOP_SECRET_ACCESS_BOB',
        refresh_token: '',
        tosAccepted: false,
        expires_at: Date.now() + 7200_000,
      });

      const run = async (args, extraDeps = {}) => {
        let out = '';
        let err = '';
        const code = await runGemCli(['--root', root, ...args], {
          stdout: (s) => { out += s; },
          stderr: (s) => { err += s; },
          isTTY: false,
          ...extraDeps,
        });
        return { code, out, err };
      };

      // auth use bob@example.com
      const useRes = await run(['auth', 'use', 'bob@example.com']);
      assert.equal(useRes.code, 0);
      assert.equal(readActiveAccount(root), 'bob@example.com');

      // auth use nonexistent fails
      const badUse = await run(['auth', 'use', 'ghost@example.com']);
      assert.equal(badUse.code, 1);
      assert.equal(readActiveAccount(root), 'bob@example.com');

      // auth list & status include active flag and never leak tokens
      for (const sub of ['list', 'status']) {
        const listRes = await run(['auth', sub]);
        assert.equal(listRes.code, 0);
        assert.equal(listRes.out.includes('TOP_SECRET'), false);
        const parsed = JSON.parse(listRes.out);
        assert.equal(parsed.length, 2);
        const alice = parsed.find((a) => a.account === 'alice@example.com');
        const bob = parsed.find((a) => a.account === 'bob@example.com');
        assert.equal(alice.active, false);
        assert.equal(alice.hasRefreshToken, true);
        assert.equal(alice.tosAccepted, true);
        assert.equal(alice.deviceId, 'dev-alice');
        assert.equal(bob.active, true);
        assert.equal(bob.hasRefreshToken, false);
        assert.equal(bob.egressId, 'eg-2');
      }

      // auth list --with-quota attaches live 5h/7d quota
      const withQuotaRes = await run(['auth', 'list', '--with-quota'], {
        fetchQuota: async ({ account }) => ({
          ok: true,
          account,
          tierName: 'AI Ultra',
          egressId: 'eg-1',
          exitIp: '203.0.113.10',
          reading: {
            windows: {
              five_hour: { utilization: 0.25, resetsAt: 1700000000, status: 'allowed' },
              seven_day: { utilization: 0.1, resetsAt: 1700500000, status: 'allowed' },
            },
          },
        }),
      });
      assert.equal(withQuotaRes.code, 0);
      const parsedQuota = JSON.parse(withQuotaRes.out);
      assert.equal(parsedQuota[0].quota.ok, true);
      assert.equal(parsedQuota[0].quota.fiveHour.utilization, 0.25);

      // auth remove without --yes in non-TTY refuses safely
      const refuseRm = await run(['auth', 'remove', 'bob@example.com']);
      assert.equal(refuseRm.code, 2);
      assert.equal(existsSync(gemAuthPath(root, 'bob@example.com')), true);

      // auth remove --yes deletes directory and clears active-account.json
      const rmRes = await run(['auth', 'remove', 'bob@example.com', '--yes']);
      assert.equal(rmRes.code, 0);
      const rmJson = JSON.parse(rmRes.out);
      assert.equal(rmJson.removed, true);
      assert.equal(rmJson.clearedActive, true);
      assert.equal(readActiveAccount(root), null);
      assert.equal(existsSync(gemAuthPath(root, 'bob@example.com')), false);
      assert.equal(listGemAccounts(root).length, 1);

      // Path traversal refusal
      assert.throws(() => removeGemAccount(root, '../private'), /Invalid account/i);
      assert.throws(() => removeGemAccount(root, '..'), /Invalid account/i);
      assert.throws(() => removeGemAccount(root, 'a/b'), /Invalid account/i);

      // auth login defaults to PKCE and forwards --no-browser
      let pkceCalledWith = null;
      const loginRes = await run(['auth', 'login', '--account', 'carol@example.com', '--egress', 'eg-3', '--no-browser'], {
        loginPkce: async (opts) => {
          pkceCalledWith = opts;
          return {
            ok: true,
            mode: 'pkce-no-browser',
            account: opts.account,
            egressId: opts.egressId,
            exitIp: '203.0.113.20',
            deviceId: 'dev-carol',
            hasRefreshToken: true,
            expiresAt: Date.now() + 3600_000,
          };
        },
      });
      assert.equal(loginRes.code, 0);
      assert.equal(pkceCalledWith.account, 'carol@example.com');
      assert.equal(pkceCalledWith.egressId, 'eg-3');
      assert.equal(pkceCalledWith.noBrowser, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('buildOpenUrlSpawnSpec cross-platform browser launch safety', () => {
  it('uses powershell.exe with HACHIMI_OPEN_URL env on win32 to avoid cmd.exe & truncation', () => {
    const oauthUrl =
      'https://accounts.google.com/o/oauth2/v2/auth?client_id=test-client.apps.googleusercontent.com&redirect_uri=http%3A%2F%2F127.0.0.1%3A49152&response_type=code&scope=openid%20email&state=st_abc123&code_challenge=cc_xyz789&code_challenge_method=S256';
    const winSpec = buildOpenUrlSpawnSpec(oauthUrl, 'win32');
    assert.equal(winSpec.command, 'powershell.exe');
    assert.notEqual(winSpec.command.toLowerCase(), 'cmd');
    assert.deepEqual(winSpec.args, [
      '-NoProfile',
      '-NonInteractive',
      '-WindowStyle',
      'Hidden',
      '-Command',
      'Start-Process -FilePath $env:HACHIMI_OPEN_URL',
    ]);
    assert.equal(winSpec.env?.HACHIMI_OPEN_URL, oauthUrl);
    assert.ok(winSpec.env?.HACHIMI_OPEN_URL.includes('&response_type=code'));
    assert.ok(winSpec.env?.HACHIMI_OPEN_URL.includes('&code_challenge=cc_xyz789'));

    const macSpec = buildOpenUrlSpawnSpec(oauthUrl, 'darwin');
    assert.equal(macSpec.command, 'open');
    assert.deepEqual(macSpec.args, [oauthUrl]);

    const linuxSpec = buildOpenUrlSpawnSpec(oauthUrl, 'linux');
    assert.equal(linuxSpec.command, 'xdg-open');
    assert.deepEqual(linuxSpec.args, [oauthUrl]);
  });

  it('rejects non-http(s) URLs across platforms', () => {
    for (const bad of ['file:///C:/Windows/calc.exe', 'javascript:alert(1)', 'cmd.exe /c whoami', '']) {
      assert.throws(() => buildOpenUrlSpawnSpec(bad, 'win32'), /non-http\(s\)/i);
      assert.throws(() => buildOpenUrlSpawnSpec(bad, 'darwin'), /non-http\(s\)/i);
      assert.throws(() => buildOpenUrlSpawnSpec(bad, 'linux'), /non-http\(s\)/i);
    }
  });
});
