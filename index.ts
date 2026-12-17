/**
 * opencode-advisor: oh-my-pi's advisor for OpenCode V2.
 *
 * One or more reviewer models watch each top-level session. After every
 * primary step (or only final answers, per `reviewMode`) the new transcript
 * delta goes to each advisor's own long-lived session, where the advisor can
 * investigate with its granted tools (default read/grep/glob) and answer
 * through the `advise` tool. Notes reach the primary as `<advisory>` synthetic
 * messages: `blocker` steers immediately, `nit`/`concern` raised mid-turn wait
 * for the turn to end, and after a final answer a note at or above
 * `continueSeverity` wakes the agent once. See README.md.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Plugin } from '@opencode/plugin';
import { AdvisorRpc } from './rpc.ts';
import { evictStaleResults } from './src/eviction.ts';
import { EmissionGuard, normalizeAdvisorNote } from './src/guard.ts';
import { adviseToolDescription, harnessContext, systemPrompt } from './src/prompts.ts';
import { ADVISOR_METADATA_KEY, renderDelta, renderMessage } from './src/render.ts';
import { discoverWatchdog, type AdvisorEntry, type ReviewMode, type Watchdog } from './src/watchdog.ts';

type AnyRecord = Record<string, any>;
type Severity = 'nit' | 'concern' | 'blocker';
const RANK: Record<Severity, number> = { nit: 1, concern: 2, blocker: 3 };

interface Options {
  model?: string;
  fallbackModels?: string[];
  enabled?: boolean;
  reviewMode?: ReviewMode;
  reviewInterval?: number;
  maxNotesPerUpdate?: number;
  immuneTurns?: number;
  continueSeverity?: Severity;
  includeReasoning?: boolean;
}

interface Note {
  advisor: string;
  slug: string;
  /** Omitted means a plain nit, as in omp. */
  severity?: Severity;
  text: string;
  /** Primary turn the review covered, for ordering and `turns_ago`. */
  turn: number;
}

const rankOf = (severity: Severity | undefined): number => RANK[severity ?? 'nit'];

interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

interface Runtime {
  entry: AdvisorEntry;
  models: ModelRef[];
  modelIndex: number;
  sessionID?: string;
  guard: EmissionGuard;
  backlog: AnyRecord[];
  backlogInProgress: boolean;
  backlogTurn: number;
  eligibleCount: number;
  /** Whether the update under review covers an in-progress primary turn. */
  inProgressUpdate: boolean;
  coveredTurn: number;
  /** Non-blockers withheld while the reviewed turn was in progress. */
  deferred: { key: string; note: Note }[];
  droppedCycles: number;
  halted: boolean;
  lastError?: string;
  delivered: number;
  /** Evicted advisor tool results (part id → original tokens), replayed on every request. */
  evicted: Map<string, number>;
  /** User messages in the advisor session when eviction was last decided; once per review, as in omp. */
  evictionReview: number;
}

interface Primary {
  id: string;
  enabled: boolean;
  running: boolean;
  stopped: boolean;
  cursor?: string;
  /** Completed primary turns (steps). */
  turn: number;
  /** Turn of the last steered concern/blocker; concerns stay asides for `immuneTurns` after it. */
  immuneStart?: number;
  skipNextFinal: boolean;
  /** Preserved notes, sent just before the next user message so they never sit pending in the inbox. */
  held: Note[];
  runtimes: Map<string, Runtime>;
}

/**
 * State shared by every copy of this plugin in one process for one directory. The server can load
 * the plugin several times for the same directory (reloads, workspaces), and copies that keep
 * private maps review every update once each. Only the newest live copy acts, and when it is
 * disposed the newest remaining copy takes over again.
 */
interface Anchor {
  counter: number;
  activeGeneration: number;
  instances: Set<number>;
  primaries: Map<string, Primary>;
  advisorSessions: Map<string, { primary: Primary; runtime: Runtime }>;
  advisorOwned: Set<string>;
  subagentSessions: Set<string>;
  ownSessions: Set<string>;
  foreignSessions: Set<string>;
}

/** An anchor from before copies shared one generation: it has a `generation` and `controller` but no `instances`. */
type MaybeLegacyAnchor = Partial<Anchor> & { generation?: number; controller?: AbortController };

const ANCHORS_KEY = Symbol.for('opencode-advisor.anchors');
const globalStore = globalThis as unknown as Record<symbol, Map<string, Anchor>>;
const anchors: Map<string, Anchor> = (globalStore[ANCHORS_KEY] ??= new Map());

function anchorFor(directoryKey: string): Anchor {
  const stored = anchors.get(directoryKey) as MaybeLegacyAnchor | undefined;
  if (stored !== undefined) {
    if (stored.instances !== undefined) return stored as Anchor;
    // A copy from an older plugin version shares this key. Stop it and move past its generation
    // so its hooks go inert, then start clean instead of reusing fields of the wrong shape.
    stored.controller?.abort();
    stored.generation = Number.MAX_SAFE_INTEGER;
  }
  const created: Anchor = {
    counter: 0,
    activeGeneration: 0,
    instances: new Set(),
    primaries: new Map(),
    advisorSessions: new Map(),
    advisorOwned: new Set(),
    subagentSessions: new Set(),
    ownSessions: new Set(),
    foreignSessions: new Set(),
  };
  anchors.set(directoryKey, created);
  return created;
}

const ACK_SENT = 'Delivered.';
const ACK_DEFERRED = 'Queued for the end of the turn. Do not re-raise.';
const ACK_SUPPRESSED: Record<string, string> = {
  empty: 'Dropped: empty note.',
  noise: 'Dropped: nothing actionable.',
  duplicate: 'Dropped: already raised.',
  'rate-limit': "Dropped: this update's advice budget is spent.",
};

const DEFAULT_TOOLS = ['read', 'grep', 'glob'];
const TOOL_ALIASES: Record<string, string> = { search: 'grep', find: 'glob', bash: 'shell', task: 'subagent' };
const FIRST_REVIEW_MESSAGE_LIMIT = 40;
const DROPPED_CYCLES_BEFORE_HALT = 3;

export function parseModel(selector: string): ModelRef | undefined {
  const [ref, variant] = selector.split('#', 2);
  const slash = ref!.indexOf('/');
  if (slash <= 0 || slash === ref!.length - 1) return undefined;
  return { providerID: ref!.slice(0, slash), id: ref!.slice(slash + 1), variant: variant || 'medium' };
}

const modelLabel = (model: ModelRef | undefined): string =>
  model === undefined ? 'none' : `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ''}`;

/** omp's formatAdvisorBatchContent: newest turn first, then severity; one `<advisory>` per note. */
export function advisoryBatch(notes: Note[], named: boolean, currentTurn: number): string {
  const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return [...notes]
    .sort((a, b) => b.turn - a.turn || rankOf(b.severity) - rankOf(a.severity))
    .map((note) => {
      const who = named ? ` advisor="${escape(note.advisor)}"` : '';
      const severity = note.severity ? ` severity="${note.severity}"` : '';
      const age = currentTurn > note.turn ? ` turns_ago="${currentTurn - note.turn}"` : '';
      return `<advisory${who}${severity}${age} guidance="weigh, don't blindly obey">\n${escape(note.text)}\n</advisory>`;
    })
    .join('\n');
}

type Channel = 'steer' | 'aside' | 'preserve';

/** omp's resolveAdvisorDeliveryChannel. An idle primary counts as idle on a terminal answer. */
export function resolveChannel(opts: {
  severity: Severity | undefined;
  continueSeverity: Severity;
  stopped: boolean;
  running: boolean;
  immuneActive: boolean;
}): Channel {
  const terminalIdle = !opts.running;
  if (terminalIdle) {
    if (rankOf(opts.severity) < RANK[opts.continueSeverity]) return 'preserve';
  } else if (opts.severity !== 'concern' && opts.severity !== 'blocker') return 'aside';
  if (opts.stopped && !opts.running) return 'preserve';
  if (opts.immuneActive && opts.severity !== 'blocker') return terminalIdle ? 'preserve' : 'aside';
  return 'steer';
}

const normalizePath = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));

const samePath = (a: string, b: string): boolean => normalizePath(a) === normalizePath(b);

/** Advisor sessions are top-level like primaries, so they are told apart by their agent or title. */
export const isAdvisorSession = (info: { title?: string | undefined; agent?: string | undefined }): boolean =>
  (info.agent ?? '').startsWith('advisor-') || (info.title ?? '').startsWith('advisor: ');

function configDir(): string {
  if (process.env.OPENCODE_CONFIG_DIR) return process.env.OPENCODE_CONFIG_DIR;
  return path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'opencode');
}

export default Plugin.define({
  id: 'opencode-advisor',
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Options;
    const immuneTurns = options.immuneTurns ?? 3;
    const continueSeverity: Severity = options.continueSeverity ?? 'concern';
    const defaultModels = [options.model, ...(options.fallbackModels ?? [])]
      .filter((value): value is string => typeof value === 'string')
      .map(parseModel)
      .filter((value): value is ModelRef => value !== undefined);

    let watchdog: Watchdog = discoverWatchdog(ctx.location.directory, configDir());
    const log = (message: string) => console.warn(`[opencode-advisor] ${message}`);
    for (const warning of watchdog.warnings) log(warning);

    const entries = (): AdvisorEntry[] =>
      watchdog.advisors.length > 0
        ? watchdog.advisors
        : [
            {
              name: 'Advisor',
              slug: 'default',
              enabled: true,
              reviewMode: options.reviewMode ?? 'turn',
              reviewInterval: options.reviewInterval ?? 1,
              includeReasoning: options.includeReasoning ?? true,
            },
          ];
    const named = () => watchdog.advisors.length > 0;
    const grantedTools = (entry: AdvisorEntry): string[] =>
      (entry.tools ?? DEFAULT_TOOLS).map((tool) => TOOL_ALIASES[tool] ?? tool);
    const notesBudget = (entry: AdvisorEntry): number =>
      entry.maxNotesPerUpdate ?? watchdog.maxNotesPerUpdate ?? options.maxNotesPerUpdate ?? 4;
    const agentID = (entry: AdvisorEntry) => `advisor-${entry.slug}`;

    const advisorPrompt = (entry: AdvisorEntry): string => {
      const parts = [systemPrompt(notesBudget(entry)), harnessContext];
      if (watchdog.instructions.trim()) parts.push(watchdog.instructions.trim());
      if (entry.instructions?.trim()) parts.push(entry.instructions.trim());
      for (const block of watchdog.attention) parts.push(`Especially pay attention to:\n<attention>\n${block.trim()}\n</attention>`);
      return parts.join('\n\n');
    };

    await ctx.agent.transform((editor) => {
      for (const entry of entries()) {
        editor.update(agentID(entry), (agent: AnyRecord) => {
          agent.name = `Advisor: ${entry.name}`;
          agent.description = 'Reviews the main agent (opencode-advisor). Not for direct use.';
          agent.mode = 'subagent';
          agent.hidden = true;
          agent.system = advisorPrompt(entry);
          // Agent rules are appended after the user's and the last match wins, so any rule here would
          // override the user's denies. Tool limits are enforced by the permission hook below instead.
          agent.permissions = [];
        });
      }
    });

    // The server can load this plugin more than once per directory; the copies share one anchor so
    // they see the same primaries, and only the newest live copy acts on events.
    const directoryKey = normalizePath(ctx.location.directory);
    const shared = anchorFor(directoryKey);
    const generation = ++shared.counter;
    shared.instances.add(generation);
    shared.activeGeneration = generation;
    const active = () => shared.activeGeneration === generation;
    const { primaries, advisorSessions, advisorOwned, subagentSessions, ownSessions, foreignSessions } = shared;

    const newRuntime = (entry: AdvisorEntry): Runtime => {
      const own = entry.model !== undefined ? parseModel(entry.model) : undefined;
      return {
        entry,
        models: own !== undefined ? [own, ...defaultModels.filter((m) => modelLabel(m) !== modelLabel(own))] : defaultModels,
        modelIndex: 0,
        guard: new EmissionGuard(notesBudget(entry)),
        backlog: [],
        backlogInProgress: false,
        backlogTurn: 0,
        eligibleCount: 0,
        inProgressUpdate: false,
        coveredTurn: 0,
        deferred: [],
        droppedCycles: 0,
        halted: false,
        delivered: 0,
        evicted: new Map(),
        evictionReview: 0,
      };
    };

    const buildRuntimes = (primary: Primary) => {
      primary.runtimes = new Map(entries().filter((e) => e.enabled).map((e) => [e.slug, newRuntime(e)]));
    };

    const primaryFor = (sessionID: string): Primary => {
      let primary = primaries.get(sessionID);
      if (primary === undefined) {
        primary = {
          id: sessionID,
          enabled: options.enabled ?? true,
          running: false,
          stopped: false,
          turn: 0,
          skipNextFinal: false,
          held: [],
          runtimes: new Map(),
        };
        buildRuntimes(primary);
        primaries.set(sessionID, primary);
      }
      return primary;
    };

    const watched = (sessionID: string) => !advisorOwned.has(sessionID) && !subagentSessions.has(sessionID);

    // Execution events can arrive without a location, so a session this instance has not seen is
    // placed by its record once. Another project's session must never be watched here; a failed
    // lookup keeps the session eligible rather than dropping our own reviews, and is retried next event.
    const ownsSession = async (sessionID: string): Promise<boolean> => {
      if (ownSessions.has(sessionID)) return true;
      if (foreignSessions.has(sessionID)) return false;
      const info = (await ctx.session.get({ sessionID }).catch(() => undefined)) as AnyRecord | undefined;
      if (info === undefined) return true;
      if (typeof info.parentID === 'string' && info.parentID !== '') subagentSessions.add(sessionID);
      const directory = info.location?.directory;
      if (typeof directory === 'string' && !samePath(directory, ctx.location.directory)) {
        foreignSessions.add(sessionID);
        return false;
      }
      ownSessions.add(sessionID);
      return true;
    };

    // Advisor sessions outlive instances: without this, a restart or a second server in the same
    // directory watches them as primaries and grows an advisor-of-advisor chain.
    const list = (ctx.session as AnyRecord).list as ((input: AnyRecord) => Promise<AnyRecord>) | undefined;
    if (list !== undefined) {
      for (const archived of [false, true]) {
        let cursor: unknown;
        do {
          const page = await list({ directory: ctx.location.directory, archived, limit: 200, cursor }).catch(() => undefined);
          for (const info of page?.data ?? []) if (isAdvisorSession(info)) advisorOwned.add(info.id);
          cursor = page?.data?.length ? page.cursor?.next : undefined;
        } while (cursor !== undefined);
      }
    }

    const resetRuntime = (runtime: Runtime) => {
      if (runtime.sessionID !== undefined) advisorSessions.delete(runtime.sessionID);
      runtime.sessionID = undefined;
      runtime.backlog = [];
      runtime.guard.reset();
      runtime.inProgressUpdate = false;
      runtime.deferred = [];
      runtime.evicted.clear();
      runtime.evictionReview = 0;
    };

    // ── Delivery ────────────────────────────────────────────────────

    const rpc = await ctx.rpc.register(AdvisorRpc, {});

    const noteLine = (note: Note) => `advisor${note.severity ? ` [${note.severity}]` : ''}: ${note.text}`;

    const notice = async (sessionID: string, text: string) => {
      try {
        await rpc.events.emit('notice', { sessionID, text });
      } catch (error) {
        log(`notice failed for ${sessionID}: ${String(error)}`);
      }
    };

    const send = async (primary: Primary, batch: Note[], delivery: 'steer' | 'queue', resume: boolean): Promise<boolean> => {
      try {
        await ctx.session.synthetic({
          sessionID: primary.id,
          text: advisoryBatch(batch, named(), primary.turn),
          // The TUI renders a synthetic message as its description only, never its text.
          description: batch.map(noteLine).join('\n'),
          metadata: { [ADVISOR_METADATA_KEY]: true },
          delivery,
          resume,
        });
        return true;
      } catch (error) {
        log(`advice delivery failed for ${primary.id}: ${String(error)}`);
        return false;
      }
    };

    /** Sends held notes as a steer, which lands at the next step boundary of the run that is starting. */
    const flushHeld = async (primary: Primary) => {
      if (primary.held.length === 0) return;
      await send(primary, primary.held.splice(0), 'steer', false);
    };

    /**
     * Routes admitted notes. Notes sharing a channel go out as one message, so a batch
     * starts at most one continuation. Steer wakes the agent; aside waits for the agent's
     * next boundary. Preserve is held in memory and shown as a toast: a synthetic message
     * admitted to an idle session stays pending at the bottom of the transcript until the
     * next run.
     */
    const deliver = async (primary: Primary, notes: Note[]) => {
      if (notes.length === 0) return;
      const groups = new Map<Channel, Note[]>();
      for (const note of notes) {
        const immuneActive = primary.immuneStart !== undefined && primary.turn < primary.immuneStart + immuneTurns;
        const channel = resolveChannel({
          severity: note.severity,
          continueSeverity,
          stopped: primary.stopped,
          running: primary.running,
          immuneActive,
        });
        groups.set(channel, [...(groups.get(channel) ?? []), note]);
        const runtime = primary.runtimes.get(note.slug);
        if (runtime) runtime.delivered += 1;
      }
      for (const [channel, batch] of groups) {
        if (channel === 'preserve') {
          primary.held.push(...batch);
          await notice(primary.id, batch.map(noteLine).join('\n'));
          continue;
        }
        const steer = channel === 'steer';
        if (steer && batch.some((note) => note.severity === 'concern' || note.severity === 'blocker')) primary.immuneStart = primary.turn;
        const resumesIdle = steer && !primary.running;
        if ((await send(primary, batch, steer ? 'steer' : 'queue', steer)) && resumesIdle) primary.skipNextFinal = true;
      }
    };

    /** Routes every withheld note, oldest first, without re-admission. */
    const flushDeferred = async (primary: Primary, runtime: Runtime) => {
      if (runtime.deferred.length === 0) return;
      const pending = runtime.deferred.splice(0);
      for (const { note } of pending) runtime.guard.markRouted(note.text);
      await deliver(primary, pending.map(({ note }) => note));
    };

    /** omp's AdviseTool.beginUpdate: a completed update flushes what the in-progress ones withheld. */
    const beginUpdate = async (primary: Primary, runtime: Runtime, inProgress: boolean, coveredTurn: number) => {
      const wasInProgress = runtime.inProgressUpdate;
      runtime.inProgressUpdate = inProgress;
      runtime.coveredTurn = coveredTurn;
      runtime.guard.beginUpdate();
      if (wasInProgress && !inProgress) await flushDeferred(primary, runtime);
    };

    /** omp's flushDeferredNotes at the primary's final boundary. */
    const finalBoundary = async (primary: Primary) => {
      for (const runtime of primary.runtimes.values()) {
        runtime.inProgressUpdate = false;
        await flushDeferred(primary, runtime);
      }
    };

    // ── Reviews ─────────────────────────────────────────────────────

    const ensureAdvisorSession = async (primary: Primary, runtime: Runtime): Promise<string> => {
      if (runtime.sessionID !== undefined) return runtime.sessionID;
      const model = runtime.models[runtime.modelIndex];
      const created = await ctx.session.create({
        title: `advisor: ${runtime.entry.name} (${primary.id})`,
        agent: agentID(runtime.entry),
        ...(model !== undefined ? { model } : {}),
        location: { directory: ctx.location.directory },
      });
      runtime.sessionID = created.id;
      advisorOwned.add(created.id);
      advisorSessions.set(created.id, { primary, runtime });
      await ctx.session.update({ sessionID: created.id, archived: true }).catch(() => {});
      return created.id;
    };

    const lastAssistantError = async (sessionID: string): Promise<string | undefined> => {
      const messages = (await ctx.session.context({ sessionID })) as AnyRecord[];
      const last = [...messages].reverse().find((message) => message.type === 'assistant');
      return last?.error !== undefined ? JSON.stringify(last.error) : undefined;
    };

    const runReview = async (primary: Primary, runtime: Runtime) => {
      if (runtime.halted || runtime.backlog.length === 0) return;
      const messages = runtime.backlog.splice(0);
      const inProgress = runtime.backlogInProgress;
      const text = renderDelta(messages, runtime.entry.includeReasoning, inProgress);
      await beginUpdate(primary, runtime, inProgress, runtime.backlogTurn);
      let prompt = text;
      for (let attempt = 0; attempt < Math.max(1, runtime.models.length); attempt++) {
        try {
          const sessionID = await ensureAdvisorSession(primary, runtime);
          await ctx.session.prompt({ sessionID, text: prompt, metadata: { [ADVISOR_METADATA_KEY]: true } });
          await ctx.session.wait({ sessionID });
          const error = await lastAssistantError(sessionID);
          if (error === undefined) {
            runtime.droppedCycles = 0;
            runtime.lastError = undefined;
            if (!primary.running) await finalBoundary(primary);
            return;
          }
          runtime.lastError = error;
        } catch (error) {
          runtime.lastError = error instanceof Error ? error.message : String(error);
        }
        if (runtime.modelIndex + 1 >= runtime.models.length) break;
        runtime.modelIndex += 1;
        const next = runtime.models[runtime.modelIndex]!;
        log(`${runtime.entry.name}: review failed (${runtime.lastError}); switching to ${modelLabel(next)}`);
        if (runtime.sessionID !== undefined) {
          await ctx.session.switchModel({ sessionID: runtime.sessionID, model: next }).catch(() => {});
          prompt = 'The previous review failed before finishing. Review the update above again.';
        }
      }
      // A copy that was reloaded away fails on its disposed context; that is not the advisor failing.
      if (!active()) return;
      runtime.droppedCycles += 1;
      log(`${runtime.entry.name}: review dropped (${runtime.lastError})`);
      if (runtime.droppedCycles >= DROPPED_CYCLES_BEFORE_HALT) {
        runtime.halted = true;
        log(`${runtime.entry.name}: halted after ${DROPPED_CYCLES_BEFORE_HALT} dropped reviews; run /advisor on to restart`);
      }
      if (!primary.running) await finalBoundary(primary);
    };

    // Work chains are per copy, not shared: a reloaded-away copy's unfinished call must not hold up the next copy.
    const reviewChains = new WeakMap<Runtime, Promise<void>>();
    const scheduleReview = (primary: Primary, runtime: Runtime) => {
      const previous = reviewChains.get(runtime) ?? Promise.resolve();
      reviewChains.set(runtime, previous.then(() => runReview(primary, runtime)).catch((error) => log(String(error))));
    };

    /** Appends the transcript since the cursor to each advisor's backlog and starts the reviews that are due. */
    const capture = async (primary: Primary, inProgress: boolean, review: boolean) => {
      if (!primary.enabled) return;
      const messages = (await ctx.session.context({ sessionID: primary.id })) as AnyRecord[];
      let start = 0;
      if (primary.cursor !== undefined) {
        const index = messages.findIndex((message) => message.id === primary.cursor);
        if (index === -1) {
          // Compaction or revert rewrote the transcript: re-prime every advisor from the current tail.
          for (const runtime of primary.runtimes.values()) resetRuntime(runtime);
          start = Math.max(0, messages.length - FIRST_REVIEW_MESSAGE_LIMIT);
        } else {
          start = index + 1;
        }
      } else {
        start = Math.max(0, messages.length - FIRST_REVIEW_MESSAGE_LIMIT);
      }
      const delta = messages.slice(start).filter((message) => renderMessage(message, true) !== undefined);
      if (messages.length > 0) primary.cursor = messages[messages.length - 1]!.id;
      for (const runtime of primary.runtimes.values()) {
        runtime.backlog.push(...delta);
        runtime.backlogInProgress = inProgress;
        runtime.backlogTurn = primary.turn;
        if (!review || runtime.halted) continue;
        if (runtime.entry.reviewMode === 'agent-end' && inProgress) continue;
        runtime.eligibleCount += 1;
        if (runtime.eligibleCount % runtime.entry.reviewInterval === 0 && runtime.backlog.length > 0) {
          scheduleReview(primary, runtime);
        }
      }
    };

    const queues = new WeakMap<Primary, Promise<void>>();
    const enqueue = (primary: Primary, work: () => Promise<void>) => {
      const previous = queues.get(primary) ?? Promise.resolve();
      queues.set(primary, previous.then(work).catch((error) => log(String(error))));
    };

    // ── Events ──────────────────────────────────────────────────────

    const controller = new AbortController();
    const types = [
      'session.created',
      'session.deleted',
      'session.execution.started',
      'session.execution.succeeded',
      'session.execution.interrupted',
      'session.execution.failed',
      'session.step.ended',
    ] as const;
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: [...types], signal: controller.signal })) {
        if (!active()) continue;
        // The stream carries every location the server runs; this plugin instance owns only its own.
        const location = (event as AnyRecord).location as { directory?: string } | undefined;
        if (location?.directory !== undefined && samePath(location.directory, ctx.location.directory) === false) continue;
        const data = (event as AnyRecord).data as AnyRecord;
        const sessionID = data.sessionID as string;
        if (event.type === 'session.created') {
          if (typeof data.parentID === 'string' && data.parentID !== '') subagentSessions.add(sessionID);
          else if (isAdvisorSession(data)) advisorOwned.add(sessionID);
          continue;
        }
        if (event.type === 'session.deleted') {
          primaries.delete(sessionID);
          advisorSessions.delete(sessionID);
          advisorOwned.delete(sessionID);
          subagentSessions.delete(sessionID);
          ownSessions.delete(sessionID);
          foreignSessions.delete(sessionID);
          continue;
        }
        if (!(await ownsSession(sessionID))) continue;
        if (!watched(sessionID)) continue;
        const primary = primaryFor(sessionID);
        if (event.type === 'session.execution.started') {
          primary.running = true;
          // Cleared here, not in the prompt hook: a user interrupt is emitted when the next prompt
          // is admitted, so the prompt hook can run before the interrupt is processed.
          primary.stopped = false;
          enqueue(primary, () => flushHeld(primary));
          continue;
        }
        if (event.type === 'session.execution.interrupted') {
          primary.running = false;
          primary.skipNextFinal = false;
          if (data.reason === 'user') primary.stopped = true;
          continue;
        }
        if (event.type === 'session.execution.failed') {
          primary.running = false;
          primary.skipNextFinal = false;
          enqueue(primary, () => finalBoundary(primary));
          continue;
        }
        if (!primary.enabled) continue;
        if (event.type === 'session.step.ended') {
          primary.turn += 1;
          if (data.finish === 'tool-calls') enqueue(primary, () => capture(primary, true, true));
          continue;
        }
        if (event.type === 'session.execution.succeeded') {
          primary.running = false;
          const review = !primary.skipNextFinal;
          primary.skipNextFinal = false;
          enqueue(primary, async () => {
            await capture(primary, false, review);
            await finalBoundary(primary);
          });
        }
      }
    })().catch((error) => {
      if (!controller.signal.aborted) log(`event stream ended: ${String(error)}`);
    });

    // ── Hooks ───────────────────────────────────────────────────────

    // Held notes are admitted before the user's prompt, so they land in the transcript just ahead of it.
    await ctx.session.hook('prompt', async (event) => {
      if (!active() || !watched(event.sessionID)) return;
      await flushHeld(primaryFor(event.sessionID));
    });

    await ctx.session.hook('context', (event) => {
      if (!active()) return;
      const advisor = advisorSessions.get(event.sessionID);
      const isAdvise = (name: string) => name === 'advise' || name.endsWith('_advise');
      if (advisor === undefined) {
        for (const name of Object.keys(event.tools)) if (isAdvise(name)) delete event.tools[name];
        return;
      }
      const allowed = new Set(grantedTools(advisor.runtime.entry));
      for (const name of Object.keys(event.tools)) if (!allowed.has(name) && !isAdvise(name)) delete event.tools[name];
      const messages = event.messages as AnyRecord[];
      const reviews = messages.filter((message) => message.role === 'user').length;
      const decide = reviews !== advisor.runtime.evictionReview;
      advisor.runtime.evictionReview = reviews;
      evictStaleResults(messages, advisor.runtime.evicted, decide);
    });

    // Advisor sessions run unattended: only granted actions pass, and a user `ask` becomes a deny.
    await ctx.permission.hook('evaluate', (event) => {
      const isAdvisorAgent = (event.agent ?? '').startsWith('advisor-');
      if (!isAdvisorAgent && !advisorOwned.has(event.sessionID)) return;
      const entry = advisorSessions.get(event.sessionID)?.runtime.entry ?? entries().find((e) => agentID(e) === event.agent);
      const granted = entry !== undefined && (event.action === 'advise' || grantedTools(entry).includes(event.action));
      if (!granted || event.effect === 'ask') event.effect = 'deny';
    });

    await ctx.tool.transform((editor) => {
      editor.add({
        name: 'advise',
        description: adviseToolDescription,
        input: {
          type: 'object',
          properties: {
            note: {
              type: 'string',
              description: 'One concrete piece of advice for the agent you are watching. Terse, specific, actionable.',
            },
            severity: {
              type: 'string',
              enum: ['nit', 'concern', 'blocker'],
              description: 'How strongly to weigh this. Omit for a plain nit.',
            },
          },
          required: ['note'],
          additionalProperties: false,
        },
        options: { codemode: false },
        execute: async (input, context) => {
          const advisor = advisorSessions.get(context.sessionID);
          if (advisor === undefined) throw new Error('advise is only available to opencode-advisor review sessions.');
          const { primary, runtime } = advisor;
          // omp AdviseTool.execute: non-blockers from an in-progress update are withheld for the final boundary.
          const { note, severity } = input as { note: string; severity?: Severity };
          const rank = rankOf(severity);
          const key = normalizeAdvisorNote(note);
          const record: Note = {
            advisor: runtime.entry.name,
            slug: runtime.entry.slug,
            severity,
            text: note,
            turn: runtime.coveredTurn,
          };
          if (runtime.inProgressUpdate && severity !== 'blocker') {
            const queued = runtime.deferred.find((item) => item.key === key);
            if (queued) {
              if (rank > rankOf(queued.note.severity)) {
                queued.note.severity = severity;
                runtime.guard.escalatePending(note, rank);
              }
              return { content: ACK_DEFERRED };
            }
            const admission = runtime.guard.admit(note, { rank, pending: true });
            if (!admission.accepted) return { content: ACK_SUPPRESSED[admission.reason ?? 'duplicate'] };
            if (admission.displacedKey !== undefined) {
              runtime.deferred = runtime.deferred.filter((item) => item.key !== admission.displacedKey);
            }
            runtime.deferred.push({ key, note: record });
            return { content: ACK_DEFERRED };
          }
          runtime.deferred = runtime.deferred.filter((item) => item.key !== key);
          const admission = runtime.guard.admit(note, { rank, pending: false });
          if (!admission.accepted) return { content: ACK_SUPPRESSED[admission.reason ?? 'duplicate'] };
          await deliver(primary, [record]);
          return { content: ACK_SENT };
        },
      });
    });

    // ── /advisor ────────────────────────────────────────────────────

    const statusText = async (primary: Primary): Promise<string> => {
      if (!primary.enabled) return 'Advisor is off for this session.';
      const lines = ['Advisor is on for this session.'];
      for (const runtime of primary.runtimes.values()) {
        const model = modelLabel(runtime.models[runtime.modelIndex]);
        const state = runtime.models.length === 0 ? 'no_model' : runtime.halted ? 'halted' : runtime.sessionID ? 'running' : 'idle';
        let usage = '';
        if (runtime.sessionID !== undefined) {
          const info = (await ctx.session.get({ sessionID: runtime.sessionID }).catch(() => undefined)) as AnyRecord | undefined;
          if (info !== undefined) usage = `, tokens ${JSON.stringify(info.tokens)}, cost $${Number(info.cost ?? 0).toFixed(4)}`;
        }
        lines.push(
          `- ${runtime.entry.name} (${state}): ${model}, ${runtime.entry.reviewMode} every ${runtime.entry.reviewInterval}, notes delivered ${runtime.delivered}${usage}${runtime.lastError ? `, last error: ${runtime.lastError}` : ''}`
        );
      }
      return lines.join('\n');
    };

    const dump = async (primary: Primary, raw: boolean): Promise<string> => {
      const sections: string[] = [];
      for (const runtime of primary.runtimes.values()) {
        if (runtime.sessionID === undefined) continue;
        const messages = (await ctx.session.context({ sessionID: runtime.sessionID })) as AnyRecord[];
        sections.push(
          `# ${runtime.entry.name} (${runtime.sessionID})\n\n` +
            (raw
              ? JSON.stringify({ system: advisorPrompt(runtime.entry), messages }, null, 2)
              : messages.map((m) => renderMessage(m, false)).filter(Boolean).join('\n\n'))
        );
      }
      if (sections.length === 0) return 'No advisor has reviewed this session yet.';
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-advisor-')), `${primary.id}${raw ? '-raw' : ''}.md`);
      fs.writeFileSync(file, sections.join('\n\n---\n\n'), { mode: 0o600 });
      return `Advisor transcript written to ${file}`;
    };

    await ctx.command.transform((editor) => {
      editor.add({
        name: 'advisor',
        description: 'Advisor: toggle, on, off, status, dump [raw]',
        execute: async ({ sessionID, prompt }) => {
          const primary = primaryFor(sessionID);
          const [sub, arg] = prompt.text.trim().split(/\s+/);
          const enable = async () => {
            watchdog = discoverWatchdog(ctx.location.directory, configDir());
            for (const warning of watchdog.warnings) log(warning);
            await ctx.agent.reload();
            for (const runtime of primary.runtimes.values()) resetRuntime(runtime);
            buildRuntimes(primary);
            primary.enabled = true;
            const messages = (await ctx.session.context({ sessionID })) as AnyRecord[];
            primary.cursor = messages.at(-1)?.id;
          };
          const disable = () => {
            primary.enabled = false;
            for (const runtime of primary.runtimes.values()) resetRuntime(runtime);
          };
          switch (sub ?? '') {
            case '':
              if (primary.enabled) disable();
              else await enable();
              await notice(sessionID, primary.enabled ? 'Advisor enabled for this session.' : 'Advisor disabled for this session.');
              return;
            case 'on':
              await enable();
              await notice(sessionID, await statusText(primary));
              return;
            case 'off':
              disable();
              await notice(sessionID, 'Advisor disabled for this session.');
              return;
            case 'status':
              await notice(sessionID, await statusText(primary));
              return;
            case 'dump':
              await notice(sessionID, await dump(primary, arg === 'raw'));
              return;
            default:
              await notice(sessionID, 'Usage: /advisor [on|off|status|dump [raw]]. Edit WATCHDOG.yml to configure advisors, then run /advisor on.');
          }
        },
      });
    });

    return () => {
      controller.abort();
      shared.instances.delete(generation);
      if (shared.activeGeneration === generation) {
        const remaining = [...shared.instances];
        shared.activeGeneration = remaining.length > 0 ? Math.max(...remaining) : 0;
      }
      // Kept after the last copy goes: a reload disposes before the next setup, and dropping the
      // anchor there starts a new advisor session re-primed with 40 messages on every reload.
    };
  },
});
