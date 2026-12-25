# Persistent Synthetic Recall Injection

We inject each turn's recalled memories via OpenCode v2's `prompt` hook and `session.synthetic(..., { resume: false })` instead of ephemerally mutating the `context` hook or `system` prompt. Persisting each turn's recalled memory in place keeps the outgoing LLM prompt prefix byte-stable across subsequent turns (preserving Prompt Cache hit rates, matching both official `@vectorize-io/hindsight-coding-agents` and Hermes's `api_content` sidecar replay), while our retain pipeline strips injected memory blocks so they are never written back to Hindsight.

## Considered Options

- **Ephemeral `context` hook injection onto the latest user message**: avoids accumulating old recall blocks in session history, but invalidates the previous turn's Prompt Cache prefix on every new turn and diverges from official `opencode2.ts`.
- **Mutating the `system` prompt**: breaks the entire Prompt Cache prefix on every turn.
