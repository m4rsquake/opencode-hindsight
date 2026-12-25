import type { ObservationScopes, RecallBudget } from "./config.ts";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export interface RecallItem {
  id?: string;
  text: string;
}

export interface RetainMessage {
  role: "user" | "assistant";
  content: string;
  timestamp?: string;
}

export interface RetainPayload {
  documentId: string;
  messages: RetainMessage[];
  timestamp: string;
  tags: string[];
  observationScopes: ObservationScopes;
  metadata: Record<string, string>;
  context: string;
}

export interface HindsightClient {
  recall(query: string): Promise<RecallItem[]>;
  retain(payload: RetainPayload): Promise<boolean>;
}

export interface HindsightClientOptions {
  apiUrl: string;
  apiKey: string;
  bankId: string;
  recall: {
    budget: RecallBudget;
    max_tokens: number;
    timeout_ms: number;
  };
  retainTimeoutMs?: number;
  fetchImpl?: FetchLike;
  onWarn?: (message: string) => void;
}

const DEFAULT_RETAIN_TIMEOUT_MS = 15_000;
const VERSION_PROBE_TIMEOUT_MS = 3_000;
const BUILTIN_RECALL_TYPES = ["observation"] as const;

function parseSemver(version: string): [number, number, number] | undefined {
  const match = version.trim().match(/^v?(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

function isAtLeast050(version: string): boolean {
  const parsed = parseSemver(version);
  if (!parsed) return false;
  const [major, minor] = parsed;
  return major > 0 || (major === 0 && minor >= 5);
}

export function createHindsightClient(options: HindsightClientOptions): HindsightClient {
  const baseUrl = options.apiUrl.replace(/\/+$/, "");
  const encodedBank = encodeURIComponent(options.bankId);
  const fetchFn: FetchLike = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const retainTimeoutMs = options.retainTimeoutMs ?? DEFAULT_RETAIN_TIMEOUT_MS;

  let cachedAppendSupport: boolean | undefined;
  let inflightProbe: Promise<boolean | undefined> | undefined;
  let legacyBatchSeq = 0;

  function buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (options.apiKey) {
      headers.authorization = `Bearer ${options.apiKey}`;
    }
    return headers;
  }

  async function probeVersion(): Promise<boolean | undefined> {
    for (const suffix of ["/v1/version", "/version"]) {
      try {
        const res = await fetchFn(`${baseUrl}${suffix}`, {
          method: "GET",
          headers: buildHeaders(),
          signal: AbortSignal.timeout(VERSION_PROBE_TIMEOUT_MS),
        });
        if (!res.ok) continue;
        const data = (await res.json()) as { version?: unknown; api_version?: unknown };
        const raw = typeof data.version === "string" ? data.version : typeof data.api_version === "string" ? data.api_version : "";
        if (raw) return isAtLeast050(raw);
      } catch {
        // Fall through to next endpoint; transient errors are not cached.
      }
    }
    return undefined;
  }

  async function resolveSupportsAppend(): Promise<boolean> {
    if (cachedAppendSupport !== undefined) return cachedAppendSupport;
    if (!inflightProbe) {
      inflightProbe = probeVersion().finally(() => {
        inflightProbe = undefined;
      });
    }
    const result = await inflightProbe;
    if (result !== undefined) {
      cachedAppendSupport = result;
      return result;
    }
    return false;
  }

  async function recall(query: string): Promise<RecallItem[]> {
    const url = `${baseUrl}/v1/default/banks/${encodedBank}/memories/recall`;
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: buildHeaders(),
        body: JSON.stringify({
          query,
          budget: options.recall.budget,
          max_tokens: options.recall.max_tokens,
          types: [...BUILTIN_RECALL_TYPES],
        }),
        signal: AbortSignal.timeout(options.recall.timeout_ms),
      });

      if (res.status === 404) {
        return [];
      }
      if (!res.ok) {
        options.onWarn?.(`Hindsight recall returned HTTP ${res.status}`);
        return [];
      }

      const data = (await res.json()) as { results?: unknown };
      if (!Array.isArray(data.results)) return [];

      const seen = new Set<string>();
      const items: RecallItem[] = [];
      for (const entry of data.results) {
        if (!entry || typeof entry !== "object") continue;
        const record = entry as { id?: unknown; text?: unknown };
        if (typeof record.text !== "string") continue;
        const text = record.text.trim();
        if (!text || seen.has(text)) continue;
        seen.add(text);
        const item: RecallItem = { text };
        if (typeof record.id === "string") item.id = record.id;
        items.push(item);
      }
      return items;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      options.onWarn?.(`Hindsight recall failed: ${reason}`);
      return [];
    }
  }

  async function retain(payload: RetainPayload): Promise<boolean> {
    if (payload.messages.length === 0) return true;
    const url = `${baseUrl}/v1/default/banks/${encodedBank}/memories`;
    try {
      const canAppend = await resolveSupportsAppend();
      // On servers without update_mode="append" (< 0.5.0), give each delta batch a distinct
      // document_id so subsequent turns never overwrite earlier turns in the same session.
      const documentId = canAppend
        ? payload.documentId
        : `${payload.documentId}-${Date.now()}-${++legacyBatchSeq}`;
      const item: Record<string, unknown> = {
        content: JSON.stringify(payload.messages),
        timestamp: payload.timestamp,
        context: payload.context,
        document_id: documentId,
        tags: payload.tags,
        observation_scopes: payload.observationScopes,
        metadata: payload.metadata,
      };
      if (canAppend) {
        item.update_mode = "append";
      }

      const res = await fetchFn(url, {
        method: "POST",
        headers: buildHeaders(),
        body: JSON.stringify({
          async: true,
          items: [item],
        }),
        signal: AbortSignal.timeout(retainTimeoutMs),
      });

      if (!res.ok) {
        options.onWarn?.(`Hindsight retain returned HTTP ${res.status}`);
        return false;
      }
      return true;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      options.onWarn?.(`Hindsight retain failed: ${reason}`);
      return false;
    }
  }

  return { recall, retain };
}
