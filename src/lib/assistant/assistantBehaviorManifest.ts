import { ASSISTANT_CHAT_CONFIG } from "./chatConfig.ts";

/**
 * Immutable identity of the behavior currently presented as Happy.
 * Any prompt, context schema, model, temperature or output-budget change must
 * produce a new behaviorVersion and, where applicable, a new component version.
 */
export const ASSISTANT_BEHAVIOR_MANIFEST = Object.freeze({
  schemaVersion: 1,
  behaviorVersion: "assistant-2026-11-28.1",
  promptVersion: "happy-system-prompt-v6",
  promptFingerprint: "sha256:1bab3113c55252794d9e839714c6e7c0c38961aa8b0717c6e912e0d005afdbe4",
  contextSchemaVersion: "assistant-context-v12",
  modelConfigVersion: "chat-model-config-v2",
  model: ASSISTANT_CHAT_CONFIG.model,
  temperature: ASSISTANT_CHAT_CONFIG.temperature,
  maxOutputTokens: ASSISTANT_CHAT_CONFIG.maxOutputTokens,
} as const);
