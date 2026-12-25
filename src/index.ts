import { createOpencodeHindsightPlugin } from "./opencode-plugin.ts";

export { DEFAULT_CONFIG, loadConfig, resolveBankId, type PluginConfig, type RecallBudget, type ObservationScopes } from "./config.ts";
export { createMemoryEngine, type MemoryEngine, type SessionIdentity } from "./engine.ts";
export { createHindsightClient, type HindsightClient, type RecallItem, type RetainMessage, type RetainPayload } from "./hindsight-client.ts";
export { createOpencodeHindsightPlugin, type OpencodeV2Context, type OpencodeV2Plugin } from "./opencode-plugin.ts";
export {
  formatRecallBlock,
  normalizeOpencodeV2Messages,
  stripInjectedMemory,
  type OpencodeV2ContentPart,
  type OpencodeV2Message,
} from "./transcript.ts";

export default createOpencodeHindsightPlugin();
