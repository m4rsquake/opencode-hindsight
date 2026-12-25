import { createHash } from "node:crypto";
import type { PluginConfig } from "./config.ts";
import type { HindsightClient, RetainMessage } from "./hindsight-client.ts";
import { formatRecallBlock, normalizeOc2Messages, type Oc2Message } from "./transcript.ts";

export interface SessionIdentity {
  sessionID: string;
  agent?: string;
  parentID?: string | null;
}

export interface MemoryEngine {
  isSessionEligible(session: SessionIdentity): boolean;
  onPrompt(session: SessionIdentity, promptText: string): Promise<string | undefined>;
  onSessionIdle(session: SessionIdentity, messages: Oc2Message[]): Promise<void>;
  onCompactionEnded(session: SessionIdentity, messages: Oc2Message[]): Promise<void>;
  flush(): Promise<void>;
}

interface SessionCursor {
  sentCount: number;
  sentFingerprint: string;
  seenCount: number;
  seenFingerprint: string;
  pendingTurns: number;
  latestMessages?: RetainMessage[];
}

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
        sentCount: 0,
        sentFingerprint: "",
        seenCount: 0,
        seenFingerprint: "",
        pendingTurns: 0,
      };
      cursors.set(sessionID, cursor);
    }
    return cursor;
  }

  function reconcileCursor(cursor: SessionCursor, messages: RetainMessage[]): number {
    if (
      cursor.sentCount > 0 &&
      (cursor.sentCount > messages.length ||
        fingerprintMessages(messages, cursor.sentCount) !== cursor.sentFingerprint)
    ) {
      cursor.sentCount = 0;
      cursor.sentFingerprint = "";
    }
    return cursor.sentCount;
  }

  async function shipDelta(sessionID: string, cursor: SessionCursor, messages: RetainMessage[]): Promise<void> {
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
      cursor.sentCount = messages.length;
      cursor.sentFingerprint = fingerprintMessages(messages, messages.length);
      cursor.pendingTurns = 0;
      cursor.latestMessages = undefined;
    }
  }

  async function onPrompt(session: SessionIdentity, promptText: string): Promise<string | undefined> {
    if (!isSessionEligible(session)) return undefined;
    const trimmed = promptText.trim();
    if (!trimmed) return undefined;

    const query = trimmed.slice(0, config.recall.query_max_chars);
    const items = await client.recall(query);
    return formatRecallBlock(items);
  }

  async function onSessionIdle(session: SessionIdentity, rawMessages: Oc2Message[]): Promise<void> {
    if (!config.retain.enabled || !isSessionEligible(session)) return;

    await enqueue(session.sessionID, async () => {
      const messages = normalizeOc2Messages(rawMessages, { includeActions: config.retain.actions });
      if (messages.length === 0) return;

      const cursor = getCursor(session.sessionID);
      const currentFingerprint = fingerprintMessages(messages, messages.length);

      // Duplicate idle/execution-succeeded event for an unchanged transcript: no-op.
      if (messages.length === cursor.seenCount && currentFingerprint === cursor.seenFingerprint) {
        return;
      }

      cursor.seenCount = messages.length;
      cursor.seenFingerprint = currentFingerprint;
      cursor.latestMessages = messages;

      const from = reconcileCursor(cursor, messages);
      if (messages.length <= from) {
        cursor.latestMessages = undefined;
        return;
      }

      const cadence = config.retain.every_n_turns;
      if (cadence <= 1) {
        await shipDelta(session.sessionID, cursor, messages);
        return;
      }

      cursor.pendingTurns += 1;
      if (cursor.pendingTurns >= cadence) {
        await shipDelta(session.sessionID, cursor, messages);
      }
    });
  }

  async function onCompactionEnded(session: SessionIdentity, rawMessages: Oc2Message[]): Promise<void> {
    if (!config.retain.enabled || !isSessionEligible(session)) return;

    await enqueue(session.sessionID, async () => {
      const messages = normalizeOc2Messages(rawMessages, { includeActions: config.retain.actions });
      const cursor = getCursor(session.sessionID);
      const toShip = messages.length > 0 ? messages : cursor.latestMessages ?? [];
      if (toShip.length === 0) return;
      await shipDelta(session.sessionID, cursor, toShip);
    });
  }

  async function flush(): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const [sessionID, cursor] of cursors.entries()) {
      if (cursor.latestMessages && cursor.latestMessages.length > 0) {
        const snapshot = cursor.latestMessages;
        tasks.push(enqueue(sessionID, () => shipDelta(sessionID, cursor, snapshot)));
      }
    }
    await Promise.all(tasks);
    await Promise.all(Array.from(queues.values()));
  }

  return {
    isSessionEligible,
    onPrompt,
    onSessionIdle,
    onCompactionEnded,
    flush,
  };
}
