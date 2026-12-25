import type { RecallItem, RetainMessage } from "./hindsight-client.ts";

export interface OpencodeV2ContentPart {
  type?: string;
  text?: string;
  name?: string;
  state?: {
    input?: unknown;
    status?: string;
  };
}

export interface OpencodeV2Message {
  type?: string;
  text?: string;
  content?: OpencodeV2ContentPart[];
  time?: { created?: number };
}

const MEMORY_BLOCK_RE = /<memory-context>[\s\S]*?<\/memory-context>/g;
const ACTION_TARGET_KEYS = ["filePath", "path", "file", "command", "pattern", "query", "url"] as const;
const MAX_ACTION_TARGET_CHARS = 120;

const RECALL_HEADER = [
  "# Hindsight Memory (persistent cross-session context)",
  "Use this to answer questions about the user and prior sessions. Do not call tools to look up information that is already present here.",
].join("\n");

export function stripInjectedMemory(text: string): string {
  return text.replace(MEMORY_BLOCK_RE, "").replace(/\n{3,}/g, "\n\n").trim();
}

export function formatRecallBlock(items: RecallItem[]): string | undefined {
  const bullets = items
    .map((item) => item.text.trim())
    .filter((text) => text.length > 0)
    .map((text) => `- ${text}`);

  if (bullets.length === 0) return undefined;
  return `<memory-context>\n${RECALL_HEADER}\n\n${bullets.join("\n")}\n</memory-context>`;
}

function summarizeToolTarget(input: unknown): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "";
  const record = input as Record<string, unknown>;
  for (const key of ACTION_TARGET_KEYS) {
    const val = record[key];
    if (typeof val === "string" && val.trim().length > 0) {
      const singleLine = val.trim().replace(/\s+/g, " ");
      return singleLine.length > MAX_ACTION_TARGET_CHARS
        ? `${singleLine.slice(0, MAX_ACTION_TARGET_CHARS - 1)}…`
        : singleLine;
    }
  }
  return "";
}

function formatToolAction(name: string, state?: { input?: unknown; status?: string }): string {
  const prefix = state?.status === "error" ? "[Action Error]" : "[Action]";
  const target = summarizeToolTarget(state?.input);
  return target ? `${prefix} ${name} ${target}` : `${prefix} ${name}`;
}

export function normalizeOpencodeV2Messages(
  messages: OpencodeV2Message[],
  options: { includeActions: boolean },
): RetainMessage[] {
  const out: RetainMessage[] = [];

  for (const message of messages) {
    const role = message?.type;
    if (role !== "user" && role !== "assistant") continue;

    const timestamp =
      typeof message.time?.created === "number" && Number.isFinite(message.time.created)
        ? new Date(message.time.created).toISOString()
        : undefined;

    const texts: string[] = [];
    const actions: string[] = [];

    if (typeof message.text === "string") {
      texts.push(message.text);
    }

    if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (!part || typeof part !== "object") continue;
        if (part.type === "text" && typeof part.text === "string") {
          texts.push(part.text);
        } else if (options.includeActions && part.type === "tool" && typeof part.name === "string") {
          actions.push(formatToolAction(part.name, part.state));
        }
      }
    }

    const cleanedText = stripInjectedMemory(texts.join("\n"));
    if (cleanedText.length > 0) {
      out.push(timestamp ? { role, content: cleanedText, timestamp } : { role, content: cleanedText });
    }

    for (const action of actions) {
      out.push(timestamp ? { role: "assistant", content: action, timestamp } : { role: "assistant", content: action });
    }
  }

  return out;
}
