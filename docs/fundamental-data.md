# Fundamental data and peer coverage

The website and Investment Helper MCP use Fundamental Score v1. A score requires five comparable issuers per metric, 75% weighted coverage of indicator families, and at least 50% coverage within each category. A company can have a useful set of annual financial figures without qualifying for a score.

## Public evidence

`data/issuer-evidence.json` is a bounded set of manually reviewed SEC filings. The filing index verifies the CIK and four-digit SEC SIC. The filing cover verifies the listing and, where supported, reports outstanding shares. The comparison records cite the filing that describes overlapping products. Each linked company has a separate issuer record. The scheduled job persists the evidence in D1 and refreshes the linked companies after holdings and watchlists. New candidates can be added without changing the model or the user's tracked stocks.

To update the evidence, verify the filing index, listing and share class, publication date, and any claimed comparability. Record the original reporting and review dates. A classification expires after 90 days without verification. Common-share counts are usable for up to 120 days as of the quote and require split coverage back to the share-count date. Review the catalog when a new filing or corporate action changes the evidence.

Only a validated quote for the same listing, currency, and share basis can be multiplied by reported outstanding shares. This estimates historical market capitalization at the quote observation. The calculation does not use annual weighted-average shares. An ADR and a multi-class issuer require separately validated evidence. P/S and FCF yield require a currency match to annual accounts. EV/EBITDA also requires debt, cash, preferred equity, minority interest and positive EBITDA.

## Refreshes and interpretation

The GitHub workflow imports batches of at most two tickers through its authenticated job routes. It uses the persistent cursor, ordinarily refreshes company accounts every seven days and classifications every 30 days, and honors provider backoff. If a deployment or tracked-list edit changes the revision, the runner discards the obsolete batch and obtains the current cursor. A failed refresh retains the original observations. Actual statement or quote dates, retrieval times, and the analysis snapshot time are separate. A 403 from SEC automated endpoints stops repeat requests to the affected runtime endpoint for a day. The scheduled runner stops automated submissions requests after the first 403 in that run.

The shared analysis includes included and excluded candidates, exclusion reasons, annual period, source, and available metric keys for each included company. A verified classification describes the issuer's industry. Documented overlap can be limited to a line of business, and a candidate without validated annual financials or a comparable period cannot supply benchmarks. Ratios are calculated using each issuer's compatible native inputs. Cross-currency valuation ratios stay unavailable until their inputs share a validated currency basis.

The private app stores a bounded, compressed copy of the validated public annual publication in D1. A cache-only screen can reuse it after a Worker restart without a provider request. If the publication has not been loaded yet, a direct stock analysis can refresh a preliminary screen result.

`data/annual-filing-evidence.json` records reviewed annual figures for Box and SAP and split-adjusted share evidence for ServiceNow. The app matches issuer identifier, fiscal end, filing date and currency before applying the figures. Newer fiscal periods take precedence. Review dates remain separate from report dates and follow the same freshness checks as other analysis inputs. Filing-backed values and any capital expenditure or share-basis adjustments carry source and date metadata.

The SAP ADR valuation uses the documented ratio of one ordinary share per receipt and a dated ECB reference rate, within three calendar days and no later than the quote. The app keeps the original USD quote for display and technical analysis. SAP's market capitalization remains unverified until there is a sufficiently recent, consistent count of ordinary shares excluding treasury stock. The verified price conversion supports P/E without assuming a share count.
