# Ephemeral Context-Hook Recall Injection

We perform per-turn Recall inside OpenCode v2's `context` hook, appending a `<memory-context>` text part ephemerally to the trailing `user` message and caching the recalled bytes per `(sessionID, turnKey)` so multi-step tool-call iterations reuse the exact same block without extra Hindsight calls. OpenCode v2's `context` hook is the only hook that natively supplies the resolved `agent` on Turn 1 (even for default-agent sessions where `session_v2.agent` is null), allowing strict `agents.include` enforcement without host-config guesswork, while also preventing historical recall bloat in `opencode.db`.

## Considered Options

- **Persistent `prompt` hook + `session.synthetic(..., { resume: false })` (previous ADR-0001)**: we tried this first to match `@vectorize-io/hindsight-coding-agents`, and dropped it because OpenCode v2's `prompt` hook does not expose `agent` and `session.get()` returns `agent = null` on default-agent sessions, forcing fragile host-config fallback glue to enforce `agents.include` on Turn 1.
- **Mutating the `system` prompt**: invalidates the entire Prompt Cache prefix on every turn.
