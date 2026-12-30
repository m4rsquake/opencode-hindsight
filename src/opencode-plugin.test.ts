import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_CONFIG, type PluginConfig } from "./config.ts";
import type { HindsightClient, RecallItem, RetainPayload } from "./hindsight-client.ts";
import {
  createOpencodeHindsightPlugin,
  type OpencodeV2Context,
  type OpencodeV2ContextHookInput,
  type OpencodeV2ContextMessage,
  type OpencodeV2Event,
} from "./opencode-plugin.ts";
import type { OpencodeV2Message } from "./transcript.ts";

interface FakeHost {
  ctx: OpencodeV2Context;
  triggerContext(input: OpencodeV2ContextHookInput): Promise<void>;
  emitEvent(event: OpencodeV2Event): void;
  disposedHooks: number;
}

function createFakeHost(opts: {
  directory?: string;
  sessions: Record<
    string,
    { agent?: string; parentID?: string | null; directory?: string; messages?: OpencodeV2Message[] }
  >;
  pluginOptions?: Record<string, unknown>;
}): FakeHost {
  const dir = opts.directory ?? "/workspace/app";
  let contextHandler: ((input: OpencodeV2ContextHookInput) => Promise<void> | void) | undefined;
  let disposedHooks = 0;

  const eventQueue: OpencodeV2Event[] = [];
  let waitingResolve: (() => void) | undefined;
  let closed = false;

  const ctx: OpencodeV2Context = {
    options: opts.pluginOptions,
    location: { directory: dir, workspaceID: "ws-1" },
    session: {
      hook(name, handler) {
        if (name === "context") {
          contextHandler = handler;
        }
        return {
          dispose() {
            disposedHooks += 1;
          },
        };
      },
      async get({ sessionID }) {
        const s = opts.sessions[sessionID];
        if (!s) return undefined;
        return {
          id: sessionID,
          agent: s.agent,
          parentID: s.parentID ?? null,
          location: { directory: s.directory ?? dir, workspaceID: "ws-1" },
        };
      },
      async context({ sessionID }) {
        return opts.sessions[sessionID]?.messages ?? [];
      },
    },
    event: {
      subscribe({ signal }) {
        signal.addEventListener("abort", () => {
          closed = true;
          waitingResolve?.();
        });
        return {
          [Symbol.asyncIterator]() {
            return {
              async next(): Promise<IteratorResult<OpencodeV2Event>> {
                while (eventQueue.length === 0 && !closed) {
                  await new Promise<void>((resolve) => {
                    waitingResolve = resolve;
                  });
                  waitingResolve = undefined;
                }
                if (eventQueue.length > 0) {
                  return { value: eventQueue.shift()!, done: false };
                }
                return { value: undefined, done: true };
              },
            };
          },
        };
      },
    },
  };

  return {
    ctx,
    get disposedHooks() {
      return disposedHooks;
    },
    async triggerContext(input) {
      await contextHandler?.(input);
    },
    emitEvent(event) {
      eventQueue.push(event);
      waitingResolve?.();
    },
  };
}

function makeFakeClient(recallItems: RecallItem[] = []) {
  const recallCalls: string[] = [];
  const retainCalls: RetainPayload[] = [];
  const client: HindsightClient = {
    async recall(query) {
      recallCalls.push(query);
      return recallItems;
    },
    async retain(payload) {
      retainCalls.push(payload);
      return true;
    },
  };
  return { client, recallCalls, retainCalls };
}

function makeConfig(overrides: Partial<PluginConfig> = {}): PluginConfig {
  return {
    ...DEFAULT_CONFIG,
    ...overrides,
    agents: { ...DEFAULT_CONFIG.agents, ...overrides.agents },
    recall: { ...DEFAULT_CONFIG.recall, ...overrides.recall },
    retain: { ...DEFAULT_CONFIG.retain, ...overrides.retain },
  };
}

describe("createOpencodeHindsightPlugin", () => {
  it("exits safely when probed in a TUI context without session.hook", async () => {
    const plugin = createOpencodeHindsightPlugin({
      loadConfigFn: () => makeConfig({ agents: { include: ["orchestrator"] } }),
      createClientFn: () => makeFakeClient().client,
    });

    const cleanup = await plugin.setup({} as OpencodeV2Context);
    assert.equal(cleanup, undefined);
  });

  it("injects ephemeral recall via context hook using native input.agent, caches intra-turn, and retains eligible sessions", async () => {
    const { client, recallCalls, retainCalls } = makeFakeClient([{ text: "Remembered fact" }]);
    const plugin = createOpencodeHindsightPlugin({
      loadConfigFn: () =>
        makeConfig({
          agents: { include: ["orchestrator"] },
          retain: { ...DEFAULT_CONFIG.retain, idle_timeout_ms: 0 },
        }),
      createClientFn: () => client,
    });

    const host = createFakeHost({
      directory: "/workspace/app",
      sessions: {
        // Default-agent session where session_v2.agent is NULL, resolved natively from context hook input.agent.
        "s-ok": {
          agent: undefined,
          messages: [
            { type: "user", text: "what do you remember?" },
            { type: "assistant", content: [{ type: "text", text: "Remembered fact." }] },
          ],
        },
        "s-sub": {
          agent: "orchestrator",
          parentID: "s-ok",
          messages: [
            { type: "user", text: "subtask" },
            { type: "assistant", content: [{ type: "text", text: "done" }] },
          ],
        },
        "s-other-project": {
          agent: "orchestrator",
          directory: "/workspace/other",
          messages: [
            { type: "user", text: "other repo" },
            { type: "assistant", content: [{ type: "text", text: "ok" }] },
          ],
        },
      },
    });

    const cleanup = await plugin.setup(host.ctx);

    const turn1Pass1: OpencodeV2ContextMessage[] = [
      { id: "m1", role: "user", content: [{ type: "text", text: "what do you remember?" }] },
    ];
    await host.triggerContext({ sessionID: "s-ok", agent: "orchestrator", messages: turn1Pass1 });

    // Second LLM pass in the same turn (e.g. after a tool call): reuses cached recall without re-calling Hindsight.
    const turn1Pass2: OpencodeV2ContextMessage[] = [
      { id: "m1", role: "user", content: [{ type: "text", text: "what do you remember?" }] },
      { id: "m2", role: "assistant", content: [{ type: "tool-call" }] },
    ];
    await host.triggerContext({ sessionID: "s-ok", agent: "orchestrator", messages: turn1Pass2 });

    // Subagent and non-included agent are untouched.
    const subMessages: OpencodeV2ContextMessage[] = [
      { id: "m-sub", role: "user", content: [{ type: "text", text: "subagent prompt" }] },
    ];
    await host.triggerContext({ sessionID: "s-sub", agent: "orchestrator", messages: subMessages });

    const exploreMessages: OpencodeV2ContextMessage[] = [
      { id: "m-exp", role: "user", content: [{ type: "text", text: "explore prompt" }] },
    ];
    await host.triggerContext({ sessionID: "s-exp", agent: "explore", messages: exploreMessages });

    assert.deepEqual(recallCalls, ["what do you remember?"]);
    assert.equal(turn1Pass1[0]?.content?.length, 2);
    assert.ok(turn1Pass1[0]?.content?.[1]?.text?.includes("- Remembered fact"));
    assert.equal(turn1Pass2[0]?.content?.length, 2);
    assert.equal(turn1Pass2[0]?.content?.[1]?.text, turn1Pass1[0]?.content?.[1]?.text);
    assert.equal(subMessages[0]?.content?.length, 1);
    assert.equal(exploreMessages[0]?.content?.length, 1);

    host.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "s-ok" } });
    host.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "s-sub" } });
    host.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "s-other-project" } });

    await new Promise((r) => setTimeout(r, 20));
    await cleanup?.();

    assert.equal(retainCalls.length, 1);
    assert.equal(retainCalls[0]?.documentId, "s-ok");
    assert.equal(host.disposedHooks, 1);
  });

  it("retains after idle_timeout_ms and ignores session.idle events", async () => {
    const { client, retainCalls } = makeFakeClient();
    const plugin = createOpencodeHindsightPlugin({
      loadConfigFn: () =>
        makeConfig({
          agents: { include: ["orchestrator"] },
          retain: {
            enabled: true,
            every_n_turns: 0,
            idle_timeout_ms: 40,
            actions: false,
            observation_scopes: "shared",
          },
        }),
      createClientFn: () => client,
    });

    const host = createFakeHost({
      sessions: {
        "s-idle": {
          agent: "orchestrator",
          messages: [
            { type: "user", text: "idle turn" },
            { type: "assistant", content: [{ type: "text", text: "idle reply" }] },
          ],
        },
      },
    });

    const cleanup = await plugin.setup(host.ctx);

    host.emitEvent({ type: "session.idle", data: { sessionID: "s-idle" } });
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(retainCalls.length, 0);

    host.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "s-idle" } });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(retainCalls.length, 0);

    // New execution activity cancels the pending timer.
    host.emitEvent({ type: "session.execution.started", data: { sessionID: "s-idle" } });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(retainCalls.length, 0);

    // Execution finishes again and stays idle past idle_timeout_ms.
    host.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "s-idle" } });
    await new Promise((r) => setTimeout(r, 70));
    assert.equal(retainCalls.length, 1);
    assert.equal(retainCalls[0]?.documentId, "s-idle");

    await cleanup?.();
  });

  it("flushes buffered turns on cleanup before idle timeout expires", async () => {
    const { client, retainCalls } = makeFakeClient();
    const plugin = createOpencodeHindsightPlugin({
      loadConfigFn: () =>
        makeConfig({
          agents: { include: ["orchestrator"] },
          retain: {
            enabled: true,
            every_n_turns: 0,
            idle_timeout_ms: 60 * 60 * 1000,
            actions: false,
            observation_scopes: "shared",
          },
        }),
      createClientFn: () => client,
    });

    const host = createFakeHost({
      sessions: {
        "s-buf": {
          agent: "orchestrator",
          messages: [
            { type: "user", text: "buffered turn" },
            { type: "assistant", content: [{ type: "text", text: "buffered reply" }] },
          ],
        },
      },
    });

    const cleanup = await plugin.setup(host.ctx);
    host.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "s-buf" } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(retainCalls.length, 0);

    await cleanup?.();
    assert.equal(retainCalls.length, 1);
    assert.equal(retainCalls[0]?.documentId, "s-buf");
  });
});
