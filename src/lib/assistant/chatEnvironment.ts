export type AssistantEnvironmentStatus = {
  openAiConfigured: boolean;
  upstashConfigured: boolean;
  dailyBudgetConfigured: boolean;
  productionReady: boolean;
};

export type AssistantConfigurationCategory =
  | "openai_key_missing"
  | "upstash_url_missing"
  | "upstash_token_missing"
  | "daily_budget_missing";

type AssistantEnvironment = Partial<Record<
  "OPENAI_API_KEY" | "UPSTASH_REDIS_REST_URL" | "UPSTASH_REDIS_REST_TOKEN" | "OPENAI_DAILY_BUDGET_USD",
  string | undefined
>>;

function isConfigured(value: string | undefined): boolean {
  return Boolean(value?.trim());
}

export function getAssistantEnvironmentStatus(
  environment: AssistantEnvironment = process.env as AssistantEnvironment,
): AssistantEnvironmentStatus {
  const openAiConfigured = isConfigured(environment.OPENAI_API_KEY);
  const upstashConfigured = isConfigured(environment.UPSTASH_REDIS_REST_URL)
    && isConfigured(environment.UPSTASH_REDIS_REST_TOKEN);
  const dailyBudgetConfigured = parseDailyAiBudgetUsd(environment.OPENAI_DAILY_BUDGET_USD) !== null;
  return {
    openAiConfigured,
    upstashConfigured,
    dailyBudgetConfigured,
    productionReady: openAiConfigured && upstashConfigured && dailyBudgetConfigured,
  };
}

export function getMissingAssistantConfiguration(
  environment: AssistantEnvironment = process.env as AssistantEnvironment,
): AssistantConfigurationCategory[] {
  const missing: AssistantConfigurationCategory[] = [];
  if (!isConfigured(environment.OPENAI_API_KEY)) missing.push("openai_key_missing");
  if (!isConfigured(environment.UPSTASH_REDIS_REST_URL)) missing.push("upstash_url_missing");
  if (!isConfigured(environment.UPSTASH_REDIS_REST_TOKEN)) missing.push("upstash_token_missing");
  if (parseDailyAiBudgetUsd(environment.OPENAI_DAILY_BUDGET_USD) === null) missing.push("daily_budget_missing");
  return missing;
}
import { parseDailyAiBudgetUsd } from "./aiBudget.ts";

/**
 * HD-PREVIEW-001: whether the server can read and store a signed-in user's
 * HappyBot memory (context loaders and chat persistence use the service role).
 * Without it an authenticated chat must not fall back to a context-less,
 * unsaved "guest" reply that looks like a normal one.
 */
export function isAssistantPersistenceConfigured(
  environment: Partial<Record<"NEXT_PUBLIC_SUPABASE_URL" | "SUPABASE_SERVICE_ROLE_KEY", string | undefined>> = process.env as Partial<Record<"NEXT_PUBLIC_SUPABASE_URL" | "SUPABASE_SERVICE_ROLE_KEY", string | undefined>>,
): boolean {
  return isConfigured(environment.NEXT_PUBLIC_SUPABASE_URL) && isConfigured(environment.SUPABASE_SERVICE_ROLE_KEY);
}
