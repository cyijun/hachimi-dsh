#!/usr/bin/env node
// Standalone headless `gem` CLI built directly from Janus (Gemini Mac App) native protocol.
// Zero browser at runtime, zero Gemini.app GUI, multi-account + per-account locked exit isolation.
import { readFileSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolveHachimiRoot } from '../config.ts';
import {
  listGemAccounts,
  loginViaOrangeFinger,
  loginViaPkce,
  readGemAuth,
  removeGemAccount,
  resolveGemAccount,
  setGemAccountEgress,
  writeActiveAccount,
  type GemAccountSummary,
} from './gem-auth.ts';
import {
  fetchGemQuota,
  GEM_EFFORTS,
  GEM_MODELS,
  listGemConversations,
  listGemDevices,
  runGemTurn,
  type FetchGemQuotaResult,
} from './gem-client.ts';
import {
  clearCooldowns,
  disablePoolMode,
  enablePoolMode,
  evaluatePoolStatus,
  listConfiguredEgresses,
  parseStrictMaxConcurrent,
  probeConfiguredEgress,
  probeEgressEndpoint,
  savePoolConfig,
  setPoolAccountConfig,
  setPoolEnabledAccounts,
  setPoolGlobalSettings,
  upsertGuardEgress,
  type PoolStatusSnapshot,
} from './gem-pool.ts';

// Default runtime root resolves from HACHIMI_ROOT or ~/.hachimi via resolveHachimiRoot().

export interface ParsedCliArgs {
  pos: string[];
  flags: Record<string, string | boolean>;
}

export interface ListedAccountWithQuota extends GemAccountSummary {
  quota?: {
    ok: boolean;
    tierName?: string;
    egressId?: string;
    exitIp?: string;
    fiveHour?: { utilization: number; resetsAt?: number; status?: string } | null;
    sevenDay?: { utilization: number; resetsAt?: number; status?: string } | null;
    error?: string;
  };
}

export interface GemCliDeps {
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
  loginPkce?: typeof loginViaPkce;
  loginOrangeFinger?: typeof loginViaOrangeFinger;
  fetchQuota?: typeof fetchGemQuota;
  listConversations?: typeof listGemConversations;
  listDevices?: typeof listGemDevices;
  probeEgress?: typeof probeEgressEndpoint;
  probeConfiguredEgress?: typeof probeConfiguredEgress;
  upsertEgress?: typeof upsertGuardEgress;
  promptInput?: (prompt: string) => Promise<string>;
  isTTY?: boolean;
}

const BOOLEAN_FLAGS = new Set([
  'help',
  'json',
  'temp',
  'no-browser',
  'legacy-orangefinger',
  'with-quota',
  'yes',
  'no-active-check',
  'clear-accounts',
]);

export function parseArgs(argv: string[]): ParsedCliArgs {
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq !== -1) {
        const k = a.slice(2, eq);
        flags[k] = a.slice(eq + 1);
        continue;
      }
      const k = a.slice(2);
      if (BOOLEAN_FLAGS.has(k)) {
        flags[k] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[k] = next;
        i++;
      } else {
        flags[k] = true;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

function defaultConfirmPrompt(promptText: string): Promise<string> {
  return new Promise((resolvePrompt) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    rl.question(promptText, (answer) => {
      rl.close();
      resolvePrompt(answer);
    });
  });
}

export async function runGemCli(argv: string[], deps: GemCliDeps = {}): Promise<number> {
  const stdout = deps.stdout || ((s: string) => { process.stdout.write(s); });
  const stderr = deps.stderr || ((s: string) => { process.stderr.write(s); });
  const doLoginPkce = deps.loginPkce || loginViaPkce;
  const doLoginLegacy = deps.loginOrangeFinger || loginViaOrangeFinger;
  const doFetchQuota = deps.fetchQuota || fetchGemQuota;
  const doListConversations = deps.listConversations || listGemConversations;
  const doListDevices = deps.listDevices || listGemDevices;
  const doProbeEgress = deps.probeEgress || probeEgressEndpoint;
  const doProbeConfiguredEgress = deps.probeConfiguredEgress || probeConfiguredEgress;
  const doUpsertEgress = deps.upsertEgress || upsertGuardEgress;
  const doPrompt = deps.promptInput || defaultConfirmPrompt;
  const isTTY = deps.isTTY !== undefined ? deps.isTTY : Boolean(process.stdin.isTTY);

  const { pos, flags } = parseArgs(argv);
  const root = resolveHachimiRoot(typeof flags.root === 'string' ? flags.root : null);
  const cmd = pos[0] || 'help';

  if (cmd === 'help' || flags.help) {
    stdout(`gem — Headless Janus (Gemini) CLI with per-account auth & locked exit isolation

Usage:
  gem auth login --account <email> [--egress <id>] [--no-browser]
                 [--legacy-orangefinger --profile <id>]
  gem auth list [--with-quota]                         List authenticated accounts & active flag
  gem auth status [--with-quota]                       Alias for auth list
  gem auth use <email>                                 Set default active account
  gem auth set-egress <email> --egress <id> [--json]   Rebind account egressId (validated against guard.json)
  gem auth remove <email> [--yes]                      Remove stored account credentials
  gem pool status [--json]                             Show concurrency pool mode, leases & egress health
  gem pool enable [--accounts <a,b,...>] [--clear-accounts] [--require-independent-egress true|false] [--json]
                                                       Enable multi-account pool mode (shared egress allowed by default)
  gem pool disable [--json]                            Disable pool mode and return to single-account mode
  gem pool set <email> [--max <1-15>] [--enabled true|false] [--json]
  gem pool set [--max-concurrent <1-15>] [--require-independent-egress true|false] [--json]
  gem pool set --accounts <a,b,...> | --clear-accounts [--require-independent-egress true|false] [--json]
                                                       Configure concurrency cap, egress policy, or enabledAccounts whitelist
  gem pool clear-cooldown [<email>] [--json]           Clear cooldown state for one or all accounts
  gem egress list [--json]                             List configured non-sensitive egress exits from guard.json
  gem egress probe [--egress <id> | --type <http-connect|socks5> --host <ip> --port <n>] [--json]
                                                       Probe proxy exit IP via local bridge without writing guard.json
  gem egress upsert --id <id> --type <http-connect|socks5> --host <ip> --port <n> [--region <r>] [--tz <tz>] [--json]
                                                       Probe real exit IP and atomically upsert guard.json (0600)
  gem quota [--account <email>] [--json]               Fetch live 5h/weekly quota via gRPC
  gem sessions [--account <email>] [--limit <n>] [--max-pages <n>] [--no-active-check] [--json]
                                                       List cross-device cloud conversations & active/recent counts
  gem devices [--account <email>] [--json]             List registered Janus desktop devices via gRPC
  gem models                                           List supported Janus models & efforts
  gem run --prompt <text> [--account <email>] [--cwd <dir>] [--mode task|cloud-task|deep-research]
          [--model neon|carbon|helium|auto] [--effort high|medium|low]
          [--conv <cid>] [--parent-req <rid>] [--parent-resp <rcid>] [--temp] [--json]
`);
    return 0;
  }

  if (cmd === 'models') {
    stdout(JSON.stringify({ models: GEM_MODELS, efforts: GEM_EFFORTS }, null, 2) + '\n');
    return 0;
  }

  if (cmd === 'auth') {
    const sub = pos[1] || 'status';

    if (sub === 'status' || sub === 'list') {
      const accounts: ListedAccountWithQuota[] = listGemAccounts(root).map((a) => ({ ...a }));
      if (flags['with-quota']) {
        for (const a of accounts) {
          try {
            const q = await doFetchQuota({
              root,
              account: a.account,
              egressId: a.egressId ?? null,
              profileId: a.profileId ?? null,
            });
            a.quota = {
              ok: true,
              tierName: q.tierName,
              egressId: q.egressId,
              exitIp: q.exitIp,
              fiveHour: q.reading?.windows?.five_hour ?? null,
              sevenDay: q.reading?.windows?.seven_day ?? null,
            };
          } catch (err) {
            a.quota = {
              ok: false,
              error: (err as Error | null)?.message || String(err),
            };
          }
        }
      }
      stdout(JSON.stringify(accounts, null, 2) + '\n');
      return 0;
    }

    if (sub === 'login') {
      const account = typeof flags.account === 'string' ? flags.account.trim() : '';
      const egressId = typeof flags.egress === 'string' ? flags.egress.trim() : null;
      const legacy = Boolean(flags['legacy-orangefinger']);
      const noBrowser = Boolean(flags['no-browser']);
      if (!account) {
        stderr('Missing --account <email>\n');
        return 2;
      }
      if (legacy) {
        const profileId = typeof flags.profile === 'string' ? flags.profile.trim() : '';
        if (!profileId) {
          stderr('Missing --profile <id> (required with --legacy-orangefinger)\n');
          return 2;
        }
        const res = await doLoginLegacy({ root, account, profileId, egressId });
        stdout(JSON.stringify(res, null, 2) + '\n');
        return 0;
      }
      const res = await doLoginPkce({
        root,
        account,
        egressId,
        noBrowser,
        onOutput: (line) => stderr(`${line}\n`),
        ...(deps.promptInput ? { promptInput: deps.promptInput } : {}),
      });
      stdout(JSON.stringify(res, null, 2) + '\n');
      return 0;
    }

    if (sub === 'use') {
      const target = String(pos[2] || (typeof flags.account === 'string' ? flags.account : '')).trim();
      if (!target) {
        stderr('Usage: gem auth use <email>\n');
        return 2;
      }
      const auth = readGemAuth(root, target);
      if (!auth?.account) {
        stderr(`Account not found: ${target}\n`);
        return 1;
      }
      writeActiveAccount(root, auth.account);
      stdout(JSON.stringify({ ok: true, activeAccount: auth.account }, null, 2) + '\n');
      return 0;
    }

    if (sub === 'set-egress') {
      const target = String(pos[2] || (typeof flags.account === 'string' ? flags.account : '')).trim();
      const egressId = typeof flags.egress === 'string' ? flags.egress.trim() : '';
      if (!target || !egressId) {
        stderr('Usage: gem auth set-egress <email> --egress <egressId> [--json]\n');
        return 2;
      }
      try {
        const res = setGemAccountEgress(root, target, egressId);
        stdout(JSON.stringify(res, null, 2) + '\n');
        return 0;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (flags.json) {
          stdout(JSON.stringify({ ok: false, error: msg }, null, 2) + '\n');
        } else {
          stderr(`${msg}\n`);
        }
        return 1;
      }
    }

    if (sub === 'remove') {
      const target = String(pos[2] || (typeof flags.account === 'string' ? flags.account : '')).trim();
      if (!target) {
        stderr('Usage: gem auth remove <email> [--yes]\n');
        return 2;
      }
      const existing = readGemAuth(root, target);
      if (!existing) {
        stderr(`Account not found: ${target}\n`);
        return 1;
      }
      if (!flags.yes) {
        if (!isTTY && !deps.promptInput) {
          stderr('Refusing to remove account without --yes in non-interactive mode\n');
          return 2;
        }
        const answer = (await doPrompt(`Remove stored credentials for ${target}? [y/N]: `)).trim().toLowerCase();
        if (answer !== 'y' && answer !== 'yes') {
          stderr('Cancelled.\n');
          return 1;
        }
      }
      const res = removeGemAccount(root, target);
      stdout(JSON.stringify({ ok: true, ...res }, null, 2) + '\n');
      return 0;
    }

    stderr(`Unknown auth subcommand: ${sub}\n`);
    return 2;
  }

  if (cmd === 'pool') {
    const sub = pos[1] || 'status';

    const parseAccountsFlag = (raw: string | boolean): string[] => {
      if (typeof raw !== 'string') return [];
      return raw
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    };

    const parseBoolFlag = (raw: string | boolean | undefined, name: string): boolean | undefined | 'invalid' => {
      if (raw === undefined) return undefined;
      const val = typeof raw === 'boolean' ? String(raw) : String(raw).trim().toLowerCase();
      if (val === 'true' || val === '1') return true;
      if (val === 'false' || val === '0') return false;
      stderr(`Invalid --${name} value "${String(raw)}": expected true or false\n`);
      return 'invalid';
    };

    const formatPoolText = (st: PoolStatusSnapshot): string => {
      const whitelistSuffix =
        st.enabledAccounts !== null ? `, whitelist=${st.enabledAccounts.join(',') || '(empty)'}` : '';
      const lines = [
        `Pool mode: ${st.mode} (defaultMaxConcurrent=${st.defaultMaxConcurrent}, requireIndependentEgress=${st.requireIndependentEgress ? 'true' : 'false'}, activeAccount=${st.activeAccount || 'none'}${whitelistSuffix})`,
        `Capacity: ${st.totalActiveLeases}/${st.totalCapacity} active leases (eligible: ${st.eligibleCount}/${st.enabledCount} enabled)`,
      ];
      if (!st.accounts.length) {
        lines.push('  (no accounts configured)');
      } else {
        for (const a of st.accounts) {
          const stateTag = !a.enabled ? 'disabled' : a.eligible ? 'enabled, eligible' : 'enabled, INELIGIBLE';
          const activeTag = a.active ? ' (active)' : '';
          const egressDetail = a.independentEgress.ok
            ? `${a.egressId} (${a.endpoint} -> ${a.expectedIp})`
            : `${a.egressId || 'none'} (INVALID: ${a.independentEgress.reason})`;
          const cdText = a.cooldownRemainingMs > 0 ? `${Math.ceil(a.cooldownRemainingMs / 1000)}s` : 'none';
          lines.push(
            `  ${a.account} [${stateTag}]${activeTag}  leases=${a.activeLeases}/${a.maxConcurrent}  egress=${egressDetail}  cooldown=${cdText}`,
          );
        }
      }
      if (st.sharedEgressNotice && !st.requireIndependentEgress) {
        lines.push(`Shared egress info (non-blocking): ${st.sharedEgressNotice}`);
      }
      if (st.warnings.length > 0) {
        lines.push('Warnings:');
        for (const w of st.warnings) {
          lines.push(`  - ${w}`);
        }
      }
      return lines.join('\n') + '\n';
    };

    if (sub === 'status') {
      const status = evaluatePoolStatus(root);
      if (flags.json) {
        stdout(JSON.stringify(status, null, 2) + '\n');
      } else {
        stdout(formatPoolText(status));
      }
      return 0;
    }

    if (sub === 'enable') {
      const reqInd = parseBoolFlag(flags['require-independent-egress'], 'require-independent-egress');
      if (reqInd === 'invalid') return 2;
      const accountsOpt =
        flags['clear-accounts']
          ? null
          : flags.accounts !== undefined
            ? parseAccountsFlag(flags.accounts)
            : undefined;
      const res = enablePoolMode(root, {
        ...(accountsOpt !== undefined ? { accounts: accountsOpt } : {}),
        ...(reqInd !== undefined ? { requireIndependentEgress: reqInd } : {}),
      });
      if (flags.json) {
        stdout(JSON.stringify(res, null, 2) + '\n');
      } else if (!res.ok) {
        stderr(`${res.error}\n`);
        stdout(formatPoolText(res.status));
      } else {
        stdout(`Pool mode enabled (eligible=${res.status.eligibleCount}, totalCapacity=${res.status.totalCapacity}).\n`);
        stdout(formatPoolText(res.status));
      }
      return res.ok ? 0 : 1;
    }

    if (sub === 'disable') {
      const res = disablePoolMode(root);
      if (flags.json) {
        stdout(JSON.stringify(res, null, 2) + '\n');
      } else {
        stdout('Pool mode disabled (mode=single).\n');
      }
      return 0;
    }

    if (sub === 'clear-cooldown') {
      const target = String(pos[2] || (typeof flags.account === 'string' ? flags.account : '')).trim();
      const res = clearCooldowns(root, target || null);
      if (flags.json) {
        stdout(JSON.stringify(res, null, 2) + '\n');
      } else if (res.count === 0) {
        stdout(target ? `No active cooldown for ${target}.\n` : 'No active cooldowns to clear.\n');
      } else {
        stdout(`Cleared cooldown for ${res.cleared.join(', ')}.\n`);
      }
      return 0;
    }

    if (sub === 'set') {
      const reqInd = parseBoolFlag(flags['require-independent-egress'], 'require-independent-egress');
      if (reqInd === 'invalid') return 2;
      const rawMaxFlag = flags['max-concurrent'] !== undefined ? flags['max-concurrent'] : flags.max;
      if (flags['clear-accounts'] || flags.accounts !== undefined) {
        const accountsVal = flags['clear-accounts'] ? null : parseAccountsFlag(flags.accounts);
        let parsedGlobalMax: number | undefined;
        if (rawMaxFlag !== undefined) {
          try {
            parsedGlobalMax = parseStrictMaxConcurrent(rawMaxFlag);
          } catch (err) {
            stderr(`${(err as Error).message}\n`);
            return 2;
          }
        }
        if (parsedGlobalMax !== undefined) {
          setPoolGlobalSettings(root, { maxConcurrent: parsedGlobalMax });
        }
        const res = setPoolEnabledAccounts(root, accountsVal, {
          ...(reqInd !== undefined ? { requireIndependentEgress: reqInd } : {}),
        });
        if (flags.json) {
          stdout(JSON.stringify(res, null, 2) + '\n');
        } else if (!res.ok) {
          stderr(`${res.error}\n`);
        } else {
          const listDesc =
            res.status.enabledAccounts !== null
              ? res.status.enabledAccounts.join(', ')
              : '(cleared — all valid-egress accounts)';
          stdout(`Updated pool enabledAccounts: ${listDesc}\n`);
        }
        return res.ok ? 0 : 1;
      }

      const target = String(pos[2] || (typeof flags.account === 'string' ? flags.account : '')).trim();
      if (!target && (reqInd !== undefined || rawMaxFlag !== undefined)) {
        let parsedGlobalMax: number | undefined;
        if (rawMaxFlag !== undefined) {
          try {
            parsedGlobalMax = parseStrictMaxConcurrent(rawMaxFlag);
          } catch (err) {
            stderr(`${(err as Error).message}\n`);
            return 2;
          }
        }
        const res =
          parsedGlobalMax !== undefined
            ? setPoolGlobalSettings(root, {
                maxConcurrent: parsedGlobalMax,
                ...(reqInd !== undefined ? { requireIndependentEgress: reqInd } : {}),
              })
            : savePoolConfig(root, { requireIndependentEgress: reqInd });
        if (flags.json) {
          stdout(JSON.stringify(res, null, 2) + '\n');
        } else if (!res.ok) {
          stderr(`${res.error}\n`);
        } else {
          stdout(
            `Updated pool settings: defaultMaxConcurrent=${res.status.defaultMaxConcurrent}, requireIndependentEgress=${res.status.requireIndependentEgress ? 'true' : 'false'}\n`,
          );
        }
        return res.ok ? 0 : 1;
      }
      if (!target) {
        stderr('Usage: gem pool set <email> [--max <1-15>] [--enabled true|false] | --max-concurrent <1-15> | --accounts <a,b,...> | --clear-accounts | --require-independent-egress true|false\n');
        return 2;
      }
      let maxConcurrent: number | undefined;
      if (rawMaxFlag !== undefined) {
        try {
          maxConcurrent = parseStrictMaxConcurrent(rawMaxFlag);
        } catch (err) {
          stderr(`${(err as Error).message}\n`);
          return 2;
        }
      }
      let enabled: boolean | undefined;
      if (flags.enabled !== undefined) {
        const rawEnabled = typeof flags.enabled === 'boolean' ? String(flags.enabled) : String(flags.enabled).trim().toLowerCase();
        if (rawEnabled === 'true' || rawEnabled === '1') {
          enabled = true;
        } else if (rawEnabled === 'false' || rawEnabled === '0') {
          enabled = false;
        } else {
          stderr(`Invalid --enabled value "${String(flags.enabled)}": expected true or false\n`);
          return 2;
        }
      }

      const res = setPoolAccountConfig(root, target, { maxConcurrent, enabled });
      if (flags.json) {
        stdout(JSON.stringify(res, null, 2) + '\n');
      } else if (!res.ok) {
        stderr(`${res.error}\n`);
      } else {
        const acct = res.account;
        stdout(
          `Updated ${target}: enabled=${acct?.enabled ? 'true' : 'false'}, maxConcurrent=${acct?.maxConcurrent ?? res.status.defaultMaxConcurrent}, eligible=${acct?.eligible ? 'true' : 'false'}\n`,
        );
        if (res.warnings.length > 0) {
          for (const w of res.warnings) {
            stderr(`Warning: ${w}\n`);
          }
        }
      }
      return res.ok ? 0 : 1;
    }

    stderr(`Unknown pool subcommand: ${sub}\n`);
    return 2;
  }

  if (cmd === 'egress') {
    const sub = pos[1] || 'list';
    if (sub === 'list') {
      const egresses = listConfiguredEgresses(root);
      if (flags.json) {
        stdout(JSON.stringify(egresses, null, 2) + '\n');
      } else if (!egresses.length) {
        stdout('(no exits configured in guard.json)\n');
      } else {
        for (const e of egresses) {
          const defTag = e.isDefault ? ' (default)' : '';
          stdout(`${e.egressId}${defTag}  ${e.type}  ${e.host}:${e.port} -> ${e.expectedIp}  [${e.country}, ${e.tz}]\n`);
        }
      }
      return 0;
    }
    if (sub === 'probe') {
      const targetId = String(
        (typeof flags.egress === 'string' ? flags.egress : '') ||
          (typeof flags.id === 'string' ? flags.id : '') ||
          pos[2] ||
          '',
      ).trim();
      const hasDirectTarget = typeof flags.host === 'string' || flags.port !== undefined;
      try {
        if (targetId && !hasDirectTarget) {
          const res = await doProbeConfiguredEgress(root, targetId);
          if (flags.json) {
            stdout(JSON.stringify(res, null, 2) + '\n');
          } else {
            stdout(`${res.egressId}  ${res.type}  ${res.host}:${res.port} -> ${res.expectedIp}\n`);
          }
          return 0;
        }
        const typeRaw = typeof flags.type === 'string' ? flags.type.trim() : '';
        const hostRaw = typeof flags.host === 'string' ? flags.host.trim() : '';
        const portRaw = flags.port;
        if (!typeRaw || !hostRaw || portRaw === undefined) {
          stderr('Usage: gem egress probe --egress <id> | --type <http-connect|socks5> --host <ipv4> --port <port> [--username <u> --password <p>] [--json]\n');
          return 2;
        }
        const res = await doProbeEgress({
          type: typeRaw as 'http-connect' | 'socks5',
          host: hostRaw,
          port: Number(portRaw),
          ...(typeof flags.username === 'string' ? { username: flags.username } : {}),
          ...(typeof flags.password === 'string' ? { password: flags.password } : {}),
        });
        if (flags.json) {
          stdout(JSON.stringify(res, null, 2) + '\n');
        } else {
          stdout(`${res.type}  ${res.host}:${res.port} -> ${res.expectedIp}\n`);
        }
        return 0;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (flags.json) {
          stdout(JSON.stringify({ ok: false, error: msg }, null, 2) + '\n');
        } else {
          stderr(`${msg}\n`);
        }
        return 1;
      }
    }

    if (sub === 'upsert') {
      const egressId = String(
        (typeof flags.id === 'string' ? flags.id : '') ||
          (typeof flags.egress === 'string' ? flags.egress : '') ||
          pos[2] ||
          '',
      ).trim();
      const typeRaw = typeof flags.type === 'string' ? flags.type.trim() : '';
      const hostRaw = typeof flags.host === 'string' ? flags.host.trim() : '';
      const portRaw = flags.port;
      if (!egressId || !typeRaw || !hostRaw || portRaw === undefined) {
        stderr('Usage: gem egress upsert --id <egressId> --type <http-connect|socks5> --host <ipv4> --port <port> [--region <region>] [--tz <tz>] [--username <u> --password <p>] [--json]\n');
        return 2;
      }
      try {
        const res = await doUpsertEgress(root, {
          egressId,
          type: typeRaw as 'http-connect' | 'socks5',
          host: hostRaw,
          port: Number(portRaw),
          ...(typeof flags.region === 'string' ? { region: flags.region } : {}),
          ...(typeof flags.country === 'string' ? { country: flags.country } : {}),
          ...(typeof flags.tz === 'string' ? { tz: flags.tz } : {}),
          ...(typeof flags.timezone === 'string' ? { timezone: flags.timezone } : {}),
          ...(typeof flags.locale === 'string' ? { locale: flags.locale } : {}),
          ...(typeof flags.label === 'string' ? { label: flags.label } : {}),
          ...(typeof flags.username === 'string' ? { username: flags.username } : {}),
          ...(typeof flags.password === 'string' ? { password: flags.password } : {}),
        });
        if (flags.json) {
          stdout(JSON.stringify(res, null, 2) + '\n');
        } else {
          stdout(
            `${res.created ? 'Added' : 'Updated'} egress ${res.egress.egressId} (${res.egress.type} ${res.egress.host}:${res.egress.port} -> ${res.probedIp})\n`,
          );
        }
        return 0;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (flags.json) {
          stdout(JSON.stringify({ ok: false, error: msg }, null, 2) + '\n');
        } else {
          stderr(`${msg}\n`);
        }
        return 1;
      }
    }

    stderr(`Unknown egress subcommand: ${sub}\n`);
    return 2;
  }

  if (cmd === 'quota') {
    const accounts = typeof flags.account === 'string'
      ? [{
          account: flags.account,
          egressId: typeof flags.egress === 'string' ? flags.egress : null,
          profileId: typeof flags.profile === 'string' ? flags.profile : null,
        }]
      : listGemAccounts(root);
    if (!accounts.length) {
      stderr('No authenticated gem accounts found.\n');
      return 1;
    }
    const results: Array<FetchGemQuotaResult | { ok: false; account: string; error: string }> = [];
    for (const a of accounts) {
      try {
        results.push(await doFetchQuota({ root, account: a.account, egressId: a.egressId, profileId: a.profileId }));
      } catch (err) {
        results.push({ ok: false, account: a.account, error: (err as Error | null)?.message || String(err) });
      }
    }
    if (flags.json) {
      stdout(JSON.stringify(results.length === 1 && flags.account ? results[0] : results, null, 2) + '\n');
    } else {
      for (const r of results) {
        if (!r.ok) {
          stdout(`${r.account}: ERROR ${r.error}\n`);
          continue;
        }
        const h5 = r.reading?.windows?.five_hour;
        const wk = r.reading?.windows?.seven_day;
        const fmt = (w: { utilization: number } | undefined): string => (w ? `${Math.round(w.utilization * 100)}%` : '—');
        stdout(`${r.account} [${r.tierName}] (${r.egressId} ${r.exitIp})  5h=${fmt(h5)}  weekly=${fmt(wk)}\n`);
      }
    }
    return 0;
  }

  if (cmd === 'sessions') {
    const account = resolveGemAccount(root, {
      explicitAccount: typeof flags.account === 'string' ? flags.account : null,
    }) || '';
    if (!account) {
      stderr('No authenticated gem account. Run `gem auth login --account <email>` first.\n');
      return 1;
    }
    const parsePosInt = (raw: string | boolean | undefined, name: string, fallback: number, maxVal: number): number | null => {
      if (raw === undefined) return fallback;
      const s = typeof raw === 'string' ? raw.trim() : '';
      if (!/^\d+$/.test(s)) {
        stderr(`Invalid --${name} value "${String(raw)}": expected positive integer\n`);
        return null;
      }
      const n = Number.parseInt(s, 10);
      if (n < 1 || n > maxVal) {
        stderr(`Invalid --${name} value "${s}": must be between 1 and ${maxVal}\n`);
        return null;
      }
      return n;
    };
    const limit = parsePosInt(flags.limit, 'limit', 10, 200);
    if (limit === null) return 2;
    const maxPages = parsePosInt(flags['max-pages'], 'max-pages', 10, 50);
    if (maxPages === null) return 2;
    const includeActiveCheck = !flags['no-active-check'];

    const res = await doListConversations({
      root,
      account,
      egressId: typeof flags.egress === 'string' ? flags.egress : null,
      profileId: typeof flags.profile === 'string' ? flags.profile : null,
      limit,
      maxPages,
      includeActiveCheck,
    });

    if (flags.json) {
      stdout(JSON.stringify(res, null, 2) + '\n');
    } else {
      const totalLabel = `${res.totalCount}${res.truncated ? '+' : ''}`;
      const egressLabel = res.egressId ? ` (${res.egressId}${res.exitIp ? ` ${res.exitIp}` : ''})` : '';
      stdout(
        `${res.account}${egressLabel}  total=${totalLabel} (agent=${res.agentCount}, chat=${res.chatCount})  active=${res.activeCount} [${res.activeCheckMethod}]  recent10m=${res.recentActiveCount}\n`,
      );
      for (const s of res.sessions) {
        const ts = s.updatedAtMs > 0 ? new Date(s.updatedAtMs).toISOString() : 'unknown';
        const hostTag = s.deviceHost ? ` @${s.deviceHost}` : '';
        const title = (s.title || '(untitled)').replace(/\s+/g, ' ').slice(0, 72);
        stdout(`  [${s.status}] ${s.cid}  ${ts}${hostTag}  ${title}\n`);
      }
    }
    return 0;
  }

  if (cmd === 'devices') {
    const account = resolveGemAccount(root, {
      explicitAccount: typeof flags.account === 'string' ? flags.account : null,
    }) || '';
    if (!account) {
      stderr('No authenticated gem account. Run `gem auth login --account <email>` first.\n');
      return 1;
    }
    const res = await doListDevices({
      root,
      account,
      egressId: typeof flags.egress === 'string' ? flags.egress : null,
      profileId: typeof flags.profile === 'string' ? flags.profile : null,
    });
    if (flags.json) {
      stdout(JSON.stringify(res, null, 2) + '\n');
    } else {
      const egressLabel = res.egressId ? ` (${res.egressId}${res.exitIp ? ` ${res.exitIp}` : ''})` : '';
      stdout(`${res.account}${egressLabel}  devices=${res.deviceCount}\n`);
      for (const d of res.devices) {
        const ts = d.updatedAtMs > 0 ? new Date(d.updatedAtMs).toISOString() : 'unknown';
        stdout(`  ${d.host}  id=${d.deviceId || '—'}  updated=${ts}  tools=${d.toolDeclCount}\n`);
      }
    }
    return 0;
  }

  if (cmd === 'run') {
    const account = resolveGemAccount(root, {
      explicitAccount: typeof flags.account === 'string' ? flags.account : null,
    }) || '';
    if (!account) {
      stderr('No authenticated gem account. Run `gem auth login --account <email>` first.\n');
      return 2;
    }
    let prompt = typeof flags.prompt === 'string' ? flags.prompt : pos.slice(1).join(' ');
    if (!prompt && !process.stdin.isTTY) {
      prompt = readFileSync(0, 'utf8').trim();
    }
    if (!prompt) {
      stderr('Missing --prompt\n');
      return 2;
    }
    const asJson = !!flags.json;
    const ac = new AbortController();
    process.on('SIGINT', () => ac.abort());
    process.on('SIGTERM', () => ac.abort());

    let printed = '';
    const res = await runGemTurn({
      root,
      account,
      egressId: typeof flags.egress === 'string' ? flags.egress : null,
      profileId: typeof flags.profile === 'string' ? flags.profile : null,
      prompt,
      cwd: typeof flags.cwd === 'string' ? flags.cwd : process.cwd(),
      mode: typeof flags.mode === 'string' ? flags.mode : 'task',
      model: typeof flags.model === 'string' ? flags.model : 'neon',
      effort: typeof flags.effort === 'string' ? flags.effort : 'high',
      conversationId: typeof flags.conv === 'string' ? flags.conv : '',
      parentRequestId: typeof flags['parent-req'] === 'string' ? flags['parent-req'] : '',
      parentResponseId: typeof flags['parent-resp'] === 'string' ? flags['parent-resp'] : '',
      temporary: !!flags.temp,
      signal: ac.signal,
      onEvent(ev) {
        if (asJson) {
          stdout(JSON.stringify(ev) + '\n');
        } else if (ev.type === 'tool_start') {
          stderr(`[tool] ${ev.name} ${JSON.stringify(ev.args).slice(0, 160)}\n`);
        } else if (ev.type === 'tool_end') {
          stderr(`[tool] ${ev.name} -> ${ev.ok ? 'ok' : 'ERR: ' + ev.error}\n`);
        } else if (ev.type === 'web_search_start') {
          stderr(`[search] ${ev.query || 'Google Search'}\n`);
        } else if (ev.type === 'status') {
          stderr(`[status] ${ev.text}\n`);
        } else if (ev.type === 'text_delta') {
          stdout(ev.delta);
          printed = ev.full;
        } else if (ev.type === 'text_replace') {
          if (!printed) {
            stdout(ev.full);
          } else if (ev.full.length > printed.length && ev.full.startsWith(printed)) {
            stdout(ev.full.slice(printed.length));
          }
          printed = ev.full;
        }
      },
    });
    if (!asJson) {
      if (res.text && res.text !== printed) {
        if (res.text.startsWith(printed)) stdout(res.text.slice(printed.length));
        else stdout('\n' + res.text);
      }
      stdout('\n');
    }
    return 0;
  }

  stderr(`Unknown command: ${cmd}. Run \`gem help\`.\n`);
  return 2;
}

function isMainEntry(): boolean {
  const arg1 = process.argv[1];
  if (!arg1) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(arg1);
    if (entryPath === selfPath) return true;
    const selfStem = selfPath.replace(/\.(ts|mjs)$/, '');
    const entryStem = entryPath.replace(/\.(ts|mjs)$/, '');
    if (entryStem === selfStem) return true;
  } catch {
    const b = basename(arg1);
    if (b === 'gem-cli.ts' || b === 'gem-cli.mjs' || b === 'gem') return true;
  }
  return false;
}

if (isMainEntry()) {
  runGemCli(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error((err as Error | null)?.stack || (err as Error | null)?.message || String(err));
      process.exit(1);
    });
}
