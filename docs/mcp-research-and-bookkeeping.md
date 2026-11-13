# MCP research and bookkeeping

All tools use the existing Sites owner identity and configured owner email. Website cookies cannot authorize MCP. No tool executes brokerage trades or bank transfers.

## Stage 1: get_stock_analysis

Input: `{ "ticker": "MSFT", "detail": "full" }`. Exact uppercase exchange-qualified ticker required. `detail` is `summary` or `full` (default). Full adds annual source facts and peer observation dates.

Output: `identification`, independent `fundamental`, `technical`, `dataConfidence`, `assessment`, `modelVersions`, `observation`, `latestSuccessfulUpdateAt`, and structured `errors`. Fundamental metrics retain formulas, units, sources and reporting periods. Ratios and growth use fractions (0.1 = 10%); scores are 0–100. Annual statements are not TTM. Unavailable scores are null and carry coverage/unsupported/staleness reasons.

The server calls the website's pure scoring functions, not a second model. Identical normalized history (last 400 bars), quote, financial snapshot, peers, FX, articles and analysis time produce identical scores. Browser-local saved-history deltas are not a rating input. MCP currently has no persistent news snapshot: no articles are assumed, and Data Confidence explicitly reports missing news. A browser with independently loaded articles can therefore show different evidence confidence. No missing observations are invented.

Queries reuse persistent market caches, request coalescing, provider pacing and annual-statement TTLs. One Worker additionally limits analysis to 20 requests/minute for the owner; this is not a globally durable quota. Source-specific limits still apply across isolates. Provider errors can leave partial analysis usable. No portfolio records are changed by research tools.
