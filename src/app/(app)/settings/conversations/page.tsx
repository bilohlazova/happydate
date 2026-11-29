"use client";

import { useTranslations } from "next-intl";
import { useState } from "react";
import { Clock3, MessageCircleOff, ShieldCheck } from "lucide-react";
import { forgetMyHappyConversations } from "@/lib/repositories/conversationMemory.repository";
import { useAuth } from "@/components/AuthProvider";
import { announceMemoryErased } from "@/lib/happybot/memoryGenerationClient";
import { SettingsPageShell, SettingsSection } from "@/components/ui/SettingsPageShell";

type Status = "idle" | "confirming" | "working" | "done" | "empty" | "error";

export default function ConversationMemorySettingsPage() {
  const t = useTranslations("profile.conversationSettings");
  const [status, setStatus] = useState<Status>("idle");
  const [removed, setRemoved] = useState(0);
  const { user } = useAuth();

  async function forget() {
    if (status === "working") return;
    setStatus("working");
    try {
      const ownerAtStart = user?.id ?? null;
      const { removed: count, generation } = await forgetMyHappyConversations();
      // Drop this tab's kept chat instances so erased messages are not sent back as context.
      if (ownerAtStart) announceMemoryErased(ownerAtStart, generation);
      setRemoved(count);
      setStatus(count > 0 ? "done" : "empty");
    } catch {
      setStatus("error");
    }
  }

  return (
    <SettingsPageShell backLabel={t("back")} title={t("title")} description={t("description")} icon={<MessageCircleOff size={22} />}>
      <SettingsSection>
        <div className="export-content-card rounded-2xl p-4 text-sm leading-6 text-slate-700">
          <p className="flex items-center gap-2 font-extrabold text-slate-900"><Clock3 size={18} className="text-sky-600" aria-hidden="true" />{t("retentionTitle")}</p>
          <p className="mt-1">{t("retention")}</p>
        </div>
        <div className="export-content-card mt-3 rounded-2xl p-4 text-sm leading-6 text-slate-700">
          <p className="flex items-center gap-2 font-extrabold text-slate-900"><ShieldCheck size={18} className="text-sky-600" aria-hidden="true" />{t("scopeTitle")}</p>
          <p className="mt-1">{t("scope")}</p>
        </div>
      </SettingsSection>
      <SettingsSection title={t("forgetTitle")} description={t("forgetDescription")}>
        {status === "confirming" || status === "working" ? (
          <div className="mt-4 flex flex-col gap-2 sm:flex-row">
            <button type="button" onClick={() => void forget()} disabled={status === "working"} aria-busy={status === "working"} className="hd-button min-h-12 flex-1 bg-rose-600 text-white disabled:opacity-50">
              {status === "working" ? t("working") : t("confirm")}
            </button>
            <button type="button" onClick={() => setStatus("idle")} disabled={status === "working"} className="hd-button min-h-12 flex-1 border border-slate-200 bg-white text-slate-700 disabled:opacity-50">
              {t("cancel")}
            </button>
          </div>
        ) : (
          <button type="button" onClick={() => setStatus("confirming")} className="hd-button mt-4 min-h-12 w-full border border-rose-200 bg-white text-rose-600">
            {t("forget")}
          </button>
        )}
        {status === "done" && <p role="status" className="mt-3 text-sm font-bold text-emerald-700">{t("done", { count: removed })}</p>}
        {status === "empty" && <p role="status" className="mt-3 text-sm font-bold text-slate-600">{t("doneEmpty")}</p>}
        {status === "error" && <p role="alert" className="mt-3 text-sm font-bold text-rose-600">{t("error")}</p>}
      </SettingsSection>
    </SettingsPageShell>
  );
}
