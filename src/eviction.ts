// Ported from omp's advisor/tool-result-eviction.ts (advisor.evictStaleResults, on by default).

type Message = Record<string, any>;

const EVICTABLE = new Set(['read', 'grep', 'glob']);
const MIN_TOKENS = 50;

// shortcut: chars/4 instead of the model tokenizer; only the relative sizes steer the cut.
const tokens = (value: unknown): number => Math.ceil(JSON.stringify(value).length / 4);

const staleNote = (count: number) => `[Stale result elided - ${count} tokens]`;

const evictable = (part: Message, evicted: Map<string, number>): boolean =>
  part?.type === 'tool-result' && EVICTABLE.has(part.name) && !evicted.has(part.id) && tokens(part) >= MIN_TOKENS;

const applyEvictions = (messages: Message[], evicted: Map<string, number>) => {
  messages.forEach((message, index) => {
    if (message.role !== 'tool' || !message.content.some((part: Message) => evicted.has(part.id))) return;
    messages[index] = {
      ...message,
      content: message.content.map((part: Message) =>
        evicted.has(part.id) ? { ...part, result: { type: 'text', value: staleNote(evicted.get(part.id)!) } } : part
      ),
    };
  });
};

/**
 * Replaces read/grep/glob results from earlier reviews with a placeholder. Every request replays the
 * evictions already made; `decide` (once per review) picks new ones. As in omp, the cut is where the
 * tokens saved most exceed what the cache has to re-read from that point on, so a small saving never
 * costs a cache rewrite of a long tail. The current review (from the last user message) is kept.
 */
export function evictStaleResults(messages: Message[], evicted: Map<string, number>, decide: boolean): void {
  applyEvictions(messages, evicted);
  if (!decide) return;
  const current = messages.map((message) => message.role).lastIndexOf('user');
  if (current <= 0) return;
  let kept = messages.slice(current).reduce((sum, message) => sum + tokens(message), 0);
  let saved = 0;
  let notes = 0;
  let best = 0;
  let cut = -1;
  for (let index = current - 1; index >= 0; index--) {
    const message = messages[index]!;
    const parts: Message[] = message.role === 'tool' ? message.content : [message];
    for (const part of parts) {
      const size = tokens(part);
      if (message.role !== 'tool' || !evictable(part, evicted)) {
        kept += size;
        continue;
      }
      const note = tokens(staleNote(size));
      saved += size - note;
      notes += note;
    }
    if (saved - (kept + notes) > best) {
      best = saved - (kept + notes);
      cut = index;
    }
  }
  if (cut < 0) return;
  for (const message of messages.slice(cut, current)) {
    if (message.role !== 'tool') continue;
    for (const part of message.content) if (evictable(part, evicted)) evicted.set(part.id, tokens(part));
  }
  applyEvictions(messages, evicted);
}
