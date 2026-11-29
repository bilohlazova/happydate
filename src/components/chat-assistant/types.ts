import type { LucideIcon } from "lucide-react";

export type ChatMessage = {
  id: string;
  role: "user" | "assistant";
  content: string;
  personId?: string | null;
  status?: "streaming" | "complete" | "error";
  errorCode?: "request_failed" | "rate_limited" | "daily_ai_budget_exceeded" | "ai_not_configured" | "memory_unavailable";
  retryAt?: number;
};

export type AssistantAction = {
  id: string;
  title: string;
  description: string;
  prompt: string;
  icon: LucideIcon;
  destination?: string;
};
