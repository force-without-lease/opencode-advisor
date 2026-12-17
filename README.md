# opencode-advisor

[oh-my-pi](https://omp.sh/docs/advisor)'s advisor for OpenCode V2 (tested on 2.5.1).

A second model watches each top-level session. After every primary step it
receives the new part of the transcript (user input, reasoning, tool calls and
results) in its own long-lived session, can check claims with `read`, `grep`
and `glob`, and answers through an `advise` tool with a `nit`, `concern` or
`blocker`. The main agent sees each note as

```text
<advisory severity="concern" guidance="weigh, don't blindly obey">
note text
</advisory>
```

The advisor system prompt, the `advise` tool text, the emission guard, the
delivery rules and stale-result eviction (`advisor.evictStaleResults`, always
on) are ported from omp.

## Install

```bash
git clone <this repo> && cd opencode-advisor && npm install
```

```jsonc
// ~/.config/opencode/opencode.json
{
  "plugins": [
    { "package": "C:/dev/opencode-advisor", "options": { "model": "anthropic/claude-opus-5-5#medium" } }
  ]
}
```

## Options

| Option | Default | omp equivalent |
|---|---|---|
| `model` | none (advisor reports `no_model`) | `modelRoles.advisor` |
| `fallbackModels` | `[]` | `retry.fallbackChains.advisor` |
| `enabled` | `true` | `advisor.enabled` |
| `reviewMode` | `turn` | `advisor.reviewMode` |
| `reviewInterval` | `1` | `advisor.reviewInterval` |
| `maxNotesPerUpdate` | `4` | `advisor.maxNotesPerUpdate` |
| `immuneTurns` | `3` | `advisor.immuneTurns` |
| `continueSeverity` | `concern` | `advisor.continueSeverity` |
| `includeReasoning` | `true` | roster `includeReasoning` |

Models are `provider/model#variant`; without a variant the advisor uses `medium`.

## Delivery

- While the agent works, `nit` and `concern` from a review of an in-progress
  step are queued until the turn ends. `blocker` steers right away.
- After a final answer, a note at or above `continueSeverity` wakes the agent
  once. Lower notes show as a TUI toast and are sent to the agent just before
  your next message. OpenCode V2 keeps an idle session's pending messages
  pinned to the bottom of the transcript, so the plugin holds them in memory
  instead; held notes are lost if the server restarts. Plugin reloads keep
  them, along with each advisor session and how far it has reviewed.
- For `immuneTurns` steps after a steered concern or blocker, further concerns
  do not wake the agent. Blockers do.
- After you interrupt the agent, notes wait instead of resuming it.
- The continuation an advisor note starts is not reviewed on its own; it goes
  out with the next review.
- Duplicate, content-free and over-budget notes are dropped.

## WATCHDOG.md and WATCHDOG.yml

Same format as omp. Looked up in the OpenCode config directory, then in each
directory from the git root down to the project, as `WATCHDOG.md` and
`.opencode/WATCHDOG.md` (omp uses `.omp/`). `WATCHDOG.yml` entries take `name`,
`enabled`, `model`, `tools`, `instructions`, `reviewMode`, `reviewInterval`,
`includeReasoning` and `maxNotesPerUpdate`; `@path` imports work. Imports in
project files stay inside the directory holding the file; user-level files can
import anything. Tool names use OpenCode's (`shell`, `subagent`); `bash` and
`task` are mapped.

The advisor can use only the tools granted to it, and your permission rules
still apply to them. A rule that would ask becomes a deny, since nobody answers
prompts in an advisor session (so `.env` reads are refused by default).

## Commands

`/advisor` toggles for the session, `/advisor on|off|status`, and
`/advisor dump [raw]` writes the advisor transcripts to a temp file. Changes to
WATCHDOG files apply on `/advisor on`. Replies show as TUI toasts and never
reach the agent.

## Not ported

- `syncBacklog` (the agent never waits for the advisor).
- Advisors on subagent sessions and the roster `scope` field.
- Secret obfuscation, the output quarantine, and the advisor's own context
  promotion; OpenCode compacts the advisor session like any other.
- A transcript rewrite (compaction, revert) starts a new advisor session
  primed from the last 40 messages.
- Reviews already running are not cancelled when an advisor note starts a
  continuation.
- `/advisor configure`; edit WATCHDOG.yml directly.
