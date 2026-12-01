import { ASSISTANT_CHAT_CONFIG } from "./chatConfig.ts";

/**
 * Immutable identity of the behavior currently presented as Happy.
 * Any prompt, context schema, model, temperature or output-budget change must
 * produce a new behaviorVersion and, where applicable, a new component version.
 */
export const ASSISTANT_BEHAVIOR_MANIFEST = Object.freeze({
  schemaVersion: 1,
  behaviorVersion: "assistant-2026-12-01.1",
  promptVersion: "happy-system-prompt-v7",
  promptFingerprint: "sha256:40f9da92282aef5720e44235fbb78dcdf6f129316c8b892eab2ffa77b484c1a1",
  contextSchemaVersion: "assistant-context-v12",
  modelConfigVersion: "chat-model-config-v2",
  model: ASSISTANT_CHAT_CONFIG.model,
  temperature: ASSISTANT_CHAT_CONFIG.temperature,
  maxOutputTokens: ASSISTANT_CHAT_CONFIG.maxOutputTokens,
} as const);
