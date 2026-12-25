import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_CONFIG, type PluginConfig } from "./config.ts";
import type { HindsightClient, RecallItem, RetainPayload } from "./hindsight-client.ts";
import { createOpencodeHindsightPlugin, type OpencodeV2Context, type OpencodeV2Event } from "./opencode-plugin.ts";
import type { OpencodeV2Message } from "./transcript.ts";

interface FakeHost {
  ctx: OpencodeV2Context;
  triggerPrompt(sessionID: string, text: string): Promise<void>;
  emitEvent(event: OpencodeV2Event): void;
  closeEvents(): void;
  syntheticCalls: Array<{ sessionID: string; text: string; description?: string; resume?: boolean }>;
  disposedHooks: number;
}

function createFakeHost(opts: {
  directory?: string;
  defaultAgent?: string;
  sessions: Record<
    string,
    { agent?: string; parentID?: string | null; directory?: string; messages?: OpencodeV2Message[] }
  >;
  pluginOptions?: Record<string, unknown>;
}): FakeHost {
  const dir = opts.directory ?? "/workspace/app";
  let promptHandler: ((input: { sessionID: string; prompt?: { text?: string } }) => Promise<void> | void) | undefined;
  const syntheticCalls: FakeHost["syntheticCalls"] = [];
  let disposedHooks = 0;

  const eventQueue: OpencodeV2Event[] = [];
  let waitingResolve: (() => void) | undefined;
  let closed = false;

  const ctx: OpencodeV2Context = {
    options: opts.pluginOptions,
    location: { directory: dir, workspaceID: "ws-1" },
    agent: opts.defaultAgent
      ? {
          transform(fn) {
            fn({ default: () => opts.defaultAgent });
            return {
              dispose() {
                disposedHooks += 1;
              },
            };
          },
        }
      : undefined,
    session: {
      hook(name: string, handler: (...args: any[]) => any) {
        if (name === "prompt") {
          promptHandler = handler;
        }
        return {
          dispose() {
            disposedHooks += 1;
          },
        };
      },
      async synthetic(input) {
        syntheticCalls.push(input);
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
    syntheticCalls,
    get disposedHooks() {
      return disposedHooks;
    },
    async triggerPrompt(sessionID, text) {
      await promptHandler?.({ sessionID, prompt: { text } });
    },
    emitEvent(event) {
      eventQueue.push(event);
      waitingResolve?.();
    },
    closeEvents() {
      closed = true;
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

  it("injects synthetic recall on prompt and retains on idle only for eligible sessions in this location", async () => {
    const { client, recallCalls, retainCalls } = makeFakeClient([{ text: "Remembered fact" }]);
    const plugin = createOpencodeHindsightPlugin({
      loadConfigFn: () => makeConfig({ agents: { include: ["orchestrator"] } }),
      createClientFn: () => client,
    });

    const host = createFakeHost({
      directory: "/workspace/app",
      sessions: {
        "s-ok": {
          agent: "orchestrator",
          messages: [
            { type: "user", text: "hi" },
            { type: "assistant", content: [{ type: "text", text: "hello" }] },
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

    await host.triggerPrompt("s-ok", "what do you remember?");
    await host.triggerPrompt("s-sub", "subagent prompt");

    assert.deepEqual(recallCalls, ["what do you remember?"]);
    assert.equal(host.syntheticCalls.length, 1);
    assert.equal(host.syntheticCalls[0]?.sessionID, "s-ok");
    assert.equal(host.syntheticCalls[0]?.description, "Hindsight memory");
    assert.equal(host.syntheticCalls[0]?.resume, false);
    assert.ok(host.syntheticCalls[0]?.text.includes("- Remembered fact"));

    host.emitEvent({ type: "session.execution.succeeded", data: { sessionID: "s-ok" } });
    host.emitEvent({ type: "session.idle", data: { sessionID: "s-ok" } });
    host.emitEvent({ type: "session.idle", data: { sessionID: "s-sub" } });
    host.emitEvent({ type: "session.idle", data: { sessionID: "s-other-project" } });

    // Allow the async event loop to drain queued events before shutdown.
    await new Promise((r) => setTimeout(r, 20));
    await cleanup?.();

    assert.equal(retainCalls.length, 1);
    assert.equal(retainCalls[0]?.documentId, "s-ok");
    assert.equal(host.disposedHooks, 2);
  });

  it("falls back to host default agent when session.get returns agent=undefined", async () => {
    const { client, recallCalls, retainCalls } = makeFakeClient([{ text: "Default-agent memory" }]);
    const plugin = createOpencodeHindsightPlugin({
      loadConfigFn: () => makeConfig({ agents: { include: ["orchestrator"] } }),
      createClientFn: () => client,
    });

    const host = createFakeHost({
      defaultAgent: "orchestrator",
      sessions: {
        "s-default": {
          // Simulates OpenCode v2 default-agent session where session_v2.agent is NULL.
          agent: undefined,
          messages: [
            { type: "user", text: "who am I?" },
            { type: "assistant", content: [{ type: "text", text: "You are msg." }] },
          ],
        },
      },
    });

    const cleanup = await plugin.setup(host.ctx);
    await host.triggerPrompt("s-default", "who am I?");
    host.emitEvent({ type: "session.idle", data: { sessionID: "s-default" } });
    await new Promise((r) => setTimeout(r, 20));
    await cleanup?.();

    assert.deepEqual(recallCalls, ["who am I?"]);
    assert.equal(host.syntheticCalls.length, 1);
    assert.equal(retainCalls.length, 1);
    assert.equal(retainCalls[0]?.documentId, "s-default");
  });

  it("flushes buffered turns on cleanup when retain.every_n_turns > 1", async () => {
    const { client, retainCalls } = makeFakeClient();
    const plugin = createOpencodeHindsightPlugin({
      loadConfigFn: () =>
        makeConfig({
          agents: { include: ["orchestrator"] },
          retain: { enabled: true, every_n_turns: 5, actions: false, observation_scopes: "shared" },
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
    host.emitEvent({ type: "session.idle", data: { sessionID: "s-buf" } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(retainCalls.length, 0);

    await cleanup?.();
    assert.equal(retainCalls.length, 1);
    assert.equal(retainCalls[0]?.documentId, "s-buf");
  });
});
