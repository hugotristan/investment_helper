import { projectPortfolioBook } from "../js/analysis/portfolio-ledger.js";
import { FUNDAMENTAL_METRICS } from "../js/analysis/fundamentals.js";
import { broadFunds } from "../js/config/settings.js";
import { VWCE_TICKERS } from "../js/data/vanguard-holdings.js";
import { normalizeStockHistory } from "../js/data/stock-history.js";
import { readCloudRecord } from "./cloud-store.mjs";
import { createMarketAssetReader } from "./market-data.mjs";
import { ApiError, readBoundedText } from "./request-body.mjs";
import { mapBatch, retryTransient } from "../js/shared/batch.js";
import { dataError } from "./data-errors.mjs";
import {stockAnalysis,analysisOptions} from './stock-analysis.mjs';
import {screenBatch,validateScreen} from './stock-screening.mjs';
import {peerSelection} from '../js/analysis/stock-analysis.js';
import {normalizeExchangeRate} from '../js/data/exchange-rate.js';
import {selectFinancialRecord} from '../js/analysis/financial-records.js';
import {verifiedClassification} from '../js/analysis/issuer-classification.js';
import {createPersistentMarketCache} from './market-coverage.mjs';
import {FUNDAMENTAL_MODEL} from '../js/analysis/fundamental-rating.js';
import {TECHNICAL_SCORE_VERSION} from '../js/analysis/technical-policy.js';
import {readIssuerEvidence,quoteWithMarketCap,valuationQuote} from './issuer-evidence.mjs';
import {withAnnualFilingEvidence} from './annual-filing-evidence.mjs';

const DAY = 86400000;
const FUNDAMENTALS_URL = "https://hugotristan.github.io/investment_helper/data/fundamentals.json";
const PUBLISHED_FUNDAMENTALS_KEY = "published:annual-fundamentals";
const ANALYSIS_FX_KEY = 'fx:usd-eur-reference';
const failed = dataError;
const date = (value, now) => (typeof value === "string" || value instanceof Date) && Number.isFinite(new Date(value).getTime()) && new Date(value).getTime() <= now
  ? new Date(value).toISOString() : null;
const latest = (values) => values.filter(Boolean).sort().at(-1) ?? null;
const oldest = (values) => values.filter(Boolean).sort()[0] ?? null;
async function digestText(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
}

// Research may populate public market/analysis caches, never financial records.
// Portfolio quantities, notes and balances never leave the Worker for providers.
export function createMcpData({ market, assets, now = Date.now, fetchImpl = (url, init) => globalThis.fetch(url, init), companyProvider }) {
  const clock = () => typeof now === "function" ? now() : now;
  const readAsset = createMarketAssetReader(assets);
  let fundamentalsRequest, fundamentalsUntil = 0;
  let lastFundamentals = null;
  let lastAnalysisFx=null;

  async function analysisExchangeRate(env,{refresh=false}={}) {
    try {
      if(refresh&&market.loadExchangeRate){
        const cache=createPersistentMarketCache(env?.DB,{now:clock});
        const result=await cache.get(ANALYSIS_FX_KEY,()=>market.loadExchangeRate(),
          {ttl:60*60000,validate:value=>!!normalizeExchangeRate(value,{now:clock()})});
        lastAnalysisFx=normalizeExchangeRate(result.value,{now:clock()})||lastAnalysisFx;
      }
    }catch{ /* Try the most recent validated D1 reference after a failed refresh. */ }
    const current=normalizeExchangeRate(lastAnalysisFx,{now:clock()});
    if(current)return current;
    if(env?.DB)try{
        const row=await env.DB.prepare('SELECT payload FROM market_cache WHERE key = ?').bind(ANALYSIS_FX_KEY).first();
        const stored=row?.payload&&normalizeExchangeRate(JSON.parse(row.payload),{now:clock()});
        if(stored)return stored;
    }catch{ /* Try the bundled reference after an unavailable or malformed cache row. */ }
    return normalizeExchangeRate(await readAsset('data/exchange-rate.json').catch(()=>null),{now:clock()});
  }

  async function publishedFundamentals(env) {
    if(!env?.DB)return null;
    try {
      const row=await env.DB.prepare('SELECT payload FROM market_cache WHERE key = ?').bind(PUBLISHED_FUNDAMENTALS_KEY).first();
      if(!row?.payload)return null;
      const bytes=Uint8Array.from(atob(row.payload),c=>c.charCodeAt(0));
      const stream=new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
      const value=JSON.parse(await readBoundedText(new Response(stream),4*1024*1024));
      return validSnapshot(value)?value:null;
    }catch{return null;}
  }
  async function persistPublishedFundamentals(env,snapshot) {
    if(!env?.DB)return;
    try {
      const stream=new Blob([JSON.stringify(snapshot)]).stream().pipeThrough(new CompressionStream('gzip'));
      const bytes=new Uint8Array(await new Response(stream).arrayBuffer());
      if(bytes.length>1300000)return;
      const chunks=[];
      for(let offset=0;offset<bytes.length;offset+=8192)chunks.push(String.fromCharCode(...bytes.subarray(offset,offset+8192)));
      const time=Date.parse(snapshot.generatedAt);
      await env.DB.prepare(`INSERT INTO market_cache(key,payload,succeeded_at,expires_at,retry_at,lease_until) VALUES(?,?,?,?,0,0)
        ON CONFLICT(key) DO UPDATE SET payload=excluded.payload,succeeded_at=excluded.succeeded_at,expires_at=excluded.expires_at
        WHERE market_cache.succeeded_at < excluded.succeeded_at`).bind(PUBLISHED_FUNDAMENTALS_KEY,btoa(chunks.join('')),time,time+7*DAY).run();
    }catch{ /* The current isolate can still use successfully retrieved data. */ }
  }
  async function loadFundamentals(env,{cacheOnly=false}={}) {
    if(cacheOnly){
      const [embedded,stored]=await Promise.all([readAsset("data/fundamentals.json").catch(()=>null),publishedFundamentals(env)]);
      const published=stored||lastFundamentals;
      return {snapshots:[embedded,published].filter(validSnapshot),hasPublished:!!published};
    }
    if (fundamentalsRequest && clock() < fundamentalsUntil) return fundamentalsRequest;
    fundamentalsUntil = clock() + 5 * 60000;
    fundamentalsRequest = (async () => {
      const embedded = await readAsset("data/fundamentals.json").catch(() => null);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      let failureCooldown = 30000;
      let published = null, refreshError = null;
      try {
        const response = await retryTransient(async () => {
          const response = await fetchImpl(FUNDAMENTALS_URL, { headers: { Accept: "application/json" }, redirect: "manual", signal: controller.signal });
          if (!response.ok) {
            const error = new Error("Unavailable");
            error.transient = response.status >= 500;
            if (response.status === 429) {
              const seconds = Number(response.headers.get("retry-after"));
              failureCooldown = Math.min(30 * 60000, Math.max(30000, Number.isFinite(seconds) ? seconds * 1000 : 60000));
            }
            throw error;
          }
          return response;
        }, { retryable: error => error.transient === true || error instanceof TypeError });
        published = JSON.parse(await readBoundedText(response, 4 * 1024 * 1024));
        if (!validSnapshot(published)) throw new Error("Invalid snapshot");
      } catch {
        published = null;
        refreshError = failed("FUNDAMENTALS_REFRESH_FAILED", "The published financial snapshot could not be loaded. Any retained figures keep their original successful retrieval time.");
        fundamentalsUntil = clock() + failureCooldown;
      } finally { clearTimeout(timer); }
      const previous=await publishedFundamentals(env);
      if(previous&&(!published||Date.parse(previous.generatedAt)>Date.parse(published.generatedAt)))published=previous;
      if (published) {
        lastFundamentals = published;
        if(!previous||Date.parse(previous.generatedAt)<Date.parse(published.generatedAt))await persistPublishedFundamentals(env,published);
      }
      const snapshots = [embedded, lastFundamentals].filter(validSnapshot);
      return { snapshots, refreshError, hasPublished:!!lastFundamentals };
    })();
    return fundamentalsRequest;
  }
  function validSnapshot(snapshot) {
    return snapshot?.schemaVersion === 1 && date(snapshot.generatedAt, clock()) && snapshot.byTicker
      && typeof snapshot.byTicker === "object" && !Array.isArray(snapshot.byTicker);
  }

  async function portfolio(env, userId) {
    const record = await readCloudRecord(env, userId, "portfolio", clock());
    if (!record.book) return { status: "unavailable", latestSuccessfulUpdateAt: null, holdings: [], errors: [failed("NO_PORTFOLIO", "No saved portfolio is available.")] };
    const projection = projectPortfolioBook(record.book);
    const holdings = projection.holdings.map(holding => {
      const basis = projection.eurCostBases.find(entry => entry.id === holding.id && entry.ticker === holding.ticker && entry.currency === holding.currency);
      return holding.kind === "manual"
        ? { kind: "manual", label: holding.label, currency: holding.currency, recordedAmount: holding.amount,
          errors: [failed("MANUAL_HOLDING", "This amount-only position has no share quantity or market valuation.")] }
        : { kind: "position", ticker: holding.ticker, name: holding.label, currency: holding.currency, shares: holding.shares,
          averagePurchasePrice: holding.averageCost, nativeCostBasis: holding.shares * holding.averageCost,
          eurCostBasis: basis ? basis.costBasis : holding.currency === "EUR" ? holding.shares * holding.averageCost : null };
    });
    return { status: "available", revision: record.revision, latestSuccessfulUpdateAt: record.updatedAt,
      timestampMeaning: "Time the portfolio was successfully saved; holdings are recorded positions, not current market valuations.",
      holdings, recordedCash: { currency: projection.reportingCash.currency, amount: projection.reportingCash.amount,
        complete: projection.reportingCash.complete }, warnings: projection.warnings, errors: [] };
  }

  async function watchlists(env, userId) {
    const record = await readCloudRecord(env, userId, "watchlist", clock());
    return { status: record.tickers === null ? "unavailable" : "available", revision: record.revision,
      latestSuccessfulUpdateAt: record.updatedAt, timestampMeaning: "Time the watchlist was successfully saved.",
      watchlists: record.tickers === null ? [] : [{ id:'primary',name: "Watchlist", tickers: record.tickers }],
      errors: record.tickers === null ? [failed("NO_WATCHLIST", "No cloud watchlist has been saved. Browser-local defaults are not a saved watchlist.")] : [] };
  }

  async function prices(tickers, { concurrency = 2 } = {}) {
    const settled = await mapBatch(tickers, async ticker => {
      try {
        const loaded = await market.loadHistory(ticker);
        const history = normalizeStockHistory(loaded, ticker, { now: clock() });
        if (!history) throw new ApiError(503, "PRICES_UNAVAILABLE", "No recent validated daily history is available for this ticker.");
        const observationStale = clock() - Date.parse(history.historyAsOf) > 7*DAY;
        const stalePrice = loaded.stale || observationStale;
        const quote = history.quote && Date.parse(history.quote.quoteTime) >= Date.parse(history.historyAsOf) ? history.quote : null;
        const observed = quote ? date(quote.quoteTime, clock()) : history.historyAsOf;
        const identity = await companyProvider?.identity(ticker);
        return { ticker, companyName:identity?.companyName || ticker, instrumentType:history.instrumentType, status: stalePrice ? "stale" : "available", stale: !!stalePrice, quoteTimestamp: observed, price: quote?.price ?? history.prices.at(-1).close, currency: history.currency,
          priceType: quote ? "dated_quote" : "completed_daily_close", source: quote?.source ?? history.source,
          latestSuccessfulUpdateAt: date(loaded.lastSuccessfulFetchAt,clock()) || observed, dataAsOf: observed, historyAsOf: history.historyAsOf,
          delayMinutes: quote?.delayMinutes ?? null, realtime: false, observationStale, refreshFailed:loaded.stale===true, errors: stalePrice ? [failed("STALE_PRICE", observationStale ? "The last validated daily observation is more than seven days old." : "Returning the dated observation after a provider refresh failed.",
            { ticker, provider: quote?.source ?? history.source, retryable: true, lastSuccessfulQuoteAt: observed })] : [] };
      } catch (error) {
        return { ticker, status: "unavailable", price: null, currency: null, latestSuccessfulUpdateAt: null, dataAsOf: null,
          stale: false, quoteTimestamp: null,
          errors: [error instanceof ApiError ? failed(error.code, error.message, { ticker, retryable: error.status >= 500 || error.status === 429 }) : failed("PRICES_UNAVAILABLE", "A validated price is unavailable for this ticker.", { ticker, retryable: true })] };
      }
    }, { concurrency });
    const rows = settled.map((result, index) => result.status === "fulfilled" ? result.value : ({ ticker: tickers[index], status: "unavailable", price: null, latestSuccessfulUpdateAt: null,
      errors: [failed("PRICES_UNAVAILABLE", "The ticker check failed independently of the remaining batch.", { ticker: tickers[index], retryable: true })] }));
    return aggregate(rows, "prices", "Successful price observation time, not the time of a fetch attempt. Quotes may be delayed; daily closes are labelled separately.");
  }

  async function metrics(tickers,env) {
    const { snapshots:publishedSnapshots, refreshError } = await loadFundamentals(env);
    const snapshots = [...publishedSnapshots];
    const dynamic = { schemaVersion:1, generatedAt:new Date(clock()).toISOString(), byTicker:{} };
    const identities = new Map(), failures = new Map();
    const universe = await publicUniverse(env,{publishedSnapshots});
    if (companyProvider) await mapBatch([...new Set(tickers)], async ticker => {
      const info = await companyProvider.identity(ticker); identities.set(ticker, info);
      if (info.type === "ETF") return;
    }, {concurrency:2});
    await mapBatch(tickers,async ticker=>{try{const snapshot=await financialSnapshot(ticker,env,{universe,includePeers:false});if(snapshot.byTicker[ticker])dynamic.byTicker[ticker]=snapshot.byTicker[ticker];if(snapshot.providerErrors?.length)failures.set(ticker,snapshot.providerErrors[0]);}catch(error){failures.set(ticker,failed('METRICS_UNAVAILABLE','Company financial retrieval failed.',{ticker,retryable:true}));}},{concurrency:2});
    if (Object.keys(dynamic.byTicker).length) snapshots.push(dynamic);
    const rows = tickers.map(ticker => {
      const candidates = snapshots.flatMap(snapshot => {
        const record = Object.hasOwn(snapshot.byTicker, ticker) ? snapshot.byTicker[ticker] : null;
        const retrieved = date(record?.retrievedAt, clock());
        return record?.ticker === ticker && record.available === true && retrieved && /^[A-Z]{3}$/.test(record.currency || "")
          ? [{ snapshot, record, retrieved }] : [];
      });
      const record = dynamic.byTicker[ticker]?.filingEvidenceAt ? dynamic.byTicker[ticker] :
        selectFinancialRecord(ticker,candidates.map(candidate=>candidate.record),{now:clock()});
      if (identities.get(ticker)?.type === "ETF") return {ticker, assetType:"ETF", status:"unavailable", metrics:null, latestSuccessfulUpdateAt:null, errors:[failed("ETF_METRICS_UNSUPPORTED", "Annual company accounts do not apply to this ETF.", {ticker})]};
      if (!record) return { ticker, status: "unavailable", metrics: null, latestSuccessfulUpdateAt: null,
        errors: [failures.get(ticker) || (broadFunds.has(ticker) || VWCE_TICKERS.includes(ticker) ? failed("ETF_METRICS_UNSUPPORTED", "Company financial metrics do not apply to this known fund.")
          : failed("METRICS_UNAVAILABLE", "Company financial data has not been successfully published for this ticker. This is a coverage or provider failure, not an ETF classification.", { ticker, retryable: true }))], ...(refreshError ? { warnings: [refreshError] } : {}) };
      const retrieved = date(record.retrievedAt, clock());
      const stale = record.stale === true || clock() - Date.parse(retrieved) >= 10 * DAY;
      const values = Object.fromEntries(FUNDAMENTAL_METRICS.map(key => [key, Number.isFinite(record.metrics?.[key]) ? record.metrics[key] : null]));
      const missingMetrics = FUNDAMENTAL_METRICS.filter(key => values[key] === null);
      if (missingMetrics.length === FUNDAMENTAL_METRICS.length) return { ticker, status: "unavailable", metrics: null,
        latestSuccessfulUpdateAt: null, errors: [failed("METRICS_UNAVAILABLE", "The record contains no usable financial metrics.")] };
      const latestSnapshot = [...publishedSnapshots].sort((a, b) => b.generatedAt.localeCompare(a.generatedAt))[0];
      const retained = !!refreshError || latestSnapshot?.providerStatus === "unavailable"
        || Array.isArray(latestSnapshot?.failures) && latestSnapshot.failures.some(failure => failure.ticker === ticker);
      return { ticker, status: stale ? "stale" : missingMetrics.length ? "partial" : "available", companyName: String(record.companyName || ticker).slice(0, 200),
        currency: record.currency, periodEnd: record.periodEnd ?? null, source: record.provider || "Company financial snapshot",
        latestSuccessfulUpdateAt: retrieved, lastUpdateAttemptAt: latest([...publishedSnapshots.map(snapshot => date(snapshot.generatedAt, clock())),...Object.values(dynamic.byTicker).map(row=>date(row.retrievedAt,clock()))]), retained: !!retained,
        metrics: values, missingMetrics, sourceSnapshots:record.sourceSnapshots||[],metricSources: Object.fromEntries(FUNDAMENTAL_METRICS.map(key => [key,
          (Array.isArray(record.metricSources?.[key]) ? record.metricSources[key] : []).slice(0, 4).map(source => ({
            provider: source.provider ?? null, unit: source.unit ?? null, end: source.end ?? null, filed: source.filed ?? null,
            url: safeSourceUrl(source.url),
          }))])),
        errors: [...(stale ? [failed("METRICS_STALE", "These retained financial figures were retrieved ten or more days ago; they have not been refreshed by this request.")] : []),
          ...(missingMetrics.length ? [failed("METRICS_INCOMPLETE", "Some financial metrics are unavailable; missing values are null, not zero.")] : [])],
        warnings: [...(failures.has(ticker) ? [failures.get(ticker)] : []), ...(record.refreshError ? [failed("FINANCIAL_REFRESH_FAILED", record.refreshError, {ticker,retryable:true})] : []), ...(refreshError ? [refreshError] : []), ...(retained ? [failed("RETAINED_METRICS", "The latest refresh was unavailable or incomplete. Displayed figures retain the successful retrieval timestamp.")] : [])] };
    });
    return aggregate(rows, "companies", "Time each company's financial data was successfully retrieved. Reporting period dates and later update attempts are separate.");
  }

  async function status(env, userId, requestedTickers, { offset = 0, batchSize = 20, concurrency = 2, component = "all" } = {}) {
    const [portfolioResult, watchlistResult] = await Promise.allSettled([portfolio(env, userId), watchlists(env, userId)]);
    const recordStatus = result => result.status === "fulfilled" ? result.value
      : { status: "unavailable", latestSuccessfulUpdateAt: null, errors: [failed("STORAGE_UNAVAILABLE", "The saved record could not be loaded.")] };
    const p = recordStatus(portfolioResult), w = recordStatus(watchlistResult);
    const known = [...new Set([...(p.holdings || []).map(h => h.ticker).filter(Boolean), ...(w.watchlists?.[0]?.tickers || [])])];
    const universe = requestedTickers ?? known;
    const tickers = universe.slice(offset, offset + batchSize);
    const checkPrices = component === "all" || component === "prices";
    const checkMetrics = component === "all" || component === "financialMetrics";
    const settled = await Promise.allSettled([checkPrices && tickers.length ? prices(tickers, { concurrency }) : null,
      checkMetrics && tickers.length ? metrics(tickers,env) : null]);
    const componentResult = result => result.status === "fulfilled" ? result.value : ({ status: "unavailable", latestSuccessfulUpdateAt: null,
      errors: [failed("DATA_UNAVAILABLE", "This data source could not be checked. Other sources were checked independently.", { retryable: true })] });
    const [priceData, financialData] = settled.map(componentResult);
    const components = [p, w, priceData, financialData].filter(Boolean);
    return { status: components.every(value => value.status === "available") ? "available"
      : components.every(value => value.status === "unavailable") ? "unavailable" : "partial",
      latestSuccessfulUpdateAt: latest([priceData?.latestSuccessfulUpdateAt, financialData?.latestSuccessfulUpdateAt]),
      timestampMeaning: "Market-data timestamps only. Record save times are separate savedAt fields; inspect each ticker for its actual quote freshness.",
      scope: "Server data checks completed for this response. Browser scan progress is not available through MCP.",
      portfolio: { status: p.status, revision: p.revision ?? null, savedAt: p.latestSuccessfulUpdateAt, latestSuccessfulUpdateAt: p.latestSuccessfulUpdateAt, errors: p.errors },
      watchlist: { status: w.status, revision: w.revision ?? null, savedAt: w.latestSuccessfulUpdateAt, latestSuccessfulUpdateAt: w.latestSuccessfulUpdateAt, errors: w.errors },
      pagination: { offset, batchSize, totalTickers: universe.length, nextOffset: offset + tickers.length < universe.length ? offset + tickers.length : null,
        listRevision: `${p.revision ?? "unavailable"}:${w.revision ?? "unavailable"}`,
        remainingTickerCount: Math.max(0, universe.length - offset - tickers.length) },
      inspectedTickers: tickers, uninspectedTickerCount: requestedTickers ? null : Math.max(0, known.length - tickers.length),
      checkedComponents: ["portfolio", "watchlist", ...(checkPrices ? ["prices"] : []), ...(checkMetrics ? ["financialMetrics"] : [])],
      coverage: tickers.map(ticker => {
        const price = priceData?.prices?.find(row => row.ticker === ticker), financial = financialData?.companies?.find(row => row.ticker === ticker);
        const holding = p.holdings?.find(row => row.ticker === ticker);
        const unsupported = financial?.errors?.some(error => error.code === "ETF_METRICS_UNSUPPORTED");
        return {ticker, companyName:financial?.companyName || (price?.companyName !== ticker ? price?.companyName : null) || holding?.name || ticker,
          trackedBy:[...(holding ? ["portfolio"] : []), ...(w.watchlists?.some(list => list.tickers.includes(ticker)) ? ["watchlist"] : [])],
          assetType:unsupported ? "ETF" : price?.instrumentType || "company_or_unknown", price:price?.price ?? null, currency:price?.currency ?? null,
          priceObservationAt:price?.quoteTimestamp ?? price?.dataAsOf ?? null, priceType:price?.priceType ?? null,
          financialMetricsStatus:unsupported ? "unsupported" : financial?.status ?? "not_checked",
          lastSuccessfulDataUpdate:latest([price?.latestSuccessfulUpdateAt, financial?.latestSuccessfulUpdateAt]),
          source:{price:price?.source ?? null, financialMetrics:financial?.source ?? null},
          status:price?.status === "unavailable" ? "unavailable" : price?.status === "stale" || financial?.status === "stale" ? "stale" : price?.status === "available" && (unsupported || ["available","partial"].includes(financial?.status)) ? "available" : "unavailable",
          errors:[...(price?.errors || []), ...(financial?.errors || []), ...(financial?.warnings || [])]};
      }),
      prices: priceData, financialMetrics: financialData, errors: [...p.errors, ...w.errors, ...(priceData?.errors || []), ...(financialData?.errors || [])] };
  }
  async function publicUniverse(env,{publishedSnapshots,cacheOnly=false}={}) {
    const {snapshots,hasPublished}=publishedSnapshots?{snapshots:publishedSnapshots}:await loadFundamentals(env,{cacheOnly});
    const cache=new Map(),records=snapshots.flatMap(snapshot=>Object.values(snapshot.byTicker||{}));
    if(env?.DB){const rows=await env.DB.prepare(`SELECT key,payload FROM market_cache WHERE payload IS NOT NULL
      AND (key LIKE 'financial:%' OR key LIKE 'issuer:%') ORDER BY key LIMIT 1500`).all();
      for(const row of rows.results)try{const value=JSON.parse(row.payload);cache.set(row.key,value);if(row.key.startsWith('financial:'))records.push(value);}catch{}}
    const [issuerCatalog,annualEvidence]=await Promise.all([
      readAsset('data/issuer-evidence.json').catch(()=>null),readAsset('data/annual-filing-evidence.json').catch(()=>null)]);
    const evidence = readIssuerEvidence(issuerCatalog,clock());
    const grouped = new Map();
    for (const record of records) {
      if (!record?.ticker) continue;
      if (!grouped.has(record.ticker)) grouped.set(record.ticker, []);
      grouped.get(record.ticker).push(record);
    }
    const byTicker=new Map();
    for(const ticker of new Set([...grouped.keys(),...evidence.keys()])) {
      let record=selectFinancialRecord(ticker,grouped.get(ticker)||[],{now:clock()});
      const metadata=evidence.get(ticker)||verifiedClassification(cache.get('issuer:'+ticker)||record?.issuerMetadata,{now:clock()});
      record=withAnnualFilingEvidence(record,metadata,annualEvidence,clock());
      if(record||metadata)byTicker.set(ticker,{...(record||{ticker,available:false}),issuerMetadata:metadata||undefined});
    }
    return {byTicker,histories:new Map(),hasPublished,annualEvidence};
  }
  async function cachedAnalysisHistory(ticker,env,universe) {
    if (!env?.DB) return null;
    if (!universe.histories.has(ticker)) universe.histories.set(ticker,(async()=>{
      const row=await env.DB.prepare('SELECT payload,succeeded_at,error FROM market_cache WHERE key = ?').bind('history:'+ticker).first();
      if(!row?.payload)return null;
      try {
        const history=JSON.parse(row.payload);
        const valid=normalizeStockHistory(history,ticker,{now:clock()});
        if(!valid)return null;
        return {...valid,lastSuccessfulFetchAt:row.succeeded_at?new Date(row.succeeded_at).toISOString():null,
          stale:!!row.error||valid.stale===true,refreshError:row.error||valid.refreshError};
      }catch{return null;}
    })());
    return universe.histories.get(ticker);
  }
  async function financialSnapshot(ticker,env,{refresh=true,universe,includePeers=true}={}) {
    universe ||= await publicUniverse(env);
    let record=universe.byTicker.get(ticker);
    const original=record,providerErrors=[];
    if(refresh&&companyProvider&&(!record?.available||record.historyOrigin==='legacy_source_reconstruction'||!record.annualHistory?.length||clock()-Date.parse(record.retrievedAt)>=7*DAY))try{const current=await companyProvider.company(ticker);record=selectFinancialRecord(ticker,[record,current].filter(Boolean),{now:clock()})||record;}catch(error){providerErrors.push(failed('METRICS_UNAVAILABLE',error instanceof ApiError?error.message:'Company financial refresh failed; validated prior observations are retained.',{ticker,retryable:true}));}
    if(refresh&&companyProvider?.classification){const result=await companyProvider.classification(ticker,{hint:record});if(record||result.metadata)record={...(record||{ticker,cik:result.metadata.cik,companyName:result.metadata.companyName,available:false,metrics:{},annualHistory:[]}),...(result.metadata?{issuerMetadata:result.metadata}:{}),classificationStatus:result};}
    if(record?.available&&!record.filingEvidenceAt)record=withAnnualFilingEvidence(record,record.issuerMetadata,universe.annualEvidence,clock());
    if(record)universe.byTicker.set(ticker,record);
    const selection=includePeers?peerSelection(record,[...universe.byTicker.values()],{now:clock()}):{peers:[],excluded:[]};
    const peers=[];
    for(let offset=0;offset<selection.peers.length;offset+=4)peers.push(...await Promise.all(selection.peers.slice(offset,offset+4).map(async row=>{
      const prices=await cachedAnalysisHistory(row.ticker,env,universe);
      return {...row,analysisQuote:quoteWithMarketCap(prices,row.issuerMetadata,clock())||null,
        analysisMarket:{splitsComplete:prices?.splitsComplete===true,splits:prices?.splits||[],splitHistoryFrom:prices?.prices?.[0]?.date}};
    })));
    return {schemaVersion:1,generatedAt:new Date(clock()).toISOString(),peers,peerExclusions:selection.excluded,byTicker:record?{[ticker]:record}:{},providerErrors,providerStatus:record?.available?'available':'unavailable',retained:!!original&&record===original};
  }
  async function analysisBundle(env,ticker,{cacheOnly=false,universe}={}) {
    const documented=(readIssuerEvidence(await readAsset('data/issuer-evidence.json').catch(()=>null),clock())).get(ticker);
    const dependencies=[ticker,...(documented?.comparableActivities||[]).map(peer=>peer.ticker)];
    const ownKeys=['history:'+ticker,'financial:'+ticker];
    const revisions = async () => {
      if (!env?.DB) return null;
      const peerKeys=dependencies.flatMap(symbol=>['history:'+symbol,'financial:'+symbol,'issuer:'+symbol]);
      const keys=[PUBLISHED_FUNDAMENTALS_KEY,ANALYSIS_FX_KEY,...peerKeys];
      // The claimed lease and retry timestamp change without a new observation.
      // Only a change to the subject or a potential peer invalidates its cohort.
      const scope=documented?`key IN (${keys.map(()=>'?').join(',')})`:
        "(key LIKE 'history:%' OR key LIKE 'financial:%' OR key LIKE 'issuer:%' OR key IN (?,?))";
      const {results}=await env.DB.prepare(`SELECT key,succeeded_at,CASE WHEN key IN (?,?) THEN error ELSE NULL END AS error
        FROM market_cache WHERE payload IS NOT NULL AND ${scope} ORDER BY key`).bind(...ownKeys,...(documented?keys:[PUBLISHED_FUNDAMENTALS_KEY,ANALYSIS_FX_KEY])).all();
      return digestText(JSON.stringify(results));
    };
    const inputRevision = await revisions();
    const versions = [FUNDAMENTAL_MODEL.version, TECHNICAL_SCORE_VERSION, 'data-confidence-v1'].join(':');
    const persistent=createPersistentMarketCache(env?.DB,{now:clock});
    const result=await persistent.get('analysis:v11:'+ticker,async()=>{
      universe ||= await publicUniverse(env,{cacheOnly});
      const embedded=cacheOnly?await readAsset('data/prices.json').catch(()=>null):null;
      const [price,financial,fx]=await Promise.allSettled([
        cacheOnly?cachedAnalysisHistory(ticker,env,universe).then(row=>row||embedded?.byTicker?.[ticker]):market.loadHistory(ticker),
        financialSnapshot(ticker,env,{refresh:!cacheOnly,universe}),
        analysisExchangeRate(env,{refresh:!cacheOnly})
      ]);
      const errors=[['prices',price],['financialMetrics',financial]].filter(([,r])=>r.status==='rejected').map(([component,r])=>failed(r.reason instanceof ApiError?r.reason.code:'PROVIDER_UNAVAILABLE',r.reason instanceof ApiError?r.reason.message:'The '+component+' request failed; usable components are retained.',{ticker,retryable:true}));
      if(fx.status==='fulfilled')lastAnalysisFx=normalizeExchangeRate(fx.value,{now:clock()})||lastAnalysisFx;
      const snapshot=financial.status==='fulfilled'?financial.value:null;
      const fxReference=normalizeExchangeRate(lastAnalysisFx,{now:clock()});
      for (const peer of snapshot?.peers||[]) {
        peer.analysisMarket.valuationQuote=valuationQuote(peer.analysisQuote,peer,fxReference,clock());
      }
      errors.push(...(snapshot?.providerErrors||[]));
      const bundle=stockAnalysis(ticker,price.status==='fulfilled'?price.value:null,snapshot,{now:clock(),fxReference,errors,includeView:true});
      bundle.analysis.snapshotId=await digestText(JSON.stringify(bundle));
      bundle.schemaVersion=11;bundle.ticker=ticker;bundle.versions=versions;bundle.inputRevision=await revisions();
      bundle.awaitingPublication=cacheOnly&&!universe.hasPublished;
      bundle.analysis.snapshotCreatedAt=new Date(clock()).toISOString();bundle.analysis.snapshotPolicy='One public analysis snapshot shared across MCP and website for five minutes; compare snapshotId before comparing results.';
      bundle.financialSnapshot={...bundle.financialSnapshot,peers:[],peerMetadata:bundle.analysis.peerObservations};
      // Persist JSON types, never raw Date objects or isolate-specific wrappers.
      return JSON.parse(JSON.stringify(bundle));
    },{ttl:5*60000,validate:b=>b?.schemaVersion===11&&b.ticker===ticker&&b.versions===versions&&typeof b.analysis?.snapshotId==='string'&&Date.parse(b.analysis.snapshotCreatedAt)<=clock(),isCurrent:b=>b.inputRevision===inputRevision&&(cacheOnly||!b.awaitingPublication)});
    const analysis={...result.value.analysis,analysisSnapshotStale:result.stale};
    if(result.stale){
      analysis.errors=[...analysis.errors,failed('ANALYSIS_SNAPSHOT_RETAINED',result.error||'A newer analysis is pending. This snapshot is historical.',{ticker,retryable:true})];
    }
    const historyTime=Date.parse(analysis.observation.completedHistoryAsOf);
    if(result.stale || Number.isFinite(historyTime) && clock()-historyTime>7*DAY){
      const reason='Current Technical Score is unavailable because the analysis or daily history is out of date.';
      analysis.technical={...analysis.technical,historicalScore:analysis.technical.score,score:null,available:false,reason,indicators:{}};
      const item={...result.value.item,score:null,dataQuality:{...result.value.item.dataQuality,eligible:false,reason}};
      return {...result.value,item,analysis};
    }
    return {...result.value,analysis};
  }
  async function analysis(env,userId,args) {
    analysisOptions(args);const bundle=await analysisBundle(env,args.ticker);
    if(args.detail!=='summary')return bundle.analysis;
    const {sourceFacts,peerObservations,financialFacts,...summary}=bundle.analysis;return summary;
  }
  async function analysisView(env,userId,args){analysisOptions(args);const bundle=await analysisBundle(env,args.ticker);return {...bundle.financialSnapshot,analysis:bundle.analysis,item:bundle.item};}
  async function screen(env,userId,args) {
    validateScreen(args);
    const universe=args.universe??'tracked';
    let sharedUniverse;
    let tickers;
    if(universe==='explicit')tickers=args.tickers;
    else if(universe==='cache')tickers=env?.DB?(await env.DB.prepare("SELECT key FROM market_cache WHERE payload IS NOT NULL AND key LIKE 'history:%' ORDER BY key LIMIT 1500").all()).results.map(row=>row.key.slice(8)):[];
    else {const [p,w]=await Promise.all([portfolio(env,userId),watchlists(env,userId)]);tickers=[...new Set([...(universe!=='watchlists'?p.holdings.map(h=>h.ticker).filter(Boolean):[]),...(universe!=='portfolio'?w.watchlists.flatMap(w=>w.tickers):[])])];}
    return screenBatch(tickers,args,async ticker=>{
      sharedUniverse ||= publicUniverse(env,{cacheOnly:true});
      return (await analysisBundle(env,ticker,{cacheOnly:true,universe:await sharedUniverse})).analysis;
    },{now:clock()});
  }
  async function validateTicker(ticker) {const info=await companyProvider?.identity(ticker);return info?.ticker===ticker&&['stock','ETF'].includes(info.type);}
  return { portfolio, watchlists, prices, metrics, status, financialSnapshot,analysis,analysisView,screen,validateTicker };
}

function aggregate(rows, field, timestampMeaning) {
  const available = rows.filter(row => row.status === "available").length;
  return { status: available === rows.length ? "available" : rows.every(row => row.status === "unavailable") ? "unavailable" : "partial",
    latestSuccessfulUpdateAt: latest(rows.map(row => row.latestSuccessfulUpdateAt)),
    oldestSuccessfulUpdateAt: oldest(rows.map(row => row.latestSuccessfulUpdateAt)), timestampMeaning, [field]: rows,
    errors: rows.flatMap(row => row.errors.map(error => ({ ...error, ticker: error.ticker ?? row.ticker }))) };
}
function safeSourceUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && ["www.sec.gov", "finance.yahoo.com"].includes(url.hostname) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}
