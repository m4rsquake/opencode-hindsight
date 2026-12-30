import { createHash } from "node:crypto";
import type { PluginConfig } from "./config.ts";
import type { HindsightClient, RetainMessage } from "./hindsight-client.ts";
import { formatRecallBlock, normalizeOpencodeV2Messages, type OpencodeV2Message } from "./transcript.ts";

export interface SessionIdentity {
  sessionID: string;
  agent?: string;
  parentID?: string | null;
}

export interface MemoryEngine {
  isSessionEligible(session: SessionIdentity): boolean;
  onSessionActivity(sessionID: string): void;
  onPrompt(session: SessionIdentity, promptText: string, turnKey?: string): Promise<string | undefined>;
  onTurnEnded(session: SessionIdentity, messages: OpencodeV2Message[]): Promise<void>;
  onCompactionEnded(session: SessionIdentity, messages: OpencodeV2Message[]): Promise<void>;
  flush(): Promise<void>;
}

interface TurnRecallCache {
  turnKey: string;
  block: string | undefined;
}

interface TranscriptCheckpoint {
  count: number;
  fingerprint: string;
}

interface SessionCursor {
  sent: TranscriptCheckpoint;
  seen: TranscriptCheckpoint;
  pendingTurns: number;
  latestMessages?: RetainMessage[];
}

const EMPTY_CHECKPOINT: TranscriptCheckpoint = { count: 0, fingerprint: "" };

function fingerprintMessages(messages: RetainMessage[], count: number): string {
  const hash = createHash("sha1");
  const limit = Math.min(count, messages.length);
  for (let i = 0; i < limit; i++) {
    const msg = messages[i];
    if (!msg) continue;
    hash.update(`${msg.role}\0${msg.content}\0`);
  }
  return hash.digest("hex");
}

export function createMemoryEngine(deps: {
  config: PluginConfig;
  client: HindsightClient;
}): MemoryEngine {
  const { config, client } = deps;
  const allowedAgents = new Set(config.agents.include);
  const cursors = new Map<string, SessionCursor>();
  const queues = new Map<string, Promise<void>>();
  const recallCache = new Map<string, TurnRecallCache>();
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>();

  function cancelIdleTimer(sessionID: string): void {
    const timer = idleTimers.get(sessionID);
    if (timer !== undefined) {
      clearTimeout(timer);
      idleTimers.delete(sessionID);
    }
  }

  function scheduleIdleRetain(sessionID: string): void {
    const delayMs = config.retain.idle_timeout_ms;
    if (delayMs <= 0) return;

    cancelIdleTimer(sessionID);
    const timer = setTimeout(() => {
      if (idleTimers.get(sessionID) !== timer) return;
      idleTimers.delete(sessionID);

      void enqueue(sessionID, async () => {
        // Skip if newer activity re-armed the timer while queued.
        if (idleTimers.has(sessionID)) return;
        const cursor = cursors.get(sessionID);
        if (!cursor?.latestMessages || cursor.latestMessages.length === 0) return;
        await retainDelta(sessionID, cursor, cursor.latestMessages);
      });
    }, delayMs);
    timer.unref?.();
    idleTimers.set(sessionID, timer);
  }

  function onSessionActivity(sessionID: string): void {
    cancelIdleTimer(sessionID);
  }

  function isSessionEligible(session: SessionIdentity): boolean {
    if (session.parentID) return false;
    if (allowedAgents.size === 0) return false;
    if (!session.agent) return false;
    return allowedAgents.has(session.agent);
  }

  function enqueue(sessionID: string, task: () => Promise<void>): Promise<void> {
    const previous = queues.get(sessionID) ?? Promise.resolve();
    const next = previous.then(task, task);
    const tracked = next.finally(() => {
      if (queues.get(sessionID) === tracked) {
        queues.delete(sessionID);
      }
    });
    queues.set(sessionID, tracked);
    return tracked;
  }

  function getCursor(sessionID: string): SessionCursor {
    let cursor = cursors.get(sessionID);
    if (!cursor) {
      cursor = {
        sent: { ...EMPTY_CHECKPOINT },
        seen: { ...EMPTY_CHECKPOINT },
        pendingTurns: 0,
      };
      cursors.set(sessionID, cursor);
    }
    return cursor;
  }

  function reconcileCursor(cursor: SessionCursor, messages: RetainMessage[]): number {
    if (
      cursor.sent.count > 0 &&
      (cursor.sent.count > messages.length ||
        fingerprintMessages(messages, cursor.sent.count) !== cursor.sent.fingerprint)
    ) {
      cursor.sent = { ...EMPTY_CHECKPOINT };
    }
    return cursor.sent.count;
  }

  async function retainDelta(sessionID: string, cursor: SessionCursor, messages: RetainMessage[]): Promise<void> {
    const from = reconcileCursor(cursor, messages);
    const delta = messages.slice(from);
    if (delta.length === 0) {
      cursor.pendingTurns = 0;
      cursor.latestMessages = undefined;
      return;
    }

    const timestamp = delta[delta.length - 1]?.timestamp ?? new Date().toISOString();
    const ok = await client.retain({
      documentId: sessionID,
      messages: delta,
      timestamp,
      tags: [`session:${sessionID}`],
      observationScopes: config.retain.observation_scopes,
      metadata: {
        session_id: sessionID,
        message_count: String(delta.length),
      },
      context: "opencode conversation",
    });

    if (ok) {
      cursor.sent = {
        count: messages.length,
        fingerprint: fingerprintMessages(messages, messages.length),
      };
      cursor.pendingTurns = 0;
      cursor.latestMessages = undefined;
    }
  }

  async function onPrompt(
    session: SessionIdentity,
    promptText: string,
    turnKey?: string,
  ): Promise<string | undefined> {
    cancelIdleTimer(session.sessionID);
    if (!isSessionEligible(session)) return undefined;
    const trimmed = promptText.trim();
    if (!trimmed) return undefined;

    if (turnKey) {
      const cached = recallCache.get(session.sessionID);
      if (cached && cached.turnKey === turnKey) {
        return cached.block;
      }
    }

    const query = trimmed.slice(0, config.recall.query_max_chars);
    const items = await client.recall(query);
    const block = formatRecallBlock(items);

    if (turnKey) {
      recallCache.set(session.sessionID, { turnKey, block });
    }
    return block;
  }

  async function onTurnEnded(session: SessionIdentity, rawMessages: OpencodeV2Message[]): Promise<void> {
    if (!config.retain.enabled || !isSessionEligible(session)) return;

    await enqueue(session.sessionID, async () => {
      const messages = normalizeOpencodeV2Messages(rawMessages, { includeActions: config.retain.actions });
      if (messages.length === 0) return;

      const cursor = getCursor(session.sessionID);
      const currentFingerprint = fingerprintMessages(messages, messages.length);

      if (messages.length === cursor.seen.count && currentFingerprint === cursor.seen.fingerprint) {
        if (
          cursor.latestMessages &&
          cursor.latestMessages.length > 0 &&
          config.retain.idle_timeout_ms > 0 &&
          !idleTimers.has(session.sessionID)
        ) {
          scheduleIdleRetain(session.sessionID);
        }
        return;
      }

      cursor.seen = { count: messages.length, fingerprint: currentFingerprint };
      cursor.latestMessages = messages;

      const from = reconcileCursor(cursor, messages);
      if (messages.length <= from) {
        cursor.latestMessages = undefined;
        cancelIdleTimer(session.sessionID);
        return;
      }

      const cadence = config.retain.every_n_turns;
      const idleTimeoutMs = config.retain.idle_timeout_ms;

      if (cadence === 1 || (cadence === 0 && idleTimeoutMs <= 0)) {
        cancelIdleTimer(session.sessionID);
        await retainDelta(session.sessionID, cursor, messages);
        return;
      }

      cursor.pendingTurns += 1;
      if (cadence > 1 && cursor.pendingTurns >= cadence) {
        cancelIdleTimer(session.sessionID);
        await retainDelta(session.sessionID, cursor, messages);
        return;
      }

      if (idleTimeoutMs > 0) {
        scheduleIdleRetain(session.sessionID);
      }
    });
  }

  async function onCompactionEnded(session: SessionIdentity, rawMessages: OpencodeV2Message[]): Promise<void> {
    if (!config.retain.enabled || !isSessionEligible(session)) return;

    cancelIdleTimer(session.sessionID);
    await enqueue(session.sessionID, async () => {
      cancelIdleTimer(session.sessionID);
      const cursor = getCursor(session.sessionID);
      if (cursor.latestMessages && cursor.latestMessages.length > 0) {
        // Flush buffered pre-compaction turns before resetting cursor to compacted history.
        await retainDelta(session.sessionID, cursor, cursor.latestMessages);
        const postCompaction = normalizeOpencodeV2Messages(rawMessages, { includeActions: config.retain.actions });
        const postFp = fingerprintMessages(postCompaction, postCompaction.length);
        cursor.sent = { count: postCompaction.length, fingerprint: postFp };
        cursor.seen = { count: postCompaction.length, fingerprint: postFp };
        return;
      }

      const messages = normalizeOpencodeV2Messages(rawMessages, { includeActions: config.retain.actions });
      if (messages.length === 0) return;
      await retainDelta(session.sessionID, cursor, messages);
    });
  }

  async function flush(): Promise<void> {
    for (const timer of idleTimers.values()) {
      clearTimeout(timer);
    }
    idleTimers.clear();

    const tasks: Promise<void>[] = [];
    for (const [sessionID, cursor] of cursors.entries()) {
      if (cursor.latestMessages && cursor.latestMessages.length > 0) {
        const snapshot = cursor.latestMessages;
        tasks.push(enqueue(sessionID, () => retainDelta(sessionID, cursor, snapshot)));
      }
    }
    await Promise.all(tasks);
    await Promise.all(Array.from(queues.values()));
  }

  return {
    isSessionEligible,
    onSessionActivity,
    onPrompt,
    onTurnEnded,
    onCompactionEnded,
    flush,
  };
}
