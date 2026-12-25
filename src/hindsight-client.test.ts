import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createHindsightClient, type FetchLike } from "./hindsight-client.ts";

describe("createHindsightClient", () => {
  it("recalls observations with built-in types=['observation'], auth header, and deduplication", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fakeFetch: FetchLike = async (url, init) => {
      calls.push({ url: String(url), init });
      return new Response(
        JSON.stringify({
          results: [
            { id: "1", text: "User prefers TypeScript" },
            { id: "2", text: "User prefers TypeScript" },
            { id: "3", text: "   " },
            { id: "4", text: "Local Hindsight runs on port 8888" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const client = createHindsightClient({
      apiUrl: "http://127.0.0.1:8888",
      apiKey: "secret-token",
      bankId: "hermes",
      recall: { budget: "mid", max_tokens: 2000, timeout_ms: 5000 },
      fetchImpl: fakeFetch,
    });

    const items = await client.recall("what language do I prefer?");
    assert.deepEqual(items, [
      { id: "1", text: "User prefers TypeScript" },
      { id: "4", text: "Local Hindsight runs on port 8888" },
    ]);

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, "http://127.0.0.1:8888/v1/default/banks/hermes/memories/recall");
    assert.equal((calls[0]?.init?.headers as Record<string, string>).authorization, "Bearer secret-token");

    const body = JSON.parse(String(calls[0]?.init?.body));
    assert.deepEqual(body, {
      query: "what language do I prefer?",
      budget: "mid",
      max_tokens: 2000,
      types: ["observation"],
    });
  });

  it("treats 404 (empty bank) and network errors as empty recall without throwing", async () => {
    const warnings: string[] = [];

    const client404 = createHindsightClient({
      apiUrl: "http://127.0.0.1:8888",
      apiKey: "",
      bankId: "new-bank",
      recall: { budget: "mid", max_tokens: 2000, timeout_ms: 5000 },
      fetchImpl: async () => new Response("not found", { status: 404 }),
      onWarn: (m) => warnings.push(m),
    });
    assert.deepEqual(await client404.recall("hello"), []);
    assert.equal(warnings.length, 0);

    const clientDown = createHindsightClient({
      apiUrl: "http://127.0.0.1:8888",
      apiKey: "",
      bankId: "hermes",
      recall: { budget: "mid", max_tokens: 2000, timeout_ms: 5000 },
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
      onWarn: (m) => warnings.push(m),
    });
    assert.deepEqual(await clientDown.recall("hello"), []);
    assert.equal(warnings.length, 1);
  });

  it("probes server version and includes update_mode='append' when server >= 0.5.0", async () => {
    const bodies: Array<{ url: string; body?: unknown }> = [];
    const fakeFetch: FetchLike = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/v1/version")) {
        bodies.push({ url: urlStr });
        return new Response(JSON.stringify({ version: "0.5.2" }), { status: 200 });
      }
      bodies.push({ url: urlStr, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({ operation_id: "op-1" }), { status: 200 });
    };

    const client = createHindsightClient({
      apiUrl: "http://127.0.0.1:8888",
      apiKey: "",
      bankId: "hermes",
      recall: { budget: "mid", max_tokens: 2000, timeout_ms: 5000 },
      fetchImpl: fakeFetch,
    });

    const ok = await client.retain({
      documentId: "sess-1",
      messages: [
        { role: "user", content: "hi", timestamp: "2026-12-25T10:00:00.000Z" },
        { role: "assistant", content: "hello", timestamp: "2026-12-25T10:00:01.000Z" },
      ],
      timestamp: "2026-12-25T10:00:01.000Z",
      tags: ["session:sess-1"],
      observationScopes: "shared",
      metadata: { session_id: "sess-1" },
      context: "opencode conversation",
    });

    assert.equal(ok, true);
    assert.equal(bodies.length, 2);
    assert.equal(bodies[1]?.url, "http://127.0.0.1:8888/v1/default/banks/hermes/memories");

    const retainBody = bodies[1]?.body as { async: boolean; items: Array<Record<string, unknown>> };
    assert.equal(retainBody.async, true);
    assert.equal(retainBody.items[0]?.document_id, "sess-1");
    assert.equal(retainBody.items[0]?.update_mode, "append");
    assert.equal(retainBody.items[0]?.observation_scopes, "shared");
    assert.deepEqual(JSON.parse(String(retainBody.items[0]?.content)), [
      { role: "user", content: "hi", timestamp: "2026-12-25T10:00:00.000Z" },
      { role: "assistant", content: "hello", timestamp: "2026-12-25T10:00:01.000Z" },
    ]);
  });

  it("omits update_mode and isolates batch document_id when server version < 0.5.0", async () => {
    const sentItems: Array<Record<string, unknown>> = [];
    const fakeFetch: FetchLike = async (url, init) => {
      if (String(url).endsWith("/v1/version")) {
        return new Response(JSON.stringify({ version: "0.4.9" }), { status: 200 });
      }
      const parsed = JSON.parse(String(init?.body)) as { items: Array<Record<string, unknown>> };
      if (parsed.items[0]) sentItems.push(parsed.items[0]);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const client = createHindsightClient({
      apiUrl: "http://127.0.0.1:8888",
      apiKey: "",
      bankId: "hermes",
      recall: { budget: "mid", max_tokens: 2000, timeout_ms: 5000 },
      fetchImpl: fakeFetch,
    });

    await client.retain({
      documentId: "sess-legacy",
      messages: [{ role: "user", content: "turn 1" }],
      timestamp: "2026-12-25T10:00:00.000Z",
      tags: ["session:sess-legacy"],
      observationScopes: "shared",
      metadata: {},
      context: "opencode conversation",
    });
    await client.retain({
      documentId: "sess-legacy",
      messages: [{ role: "user", content: "turn 2" }],
      timestamp: "2026-12-25T10:01:00.000Z",
      tags: ["session:sess-legacy"],
      observationScopes: "shared",
      metadata: {},
      context: "opencode conversation",
    });

    assert.equal(sentItems.length, 2);
    assert.equal(sentItems[0]?.update_mode, undefined);
    assert.equal(sentItems[1]?.update_mode, undefined);
    assert.notEqual(sentItems[0]?.document_id, sentItems[1]?.document_id);
  });

  it("retries version probe after a transient failure instead of permanently caching false", async () => {
    let versionCalls = 0;
    const sentItems: Array<Record<string, unknown>> = [];
    const fakeFetch: FetchLike = async (url, init) => {
      const urlStr = String(url);
      if (urlStr.endsWith("/v1/version") || urlStr.endsWith("/version")) {
        versionCalls += 1;
        if (versionCalls <= 2) {
          throw new Error("ECONNREFUSED");
        }
        return new Response(JSON.stringify({ version: "0.5.3" }), { status: 200 });
      }
      const parsed = JSON.parse(String(init?.body)) as { items: Array<Record<string, unknown>> };
      if (parsed.items[0]) sentItems.push(parsed.items[0]);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const client = createHindsightClient({
      apiUrl: "http://127.0.0.1:8888",
      apiKey: "",
      bankId: "hermes",
      recall: { budget: "mid", max_tokens: 2000, timeout_ms: 5000 },
      fetchImpl: fakeFetch,
    });

    await client.retain({
      documentId: "sess-retry",
      messages: [{ role: "user", content: "turn 1" }],
      timestamp: "2026-12-25T10:00:00.000Z",
      tags: ["session:sess-retry"],
      observationScopes: "shared",
      metadata: {},
      context: "opencode conversation",
    });
    await client.retain({
      documentId: "sess-retry",
      messages: [{ role: "user", content: "turn 2" }],
      timestamp: "2026-12-25T10:01:00.000Z",
      tags: ["session:sess-retry"],
      observationScopes: "shared",
      metadata: {},
      context: "opencode conversation",
    });

    assert.equal(sentItems[0]?.update_mode, undefined);
    assert.equal(sentItems[1]?.update_mode, "append");
    assert.equal(sentItems[1]?.document_id, "sess-retry");
  });
});
