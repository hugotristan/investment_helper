import {scoreSeries} from '../js/analysis/scoring-core.js';
import {analyzeCompany} from '../js/analysis/stock-analysis.js';
import {FUNDAMENTAL_MODEL} from '../js/analysis/fundamental-rating.js';
import {normalizeStockHistory} from '../js/data/stock-history.js';
import {ApiError} from './request-body.mjs';
import {dataError} from './data-errors.mjs';

export function analysisOptions(args) {
  if(typeof args.ticker!=='string'||! /^[A-Z0-9][A-Z0-9.-]{0,19}$/.test(args.ticker)||args.detail!==undefined&&!['summary','full'].includes(args.detail))
    throw new ApiError(400,'INVALID_ANALYSIS','Supply an exact uppercase stock/ETF ticker and detail summary or full.');
}

export function stockAnalysis(ticker,raw,snapshot,{now=Date.now(),headlines=[],fxReference=null,detail='full',errors=[]}={}) {
  const history=normalizeStockHistory(raw,ticker,{now});
  const series=history ? {...history,splitHistoryFrom:history.prices[0]?.date,prices:history.prices.slice(-400),stale:raw.stale===true} : {ticker,prices:[],source:'unavailable',instrumentType:raw?.instrumentType};
  const item=scoreSeries(series,headlines,{now,fxReference});
  const {facts,rating,confidence}=analyzeCompany(item,snapshot,{now});
  const financial=snapshot?.byTicker?.[ticker],quote=item.quote;
  const technicalKeys=['sma20','sma50','sma200','rsi14','macd','oneMonth','threeMonth','sixMonth','volatility','atrPercent','averageVolume60','averageDollarVolume','volumePressure','latest'];
  const missing=Object.values(facts.metrics).filter(m=>m.value===null).map(m=>({metric:m.key,reason:m.reason||'Required validated inputs are missing.'}));
  const eligibilityReasons=[...(item.isFund?['Company ratings do not apply to ETFs.']:[]),...(facts.financial?['A financial-sector-specific model is required.']:[]),...(facts.stale?['Annual financial data are missing, stale or future-dated.']:[]),...(!facts.sector?['Verified industry classification is unavailable.']:[]),...(rating.coverage<FUNDAMENTAL_MODEL.minimumCoverage?['Scorable peer-family coverage is below 75%.']:[]),...Object.entries(rating.categories).filter(([,v])=>v.coverage<FUNDAMENTAL_MODEL.minimumCategoryCoverage).map(([k])=>k+' has less than 50% scorable family coverage.')];
  const fundamentalErrors=rating.score===null ? [dataError(item.isFund?'ETF_METRICS_UNSUPPORTED':!financial?.available?'METRICS_UNAVAILABLE':facts.financial?'UNSUPPORTED_FINANCIAL_MODEL':facts.stale?'METRICS_STALE':'INSUFFICIENT_COVERAGE',eligibilityReasons.join(' ')||rating.label,{ticker})] : [];
  return {status:history&&Number.isFinite(item.score)&&rating.score!==null?'available':history||financial?.available?'partial':'unavailable',ticker,
    identification:{ticker,companyName:financial?.companyName||quote?.name||ticker,industry:financial?.issuerMetadata?.industry??null,sector:financial?.issuerMetadata?.sic?String(financial.issuerMetadata.sic).slice(0,2):null,sectorClassification:'SEC two-digit SIC group; not GICS',exchange:quote?.exchange??null,currency:history?.currency??financial?.currency??null,instrumentType:item.instrumentType??null},
    modelVersions:{fundamental:rating.version,technical:item.scoreVersion,dataConfidence:'data-confidence-v1'},
    fundamental:{...rating,available:Number.isFinite(rating.score),eligible:rating.score!==null,eligibilityReasons,metrics:facts.metrics,weights:FUNDAMENTAL_MODEL.weights,missing,errors:fundamentalErrors},
    technical:{score:item.score,version:item.scoreVersion,available:Number.isFinite(item.score),reason:item.dataQuality.reason??null,signal:item.label,indicators:Object.fromEntries(technicalKeys.map(k=>[k,item[k]??null])),coverage:item.scoreCoverage,breakdown:item.scoreBreakdown||[],conditions:item.reasons||[],risks:item.flags||[]},
    dataConfidence:{...confidence,financialMetricCoverage:rating.metricCoverage,reportingPeriod:financial?.periodEnd??null,financialRetrievedAt:financial?.retrievedAt??null,quoteTimestamp:quote?.quoteTime??null,historyTimestamp:item.technicalAsOf??history?.historyAsOf??null,stale:!!raw?.stale||facts.stale,sources:{price:history?.source??null,quote:quote?.source??null,financial:financial?.provider??null}},
    assessment:{label:rating.label,strengths:rating.strengths,weaknesses:rating.weaknesses,technicalConditions:item.reasons,risks:[...facts.warnings,...(item.flags||[])],missing,interpretation:'Descriptive research assessment, not a prediction or trade instruction.'},
    observation:{analyzedAt:new Date(now).toISOString(),quoteTimestamp:quote?.quoteTime??null,completedHistoryAsOf:history?.historyAsOf??null,financialPeriod:financial?.periodEnd??null,financialRetrievedAt:financial?.retrievedAt??null,fxReference:fxReference?{base:fxReference.base,quote:fxReference.quote,rate:fxReference.rate,date:fxReference.date,source:fxReference.source}:null,newsCount:headlines.length,newsPolicy:'Only verified dated input articles are used; missing news is explicitly penalized by the existing Data Confidence model.'},
    latestSuccessfulUpdateAt:[quote?.quoteTime,history?.historyAsOf,financial?.retrievedAt].filter(v=>Number.isFinite(Date.parse(v))&&Date.parse(v)<=now).map(v=>new Date(v).toISOString()).sort().at(-1)??null,
    errors:[...errors,...(!history?[dataError('PRICES_UNAVAILABLE','Recent validated completed daily history is unavailable.',{ticker,retryable:true})]:[]),...fundamentalErrors],
    ...(detail==='full'?{sourceFacts:financial?.annualHistory??[],peerObservations:(snapshot?.peers||[]).map(row=>({ticker:row.ticker,periodEnd:row.periodEnd,retrievedAt:row.retrievedAt,source:row.provider}))}:{})};
}
