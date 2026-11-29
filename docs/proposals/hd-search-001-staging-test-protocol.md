# HD-SEARCH-001: future staging test of live product search (proposal)

Status: **not approved, not run.** Paid web search stays off (`GIFT_PRODUCT_SEARCH` unset) until the owner approves this protocol separately.

## Budget and limits
- Hard total for the whole run: **$0.25**. Stop as soon as measured spend plus the next call's worst case would exceed it.
- Worst case for one gift request with search is reserved up front by SEC-01:
  - search fees: 3 calls × ($0.01 + 8,000 search-content tokens);
  - plus the model's input and output (`PRODUCT_SEARCH_MAX_OUTPUT_TOKENS` = 1,500).
  - That is about $0.04–0.05 per request. **At most 5 requests.**
- `OPENAI_DAILY_BUDGET_USD` must be at least `0.1`; the code rejects lower values and AI then stays off. It is set to `0.25` on that Preview branch only, so the daily guard is the automatic ceiling.
- The SEC-01 hosted session (8 attempts, exact SHA, manual ACK per call) applies unchanged.

## Environment
- A Preview branch only, with staging Supabase, a staging OpenAI project (hard spend limit) and an isolated Upstash DB. No production credentials.
- `GIFT_PRODUCT_SEARCH=1` scoped to that branch for the run, removed right after.

## Synthetic data
- One test account and two synthetic people. Their names, nicknames and pets are deliberately present in idea titles so leaks would show.
- Locales en, pl and uk (three requests). de and ru only if budget remains.

## Checks per request
1. Outbound body captured in logs (counters plus field names only). Field set is exactly `market, currency, priceMin, priceMax, ideas[ref, category, productTerms]`.
2. No person or pet name, date, contact detail or internal id appears in the provider request (spot-checked against the synthetic profile).
3. Each returned offer has a source URL cited by the search tool and is within budget and currency. Otherwise it is rejected (counters).
4. Offers map back to the right idea by ref. The idea titles shown to the user are unchanged.
5. The OpenAI usage page and the SEC-01 ledger agree with the reserved and settled units. ACK only after that.

## Stop conditions
- Any leaked private term.
- A call outside the session or the budget.
- A billing figure that cannot be reconciled.
- Missing usage.
- In each case: stop, do not ACK, and report.
