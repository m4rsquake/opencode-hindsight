import { createHash } from "node:crypto";
import { loadConfig, resolveBankId, type LoadConfigInput, type PluginConfig } from "./config.ts";
import { createMemoryEngine, type SessionIdentity } from "./engine.ts";
import { createHindsightClient, type HindsightClient, type HindsightClientOptions } from "./hindsight-client.ts";
import type { OpencodeV2Message } from "./transcript.ts";

export interface OpencodeV2Location {
  directory?: string;
  workspaceID?: string;
  project?: { directory?: string };
}

export interface OpencodeV2SessionInfo {
  id: string;
  agent?: string;
  parentID?: string | null;
  location?: OpencodeV2Location;
}

export interface OpencodeV2ContextPart {
  type?: string;
  text?: string;
  [key: string]: unknown;
}

export interface OpencodeV2ContextMessage {
  id?: string;
  role?: string;
  content?: OpencodeV2ContextPart[];
  [key: string]: unknown;
}

export interface OpencodeV2ContextHookInput {
  sessionID?: string;
  agent?: string;
  messages?: OpencodeV2ContextMessage[];
}

export interface OpencodeV2Event {
  type?: string;
  data?: { sessionID?: string };
}

export interface OpencodeV2HookHandle {
  dispose?(): void;
}

export interface OpencodeV2Context {
  options?: Record<string, unknown>;
  location?: OpencodeV2Location;
  session?: {
    hook(
      name: "context",
      handler: (input: OpencodeV2ContextHookInput) => Promise<void> | void,
    ): OpencodeV2HookHandle | Promise<OpencodeV2HookHandle>;
    get?(input: { sessionID: string }): Promise<OpencodeV2SessionInfo | { data?: OpencodeV2SessionInfo } | undefined>;
    context?(input: { sessionID: string }): Promise<OpencodeV2Message[] | { messages?: OpencodeV2Message[] } | undefined>;
  };
  event?: {
    subscribe(input: { signal: AbortSignal }): AsyncIterable<OpencodeV2Event>;
  };
}

export interface OpencodeV2Plugin {
  id: string;
  setup(ctx: OpencodeV2Context): Promise<(() => Promise<void>) | void>;
}

export interface PluginDependencies {
  loadConfigFn?: (input: LoadConfigInput) => PluginConfig;
  createClientFn?: (options: HindsightClientOptions) => HindsightClient;
  onWarn?: (message: string) => void;
}

const EXECUTION_ENDED_EVENTS = new Set([
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
]);

function resolveProjectDirectory(ctx: OpencodeV2Context): string | undefined {
  return ctx.location?.directory ?? ctx.location?.project?.directory;
}

function belongsToLocation(info: OpencodeV2SessionInfo | undefined, ctxLocation: OpencodeV2Location | undefined): boolean {
  if (!ctxLocation?.directory) return true;
  const sessionDir = info?.location?.directory;
  if (!sessionDir) return true;
  if (sessionDir !== ctxLocation.directory) return false;
  if (ctxLocation.workspaceID && info?.location?.workspaceID && info.location.workspaceID !== ctxLocation.workspaceID) {
    return false;
  }
  return true;
}

function unwrapSessionInfo(
  raw: OpencodeV2SessionInfo | { data?: OpencodeV2SessionInfo } | undefined,
): OpencodeV2SessionInfo | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  if ("data" in raw && raw.data && typeof raw.data === "object") return raw.data;
  return raw as OpencodeV2SessionInfo;
}

function findTrailingUserMessage(messages: OpencodeV2ContextMessage[] | undefined): OpencodeV2ContextMessage | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role === "user") return msg;
  }
  return undefined;
}

function extractUserText(message: OpencodeV2ContextMessage): string {
  if (!Array.isArray(message.content)) return "";
  const parts: string[] = [];
  for (const part of message.content) {
    if (part?.type === "text" && typeof part.text === "string" && !part.text.includes("<memory-context>")) {
      parts.push(part.text);
    }
  }
  return parts.join("\n").trim();
}

function hasInjectedMemory(message: OpencodeV2ContextMessage): boolean {
  if (!Array.isArray(message.content)) return false;
  return message.content.some(
    (part) => part?.type === "text" && typeof part.text === "string" && part.text.includes("<memory-context>"),
  );
}

function buildTurnKey(message: OpencodeV2ContextMessage, userText: string): string {
  if (typeof message.id === "string" && message.id.length > 0) return message.id;
  return createHash("sha1").update(userText).digest("hex");
}

async function readSessionMessages(ctx: OpencodeV2Context, sessionID: string): Promise<OpencodeV2Message[]> {
  if (typeof ctx.session?.context !== "function") return [];
  try {
    const raw = await ctx.session.context({ sessionID });
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === "object" && Array.isArray(raw.messages)) return raw.messages;
    return [];
  } catch {
    return [];
  }
}

export function createOpencodeHindsightPlugin(deps: PluginDependencies = {}): OpencodeV2Plugin {
  const warn = deps.onWarn ?? ((msg: string) => console.warn(`[opencode-hindsight] ${msg}`));
  const loadConfigFn = deps.loadConfigFn ?? loadConfig;
  const createClientFn = deps.createClientFn ?? createHindsightClient;

  return {
    id: "opencode-hindsight",

    async setup(ctx: OpencodeV2Context) {
      if (typeof ctx?.session?.hook !== "function") return;

      const projectDir = resolveProjectDirectory(ctx);
      const config = loadConfigFn({
        projectDir,
        pluginOptions: ctx.options,
        onWarn: warn,
      });

      // Default-off opt-in: inert with zero hooks/subscriptions when no agents are configured.
      if (config.agents.include.length === 0) return;

      const bankId = resolveBankId(config.bank_id, { projectDir });
      const client = createClientFn({
        apiUrl: config.api_url,
        apiKey: config.api_key,
        bankId,
        recall: {
          budget: config.recall.budget,
          max_tokens: config.recall.max_tokens,
          timeout_ms: config.recall.timeout_ms,
        },
        onWarn: warn,
      });
      const engine = createMemoryEngine({ config, client });

      const ownSessions = new Set<string>();
      const sessionCache = new Map<string, SessionIdentity>();

      async function fetchSessionInfo(sessionID: string): Promise<OpencodeV2SessionInfo | undefined> {
        if (typeof ctx.session?.get !== "function") return undefined;
        try {
          return unwrapSessionInfo(await ctx.session.get({ sessionID }));
        } catch {
          return undefined;
        }
      }

      async function resolveSessionForEvent(sessionID: string): Promise<SessionIdentity | undefined> {
        const cached = sessionCache.get(sessionID);
        if (ownSessions.has(sessionID) && cached) return cached;

        const info = await fetchSessionInfo(sessionID);
        if (!ownSessions.has(sessionID) && !belongsToLocation(info, ctx.location)) {
          return undefined;
        }
        if (!info) return cached;

        const identity: SessionIdentity = {
          sessionID,
          agent: info.agent ?? cached?.agent,
          parentID: info.parentID,
        };
        sessionCache.set(sessionID, identity);
        return identity;
      }

      const contextHookHandle = await ctx.session.hook("context", async (input) => {
        const sessionID = input?.sessionID;
        if (!sessionID) return;

        engine.onSessionActivity(sessionID);
        ownSessions.add(sessionID);

        const cached = sessionCache.get(sessionID);
        const info = cached ? undefined : await fetchSessionInfo(sessionID);
        const identity: SessionIdentity = {
          sessionID,
          agent: input.agent ?? info?.agent ?? cached?.agent,
          parentID: info ? info.parentID : cached?.parentID,
        };
        sessionCache.set(sessionID, identity);

        if (!engine.isSessionEligible(identity)) return;

        const trailingUser = findTrailingUserMessage(input.messages);
        if (!trailingUser || hasInjectedMemory(trailingUser)) return;

        const userText = extractUserText(trailingUser);
        if (!userText) return;

        const turnKey = buildTurnKey(trailingUser, userText);
        const memoryBlock = await engine.onPrompt(identity, userText, turnKey);
        if (!memoryBlock) return;

        if (!Array.isArray(trailingUser.content)) {
          trailingUser.content = [];
        }
        trailingUser.content.push({ type: "text", text: memoryBlock });
      });

      const abortController = new AbortController();
      let eventLoopDone = Promise.resolve();

      if (config.retain.enabled && typeof ctx.event?.subscribe === "function") {
        const stream = ctx.event.subscribe({ signal: abortController.signal });
        eventLoopDone = (async () => {
          try {
            for await (const event of stream) {
              const eventType = event?.type;
              const sessionID = event?.data?.sessionID;
              if (!eventType || !sessionID) continue;

              if (eventType === "session.execution.started") {
                engine.onSessionActivity(sessionID);
                continue;
              }

              const isExecutionEnded = EXECUTION_ENDED_EVENTS.has(eventType);
              const isCompaction = eventType === "session.compaction.ended";
              if (!isExecutionEnded && !isCompaction) continue;

              const identity = await resolveSessionForEvent(sessionID);
              if (!identity || !engine.isSessionEligible(identity)) continue;

              const messages = await readSessionMessages(ctx, sessionID);
              if (isCompaction) {
                await engine.onCompactionEnded(identity, messages);
              } else {
                await engine.onTurnEnded(identity, messages);
              }
            }
          } catch (error) {
            if (!abortController.signal.aborted) {
              const reason = error instanceof Error ? error.message : String(error);
              warn(`Event subscription stopped unexpectedly: ${reason}`);
            }
          }
        })();
      }

      return async () => {
        contextHookHandle?.dispose?.();
        abortController.abort();
        await eventLoopDone;
        await engine.flush();
      };
    },
  };
}
