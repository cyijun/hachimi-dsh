// Forking a session and rolling one back (2026-10-18, user: the page said "Failed to fork chat"; the backend
// answered every thread/fork with "Claude backend does not implement thread/fork").
//
// As Claude.app branches a session (LocalSessionManager: the branch's CLI session id is new, its transcript is a
// copy of the parent's, cut before the message the branch leaves out, and its first run resumes the copy):
//   thread/fork      a new thread with the source's completed turns (up to lastTurnId when given); its transcript is
//                    a copy of the source's, cut before the prompt of the first turn left out, under a new CLI
//                    session id (= the new thread's id), so its first turn resumes the copy.
//   thread/rollback  the last numTurns turns dropped; the CLI session continues from a copy of the transcript cut
//                    before the prompt of the first dropped turn, under a new CLI session id (t.cliSessionId). The
//                    page uses it after a fork from an earlier turn (it forks all, then rolls back) and to edit the
//                    last message. The old transcript stays as it was.
// The CLI writes a session's transcript to ~/.claude/projects/<cwd, every character but [A-Za-z0-9] a dash>/<id>.jsonl
// (tools/remote/cli-runner.mjs gives it the account's real home in every mode); a thread's CLI session id is its
// own id unless a rollback replaced it.
//
// Where a turn starts in the transcript: the uuid of its prompt. Turns started since 2026-10-18 carry it
// (turn.promptUuid: host.mjs gives the CLI the prompt with that uuid, and the CLI keeps it as the entry's uuid);
// for older turns it is found by the prompt's text, in order, among the transcript's user prompts.
import {createReadStream, existsSync, readdirSync, renameSync, mkdirSync, createWriteStream} from 'node:fs';
import {join, dirname} from 'node:path';
import {userInfo} from 'node:os';
import {createInterface} from 'node:readline';
import {once} from 'node:events';

export interface PromptEntry {
  uuid: string;
  text: string;
}

export interface ForkableTurnItem {
  type?: string;
  content?: unknown;
  cliUuid?: string;
  [key: string]: unknown;
}

export interface ForkableTurn {
  promptUuid?: string;
  items?: ForkableTurnItem[];
  [key: string]: unknown;
}

export interface ForkableThread {
  id: string;
  cliSessionId?: string;
  cwd: string;
  hasSession?: boolean;
  turns?: ForkableTurn[];
  [key: string]: unknown;
}

export interface CopyTranscriptResult {
  path: string;
  lines: number;
}

// cctest points this at the run's own ~/.claude (cctest/lib/program-root.mjs TEST_SEAMS).
export const CLAUDE_PROJECTS: string = join(userInfo().homedir, '.claude', 'projects');

export const projectDirName = (cwd: string): string => String(cwd).replace(/[^A-Za-z0-9]/g, '-');
export const cliSessionOf = (t: {id?: string; cliSessionId?: string}): string => t.cliSessionId || t.id || '';

// The transcript of a CLI session that ran in cwd, or null. The CLI shortens very long project folder names, so
// a session not in the expected folder is looked for in all of them.
export function transcriptPath(cwd: string, sessionId: string, projects: string = CLAUDE_PROJECTS): string | null {
  const expected = join(projects, projectDirName(cwd), sessionId + '.jsonl');
  if (existsSync(expected)) return expected;
  let folders: string[] = [];
  try {
    folders = readdirSync(projects, {withFileTypes: true})
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return null;
  }
  for (const folder of folders) {
    const candidate = join(projects, folder, sessionId + '.jsonl');
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const normalized = (text: unknown): string => String(text ?? '').replace(/\s+/g, ' ').trim();
const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .filter((part): part is {type: string; text?: string} => Boolean(part && typeof part === 'object' && (part as {type?: unknown}).type === 'text'))
          .map((part) => part.text ?? '')
          .join('\n')
      : '';

// The prompts in a transcript, in file order: user entries of the main conversation that are not tool results,
// not meta entries (hook output, caveats) and not compaction summaries. {uuid, text}
export async function promptEntries(file: string): Promise<PromptEntry[]> {
  const prompts: PromptEntry[] = [];
  const lines = createInterface({input: createReadStream(file, {encoding: 'utf8'}), crlfDelay: Infinity});
  for await (const line of lines) {
    // most lines are assistant turns and tool results, some of them megabytes: skip them unparsed
    if (!line.includes('"type":"user"') || line.includes('"tool_use_id"')) continue;
    let entry: {
      type?: string;
      isSidechain?: boolean;
      isMeta?: boolean;
      isCompactSummary?: boolean;
      uuid?: string;
      message?: {role?: string; content?: unknown};
    };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type !== 'user' || entry.isSidechain || entry.isMeta || entry.isCompactSummary || typeof entry.uuid !== 'string') continue;
    if (entry.message?.role !== 'user') continue;
    prompts.push({uuid: entry.uuid, text: normalized(textOf(entry.message.content))});
  }
  return prompts;
}

// The prompt uuid of each turn (null where it is not found): turn.promptUuid when the transcript has it, else
// the next prompt after the previous turn's with the turn's first message text. Prompts the session read
// mid-turn (turn/steer, their uuids on the turn's user items as cliUuid) are not turn starts.
export function turnStarts(turns: readonly ForkableTurn[], prompts: readonly PromptEntry[]): Array<string | null> {
  const index = new Map<string, number>(prompts.map((prompt, at) => [prompt.uuid, at]));
  const steered = new Set<string>(
    turns.flatMap((turn) => (turn.items || []).map((item) => item.cliUuid).filter((u): u is string => Boolean(u))),
  );
  const starts: Array<string | null> = [];
  let from = 0;
  for (const turn of turns) {
    const idx = turn.promptUuid ? index.get(turn.promptUuid) : undefined;
    if (turn.promptUuid && idx !== undefined && idx >= from) {
      starts.push(turn.promptUuid);
      from = idx + 1;
      continue;
    }
    const first = (turn.items || []).find((item) => item.type === 'userMessage');
    const text = normalized(textOf(first?.content));
    let found = -1;
    if (first) {
      for (let at = from; at < prompts.length; at++) {
        if (!steered.has(prompts[at].uuid) && prompts[at].text === text) {
          found = at;
          break;
        }
      }
    }
    if (found < 0) {
      starts.push(null);
      continue;
    }
    starts.push(prompts[found].uuid);
    from = found + 1;
  }
  return starts;
}

// Claude.app's branch copy: the lines before the one whose uuid is cutBeforeUuid (all lines when it is null), a
// trailing line still being written left out; written next to the source as <newSessionId>.jsonl (through a
// temporary file). A cut that is not in the transcript is an error: the copy would keep turns the thread drops.
export async function copyTranscript(from: string, newSessionId: string, cutBeforeUuid: string | null = null): Promise<CopyTranscriptResult> {
  const to = join(dirname(from), newSessionId + '.jsonl');
  const temporary = to + '.fork-tmp';
  mkdirSync(dirname(to), {recursive: true});
  const out = createWriteStream(temporary, {mode: 0o600});
  const lines = createInterface({input: createReadStream(from, {encoding: 'utf8'}), crlfDelay: Infinity});
  let pending: string | null = null;
  let cut = false;
  let written = 0;
  const put = async (line: string): Promise<void> => {
    written++;
    if (!out.write(line + '\n')) await once(out, 'drain');
  };
  for await (const line of lines) {
    if (!line) continue;
    if (cutBeforeUuid && line.includes(cutBeforeUuid)) {
      let entry: {uuid?: string} | null = null;
      try {
        entry = JSON.parse(line);
      } catch {}
      if (entry?.uuid === cutBeforeUuid) {
        cut = true;
        break;
      }
    }
    if (pending !== null) await put(pending);
    pending = line;
  }
  lines.close();
  if (pending !== null && (cut || completeJson(pending))) await put(pending);
  out.end();
  await once(out, 'close');
  if (cutBeforeUuid && !cut) throw Error('the turn to cut at is not in the Claude transcript');
  renameSync(temporary, to);
  return {path: to, lines: written};
}

function completeJson(line: string): boolean {
  try {
    JSON.parse(line);
    return true;
  } catch {
    return false;
  }
}

// The CLI session of thread t, copied (cut before turn keep: the turns from there on are left out) to a new
// session newSessionId. null when t never ran a CLI session.
export async function branchTranscript(
  t: ForkableThread,
  keep: number,
  newSessionId: string,
  projects: string = CLAUDE_PROJECTS,
): Promise<CopyTranscriptResult | null> {
  if (!t.hasSession) return null;
  const from = transcriptPath(t.cwd, cliSessionOf(t), projects);
  if (!from) throw Error(`the Claude transcript of this session (${cliSessionOf(t)}) was not found`);
  let cutBeforeUuid: string | null = null;
  const turns = t.turns || [];
  if (keep < turns.length) {
    const starts = turnStarts(turns, await promptEntries(from));
    cutBeforeUuid = starts[keep];
    if (!cutBeforeUuid) throw Error(`turn ${keep + 1} of this session was not found in its Claude transcript`);
  }
  return copyTranscript(from, newSessionId, cutBeforeUuid);
}
