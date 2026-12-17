import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import plugin, { isAdvisorSession, parseModel, resolveChannel } from '../index.ts';
import { evictStaleResults } from '../src/eviction.ts';
import { EmissionGuard } from '../src/guard.ts';
import { discoverWatchdog } from '../src/watchdog.ts';

type AnyRecord = Record<string, any>;

test('the guard drops noise, equal-severity repeats, and over-budget notes, and admits escalations', () => {
  const guard = new EmissionGuard(1);
  assert.equal(guard.admit('Stop.', { rank: 3, pending: false }).reason, 'noise');
  assert.equal(guard.admit('Check the null path', { rank: 1, pending: true }).accepted, true);
  assert.equal(guard.admit('check the NULL path!', { rank: 1, pending: false }).reason, 'duplicate');
  assert.deepEqual(guard.admit('Wrong file edited', { rank: 2, pending: true }), {
    accepted: true,
    displacedKey: 'check the null path',
  });
  assert.equal(guard.admit('Another nit', { rank: 1, pending: true }).reason, 'rate-limit');
  assert.equal(guard.admit('Wrong file edited', { rank: 3, pending: false }).accepted, true);
});

test('delivery channels follow omp: idle notes below continueSeverity stay cards, cooldown spares blockers', () => {
  const base = { continueSeverity: 'concern' as const, stopped: false, immuneActive: false };
  assert.equal(resolveChannel({ ...base, severity: undefined, running: false }), 'preserve');
  assert.equal(resolveChannel({ ...base, severity: 'concern', running: false }), 'steer');
  assert.equal(resolveChannel({ ...base, severity: undefined, running: true }), 'aside');
  assert.equal(resolveChannel({ ...base, severity: 'concern', running: true, immuneActive: true }), 'aside');
  assert.equal(resolveChannel({ ...base, severity: 'blocker', running: false, immuneActive: true }), 'steer');
  assert.equal(resolveChannel({ ...base, severity: 'blocker', running: false, stopped: true }), 'preserve');
  assert.equal(resolveChannel({ ...base, severity: 'blocker', running: true, stopped: true }), 'steer');
});

test('parseModel reads provider/model#variant and defaults the variant to medium', () => {
  assert.deepEqual(parseModel('anthropic/claude-opus-5-5'), { providerID: 'anthropic', id: 'claude-opus-5-5', variant: 'medium' });
  assert.deepEqual(parseModel('openrouter/x/y#high'), { providerID: 'openrouter', id: 'x/y', variant: 'high' });
  assert.equal(parseModel('nope'), undefined);
});

test('watchdog discovery reads user and project files, imports, and roster entries', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'advisor-wd-'));
  const config = path.join(root, 'config');
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(path.join(project, '.opencode'), { recursive: true });
  fs.mkdirSync(config);
  fs.writeFileSync(path.join(config, 'WATCHDOG.md'), 'user rules');
  fs.writeFileSync(path.join(project, 'risks.md'), 'queue bypass');
  fs.writeFileSync(path.join(project, 'WATCHDOG.md'), 'see @./risks.md and `@./risks.md`');
  fs.writeFileSync(
    path.join(project, '.opencode', 'WATCHDOG.yml'),
    'instructions: shared\nmaxNotesPerUpdate: 2\nadvisors:\n  - name: Security Review\n    model: openai/gpt-6#high\n    reviewMode: agent-end\n  - name: Broken\n    reviewMode: sometimes\n  - {}\n'
  );
  const wd = discoverWatchdog(project, config);
  assert.deepEqual(wd.attention, ['user rules', 'see queue bypass and `@./risks.md`']);
  assert.equal(wd.instructions, 'shared');
  assert.equal(wd.maxNotesPerUpdate, 2);
  assert.equal(wd.advisors.length, 1);
  assert.equal(wd.advisors[0]!.slug, 'security-review');
  assert.equal(wd.advisors[0]!.reviewMode, 'agent-end');
  assert.equal(wd.warnings.length, 2);
});

const toolTurn = (id: string, name: string, text: string): AnyRecord[] => [
  { role: 'assistant', content: [{ type: 'tool-call', id, name, input: {} }] },
  { role: 'tool', content: [{ type: 'tool-result', id, name, result: { type: 'text', value: text } }] },
];

test('stale read/grep/glob results from earlier reviews are elided and the elision is replayed', () => {
  const big = 'x'.repeat(40_000);
  const messages: AnyRecord[] = [
    { role: 'user', content: [{ type: 'text', text: 'review 1' }] },
    ...toolTurn('s1', 'shell', big),
    ...toolTurn('r1', 'read', big),
    ...toolTurn('g1', 'grep', big),
    { role: 'user', content: [{ type: 'text', text: 'review 2' }] },
  ];
  const evicted = new Map<string, number>();
  evictStaleResults(messages, evicted, true);
  assert.deepEqual([...evicted.keys()], ['r1', 'g1']);
  assert.equal(messages[2]!.content[0].result.value, big);
  assert.match(messages[4]!.content[0].result.value, /^\[Stale result elided - \d+ tokens\]$/);

  const replay: AnyRecord[] = [...messages.slice(0, 3), ...toolTurn('r1', 'read', big), ...messages.slice(5)];
  evictStaleResults(replay, evicted, false);
  assert.equal(replay[4]!.content[0].result.value, messages[4]!.content[0].result.value);
});

test('a stale result is kept when eliding it saves less than the cache re-reads after it', () => {
  const messages: AnyRecord[] = [
    { role: 'user', content: [{ type: 'text', text: 'review 1' }] },
    ...toolTurn('r1', 'read', 'x'.repeat(2_000)),
    ...toolTurn('s1', 'shell', 'x'.repeat(40_000)),
    { role: 'user', content: [{ type: 'text', text: 'review 2' }] },
  ];
  const evicted = new Map<string, number>();
  evictStaleResults(messages, evicted, true);
  assert.equal(evicted.size, 0);
});

function fakeContext(existing: AnyRecord[] = []) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'advisor-ctx-'));
  const subscribers: Array<{ queue: AnyRecord[]; wake?: () => void; signal: AbortSignal }> = [];
  const transcripts = new Map<string, AnyRecord[]>();
  const sessionDirs = new Map<string, string>();
  const sessionHooks = new Map<string, (event: AnyRecord) => unknown>();
  const permissionHooks = new Map<string, (event: AnyRecord) => unknown>();
  const sessionParents = new Map<string, string>();
  const tools: AnyRecord[] = [];
  const agents = new Map<string, AnyRecord>();
  const created: AnyRecord[] = [];
  const prompts: AnyRecord[] = [];
  const synthetic: AnyRecord[] = [];
  const notices: AnyRecord[] = [];
  const waiters: Array<() => void> = [];
  let onPrompt: (input: AnyRecord) => Promise<void> = async () => {};
  const settle = () => new Promise<void>((resolve) => waiters.push(resolve));
  const notify = () => waiters.splice(0).forEach((resolve) => resolve());

  const ctx = {
    location: { directory, project: { id: 'p', directory, canonical: directory } },
    options: { model: 'anthropic/claude-opus-5-5#medium' },
    event: {
      subscribe: ({ signal }: { signal: AbortSignal }) => ({
        async *[Symbol.asyncIterator]() {
          const subscriber = { queue: [] as AnyRecord[], wake: undefined as (() => void) | undefined, signal };
          subscribers.push(subscriber);
          while (!signal.aborted) {
            const next = subscriber.queue.shift();
            if (next) {
              yield next;
              continue;
            }
            await new Promise<void>((resolve) => {
              subscriber.wake = resolve;
              signal.addEventListener('abort', () => resolve(), { once: true });
            });
          }
        },
      }),
    },
    agent: {
      transform: async (cb: (editor: AnyRecord) => void) => {
        cb({
          update: (id: string, fn: (agent: AnyRecord) => void) => {
            const agent = agents.get(id) ?? { id };
            fn(agent);
            agents.set(id, agent);
          },
        });
        return { dispose: async () => {} };
      },
      reload: async () => {},
    },
    session: {
      hook: async (name: string, cb: (event: AnyRecord) => unknown) => {
        sessionHooks.set(name, cb);
        return { dispose: async () => {} };
      },
      create: async (input: AnyRecord) => {
        const id = `adv-${created.length + 1}`;
        created.push({ id, ...input });
        transcripts.set(id, []);
        return { id };
      },
      update: async () => {},
      context: async ({ sessionID }: { sessionID: string }) => transcripts.get(sessionID) ?? [],
      prompt: async (input: AnyRecord) => {
        prompts.push(input);
        await onPrompt(input);
        notify();
        return {};
      },
      wait: async () => {},
      synthetic: async (input: AnyRecord) => {
        synthetic.push(input);
        notify();
        return {};
      },
      get: async ({ sessionID }: { sessionID: string }) => ({
        id: sessionID,
        tokens: {},
        cost: 0,
        parentID: sessionParents.get(sessionID),
        location: { directory: sessionDirs.get(sessionID) ?? directory },
      }),
      switchModel: async () => {},
      list: async () => ({ data: existing, cursor: {} }),
    },
    tool: {
      transform: async (cb: (editor: AnyRecord) => void) => {
        cb({ add: (tool: AnyRecord) => tools.push(tool) });
        return { dispose: async () => {} };
      },
    },
    command: {
      transform: async () => ({ dispose: async () => {} }),
    },
    permission: {
      hook: async (name: string, cb: (event: AnyRecord) => unknown) => {
        permissionHooks.set(name, cb);
        return { dispose: async () => {} };
      },
    },
    rpc: {
      register: async () => ({
        dispose: async () => {},
        events: {
          emit: async (name: string, data: AnyRecord) => {
            notices.push({ name, ...data });
            notify();
          },
        },
      }),
    },
  };
  return {
    ctx,
    transcripts,
    sessionDirs,
    sessionHooks,
    permissionHooks,
    sessionParents,
    tools,
    agents,
    created,
    prompts,
    synthetic,
    notices,
    settle,
    setOnPrompt: (fn: (input: AnyRecord) => Promise<void>) => (onPrompt = fn),
    emit: (type: string, data: AnyRecord, location?: AnyRecord | null) => {
      const event = { type, data, location: location === null ? undefined : (location ?? { directory }) };
      for (const own of subscribers) {
        if (own.signal.aborted) continue;
        own.queue.push(event);
        own.wake?.();
      }
    },
  };
}

test('a final turn is reviewed in the advisor session and a concern wakes the idle agent once', async () => {
  const fake = fakeContext();
  const cleanup = await plugin.setup(fake.ctx as never);
  try {
    const agent = fake.agents.get('advisor-default')!;
    assert.equal(agent.hidden, true);
    assert.ok(agent.system.includes('peer-shadow main agent'));
    assert.deepEqual(agent.permissions, []);

    const advise = fake.tools.find((tool) => tool.name === 'advise')!;
    fake.setOnPrompt(async (input) => {
      await advise.execute({ note: 'The retry loop never resets its counter.', severity: 'concern' }, { sessionID: input.sessionID });
    });
    fake.transcripts.set('main', [
      { id: 'm1', type: 'user', text: 'Add retries' },
      {
        id: 'm2',
        type: 'assistant',
        agent: 'build',
        content: [
          { type: 'reasoning', text: 'loop with counter' },
          { type: 'tool', name: 'edit', state: { status: 'completed', input: { path: 'a.ts' }, content: [{ type: 'text', text: 'ok' }] } },
          { type: 'text', text: 'Done.' },
        ],
      },
    ]);
    const delivered = fake.settle().then(() => fake.settle());
    fake.emit('session.execution.started', { sessionID: 'main' });
    fake.emit('session.execution.succeeded', { sessionID: 'main' });
    await delivered;

    assert.equal(fake.created[0]!.agent, 'advisor-default');
    assert.deepEqual(fake.created[0]!.model, { providerID: 'anthropic', id: 'claude-opus-5-5', variant: 'medium' });
    const review = fake.prompts[0]!.text as string;
    assert.ok(review.startsWith('# Session update [turn complete]'));
    assert.ok(review.includes('_thinking:_ loop with counter'));
    assert.ok(review.includes('Ask input:'));
    const note = fake.synthetic[0]!;
    assert.equal(note.sessionID, 'main');
    assert.equal(note.resume, true);
    assert.ok(note.text.includes('severity="concern"'));

    const event = { sessionID: 'main', tools: { read: {}, advise: {} } };
    await fake.sessionHooks.get('context')!(event);
    assert.deepEqual(Object.keys(event.tools), ['read']);
    const advisorEvent = { sessionID: 'adv-1', tools: { read: {}, shell: {}, advise: {} }, messages: [] };
    await fake.sessionHooks.get('context')!(advisorEvent);
    assert.deepEqual(Object.keys(advisorEvent.tools), ['read', 'advise']);

    const evaluate = async (event: AnyRecord) => {
      await fake.permissionHooks.get('evaluate')!(event);
      return event.effect;
    };
    assert.equal(await evaluate({ sessionID: 'adv-1', agent: 'advisor-default', action: 'read', effect: 'allow' }), 'allow');
    assert.equal(await evaluate({ sessionID: 'adv-1', agent: 'advisor-default', action: 'read', effect: 'ask' }), 'deny');
    assert.equal(await evaluate({ sessionID: 'adv-1', agent: 'advisor-default', action: 'shell', effect: 'allow' }), 'deny');
    assert.equal(await evaluate({ sessionID: 'adv-1', agent: 'advisor-default', action: 'advise', effect: 'allow' }), 'allow');
    assert.equal(await evaluate({ sessionID: 'main', agent: 'build', action: 'shell', effect: 'ask' }), 'ask');
  } finally {
    cleanup();
  }
});

test('a nit raised mid-turn is held past the final boundary as a toast and sent ahead of the next prompt', async () => {
  const fake = fakeContext();
  const cleanup = await plugin.setup(fake.ctx as never);
  try {
    const advise = fake.tools.find((tool) => tool.name === 'advise')!;
    fake.setOnPrompt(async (input) => {
      if (fake.prompts.length === 1) {
        const result = await advise.execute({ note: 'Prefer the existing helper.' }, { sessionID: input.sessionID });
        assert.equal(result.content, 'Queued for the end of the turn. Do not re-raise.');
      }
    });
    fake.transcripts.set('main', [{ id: 'm1', type: 'user', text: 'go' }]);
    const reviewed = fake.settle();
    fake.emit('session.execution.started', { sessionID: 'main' });
    fake.emit('session.step.ended', { sessionID: 'main', finish: 'tool-calls' });
    await reviewed;
    assert.ok((fake.prompts[0]!.text as string).includes('[in progress — more steps follow]'));
    assert.equal(fake.synthetic.length, 0);

    fake.transcripts.get('main')!.push({ id: 'm2', type: 'assistant', content: [{ type: 'text', text: 'finished' }] });
    const flushed = fake.settle();
    fake.emit('session.execution.succeeded', { sessionID: 'main' });
    await flushed;
    assert.equal(fake.synthetic.length, 0);
    assert.deepEqual(fake.notices, [{ name: 'notice', sessionID: 'main', text: 'advisor: Prefer the existing helper.' }]);

    await fake.sessionHooks.get('prompt')!({ sessionID: 'main' });
    assert.equal(fake.synthetic.length, 1);
    assert.equal(fake.synthetic[0]!.delivery, 'steer');
    assert.equal(fake.synthetic[0]!.resume, false);
    assert.equal(
      fake.synthetic[0]!.text,
      '<advisory guidance="weigh, don\'t blindly obey">\nPrefer the existing helper.\n</advisory>'
    );
    await fake.sessionHooks.get('prompt')!({ sessionID: 'main' });
    assert.equal(fake.synthetic.length, 1);
  } finally {
    cleanup();
  }
});

test('sessions from another location are not watched', async () => {
  const fake = fakeContext();
  const cleanup = await plugin.setup(fake.ctx as never);
  try {
    fake.transcripts.set('elsewhere', [{ id: 'm1', type: 'user', text: 'hi' }]);
    fake.emit('session.execution.succeeded', { sessionID: 'elsewhere' }, { directory: os.homedir() });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fake.created.length, 0);
  } finally {
    cleanup();
  }
});

test('a session from another location is not watched when its events carry no location', async () => {
  const fake = fakeContext();
  fake.sessionDirs.set('elsewhere', os.homedir());
  const cleanup = await plugin.setup(fake.ctx as never);
  try {
    fake.transcripts.set('elsewhere', [{ id: 'm1', type: 'user', text: 'hi' }]);
    fake.emit('session.execution.started', { sessionID: 'elsewhere' }, null);
    fake.emit('session.step.ended', { sessionID: 'elsewhere', finish: 'stop' }, null);
    fake.emit('session.execution.succeeded', { sessionID: 'elsewhere' }, null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fake.created.length, 0);
  } finally {
    cleanup();
  }
});

test('advisor sessions left by another instance are not watched as primaries', async () => {
  const fake = fakeContext([{ id: 'old-advisor', title: 'advisor: Advisor (ses_main)', agent: 'advisor-default' }]);
  const cleanup = await plugin.setup(fake.ctx as never);
  try {
    fake.transcripts.set('old-advisor', [{ id: 'm1', type: 'user', text: 'hi' }]);
    fake.emit('session.execution.started', { sessionID: 'old-advisor' });
    fake.emit('session.step.ended', { sessionID: 'old-advisor', finish: 'stop' });
    fake.emit('session.execution.succeeded', { sessionID: 'old-advisor' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fake.created.length, 0);
  } finally {
    cleanup();
  }
});

test('a second setup for the same directory takes over instead of reviewing twice', async () => {
  const fake = fakeContext();
  const cleanupFirst = await plugin.setup(fake.ctx as never);
  const cleanupSecond = await plugin.setup(fake.ctx as never);
  try {
    fake.transcripts.set('main', [{ id: 'm1', type: 'user', text: 'hi' }]);
    fake.emit('session.execution.succeeded', { sessionID: 'main' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fake.created.length, 1);
  } finally {
    cleanupSecond();
    cleanupFirst();
  }
});

test('disposing the newest copy hands reviews back to the remaining copy', async () => {
  const fake = fakeContext();
  const cleanupFirst = await plugin.setup(fake.ctx as never);
  const cleanupSecond = await plugin.setup(fake.ctx as never);
  try {
    cleanupSecond();
    fake.transcripts.set('main', [{ id: 'm1', type: 'user', text: 'hi' }]);
    fake.emit('session.execution.succeeded', { sessionID: 'main' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fake.created.length, 1);
  } finally {
    cleanupFirst();
  }
});

test('a reload that disposes the only copy keeps the advisor session and cursor', async () => {
  const fake = fakeContext();
  fake.transcripts.set('main', [{ id: 'm1', type: 'user', text: 'hi' }]);
  const cleanupOld = await plugin.setup(fake.ctx as never);
  const first = fake.settle();
  fake.emit('session.execution.succeeded', { sessionID: 'main' });
  await first;
  cleanupOld();

  const cleanupNew = await plugin.setup(fake.ctx as never);
  try {
    fake.transcripts.get('main')!.push({ id: 'm2', type: 'user', text: 'next' });
    const second = fake.settle();
    fake.emit('session.execution.succeeded', { sessionID: 'main' });
    await second;
    assert.equal(fake.created.length, 1);
    assert.equal(fake.prompts[1]!.sessionID, 'adv-1');
    assert.ok(!(fake.prompts[1]!.text as string).includes('hi'));
  } finally {
    cleanupNew();
  }
});

test('a review left hanging by a reloaded-away copy does not hold up the next copy', async () => {
  const fake = fakeContext();
  fake.transcripts.set('main', [{ id: 'm1', type: 'user', text: 'hi' }]);
  fake.setOnPrompt(() => new Promise(() => {}));
  const cleanupOld = await plugin.setup(fake.ctx as never);
  fake.emit('session.execution.succeeded', { sessionID: 'main' });
  await until(() => fake.prompts.length === 1);
  cleanupOld();

  fake.setOnPrompt(async () => {});
  const cleanupNew = await plugin.setup(fake.ctx as never);
  try {
    fake.transcripts.get('main')!.push({ id: 'm2', type: 'user', text: 'next' });
    fake.emit('session.execution.succeeded', { sessionID: 'main' });
    await until(() => fake.prompts.length === 2);
    assert.equal(fake.prompts[1]!.sessionID, 'adv-1');
  } finally {
    cleanupNew();
  }
});

test('an anchor left by an older plugin version is retired, not reused', async () => {
  const fake = fakeContext();
  const directory = fake.ctx.location.directory;
  const key = process.platform === 'win32' ? path.resolve(directory).toLowerCase() : path.resolve(directory);
  const store = (globalThis as AnyRecord)[Symbol.for('opencode-advisor.anchors')] as Map<string, AnyRecord>;
  let aborted = false;
  store.set(key, { generation: 7, controller: { abort: () => (aborted = true) } });
  const cleanup = await plugin.setup(fake.ctx as never);
  try {
    assert.equal(aborted, true);
    fake.transcripts.set('main', [{ id: 'm1', type: 'user', text: 'hi' }]);
    fake.emit('session.execution.succeeded', { sessionID: 'main' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fake.created.length, 1);
  } finally {
    cleanup();
  }
});

test('isAdvisorSession recognizes advisor agent ids and titles, and nothing else', () => {
  assert.equal(isAdvisorSession({ agent: 'advisor-default' }), true);
  assert.equal(isAdvisorSession({ title: 'advisor: Advisor (ses_x)' }), true);
  assert.equal(isAdvisorSession({ agent: 'build', title: 'OpenCode advisor plugin search' }), false);
  assert.equal(isAdvisorSession({}), false);
});

test('advise refuses calls from sessions that are not advisor reviews', async () => {
  const fake = fakeContext();
  const cleanup = await plugin.setup(fake.ctx as never);
  try {
    const advise = fake.tools.find((tool) => tool.name === 'advise')!;
    await assert.rejects(advise.execute({ note: 'x' }, { sessionID: 'main' }), /only available/);
  } finally {
    cleanup();
  }
});

const until = async (condition: () => boolean) => {
  for (let i = 0; i < 200 && !condition(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(condition());
};

test('a subagent whose creation was missed is recognized from its record and not watched', async () => {
  const fake = fakeContext();
  fake.sessionParents.set('child', 'main');
  const cleanup = await plugin.setup(fake.ctx as never);
  try {
    fake.transcripts.set('child', [{ id: 'm1', type: 'user', text: 'hi' }]);
    fake.emit('session.execution.started', { sessionID: 'child' });
    fake.emit('session.execution.succeeded', { sessionID: 'child' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(fake.created.length, 0);
  } finally {
    cleanup();
  }
});

test('an interrupted advisor continuation does not skip the next turn review', async () => {
  const fake = fakeContext();
  const cleanup = await plugin.setup(fake.ctx as never);
  try {
    const advise = fake.tools.find((tool) => tool.name === 'advise')!;
    fake.setOnPrompt(async (input) => {
      if (fake.prompts.length === 1) await advise.execute({ note: 'Counter never resets.', severity: 'concern' }, { sessionID: input.sessionID });
    });
    fake.transcripts.set('main', [{ id: 'm1', type: 'user', text: 'go' }]);
    fake.emit('session.execution.started', { sessionID: 'main' });
    fake.emit('session.execution.succeeded', { sessionID: 'main' });
    await until(() => fake.synthetic.length === 1);

    fake.emit('session.execution.started', { sessionID: 'main' });
    fake.emit('session.execution.interrupted', { sessionID: 'main', reason: 'user' });
    fake.transcripts.get('main')!.push({ id: 'm2', type: 'user', text: 'next' });
    fake.emit('session.execution.started', { sessionID: 'main' });
    fake.emit('session.execution.succeeded', { sessionID: 'main' });
    await until(() => fake.prompts.length === 2);
  } finally {
    cleanup();
  }
});

test('a concern wakes the agent in the turn after an interrupt even when the interrupt is processed after the next prompt', async () => {
  const fake = fakeContext();
  const cleanup = await plugin.setup(fake.ctx as never);
  try {
    const advise = fake.tools.find((tool) => tool.name === 'advise')!;
    fake.setOnPrompt(async (input) => {
      await advise.execute({ note: 'Counter never resets.', severity: 'concern' }, { sessionID: input.sessionID });
    });
    fake.transcripts.set('main', [{ id: 'm0', type: 'user', text: 'go' }]);
    fake.emit('session.execution.started', { sessionID: 'main' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await fake.sessionHooks.get('prompt')!({ sessionID: 'main' });
    fake.emit('session.execution.interrupted', { sessionID: 'main', reason: 'user' });

    fake.transcripts.get('main')!.push({ id: 'm1', type: 'user', text: 'next' });
    fake.emit('session.execution.started', { sessionID: 'main' });
    fake.emit('session.step.ended', { sessionID: 'main', finish: 'tool-calls' });
    await until(() => fake.prompts.length === 1);
    fake.emit('session.execution.succeeded', { sessionID: 'main' });
    await until(() => fake.synthetic.length === 1);
    assert.equal(fake.synthetic[0]!.resume, true);
    assert.equal(fake.notices.length, 0);
  } finally {
    cleanup();
  }
});

test('a failed run releases notes withheld during it', async () => {
  const fake = fakeContext();
  const cleanup = await plugin.setup(fake.ctx as never);
  try {
    const advise = fake.tools.find((tool) => tool.name === 'advise')!;
    fake.setOnPrompt(async (input) => {
      await advise.execute({ note: 'Prefer the existing helper.' }, { sessionID: input.sessionID });
    });
    fake.transcripts.set('main', [{ id: 'm1', type: 'user', text: 'go' }]);
    fake.emit('session.execution.started', { sessionID: 'main' });
    fake.emit('session.step.ended', { sessionID: 'main', finish: 'tool-calls' });
    await until(() => fake.prompts.length === 1);
    assert.equal(fake.notices.length, 0);

    fake.emit('session.execution.failed', { sessionID: 'main', error: { type: 'provider', message: 'boom' } });
    await until(() => fake.notices.length === 1);
    assert.equal(fake.notices[0]!.text, 'advisor: Prefer the existing helper.');
  } finally {
    cleanup();
  }
});

test('project WATCHDOG imports stay inside the project; user-level imports do not', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'advisor-wd-'));
  const config = path.join(root, 'config');
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(config);
  fs.writeFileSync(path.join(root, 'secret.txt'), 'TOKEN');
  fs.writeFileSync(path.join(config, 'WATCHDOG.md'), 'user @../secret.txt');
  fs.writeFileSync(path.join(project, 'WATCHDOG.md'), 'project @../secret.txt');
  const wd = discoverWatchdog(project, config);
  assert.deepEqual(wd.attention, ['user TOKEN', 'project @../secret.txt']);
});
