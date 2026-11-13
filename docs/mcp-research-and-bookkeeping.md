# MCP research and bookkeeping

All tools use the existing Sites owner identity and configured owner email. Website cookies cannot authorize MCP. No tool executes brokerage trades or bank transfers.

## Stage 1: get_stock_analysis

Input: `{ "ticker": "MSFT", "detail": "full" }`. Exact uppercase exchange-qualified ticker required. `detail` is `summary` or `full` (default). Full adds annual source facts and peer observation dates.

Output: `identification`, independent `fundamental`, `technical`, `dataConfidence`, `assessment`, `modelVersions`, `observation`, `latestSuccessfulUpdateAt`, and structured `errors`. Fundamental metrics retain formulas, units, sources and reporting periods. Ratios and growth use fractions (0.1 = 10%); scores are 0–100. Annual statements are not TTM. Unavailable scores are null and carry coverage/unsupported/staleness reasons.

The server calls the website's pure scoring functions, not a second model. Identical normalized history (last 400 bars), quote, financial snapshot, peers, FX, articles and analysis time produce identical scores. Browser-local saved-history deltas are not a rating input. MCP currently has no persistent news snapshot: no articles are assumed, and Data Confidence explicitly reports missing news. A browser with independently loaded articles can therefore show different evidence confidence. No missing observations are invented.

Queries reuse persistent market caches, request coalescing, provider pacing and annual-statement TTLs. One Worker additionally limits analysis to 20 requests/minute for the owner; this is not a globally durable quota. Source-specific limits still apply across isolates. Provider errors can leave partial analysis usable. No portfolio records are changed by research tools.

## Stage 2: screen_stocks

Example: `{ "universe":"tracked", "filters":{"min_technical":60,"max_pe":25,"min_roic":0.15,"min_data_confidence":60}, "sort":"technical", "direction":"desc", "batchSize":20, "limit":10 }`.

Universes: `portfolio`, `watchlists`, `tracked` (their union), `explicit` (requires 1–20 tickers), `cache` (existing D1 price histories). This is not global-market discovery. Screening never starts provider requests: scheduled coverage and get_stock_analysis populate shared caches. Public embedded financial snapshots can supplement cached histories. Cache discovery reads at most 500 ordered history/financial records.

Financial filters: min_fundamental, max_pe, max_ps, min_fcf_yield, min_roic, max_net_debt_ebitda, min_revenue_growth, min_eps_growth, min_operating_margin, max_ev_ebitda, max_share_dilution, min_current_ratio. Technical: min_technical, sma50/sma200 (`above`/`below`, completed close), min_rsi/max_rsi, min_momentum (1-month return), max_volatility (annualized), min_liquidity_usd (daily USD turnover). Data: min_data_confidence, min_financial_coverage (0–1), max_data_age_days (both successful price observation and financial retrieval), require_peers. Missing/invalid/stale financial inputs never pass financial numeric filters. Scores/RSI are 0–100; returns, yields, margins, dilution, volatility and coverage are fractions, not percentages.

Each call evaluates at most batchSize (1–20, default20) tickers at concurrency2. Results sort by ticker/name/fundamental/technical/confidence/pe, nulls last, ticker tie-break. Sorting is within the evaluated batch, explicitly not a global rank. `limit` bounds returned matches. Reuse all arguments and merge `pagination.next` (`offset`, `result_offset`) until null to retrieve every batch/match. Counts distinguish evaluated, matching, excludedMissing, excludedCriteria and notEvaluated in this response; counts are not cumulative. Cached observations can change between pages, so repeat a screening for a later snapshot rather than treating it as a historical backtest.

## Stage 3: watchlist management

`list_watchlists {}` (read-only alias preserving get_watchlists) returns `{id:"primary",name:"Watchlist",tickers:[...]}`, save time and revision. The existing storage model has exactly one personal cloud list; arbitrary, missing or ambiguous IDs are rejected. No new lists are created/replaced.

`add_watchlist_ticker` / `remove_watchlist_ticker` input: `{ "watchlist_id":"primary", "ticker":"TTWO", "idempotency_key":"watch-add-ttwo-001" }`. Symbols are trimmed/uppercased; exchange suffixes preserved. Additions require independently verified stock/ETF identity from the existing catalog/market provider. Unverifiable identity fails explicitly. Removals never require a provider lookup. There is still a 90-symbol limit.

Both prepare 15-minute review proposals using existing D1 operation/audit tables. **The user must open confirmationUrl, authenticate and explicitly confirm. Never approve for them.** There is no MCP approval argument or bulk/delete/replace-list operation. The existing get_cash_operation reads proposal status, exact changes and audit for watchlist operations too. Owner identity, CSRF, same-origin form POST, expiry and expected watchlist revision protect writes. Atomic compare-and-swap + receipt + audit prevent concurrent overwrite; audit failure rolls back the mutation. Portfolio/holdings/transactions are never touched.

Identical key+normalized inputs return the same proposal/receipt; reusing a key for another operation conflicts, even across cash tools. Already-present additions and absent removals are explicitly reviewed no-ops (`changed:false`, `changes:[]`); successful review records a new watchlist save revision/audit, without duplicating or removing unrelated symbols. A concurrent browser edit invalidates the old proposal and requires a new key and review.
