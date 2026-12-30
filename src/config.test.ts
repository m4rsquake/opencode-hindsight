import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfig, resolveBankId } from "./config.ts";

function makeTempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "opencode-hindsight-cfg-"));
}

describe("loadConfig", () => {
  it("returns safe defaults with all agents disabled when no config sources exist", () => {
    const dir = makeTempDir();
    try {
      const cfg = loadConfig({
        globalConfigPath: path.join(dir, "missing-global.json"),
        projectDir: dir,
        env: {},
      });

      assert.equal(cfg.api_url, "http://127.0.0.1:8888");
      assert.equal(cfg.api_key, "");
      assert.equal(cfg.bank_id, "hermes");
      assert.deepEqual(cfg.agents.include, []);
      assert.deepEqual(cfg.recall, {
        budget: "mid",
        max_tokens: 2000,
        query_max_chars: 800,
        timeout_ms: 5000,
      });
      assert.deepEqual(cfg.retain, {
        enabled: true,
        every_n_turns: 0,
        idle_timeout_ms: 60 * 60 * 1000,
        actions: true,
        observation_scopes: "shared",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applies precedence: defaults < global < project < pluginOptions < env", () => {
    const dir = makeTempDir();
    try {
      const globalPath = path.join(dir, "global-hindsight.json");
      writeFileSync(
        globalPath,
        JSON.stringify({
          api_url: "http://global:8888",
          bank_id: "global-bank",
          agents: { include: ["orchestrator"] },
          recall: { budget: "high", max_tokens: 3000 },
          retain: { every_n_turns: 5, idle_timeout_ms: 30_000, actions: false },
        }),
      );

      mkdirSync(path.join(dir, ".opencode"), { recursive: true });
      writeFileSync(
        path.join(dir, ".opencode", "hindsight.json"),
        JSON.stringify({
          bank_id: "project-bank",
          recall: { max_tokens: 1500 },
        }),
      );

      const cfg = loadConfig({
        globalConfigPath: globalPath,
        projectDir: dir,
        pluginOptions: {
          agents: { include: ["orchestrator", "assistant"] },
          retain: { every_n_turns: 2 },
        },
        env: {
          HINDSIGHT_API_URL: "http://env:9999/",
          HINDSIGHT_API_KEY: "secret-key",
        },
      });

      assert.equal(cfg.api_url, "http://env:9999");
      assert.equal(cfg.api_key, "secret-key");
      assert.equal(cfg.bank_id, "project-bank");
      assert.deepEqual(cfg.agents.include, ["orchestrator", "assistant"]);
      assert.deepEqual(cfg.recall, {
        budget: "high",
        max_tokens: 1500,
        query_max_chars: 800,
        timeout_ms: 5000,
      });
      assert.deepEqual(cfg.retain, {
        enabled: true,
        every_n_turns: 2,
        idle_timeout_ms: 30_000,
        actions: false,
        observation_scopes: "shared",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores malformed JSON files and falls back on invalid field values", () => {
    const dir = makeTempDir();
    try {
      const globalPath = path.join(dir, "broken.json");
      writeFileSync(globalPath, "{ not valid json");

      const cfg = loadConfig({
        globalConfigPath: globalPath,
        pluginOptions: {
          agents: { include: ["  orchestrator  ", "", 123, "orchestrator"] },
          recall: { budget: "extreme", max_tokens: -10, query_max_chars: 0, timeout_ms: -1 },
          retain: { every_n_turns: -3, idle_timeout_ms: -100, observation_scopes: "invalid" },
        },
        env: {},
      });

      assert.deepEqual(cfg.agents.include, ["orchestrator"]);
      assert.equal(cfg.recall.budget, "mid");
      assert.equal(cfg.recall.max_tokens, 2000);
      assert.equal(cfg.recall.query_max_chars, 800);
      assert.equal(cfg.recall.timeout_ms, 5000);
      assert.equal(cfg.retain.every_n_turns, 0);
      assert.equal(cfg.retain.idle_timeout_ms, 60 * 60 * 1000);
      assert.equal(cfg.retain.observation_scopes, "shared");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveBankId", () => {
  it("returns static bank_id unchanged", () => {
    assert.equal(resolveBankId("hermes", { projectDir: "/tmp/my-repo" }), "hermes");
  });

  it("expands {project} template variable and sanitizes unsafe characters", () => {
    assert.equal(
      resolveBankId("opencode-{project}", { projectDir: "/home/user/My Cool.Repo!" }),
      "opencode-My_Cool_Repo_",
    );
  });
});
