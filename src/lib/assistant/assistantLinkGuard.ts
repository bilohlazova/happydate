/**
 * HappyBot link guard (ISSUE-01).
 *
 * The chat model can type any URL it likes. In production the live product
 * search is off (GIFT_PRODUCT_SEARCH unset), so every product URL in a reply
 * was invented by the model — many of them 404. A prompt rule cannot enforce
 * "never invent a link", so this guard does it structurally on the server:
 *
 *   - A URL stays a link only when it is EVIDENCED for this request: the user
 *     typed it, it is one of the user's saved gift links, or it is the exact
 *     URL of an offer the product-search pipeline returned in this request.
 *   - Every other URL is replaced with an honestly labelled search link
 *     ("Search: <product words>") that always opens a working results page,
 *     or with plain text when there is nothing sensible to search for.
 *
 * The same guard runs on the streamed text and on the text that is stored in
 * happy_chat_turns, so a model-invented URL never reaches the browser, the
 * database, the "save gift" card or a later prompt.
 *
 * No network requests are made here: availability is never "checked", so
 * there is no SSRF surface. Pure module, safe for server and client tests.
 */
import { normalizeEvidenceUrl } from "../gift-intelligence/urlProvenance.ts";
import { tokenizeMessageLinks } from "./messageLinks.ts";

/** Search page used for unverified ideas. A results page always loads; a guessed product page may not. */
export const GIFT_SEARCH_HOST = "www.google.com";
const GIFT_SEARCH_PATH = "/search";
const MAX_QUERY_LENGTH = 80;
/** Longest tail held back while streaming so a URL split across chunks is guarded as a whole. */
export const LINK_GUARD_MAX_HOLD = 2_400;

const SEARCH_LABEL: Record<string, string> = {
  uk: "Шукати",
  pl: "Szukaj",
  en: "Search",
  de: "Suchen",
  ru: "Искать",
};

/** Replies stored before this behavior version were never guarded (legacy, unverified URLs). */
export const LINK_GUARD_SINCE_BEHAVIOR_VERSION = "assistant-2026-11-28.1";

export function isGuardedBehaviorVersion(version: string | null | undefined): boolean {
  return typeof version === "string" && /^assistant-\d{4}-\d{2}-\d{2}\.\d+$/.test(version) && version >= LINK_GUARD_SINCE_BEHAVIOR_VERSION;
}

/**
 * Where an allowed URL came from. Never "verified": nothing here checks a page.
 *   user_provided    — typed by the user in this conversation
 *   saved_unverified — in the user's gift_links (may itself be an old model URL)
 *   search_sourced   — exact URL returned by the product-search provider in this request
 */
export type AllowedLinkOrigin = "user_provided" | "saved_unverified" | "search_sourced";

const ORIGIN_NOTE: Record<"saved_unverified" | "search_sourced", Record<string, string>> = {
  saved_unverified: {
    uk: "збережене вами, не перевірене",
    pl: "zapisany przez Ciebie, niesprawdzony",
    en: "saved by you, not checked",
    de: "von dir gespeichert, nicht geprüft",
    ru: "сохранено вами, не проверено",
  },
  search_sourced: {
    uk: "знайдено пошуком, ціну й наявність не перевірено",
    pl: "znalezione wyszukiwarką, cena i dostępność niesprawdzone",
    en: "found by search, price and stock not checked",
    de: "per Suche gefunden, Preis und Verfügbarkeit nicht geprüft",
    ru: "найдено поиском, цена и наличие не проверены",
  },
};

export type AssistantLinkPolicy = {
  /** Adds URLs that became evidenced during the request (offers from the gift pipeline). */
  allow(urls: Iterable<string>): void;
  isAllowed(url: string): boolean;
  /** Origin of an allowed (non-search) URL; null when the URL is not evidenced. */
  originOf(url: string): AllowedLinkOrigin | null;
  /** Removes the user's people's names from a search query before it leaves the app in a link. */
  scrubQuery(query: string): string;
  readonly locale: string;
};

export function createAssistantLinkPolicy(input: {
  locale: string;
  /** Messages the USER wrote (current message + user turns of the live conversation). Never assistant text. */
  userMessages?: readonly string[];
  /** URLs from the user's own gift_links (owner-verified on the server). */
  savedUrls?: readonly string[];
  /** Exact offer URLs from the product-search pipeline. */
  offerUrls?: readonly string[];
  /** Names of the user's people; never put into a search link ("Набір для Анни" → "Набір для"). */
  privateNames?: readonly string[];
}): AssistantLinkPolicy {
  const stems = [...new Set((input.privateNames ?? [])
    .flatMap((name) => name.toLocaleLowerCase().split(/[\s-]+/))
    .map((part) => part.replace(/[^\p{L}\p{N}]/gu, ""))
    .filter((part) => part.length >= 3)
    .map((part) => (part.length >= 4 ? part.slice(0, -1) : part)))];
  const user = new Set<string>();
  const saved = new Set<string>();
  const sourced = new Set<string>();
  const addTo = (target: Set<string>, raw: string) => {
    const url = normalizeEvidenceUrl(raw);
    if (url) target.add(url);
  };
  // Same tokenizer as the rendered message, so "**https://shop/a**" typed by the user is the same URL.
  for (const message of input.userMessages ?? []) {
    for (const token of tokenizeMessageLinks(message.slice(0, 8_000))) if (token.type === "link") addTo(user, token.href);
  }
  for (const url of input.savedUrls ?? []) addTo(saved, url);
  for (const url of input.offerUrls ?? []) addTo(sourced, url);
  // Precedence: the most user-owned origin wins; none of them means "verified".
  const originOf = (raw: string): AllowedLinkOrigin | null => {
    const url = normalizeEvidenceUrl(raw);
    if (!url) return null;
    if (user.has(url)) return "user_provided";
    if (saved.has(url)) return "saved_unverified";
    if (sourced.has(url)) return "search_sourced";
    return null;
  };
  return {
    locale: input.locale,
    allow(urls) {
      for (const url of urls) addTo(sourced, url);
    },
    originOf,
    scrubQuery(query) {
      if (!stems.length) return query;
      return query.split(/\s+/).filter((word) => {
        const lower = word.toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
        return !stems.some((stem) => lower.startsWith(stem));
      }).join(" ");
    },
    isAllowed(raw) {
      return isGiftSearchUrl(raw) || originOf(raw) !== null;
    },
  };
}

export function isGiftSearchUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && url.hostname === GIFT_SEARCH_HOST && url.pathname === GIFT_SEARCH_PATH
      && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function buildGiftSearchUrl(query: string): string {
  const url = new URL(`https://${GIFT_SEARCH_HOST}${GIFT_SEARCH_PATH}`);
  url.searchParams.set("tbm", "shop");
  url.searchParams.set("q", query);
  return url.toString();
}

function cleanQuery(value: string): string {
  return value
    .replace(/[\u0000-\u001f\u007f[\]()<>*_`"#|\\]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_QUERY_LENGTH)
    .trim();
}

function looksLikeUrlOrDomain(value: string): boolean {
  return /^https?:\/\//i.test(value) || /^[\p{L}\p{N}-]+(\.[\p{L}\p{N}-]+)+(\/.*)?$/u.test(value.trim());
}

/** Readable words from a guessed product URL path, e.g. /krem-do-rak-olejek-arganowy-75-ml → "krem do rak olejek arganowy 75 ml". */
export function queryFromUrlPath(href: string): string {
  let url: URL;
  try { url = new URL(href); } catch { return ""; }
  const words: string[] = [];
  for (const segment of url.pathname.split("/")) {
    let decoded = segment;
    try { decoded = decodeURIComponent(segment); } catch { /* keep raw */ }
    const parts = decoded
      .replace(/\.(html?|php|aspx?)$/i, "")
      .split(/[-_+.,\s]+/)
      .filter((part) => part && /\p{L}/u.test(part) && !/^(p|id|dp|oferta|offer|product|produkt|item|ua|pl|en|ru|de|uk)$/i.test(part));
    // A bare code segment ("p123456") is an identifier, not a word.
    words.push(...parts.filter((part) => !/^\p{L}{0,2}\d{3,}$/u.test(part)));
  }
  const host = url.hostname.replace(/^www\./, "").split(".")[0] ?? "";
  const text = cleanQuery(words.join(" "));
  return text ? cleanQuery(`${text} ${host}`) : "";
}

function searchWordFor(locale: string): string {
  return SEARCH_LABEL[locale] ?? SEARCH_LABEL.en;
}

/**
 * Saved and search-sourced links are links, but never presented as checked
 * products: the note is part of the link label, so it is atomic (cannot be
 * split by streaming) and idempotent (a label that already ends with it is kept).
 */
function withOriginNote(token: { href: string; raw: string; markdownLabel: string | null }, origin: "saved_unverified" | "search_sourced", locale: string): string {
  const note = ORIGIN_NOTE[origin][locale] ?? ORIGIN_NOTE[origin].en;
  const suffix = ` · ${note}`;
  const base = token.markdownLabel ? cleanLabel(token.markdownLabel) : hostLabel(token.href);
  if (base.endsWith(suffix)) return token.raw;
  return `[${base}${suffix}](${token.href})`;
}

function cleanLabel(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f[\]]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
}

function hostLabel(href: string): string {
  try { return new URL(href).hostname.replace(/^www\./, ""); } catch { return "link"; }
}

function replacementFor(token: { href: string; markdownLabel: string | null }, policy: AssistantLinkPolicy): string {
  const label = token.markdownLabel && !looksLikeUrlOrDomain(token.markdownLabel) ? cleanQuery(token.markdownLabel) : "";
  const query = cleanQuery(policy.scrubQuery(label || queryFromUrlPath(token.href)));
  const searchWord = searchWordFor(policy.locale);
  if (!query) {
    // Nothing to search for: keep the shop name as plain text, never as a link.
    let host = "";
    try { host = new URL(token.href).hostname.replace(/^www\./, ""); } catch { host = ""; }
    return label || host;
  }
  return `[${searchWord}: ${query}](${buildGiftSearchUrl(query)})`;
}

export type LinkGuardResult = { text: string; replaced: number; kept: number };

/** Replaces every non-evidenced link in `text`. Idempotent: guarded text passes through unchanged. */
export function guardAssistantLinks(text: string, policy: AssistantLinkPolicy): LinkGuardResult {
  if (!text || !/https?:\/\//i.test(text)) return { text, replaced: 0, kept: 0 };
  let out = "";
  let replaced = 0;
  let kept = 0;
  for (const token of tokenizeMessageLinks(text)) {
    if (token.type === "text") {
      out += token.text;
      continue;
    }
    if (isGiftSearchUrl(token.href)) {
      // A search link stays a search link, rebuilt so it can never carry a private name or extra parameters.
      const query = cleanQuery(policy.scrubQuery(new URL(token.href).searchParams.get("q") ?? ""));
      const canonical = query ? buildGiftSearchUrl(query) : null;
      if (canonical && token.raw === `[${searchWordFor(policy.locale)}: ${query}](${canonical})`) { kept += 1; out += token.raw; continue; }
      replaced += 1;
      out += canonical ? `[${searchWordFor(policy.locale)}: ${query}](${canonical})` : "";
      continue;
    }
    const origin = policy.originOf(token.href);
    if (origin) {
      kept += 1;
      out += origin === "user_provided" ? token.raw : withOriginNote(token, origin, policy.locale);
      continue;
    }
    replaced += 1;
    out += replacementFor(token, policy);
  }
  return { text: out, replaced, kept };
}

/** True when a text starting with "[" can no longer become part of a markdown link. */
function isFinishedBracket(fragment: string): boolean {
  const close = fragment.indexOf("]");
  const newline = fragment.indexOf("\n");
  if (newline >= 0 && (close < 0 || newline < close)) return true; // labels never span lines
  if (close < 0) return false; // label still open
  const after = fragment.slice(close + 1);
  if (!after) return false; // "(" may still follow
  if (after[0] !== "(") return true; // plain brackets, not a link
  const target = after.slice(1).replace(/^\s+/, "");
  // A ")" ends the target (or shows it is not a link); inner whitespace means it never was one.
  return target.includes(")") || /\s/.test(target);
}

/**
 * Index up to which `pending` can be guarded and emitted now. The tail after it
 * might still grow into a URL or a markdown link, so it is held back (bounded).
 */
export function safeLinkCut(pending: string, final: boolean): number {
  if (final) return pending.length;
  let cut = -1;
  for (let index = pending.length - 1; index >= 0; index -= 1) {
    if (/\s/.test(pending[index])) { cut = index + 1; break; }
  }
  if (cut < 0) cut = 0;
  // An unfinished "[label](url)" may contain spaces in its label: hold back from its "[".
  const lastOpen = cut > 0 ? pending.lastIndexOf("[", cut - 1) : -1;
  if (lastOpen >= 0 && !isFinishedBracket(pending.slice(lastOpen, cut)) && pending.length - lastOpen <= LINK_GUARD_MAX_HOLD) {
    cut = lastOpen;
  }
  // Never hold more than the bound: a pathological stream is guarded in pieces.
  if (pending.length - cut > LINK_GUARD_MAX_HOLD) cut = pending.length - LINK_GUARD_MAX_HOLD;
  return cut;
}

export type LinkGuardStream = {
  push(chunk: string): string;
  flush(): string;
  readonly replaced: number;
  readonly kept: number;
};

export function createLinkGuardStream(policy: AssistantLinkPolicy): LinkGuardStream {
  let pending = "";
  let replaced = 0;
  let kept = 0;
  const take = (final: boolean) => {
    const cut = safeLinkCut(pending, final);
    if (cut <= 0) return "";
    const ready = pending.slice(0, cut);
    pending = pending.slice(cut);
    const result = guardAssistantLinks(ready, policy);
    replaced += result.replaced;
    kept += result.kept;
    return result.text;
  };
  return {
    push(chunk) {
      pending += chunk;
      return take(false);
    },
    flush() {
      return take(true);
    },
    get replaced() { return replaced; },
    get kept() { return kept; },
  };
}
