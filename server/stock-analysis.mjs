import {scoreSeries} from '../js/analysis/scoring-core.js';
import {analyzeCompany} from '../js/analysis/stock-analysis.js';
import {FUNDAMENTAL_MODEL} from '../js/analysis/fundamental-rating.js';
import {normalizeStockHistory} from '../js/data/stock-history.js';
import {ApiError} from './request-body.mjs';
import {dataError} from './data-errors.mjs';
import {quoteWithMarketCap,valuationQuote} from './issuer-evidence.mjs';

export function analysisOptions(args) {
  if(typeof args.ticker!=='string'||! /^[A-Z0-9][A-Z0-9.-]{0,19}$/.test(args.ticker)||args.detail!==undefined&&!['summary','full'].includes(args.detail))
    throw new ApiError(400,'INVALID_ANALYSIS','Supply an exact uppercase stock/ETF ticker and detail summary or full.');
}

export function stockAnalysis(ticker,raw,snapshot,{now=Date.now(),headlines=[],fxReference=null,detail='full',errors=[],includeView=false}={}) {
  const history=normalizeStockHistory(raw,ticker,{now});
  const financial=snapshot?.byTicker?.[ticker];
  if(history?.quote)history.quote=quoteWithMarketCap(history,financial?.issuerMetadata,now);
  const series=history ? {...history,splitHistoryFrom:history.prices[0]?.date,prices:history.prices.slice(-400),stale:raw.stale===true} : {ticker,prices:[],source:'unavailable',instrumentType:raw?.instrumentType};
  const item=scoreSeries(series,headlines,{now,fxReference});
  item.valuationQuote=valuationQuote(history?.quote,financial,fxReference,now);
  const {facts,rating,confidence,selection}=analyzeCompany(item,snapshot,{now});
  const quote=item.quote;
  const technicalKeys=['sma20','sma50','sma200','rsi14','macd','oneMonth','threeMonth','sixMonth','volatility','atrPercent','averageVolume60','averageDollarVolume','volumePressure','latest'];
  const missing=Object.values(facts.metrics).filter(m=>m.value===null).map(m=>({metric:m.key,reason:m.reason||'Required validated inputs are missing.'}));
  const documentedPeers = new Map((selection.classification?.comparableActivities||[]).map(peer=>[peer.ticker,peer]));
  const peerDiagnostics = {matchingRule:selection.matchingRule,limitation:selection.limitation,
    discoveredCount:selection.classification?.comparableActivities?.length??null,candidateCount:selection.peers.length,
    included:selection.peers.map(peer=>({ticker:peer.ticker,period:peer.periodEnd,source:peer.provider??null,
      reportingCurrency:peer.currency??null,activity:documentedPeers.get(peer.ticker)?.activity??null,
      comparabilitySource:documentedPeers.get(peer.ticker)?.sourceUrl??null,availableMetrics:selection.metricCoverage[peer.ticker],
      valuationBasis:peer.analysisMarket?.valuationQuote?.valuationBasis??null})),
    exclusions:selection.excluded};
  const eligibilityReasons=[...(item.isFund?['Company ratings do not apply to ETFs.']:[]),...(facts.financial?['A financial-sector-specific model is required.']:[]),...(facts.stale?['Annual financial data are missing, stale or future-dated.']:[]),...(!facts.sector?['Verified industry classification is unavailable.']:[]),...(rating.coverage<FUNDAMENTAL_MODEL.minimumCoverage?['Scorable peer-family coverage is below 75%.']:[]),...Object.entries(rating.categories).filter(([,v])=>v.coverage<FUNDAMENTAL_MODEL.minimumCategoryCoverage).map(([k])=>k+' has less than 50% scorable family coverage.')];
  const fundamentalErrors=[];
  const addError=(code,message)=>fundamentalErrors.push(dataError(code,message,{ticker}));
  if(rating.score===null){if(item.isFund)addError('ETF_METRICS_UNSUPPORTED','Company ratings do not apply to ETFs.');else {
    if(!financial?.available)addError('METRICS_UNAVAILABLE','Validated company financial data is unavailable.');
    if(!selection.classification)addError('CLASSIFICATION_UNAVAILABLE',financial?.classificationStatus?.error||'Verified industry classification is unavailable.');
    if(facts.financial)addError('UNSUPPORTED_FINANCIAL_MODEL','A bank/insurer-specific model is required.');
    if(facts.stale&&financial?.available)addError('METRICS_STALE','Financial retrieval or annual reporting is missing, stale or future-dated.');
    if(rating.peerCount<5)addError('INSUFFICIENT_ELIGIBLE_PEERS','Fewer than five verified comparable issuers with current financial periods are available.');
    if(rating.coverage<FUNDAMENTAL_MODEL.minimumCoverage||Object.values(rating.categories).some(c=>c.coverage<FUNDAMENTAL_MODEL.minimumCategoryCoverage))addError('INSUFFICIENT_COVERAGE','The unchanged requirements are 75% weighted peer-family coverage and at least 50% coverage in every category.');
    if(financial?.annualHistory?.length>1&&facts.history.length<2)addError('INCOMPARABLE_FINANCIAL_PERIODS','The available observations do not form comparable annual intervals; quarterly or fiscal-transition periods were not combined.');
  }}
  const preliminary=Object.entries({revenue:facts.values.revenue,netIncome:facts.values.netIncome,freeCashFlow:facts.values.freeCashFlow,debt:facts.values.debt,cash:facts.values.cash}).filter(([,value])=>Number.isFinite(value)).map(([metric,value])=>({metric,value,currency:financial?.currency,period:facts.reportingPeriod,source:financial?.provider}));
  const response={status:history&&Number.isFinite(item.score)&&rating.score!==null?'available':history||financial?.available?'partial':'unavailable',ticker,
    identification:{ticker,companyName:selection.classification?.companyName||financial?.companyName||quote?.name||ticker,industry:selection.classification?.industry??null,sector:selection.classification?.sic?.slice(0,2)??null,classification:selection.classification,sectorClassification:'SEC SIC major group. Peers require the full four-digit SIC activity class.',exchange:quote?.exchange??selection.classification?.exchange??financial?.exchange??null,currency:history?.currency??financial?.currency??null,instrumentType:item.instrumentType??null},
    modelVersions:{fundamental:rating.version,technical:item.scoreVersion,dataConfidence:'data-confidence-v1'},
    fundamental:{...rating,available:Number.isFinite(rating.score),eligible:rating.score!==null,eligibilityReasons:[...eligibilityReasons,...fundamentalErrors.map(e=>e.message)],metrics:facts.metrics,weights:FUNDAMENTAL_MODEL.weights,missing,errors:fundamentalErrors,marketCapitalization:quote?.marketCap??null,marketCapEvidence:quote?.marketCapEvidence??null,valuationBasis:item.valuationQuote?.valuationBasis??null,peerDiagnostics},
    technical:{score:item.score,version:item.scoreVersion,available:Number.isFinite(item.score),reason:item.dataQuality.reason??null,signal:item.label,indicators:Object.fromEntries(technicalKeys.map(k=>[k,item[k]??null])),coverage:item.scoreCoverage,breakdown:item.scoreBreakdown||[],conditions:item.reasons||[],risks:item.flags||[]},
    dataConfidence:{...confidence,financialMetricCoverage:rating.metricCoverage,reportingPeriod:financial?.periodEnd??null,financialRetrievedAt:financial?.retrievedAt??null,quoteTimestamp:quote?.quoteTime??null,historyTimestamp:item.technicalAsOf??history?.historyAsOf??null,stale:!!raw?.stale||facts.stale,sources:{price:history?.source??null,quote:quote?.source??null,financial:financial?.provider??null}},
    assessment:{label:rating.label,strengths:rating.strengths,weaknesses:rating.weaknesses,technicalConditions:item.reasons,risks:[...facts.warnings,...(item.flags||[])],missing,preliminary:{label:'Preliminary financial observations — not a comparable Fundamental Score',facts:preliminary,interpretation:preliminary.length?'Reported profitability, cash flow and funding are visible, but business quality and relative value cannot be ranked without the missing evidence.':'No sufficiently validated company observations are available.'},interpretation:'Descriptive research assessment, not a prediction or trade instruction.'},
    financialFacts:detail==='full'?facts:undefined,financialInputSources:financial?.sourceSnapshots||[],
    observation:{analyzedAt:new Date(now).toISOString(),quoteTimestamp:quote?.quoteTime??null,completedHistoryAsOf:history?.historyAsOf??null,priceRetrievedAt:Number.isFinite(Date.parse(raw?.lastSuccessfulFetchAt))&&Date.parse(raw.lastSuccessfulFetchAt)<=now?raw.lastSuccessfulFetchAt:null,priceRefreshFailed:raw?.stale===true,financialPeriod:financial?.periodEnd??null,financialRetrievedAt:financial?.retrievedAt??null,fxReference:fxReference?{base:fxReference.base,quote:fxReference.quote,rate:fxReference.rate,date:fxReference.date,source:fxReference.source}:null,newsCount:headlines.length,newsPolicy:'Only verified dated input articles are used; missing news is explicitly penalized by the existing Data Confidence model.'},
    latestSuccessfulUpdateAt:[quote?.quoteTime,history?.historyAsOf,financial?.retrievedAt].filter(v=>Number.isFinite(Date.parse(v))&&Date.parse(v)<=now).map(v=>new Date(v).toISOString()).sort().at(-1)??null,
    errors:[...errors,...(!history?[dataError('PRICES_UNAVAILABLE','Recent validated completed daily history is unavailable.',{ticker,retryable:true})]:[]),...(raw?.stale?[dataError('PRICE_REFRESH_FAILED',raw.refreshError||'Returning dated price observations after a provider refresh failed.',{ticker,retryable:true})]:[]),...fundamentalErrors],
    ...(detail==='full'?{sourceFacts:financial?.annualHistory??[],peerObservations:selection.peers.map(row=>({ticker:row.ticker,cik:row.issuerMetadata?.cik??row.cik??null,classification:row.issuerMetadata,periodEnd:row.periodEnd,retrievedAt:row.retrievedAt,source:row.provider}))}:{})};
  return includeView?{analysis:response,item:{...item,analysisConfidence:confidence},financialSnapshot:snapshot}:response;
}
