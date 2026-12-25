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

export interface OpencodeV2PromptInput {
  sessionID: string;
  prompt?: { text?: string };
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
      name: "prompt",
      handler: (input: OpencodeV2PromptInput) => Promise<void> | void,
    ): OpencodeV2HookHandle | Promise<OpencodeV2HookHandle>;
    synthetic(input: {
      sessionID: string;
      text: string;
      description?: string;
      resume?: boolean;
    }): Promise<void>;
    get?(input: { sessionID: string }): Promise<OpencodeV2SessionInfo | undefined>;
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

const IDLE_EVENTS = new Set([
  "session.idle",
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

      async function resolveSession(
        sessionID: string,
        opts: { checkLocation: boolean },
      ): Promise<SessionIdentity | undefined> {
        let info: OpencodeV2SessionInfo | undefined;
        if (typeof ctx.session?.get === "function") {
          try {
            info = await ctx.session.get({ sessionID });
          } catch {
            info = undefined;
          }
        }

        if (opts.checkLocation && !ownSessions.has(sessionID)) {
          if (!belongsToLocation(info, ctx.location)) {
            return undefined;
          }
        }

        if (info) {
          const identity: SessionIdentity = {
            sessionID,
            agent: info.agent,
            parentID: info.parentID,
          };
          sessionCache.set(sessionID, identity);
          return identity;
        }

        return sessionCache.get(sessionID);
      }

      const promptHookHandle = await ctx.session.hook("prompt", async (input) => {
        if (!input?.sessionID) return;
        ownSessions.add(input.sessionID);

        const identity = await resolveSession(input.sessionID, { checkLocation: false });
        if (!identity) return;

        const memoryBlock = await engine.onPrompt(identity, input.prompt?.text ?? "");
        if (!memoryBlock) return;

        try {
          await ctx.session?.synthetic({
            sessionID: input.sessionID,
            text: memoryBlock,
            description: "Hindsight memory",
            resume: false,
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          warn(`Failed to inject synthetic memory message: ${reason}`);
        }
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

              const isIdle = IDLE_EVENTS.has(eventType);
              const isCompaction = eventType === "session.compaction.ended";
              if (!isIdle && !isCompaction) continue;

              const identity = await resolveSession(sessionID, { checkLocation: true });
              if (!identity || !engine.isSessionEligible(identity)) continue;

              const messages = await readSessionMessages(ctx, sessionID);
              if (isCompaction) {
                await engine.onCompactionEnded(identity, messages);
              } else {
                await engine.onSessionIdle(identity, messages);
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
        promptHookHandle?.dispose?.();
        abortController.abort();
        await eventLoopDone;
        await engine.flush();
      };
    },
  };
}
