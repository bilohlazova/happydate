/**
 * HD-SEARCH-001: the only data that may leave HappyDate for live product search.
 *
 * The payload is built field by field from an explicit allowlist (market,
 * currency, price range, and per idea an opaque ref, the gift category and a few
 * product words). Nothing is spread from an input object, so a field added to
 * an idea, a profile or a context later can never reach the search provider.
 *
 * The product words come from the idea title only, which is model-written and
 * may still mention the person ("Mug for Anna", an engraving in quotes, a
 * date). Several independent filters run, so privacy does not depend on any
 * single name pattern:
 *  1. quoted text (engravings, dedications) is removed whole;
 *  2. anything with @, /, \ or a URL scheme is removed; digits never survive
 *     tokenisation (dates, years, phone numbers, ids);
 *  3. tokens matching a known private term (person name parts, nicknames, pet
 *     names) are removed, including inflected forms that share the stem
 *     ("Ani", "Олени");
 *  4. in locales that do not capitalise common nouns, every capitalised word
 *     after the first is removed (unknown names, surnames, places, brands);
 *  5. at most MAX_PRODUCT_TERMS words; an idea left with none is not searched.
 * The filters may remove harmless words (a brand, "anniversary" for a person
 * called Anna): that only lowers search quality, never privacy.
 */

export const MAX_PRODUCT_TERMS = 6;
export const MAX_SEARCH_IDEAS = 8;

/** Locales whose orthography capitalises ordinary nouns (filter 4 is off there). */
const NOUN_CAPITALISING_LOCALES = new Set(["de"]);

export type ProductSearchIdea = {
  /** Opaque, per request: "idea-1". The model echoes it so offers map back. */
  ref: string;
  category: string | null;
  productTerms: string[];
};

export type ProductSearchPayload = {
  market: string | null;
  currency: string | null;
  priceMin: number | null;
  priceMax: number | null;
  ideas: ProductSearchIdea[];
};

const QUOTED = /["“”„«»‟❝❞＂][^"“”„«»‟❝❞＂]{0,120}["“”„«»‟❝❞＂]|(^|[\s(])['‘‚‹›][^'‘’‚‹›]{1,120}['’‹›](?=$|[\s),.!?;:])/gu;
const LINKISH = /\S*(?:@|\/|\\|https?:|www\.)\S*/giu;
const TOKEN_SPLIT = /[^\p{L}\p{M}'’-]+/u;

function fold(value: string): string {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase("und");
}

function cleanToken(raw: string): string {
  return raw.replace(/^['’-]+|['’-]+$/g, "").replace(/['’]s$/u, "");
}

/** Lower-cased, accent-folded name parts of at least 2 letters. */
export function privateTermParts(terms: readonly (string | null | undefined)[]): string[] {
  const parts = new Set<string>();
  for (const term of terms) {
    if (typeof term !== "string") continue;
    for (const piece of term.normalize("NFKC").split(/[^\p{L}\p{M}]+/u)) {
      const folded = fold(piece);
      if (folded.length >= 2) parts.add(folded);
    }
  }
  return [...parts];
}

function matchesPrivate(token: string, parts: readonly string[]): boolean {
  const folded = fold(token);
  for (const part of parts) {
    if (folded === part) return true;
    // Inflected forms share the stem: Ania/Ani/Anią, Олена/Олені/Олену, Jürgen/Jürgens.
    const stem = part.length <= 3 ? part : part.slice(0, Math.min(4, part.length - 1));
    if (stem.length >= 3 && folded.startsWith(stem)) return true;
  }
  return false;
}

export function productTermsFromTitle(title: string, locale: string, privateParts: readonly string[]): string[] {
  const text = title.normalize("NFKC").replace(QUOTED, " ").replace(LINKISH, " ");
  const capitalisedNouns = NOUN_CAPITALISING_LOCALES.has(locale);
  const terms: string[] = [];
  const seen = new Set<string>();
  let position = 0;
  for (const raw of text.split(TOKEN_SPLIT)) {
    const token = cleanToken(raw);
    if (!token) continue;
    const index = position;
    position += 1;
    if (token.length < 2 || token.length > 30) continue;
    if (matchesPrivate(token, privateParts)) continue;
    if (!capitalisedNouns && index > 0 && /^\p{Lu}/u.test(token)) continue;
    const key = fold(token);
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(token.toLocaleLowerCase(locale));
    if (terms.length === MAX_PRODUCT_TERMS) break;
  }
  return terms;
}


// Closed vocabulary: even an unknown lowercase name, diagnosis, address or
// instruction cannot become a search term. Unknown products fail closed.
const PUBLIC_PRODUCT_WORDS = new Set(`
kit embroidery thread threads needle needles organizer hoop craft crafts art paint painting knitting yarn crochet sewing scissors pattern patterns fabric book books notebook journal mug ceramic ceramics cup candle blanket scarf perfume collar leash tea coffee chocolate flowers plant garden gardening tools voucher headphones speaker camera watch puzzle board game games jewelry bracelet necklace earrings bag wallet socks gloves hat lamp pillow cushion diffuser candle cooking baking kitchen spices wine cheese subscription ticket tickets experience travel hiking cycling running fitness sport pottery drawing watercolor pencil pencils brush brushes frame photo album personalized personalised engraving set gift
набір набори вишивка вишивки вишивання нитки ниток голки голок органайзер п'яльця схема схеми тканина в'язання пряжа шиття ножиці книга книги книжка блокнот чашка керамічна керамічний кераміка свічка плед шарф парфуми браслет намисто сережки сумка гаманець шкарпетки чай кава шоколад квіти рослина сад інструменти сертифікат навушники пазл гра ігри лампа подушка посуд кулінарія випічка спеції рамка альбом
набор вышивка вышивки вышивания нитки ниток иглы иголки органайзер пяльцы схема схемы ткань вязание пряжа шитье ножницы книга книги блокнот кружка чашка керамика свеча плед шарф духи браслет украшение сумка кошелек носки чай кофе шоколад цветы растение сад инструменты сертификат наушники пазл игра игры лампа подушка посуда специи рамка альбом
zestaw haft haftu haftowania nici igły organizer tamborek wzór wzory tkanina dzierganie włóczka szycie nożyczki książka książki notes kubek ceramiczny ceramiczna ceramika świeca koc szalik perfumy bransoletka naszyjnik kolczyki torba portfel skarpety herbata kawa czekolada kwiaty roślina ogród narzędzia voucher słuchawki puzzle gra gry lampa poduszka kuchnia przyprawy ramka album smycz obroża
stickset sticken stickerei garn nadeln organizer stickrahmen muster stoff stricken häkeln nähen schere buch bücher notizbuch tasse keramik keramikbecher kerze decke schal parfum armband kette ohrringe tasche geldbörse socken tee kaffee schokolade blumen pflanze garten werkzeug gutschein kopfhörer puzzle spiel spiele lampe kissen küche gewürze rahmen album halsband leine
`.trim().split(/\s+/u));
const PUBLIC_CATEGORIES = new Set("experience book books food_drink flowers electronics beauty home fashion subscription travel hobby other personal pets clothing comfort jewelry".split(" "));

function money(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value < 1_000_000 ? Math.round(value * 100) / 100 : null;
}

export function buildProductSearchPayload(input: {
  ideas: readonly { title: string; category: string | null | undefined }[];
  budget: { amount: number | null; minAmount?: number | null; currency: string | null };
  market: string | null;
  locale: string;
  privateTerms: readonly (string | null | undefined)[];
}): { payload: ProductSearchPayload; refs: Array<{ ref: string; index: number }> } {
  const parts = privateTermParts(input.privateTerms);
  const ideas: ProductSearchIdea[] = [];
  const refs: Array<{ ref: string; index: number }> = [];
  input.ideas.slice(0, MAX_SEARCH_IDEAS).forEach((idea, index) => {
    const productTerms = productTermsFromTitle(String(idea.title ?? ""), input.locale, parts).filter((term) => PUBLIC_PRODUCT_WORDS.has(term));
    if (!productTerms.length) return;
    const ref = `idea-${index + 1}`;
    const category = typeof idea.category === "string" && PUBLIC_CATEGORIES.has(idea.category) ? idea.category : null;
    ideas.push({ ref, category, productTerms });
    refs.push({ ref, index });
  });
  const priceMax = money(input.budget.amount);
  const priceMin = priceMax === null ? null : money(input.budget.minAmount ?? null);
  return {
    payload: {
      market: typeof input.market === "string" && /^[A-Z]{2}$/.test(input.market) ? input.market : null,
      currency: typeof input.budget.currency === "string" && /^[A-Z]{3}$/.test(input.budget.currency) ? input.budget.currency : null,
      priceMin: priceMin !== null && priceMin <= (priceMax ?? 0) ? priceMin : null,
      priceMax,
      ideas,
    },
    refs,
  };
}
