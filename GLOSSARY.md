# opencode-hindsight

An OpenCode plugin that connects OpenCode conversations to a Hindsight memory server for automatic per-turn recall and conversation retention.

## Language

**Memory Bank**:
A named Hindsight memory store where recalled facts live and completed turns are retained.
_Avoid_: Database, namespace, index

**Eligible Agent**:
A top-level OpenCode agent explicitly listed in the opt-in allowlist; when the allowlist is empty, no agent is eligible, and subagent invocations are never eligible.
_Avoid_: Enabled agent, active agent

**Recall**:
The per-turn retrieval of relevant memories from the **Memory Bank**, injected ephemerally into the turn's outgoing model context before the model responds.
_Avoid_: Search, lookup, prefetch

**Retain**:
The persistence of completed conversation turns (user/assistant prose and optional compact tool actions) from an **Eligible Agent** into the **Memory Bank** for future **Recall**.
_Avoid_: Save, sync, write-back
