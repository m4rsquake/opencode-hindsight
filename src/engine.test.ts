import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DEFAULT_CONFIG, type PluginConfig } from "./config.ts";
import { createMemoryEngine } from "./engine.ts";
import type { HindsightClient, RecallItem, RetainPayload } from "./hindsight-client.ts";
import type { OpencodeV2Message } from "./transcript.ts";

function makeConfig(overrides: Partial<PluginConfig> = {}): PluginConfig {
  return {
    ...DEFAULT_CONFIG,
    ...overrides,
    agents: { ...DEFAULT_CONFIG.agents, ...overrides.agents },
    recall: { ...DEFAULT_CONFIG.recall, ...overrides.recall },
    retain: { ...DEFAULT_CONFIG.retain, ...overrides.retain },
  };
}

function makeFakeClient(opts: { recallItems?: RecallItem[]; retainOk?: boolean } = {}) {
  const recallCalls: string[] = [];
  const retainCalls: RetainPayload[] = [];
  const client: HindsightClient = {
    async recall(query) {
      recallCalls.push(query);
      return opts.recallItems ?? [];
    },
    async retain(payload) {
      retainCalls.push(payload);
      return opts.retainOk ?? true;
    },
  };
  return { client, recallCalls, retainCalls };
}

describe("MemoryEngine eligibility (agents.include + subagents)", () => {
  it("disables both recall and retain when agents.include is empty (default off)", async () => {
    const { client, recallCalls, retainCalls } = makeFakeClient({
      recallItems: [{ text: "fact" }],
    });
    const engine = createMemoryEngine({ config: makeConfig(), client });

    const injected = await engine.onPrompt({ sessionID: "s1", agent: "orchestrator" }, "hello");
    assert.equal(injected, undefined);
    assert.equal(recallCalls.length, 0);

    await engine.onTurnEnded({ sessionID: "s1", agent: "orchestrator" }, [
      { type: "user", text: "hello" },
      { type: "assistant", content: [{ type: "text", text: "hi" }] },
    ]);
    assert.equal(retainCalls.length, 0);
  });

  it("excludes subagent sessions (parentID set) even when agent name is in agents.include", async () => {
    const { client, recallCalls, retainCalls } = makeFakeClient({
      recallItems: [{ text: "fact" }],
    });
    const engine = createMemoryEngine({
      config: makeConfig({ agents: { include: ["orchestrator"] } }),
      client,
    });

    const subagentSession = { sessionID: "child-1", agent: "orchestrator", parentID: "parent-1" };
    assert.equal(await engine.onPrompt(subagentSession, "hello"), undefined);
    await engine.onTurnEnded(subagentSession, [
      { type: "user", text: "hello" },
      { type: "assistant", content: [{ type: "text", text: "hi" }] },
    ]);

    assert.equal(recallCalls.length, 0);
    assert.equal(retainCalls.length, 0);
  });

  it("allows only top-level agents listed in agents.include", async () => {
    const { client, recallCalls } = makeFakeClient({
      recallItems: [{ text: "User likes Arch Linux" }],
    });
    const engine = createMemoryEngine({
      config: makeConfig({ agents: { include: ["orchestrator"] } }),
      client,
    });

    assert.equal(await engine.onPrompt({ sessionID: "s1", agent: "explore" }, "hello"), undefined);
    const block = await engine.onPrompt({ sessionID: "s2", agent: "orchestrator" }, "hello");

    assert.equal(recallCalls.length, 1);
    assert.ok(block?.includes("<memory-context>"));
    assert.ok(block?.includes("- User likes Arch Linux"));
    assert.ok(block?.includes("</memory-context>"));
  });
});

describe("MemoryEngine recall", () => {
  it("truncates recall query to recall.query_max_chars and skips blank prompts", async () => {
    const { client, recallCalls } = makeFakeClient({ recallItems: [{ text: "fact" }] });
    const engine = createMemoryEngine({
      config: makeConfig({
        agents: { include: ["orchestrator"] },
        recall: { ...DEFAULT_CONFIG.recall, query_max_chars: 10 },
      }),
      client,
    });

    assert.equal(await engine.onPrompt({ sessionID: "s1", agent: "orchestrator" }, "   "), undefined);
    assert.equal(recallCalls.length, 0);

    await engine.onPrompt({ sessionID: "s1", agent: "orchestrator" }, "0123456789ABCDEF");
    assert.deepEqual(recallCalls, ["0123456789"]);
  });

  it("reuses cached recall block for the same (sessionID, turnKey) across intra-turn tool calls", async () => {
    const { client, recallCalls } = makeFakeClient({ recallItems: [{ text: "Cached fact" }] });
    const engine = createMemoryEngine({
      config: makeConfig({ agents: { include: ["orchestrator"] } }),
      client,
    });

    const session = { sessionID: "s1", agent: "orchestrator" };
    const first = await engine.onPrompt(session, "inspect logs", "msg-1");
    const second = await engine.onPrompt(session, "inspect logs", "msg-1");
    const nextTurn = await engine.onPrompt(session, "now fix it", "msg-2");

    assert.equal(first, second);
    assert.ok(nextTurn?.includes("- Cached fact"));
    assert.deepEqual(recallCalls, ["inspect logs", "now fix it"]);
  });
});

describe("MemoryEngine retain", () => {
  it("retains immediately when every_n_turns=0 and idle_timeout_ms=0, strips injected memory, includes compact tool actions, and deduplicates repeat events", async () => {
    const { client, retainCalls } = makeFakeClient();
    const engine = createMemoryEngine({
      config: makeConfig({
        agents: { include: ["orchestrator"] },
        retain: { enabled: true, every_n_turns: 0, idle_timeout_ms: 0, actions: true, observation_scopes: "shared" },
      }),
      client,
    });

    const session = { sessionID: "s1", agent: "orchestrator" };
    const transcriptTurn1: OpencodeV2Message[] = [
      {
        type: "user",
        text: "<memory-context>\n# Hindsight Memory\n- old fact\n</memory-context>",
        time: { created: 1700000000000 },
      },
      {
        type: "user",
        text: "Please edit app.ts",
        time: { created: 1700000001000 },
      },
      {
        type: "assistant",
        content: [
          { type: "reasoning", text: "secret chain of thought" },
          { type: "tool", name: "Edit", state: { input: { filePath: "src/app.ts" }, status: "completed" } },
          { type: "text", text: "Updated src/app.ts." },
        ],
        time: { created: 1700000002000 },
      },
    ];

    await engine.onTurnEnded(session, transcriptTurn1);
    await engine.onTurnEnded(session, transcriptTurn1);

    assert.equal(retainCalls.length, 1);
    assert.equal(retainCalls[0]?.documentId, "s1");
    assert.deepEqual(retainCalls[0]?.tags, ["session:s1"]);
    assert.equal(retainCalls[0]?.observationScopes, "shared");
    assert.deepEqual(retainCalls[0]?.messages, [
      { role: "user", content: "Please edit app.ts", timestamp: new Date(1700000001000).toISOString() },
      { role: "assistant", content: "Updated src/app.ts.", timestamp: new Date(1700000002000).toISOString() },
      { role: "assistant", content: "[Action] Edit src/app.ts", timestamp: new Date(1700000002000).toISOString() },
    ]);

    const transcriptTurn2: OpencodeV2Message[] = [
      ...transcriptTurn1,
      { type: "user", text: "Thanks!", time: { created: 1700000003000 } },
      { type: "assistant", content: [{ type: "text", text: "You're welcome." }], time: { created: 1700000004000 } },
    ];
    await engine.onTurnEnded(session, transcriptTurn2);

    assert.equal(retainCalls.length, 2);
    assert.deepEqual(retainCalls[1]?.messages, [
      { role: "user", content: "Thanks!", timestamp: new Date(1700000003000).toISOString() },
      { role: "assistant", content: "You're welcome.", timestamp: new Date(1700000004000).toISOString() },
    ]);
  });

  it("omits tool action lines when retain.actions is false", async () => {
    const { client, retainCalls } = makeFakeClient();
    const engine = createMemoryEngine({
      config: makeConfig({
        agents: { include: ["orchestrator"] },
        retain: { enabled: true, every_n_turns: 0, idle_timeout_ms: 0, actions: false, observation_scopes: "shared" },
      }),
      client,
    });

    await engine.onTurnEnded({ sessionID: "s1", agent: "orchestrator" }, [
      { type: "user", text: "Run tests" },
      {
        type: "assistant",
        content: [
          { type: "tool", name: "Bash", state: { input: { command: "npm test" }, status: "completed" } },
          { type: "text", text: "All tests pass." },
        ],
      },
    ]);

    assert.equal(retainCalls.length, 1);
    assert.deepEqual(retainCalls[0]?.messages, [
      { role: "user", content: "Run tests" },
      { role: "assistant", content: "All tests pass." },
    ]);
  });

  it("retains after 1h idle by default, resets timer on new activity, and re-arms after an unchanged interrupted turn", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { client, retainCalls } = makeFakeClient();
    const engine = createMemoryEngine({
      config: makeConfig({
        agents: { include: ["orchestrator"] },
        retain: { ...DEFAULT_CONFIG.retain, actions: false },
      }),
      client,
    });

    const session = { sessionID: "s1", agent: "orchestrator" };
    const t1: OpencodeV2Message[] = [
      { type: "user", text: "turn 1" },
      { type: "assistant", content: [{ type: "text", text: "reply 1" }] },
    ];
    const t2: OpencodeV2Message[] = [
      ...t1,
      { type: "user", text: "turn 2" },
      { type: "assistant", content: [{ type: "text", text: "reply 2" }] },
    ];

    await engine.onTurnEnded(session, t1);
    t.mock.timers.tick(50 * 60 * 1000);
    await Promise.resolve();
    assert.equal(retainCalls.length, 0);

    // Activity at 50m cancels timer; an interrupted turn with unchanged transcript re-arms it.
    engine.onSessionActivity("s1");
    t.mock.timers.tick(20 * 60 * 1000);
    await Promise.resolve();
    assert.equal(retainCalls.length, 0);

    await engine.onTurnEnded(session, t1);
    t.mock.timers.tick(30 * 60 * 1000);
    await Promise.resolve();
    assert.equal(retainCalls.length, 0);

    // A new turn finishes and resets the 1h countdown.
    await engine.onPrompt(session, "turn 2", "m2");
    await engine.onTurnEnded(session, t2);
    t.mock.timers.tick(59 * 60 * 1000);
    await Promise.resolve();
    assert.equal(retainCalls.length, 0);

    t.mock.timers.tick(60 * 1000);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    assert.equal(retainCalls.length, 1);
    assert.deepEqual(retainCalls[0]?.messages, [
      { role: "user", content: "turn 1" },
      { role: "assistant", content: "reply 1" },
      { role: "user", content: "turn 2" },
      { role: "assistant", content: "reply 2" },
    ]);

    await engine.flush();
    assert.equal(retainCalls.length, 1);
  });

  it("batches turns according to retain.every_n_turns and flushes remainder on idle timeout or shutdown", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { client, retainCalls } = makeFakeClient();
    const engine = createMemoryEngine({
      config: makeConfig({
        agents: { include: ["orchestrator"] },
        retain: {
          enabled: true,
          every_n_turns: 3,
          idle_timeout_ms: 60 * 60 * 1000,
          actions: false,
          observation_scopes: "shared",
        },
      }),
      client,
    });

    const session = { sessionID: "s1", agent: "orchestrator" };
    const t1: OpencodeV2Message[] = [
      { type: "user", text: "turn 1" },
      { type: "assistant", content: [{ type: "text", text: "reply 1" }] },
    ];
    const t2: OpencodeV2Message[] = [
      ...t1,
      { type: "user", text: "turn 2" },
      { type: "assistant", content: [{ type: "text", text: "reply 2" }] },
    ];
    const t3: OpencodeV2Message[] = [
      ...t2,
      { type: "user", text: "turn 3" },
      { type: "assistant", content: [{ type: "text", text: "reply 3" }] },
    ];
    const t4: OpencodeV2Message[] = [
      ...t3,
      { type: "user", text: "turn 4" },
      { type: "assistant", content: [{ type: "text", text: "reply 4" }] },
    ];

    await engine.onTurnEnded(session, t1);
    await engine.onTurnEnded(session, t1);
    await engine.onTurnEnded(session, t2);
    assert.equal(retainCalls.length, 0);

    await engine.onTurnEnded(session, t3);
    assert.equal(retainCalls.length, 1);
    assert.equal(retainCalls[0]?.messages.length, 6);

    await engine.onTurnEnded(session, t4);
    assert.equal(retainCalls.length, 1);

    t.mock.timers.tick(60 * 60 * 1000);
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    assert.equal(retainCalls.length, 2);
    assert.deepEqual(retainCalls[1]?.messages, [
      { role: "user", content: "turn 4" },
      { role: "assistant", content: "reply 4" },
    ]);

    await engine.flush();
    assert.equal(retainCalls.length, 2);
  });

  it("flushes buffered pre-compaction turns and cancels pending idle timer without duplicate retain", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const { client, retainCalls } = makeFakeClient();
    const engine = createMemoryEngine({
      config: makeConfig({
        agents: { include: ["orchestrator"] },
        retain: {
          enabled: true,
          every_n_turns: 5,
          idle_timeout_ms: 60 * 60 * 1000,
          actions: false,
          observation_scopes: "shared",
        },
      }),
      client,
    });

    const session = { sessionID: "s1", agent: "orchestrator" };
    const preCompaction: OpencodeV2Message[] = [
      { type: "user", text: "before compact" },
      { type: "assistant", content: [{ type: "text", text: "noted" }] },
    ];
    const postCompaction: OpencodeV2Message[] = [
      { type: "assistant", content: [{ type: "text", text: "[Compacted summary of prior conversation]" }] },
    ];

    await engine.onTurnEnded(session, preCompaction);
    assert.equal(retainCalls.length, 0);

    await engine.onCompactionEnded(session, postCompaction);
    assert.equal(retainCalls.length, 1);
    assert.deepEqual(retainCalls[0]?.messages, [
      { role: "user", content: "before compact" },
      { role: "assistant", content: "noted" },
    ]);

    // Old idle timer must be cancelled and not fire again.
    t.mock.timers.tick(60 * 60 * 1000);
    await Promise.resolve();
    assert.equal(retainCalls.length, 1);

    const nextTurn: OpencodeV2Message[] = [
      ...postCompaction,
      { type: "user", text: "after compact" },
      { type: "assistant", content: [{ type: "text", text: "continuing" }] },
    ];
    await engine.onTurnEnded(session, nextTurn);
    await engine.flush();
    assert.equal(retainCalls.length, 2);
    assert.deepEqual(retainCalls[1]?.messages, [
      { role: "user", content: "after compact" },
      { role: "assistant", content: "continuing" },
    ]);
  });
});
