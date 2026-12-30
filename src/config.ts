import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type RecallBudget = "low" | "mid" | "high";
export type ObservationScopes = "shared" | "combined" | "per_tag";

export interface PluginConfig {
  api_url: string;
  api_key: string;
  bank_id: string;
  agents: {
    include: string[];
  };
  recall: {
    budget: RecallBudget;
    max_tokens: number;
    query_max_chars: number;
    timeout_ms: number;
  };
  retain: {
    enabled: boolean;
    every_n_turns: number;
    idle_timeout_ms: number;
    actions: boolean;
    observation_scopes: ObservationScopes;
  };
}

export interface LoadConfigInput {
  globalConfigPath?: string;
  projectDir?: string;
  pluginOptions?: Record<string, unknown>;
  env?: Record<string, string | undefined>;
  onWarn?: (message: string) => void;
}

const VALID_BUDGETS = new Set<RecallBudget>(["low", "mid", "high"]);
const VALID_OBSERVATION_SCOPES = new Set<ObservationScopes>(["shared", "combined", "per_tag"]);

export const DEFAULT_CONFIG: PluginConfig = {
  api_url: "http://127.0.0.1:8888",
  api_key: "",
  bank_id: "hermes",
  agents: {
    include: [],
  },
  recall: {
    budget: "mid",
    max_tokens: 2000,
    query_max_chars: 800,
    timeout_ms: 5000,
  },
  retain: {
    enabled: true,
    every_n_turns: 0,
    idle_timeout_ms: 60 * 60 * 1000,
    actions: true,
    observation_scopes: "shared",
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJsonFile(filePath: string, onWarn?: (message: string) => void): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
    if (isRecord(parsed)) return parsed;
    onWarn?.(`Ignoring non-object config file: ${filePath}`);
    return undefined;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    onWarn?.(`Ignoring malformed config file ${filePath}: ${reason}`);
    return undefined;
  }
}

function normalizeUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/\/+$/, "");
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeInt(value: unknown, min: number): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const int = Math.floor(value);
  return int >= min ? int : undefined;
}

function normalizeStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function applyLayer(target: PluginConfig, raw: Record<string, unknown>): void {
  const apiUrl = normalizeUrl(raw.api_url);
  if (apiUrl !== undefined) target.api_url = apiUrl;

  if (typeof raw.api_key === "string") target.api_key = raw.api_key.trim();

  if (typeof raw.bank_id === "string" && raw.bank_id.trim().length > 0) {
    target.bank_id = raw.bank_id.trim();
  }

  if (isRecord(raw.agents)) {
    const include = normalizeStringList(raw.agents.include);
    if (include !== undefined) target.agents.include = include;
  }

  if (isRecord(raw.recall)) {
    if (typeof raw.recall.budget === "string" && VALID_BUDGETS.has(raw.recall.budget as RecallBudget)) {
      target.recall.budget = raw.recall.budget as RecallBudget;
    }
    const maxTokens = normalizeInt(raw.recall.max_tokens, 1);
    if (maxTokens !== undefined) target.recall.max_tokens = maxTokens;

    const queryMaxChars = normalizeInt(raw.recall.query_max_chars, 1);
    if (queryMaxChars !== undefined) target.recall.query_max_chars = queryMaxChars;

    const timeoutMs = normalizeInt(raw.recall.timeout_ms, 1);
    if (timeoutMs !== undefined) target.recall.timeout_ms = timeoutMs;
  }

  if (isRecord(raw.retain)) {
    if (typeof raw.retain.enabled === "boolean") target.retain.enabled = raw.retain.enabled;

    const everyNTurns = normalizeInt(raw.retain.every_n_turns, 0);
    if (everyNTurns !== undefined) target.retain.every_n_turns = everyNTurns;

    const idleTimeoutMs = normalizeInt(raw.retain.idle_timeout_ms, 0);
    if (idleTimeoutMs !== undefined) target.retain.idle_timeout_ms = idleTimeoutMs;

    if (typeof raw.retain.actions === "boolean") target.retain.actions = raw.retain.actions;

    if (
      typeof raw.retain.observation_scopes === "string" &&
      VALID_OBSERVATION_SCOPES.has(raw.retain.observation_scopes as ObservationScopes)
    ) {
      target.retain.observation_scopes = raw.retain.observation_scopes as ObservationScopes;
    }
  }
}

export function defaultGlobalConfigPath(env: Record<string, string | undefined> = process.env): string {
  const xdg = env.XDG_CONFIG_HOME?.trim();
  const base = xdg && xdg.length > 0 ? xdg : path.join(os.homedir(), ".config");
  return path.join(base, "opencode", "hindsight.json");
}

export function loadConfig(input: LoadConfigInput = {}): PluginConfig {
  const config: PluginConfig = {
    api_url: DEFAULT_CONFIG.api_url,
    api_key: DEFAULT_CONFIG.api_key,
    bank_id: DEFAULT_CONFIG.bank_id,
    agents: { include: [...DEFAULT_CONFIG.agents.include] },
    recall: { ...DEFAULT_CONFIG.recall },
    retain: { ...DEFAULT_CONFIG.retain },
  };

  const env = input.env ?? process.env;
  const globalPath = input.globalConfigPath ?? defaultGlobalConfigPath(env);
  const globalLayer = readJsonFile(globalPath, input.onWarn);
  if (globalLayer) applyLayer(config, globalLayer);

  if (input.projectDir) {
    const projectPath = path.join(input.projectDir, ".opencode", "hindsight.json");
    const projectLayer = readJsonFile(projectPath, input.onWarn);
    if (projectLayer) applyLayer(config, projectLayer);
  }

  if (isRecord(input.pluginOptions)) {
    applyLayer(config, input.pluginOptions);
  }

  const envLayer: Record<string, unknown> = {};
  if (env.HINDSIGHT_API_URL) envLayer.api_url = env.HINDSIGHT_API_URL;
  if (env.HINDSIGHT_API_KEY) envLayer.api_key = env.HINDSIGHT_API_KEY;
  if (env.HINDSIGHT_BANK_ID) envLayer.bank_id = env.HINDSIGHT_BANK_ID;
  applyLayer(config, envLayer);

  return config;
}

export function resolveBankId(bankIdTemplate: string, ctx: { projectDir?: string } = {}): string {
  if (!bankIdTemplate.includes("{project}")) return bankIdTemplate;
  const rawProject = ctx.projectDir ? path.basename(ctx.projectDir) : "default";
  const safeProject = rawProject.replace(/[^A-Za-z0-9_-]/g, "_") || "default";
  return bankIdTemplate.replaceAll("{project}", safeProject);
}
