import {ApiError} from './request-body.mjs';
import {mapBatch} from '../js/shared/batch.js';

const financialFilters={min_fundamental:['score','min'],max_pe:['pe','max'],max_ps:['ps','max'],min_fcf_yield:['fcfYield','min'],min_roic:['roic','min'],max_net_debt_ebitda:['netDebtEbitda','max'],min_revenue_growth:['revenueGrowth','min'],min_eps_growth:['epsGrowth','min'],min_operating_margin:['operatingMargin','min'],max_ev_ebitda:['evEbitda','max'],max_share_dilution:['dilution','max'],min_current_ratio:['currentRatio','min']};
const technicalFilters={min_technical:['score','min'],min_rsi:['rsi14','min'],max_rsi:['rsi14','max'],min_momentum:['oneMonth','min'],max_volatility:['volatility','max'],min_liquidity_usd:['averageDollarVolume','min']};
const dataFilters=['min_data_confidence','min_financial_coverage','max_data_age_days','require_peers'];
export const SCREEN_FILTER_NAMES=[...Object.keys(financialFilters),...Object.keys(technicalFilters),...dataFilters,'sma50','sma200'];
export const screenSchema={type:'object',additionalProperties:false,properties:{universe:{type:'string',enum:['portfolio','watchlists','tracked','explicit','cache'],default:'tracked'},tickers:{type:'array',minItems:1,maxItems:20,items:{type:'string'}},filters:{type:'object',additionalProperties:false,properties:Object.fromEntries(SCREEN_FILTER_NAMES.map(k=>[k,k==='require_peers'?{type:'boolean'}:k.startsWith('sma')?{type:'string',enum:['above','below']}:{type:'number'}]))},sort:{type:'string',enum:['ticker','name','fundamental','technical','confidence','pe'],default:'ticker'},direction:{type:'string',enum:['asc','desc'],default:'asc'},offset:{type:'integer',minimum:0},result_offset:{type:'integer',minimum:0,maximum:20},batchSize:{type:'integer',minimum:1,maximum:20,default:20},limit:{type:'integer',minimum:1,maximum:20,default:20}}};
export function validateScreen(args) {
 const fail=()=>{throw new ApiError(400,'INVALID_SCREEN','Use a documented universe, filter, sort, finite filter value and batch/limit of 1–20. Growth, yields, volatility and coverage are fractions; scores are 0–100.');};
 if(args.universe!==undefined&&!screenSchema.properties.universe.enum.includes(args.universe)||args.sort!==undefined&&!screenSchema.properties.sort.enum.includes(args.sort)||args.direction!==undefined&&!['asc','desc'].includes(args.direction)) fail();
 if(args.universe==='explicit'&&(!Array.isArray(args.tickers)||!args.tickers.length)||args.tickers&&args.universe!=='explicit')fail();
 for(const [k,max] of [['offset',10000],['result_offset',20],['limit',20],['batchSize',20]]) if(args[k]!==undefined&&(!Number.isInteger(args[k])||args[k]<(k==='offset'||k==='result_offset'?0:1)||args[k]>max))fail();
 const f=args.filters??{};if(!f||Array.isArray(f)||typeof f!=='object'||Object.keys(f).some(k=>!SCREEN_FILTER_NAMES.includes(k)))fail();
 for(const [k,v]of Object.entries(f)){if(k==='require_peers'){if(typeof v!=='boolean')fail();}else if(k.startsWith('sma')){if(!['above','below'].includes(v))fail();}else if(!Number.isFinite(v))fail();}
 for(const k of ['min_fundamental','min_technical','min_data_confidence','min_rsi','max_rsi'])if(f[k]!==undefined&&(f[k]<0||f[k]>100))fail();
 if(f.min_financial_coverage!==undefined&&(f.min_financial_coverage<0||f.min_financial_coverage>1)||f.max_data_age_days!==undefined&&f.max_data_age_days<0||f.min_rsi>f.max_rsi)fail();
}
export function matchesScreen(row,filters={},now=Date.now()) {
 const failures=[],missing=[],passed=[];
 const compare=(key,value,bound,direction)=>{if(!Number.isFinite(value))missing.push(key);else if(direction==='min'?value>=bound:value<=bound)passed.push(key+' satisfied');else failures.push(key);};
 for(const [key,[metric,direction]]of Object.entries(financialFilters))if(filters[key]!==undefined)compare(key,row.dataConfidence.stale?null:metric==='score'?row.fundamental.score:row.fundamental.metrics[metric]?.value,filters[key],direction);
 for(const [key,[metric,direction]]of Object.entries(technicalFilters))if(filters[key]!==undefined)compare(key,metric==='score'?row.technical.score:row.technical.indicators[metric],filters[key],direction);
 for(const key of ['sma50','sma200'])if(filters[key]){const price=row.technical.indicators.latest,sma=row.technical.indicators[key];if(!Number.isFinite(price)||!Number.isFinite(sma))missing.push(key);else if(filters[key]==='above'?price>sma:price<sma)passed.push(key+' '+filters[key]);else failures.push(key);}
 if(filters.min_data_confidence!==undefined)compare('min_data_confidence',row.dataConfidence.value,filters.min_data_confidence,'min');
 if(filters.min_financial_coverage!==undefined){const [n,d]=String(row.fundamental.metricCoverage).split('/').map(Number);compare('min_financial_coverage',d?n/d:null,filters.min_financial_coverage,'min');}
 if(filters.max_data_age_days!==undefined){for(const [key,date]of [['price_age',row.observation.quoteTimestamp||row.observation.completedHistoryAsOf],['financial_age',row.observation.financialRetrievedAt]])compare(key,date&&Date.parse(date)<=now?(now-Date.parse(date))/86400000:null,filters.max_data_age_days,'max');}
 if(filters.require_peers&&Object.keys(row.fundamental.comparisons).length===0)missing.push('valid_peer_comparisons');
 if(row.status==='unavailable')missing.push('analysis');
 return {matches:!failures.length&&!missing.length,excludedMissing:missing.length>0,missing,failures,reasons:passed};
}
export async function screenBatch(tickers,args,analyze,{now=Date.now()}={}) {
 validateScreen(args);const offset=args.offset??0,batchSize=args.batchSize??20,selected=tickers.slice(offset,offset+batchSize);
 const settled=await mapBatch(selected,analyze,{concurrency:2}),evaluated=[],unavailable=[];
 settled.forEach((r,i)=>{
   if(r.status==='fulfilled')evaluated.push({row:r.value,test:matchesScreen(r.value,args.filters,now)});
   else {
     const error=r.reason;
     unavailable.push({ticker:selected[i],code:error instanceof ApiError?error.code:'ANALYSIS_UNAVAILABLE',
       message:error instanceof ApiError?error.message:'The analysis cache could not be read or refreshed for this ticker.'});
   }
 });
 const matches=evaluated.filter(v=>v.test.matches),sort=args.sort??'ticker',direction=args.direction==='desc'?-1:1;
 const sortValue=r=>sort==='ticker'?r.ticker:sort==='name'?r.identification.companyName:sort==='confidence'?r.dataConfidence.value:sort==='pe'?r.fundamental.metrics.pe?.value:r[sort].score;
 matches.sort((a,b)=>{const x=sortValue(a.row),y=sortValue(b.row);return x==null?(y==null?a.row.ticker.localeCompare(b.row.ticker):1):y==null?-1:(typeof x==='string'?x.localeCompare(y):x-y)*direction||a.row.ticker.localeCompare(b.row.ticker);});
 const resultOffset=args.result_offset??0,limit=args.limit??20,moreMatches=resultOffset+limit<matches.length,nextOffset=offset+selected.length;
 return {status:'available',universe:args.universe??'tracked',universeSize:tickers.length,sortingScope:'current evaluated batch; not a global market ranking',counts:{evaluated:evaluated.length,matching:matches.length,excludedMissing:evaluated.filter(v=>v.test.excludedMissing).length+unavailable.length,excludedCriteria:evaluated.filter(v=>!v.test.matches&&!v.test.excludedMissing).length,notEvaluated:tickers.length-selected.length},
 results:matches.slice(resultOffset,resultOffset+limit).map(({row,test})=>({ticker:row.ticker,snapshotId:row.snapshotId,snapshotCreatedAt:row.snapshotCreatedAt,analysisSnapshotStale:row.analysisSnapshotStale,identification:row.identification,fundamental:{score:row.fundamental.score,status:row.fundamental.status,coverage:row.fundamental.coverage,metricCoverage:row.fundamental.metricCoverage,peerCount:row.fundamental.peerCount,peerDiagnostics:row.fundamental.peerDiagnostics,eligibilityReasons:row.fundamental.eligibilityReasons,metrics:Object.fromEntries(Object.entries(row.fundamental.metrics).map(([key,m])=>[key,{value:m.value,currency:m.currency,periodEnd:m.periodEnd}]))},technical:{score:row.technical.score,indicators:row.technical.indicators},dataConfidence:{value:row.dataConfidence.value,stale:row.dataConfidence.stale,missing:row.dataConfidence.missing,sources:row.dataConfidence.sources},modelVersions:row.modelVersions,observation:row.observation,errors:row.errors,reasonsPassed:test.reasons})),exclusions:[...evaluated.filter(v=>!v.test.matches).map(({row,test})=>({ticker:row.ticker,missing:test.missing,failedFilters:test.failures,errors:row.errors})),...unavailable],
 pagination:{offset,batchSize,resultOffset,next:moreMatches?{offset,result_offset:resultOffset+limit}:nextOffset<tickers.length?{offset:nextOffset,result_offset:0}:null},cacheOnly:true,latestSuccessfulUpdateAt:null,errors:[]};
}
