import {ApiError} from './request-body.mjs';
import {parseYahooChart,parseYahooQuote} from '../js/data/yahoo-chart.js';
import {normalizeStockHistory} from '../js/data/stock-history.js';
import {normalizeYahooFinancials} from '../js/analysis/yahoo-fundamentals.js';
import {normalizeIssuerClassification,verifiedClassification} from '../js/analysis/issuer-classification.js';
const DAY=86400000;
export async function coveragePlan(env,userId,data,companyProvider,{now=Date.now()}={}) {
  const [p,w]=await Promise.all([data.portfolio(env,userId),data.watchlists(env,userId)]);
  if(p.status==='unavailable'||w.status==='unavailable')throw new ApiError(503,'COVERAGE_RECORDS_UNAVAILABLE','Tracked records are unavailable; no empty list was substituted.');
  const evidence=await companyProvider.issuerEvidence?.()||new Map();
  const tracked=[...p.holdings.map(h=>h.ticker).filter(Boolean),...w.watchlists.flatMap(list=>list.tickers)];
  const candidates=[...new Set([...evidence.values()].flatMap(row=>row.comparableActivities||[]).map(peer=>peer.ticker))].sort();
  const all=[...new Set([...tracked,...candidates])];
  const revision=`${p.revision}:${w.revision}${candidates.length?'|'+candidates.join(','):''}`;
  const cursor=await env.DB.prepare('SELECT cursor,revision FROM coverage_scans WHERE user_id = ?').bind(userId+':github').first();
  const offset=cursor?.revision===revision&&cursor.cursor<all.length?cursor.cursor:0;
  const tickers=[];
  for(const ticker of all.slice(offset,offset+2)){
    const documented=evidence.get(ticker);
    const info=documented?{type:'stock'}:await companyProvider.identity(ticker);
    const fresh=async kind=>{const row=await env.DB.prepare('SELECT payload,expires_at,retry_at FROM market_cache WHERE key = ?').bind(kind+':'+ticker).first();if(row?.retry_at>now)return true;if(!row?.payload||row.expires_at<=now)return false;try{return kind!=="financial"||JSON.parse(row.payload).historyVersion===1;}catch{return false;}};
    const issuer=await env.DB.prepare('SELECT payload,retry_at,expires_at FROM market_cache WHERE key = ?').bind('issuer:'+ticker).first();let metadata;try{metadata=JSON.parse(issuer?.payload||'null');}catch{}
    const financial=await env.DB.prepare('SELECT payload FROM market_cache WHERE key = ?').bind('financial:'+ticker).first();let prior;try{prior=JSON.parse(financial?.payload||'null');}catch{}
    if(documented)await companyProvider.classification?.(ticker);
    tickers.push({ticker,type:info.type,needsPrice:!await fresh('history'),needsFinancial:info.type!=='ETF'&&!await fresh('financial'),needsClassification:!documented&&info.type!=='ETF'&&(!verifiedClassification(metadata,{now})||issuer.expires_at<=now)&&!(issuer?.retry_at>now),cikHint:documented?.cik||metadata?.cik||prior?.cik||await companyProvider.issuerHint?.(ticker)||null});
  }
  return {revision,offset,nextOffset:offset+tickers.length<all.length?offset+tickers.length:null,tickers};
}
export async function acceptCoverageResults(env,userId,input,data,companyProvider,{now=Date.now()}={}) {
  const plan=await coveragePlan(env,userId,data,companyProvider,{now});
  if(!input||Object.keys(input).some(key=>!['revision','offset','entries'].includes(key))||input.revision!==plan.revision||input.offset!==plan.offset||!Array.isArray(input.entries)||input.entries.length!==plan.tickers.length||new Set(input.entries.map(row=>row?.ticker)).size!==input.entries.length)throw new ApiError(409,'COVERAGE_CHANGED','The tracked list or scan cursor changed; retrieve a fresh batch.');
  let successes=0,failures=0;
  for(const entry of input.entries){
    const target=plan.tickers.find(row=>row.ticker===entry?.ticker);
    if(!target||Object.keys(entry).some(key=>!['ticker','chart','yahooFinancials','priceFailure','financialFailure','issuerMetadata','classificationFailure'].includes(key)))throw new ApiError(400,'INVALID_COVERAGE_RESULT','Only the requested market-data batch can be cached.');
    const issuerMetadata=target.needsClassification&&entry.issuerMetadata?.source==='SEC submissions'&&
      (!target.cikHint||String(entry.issuerMetadata.cik).replace(/^0+/,'')===String(target.cikHint).replace(/^0+/,''))?
      normalizeIssuerClassification(entry.issuerMetadata,{ticker:entry.ticker,cik:entry.issuerMetadata.cik,verifiedAt:new Date(now).toISOString()}):null;
    if(issuerMetadata) {await env.DB.prepare(`INSERT INTO market_cache(key,payload,succeeded_at,expires_at,retry_at,lease_until,error) VALUES(?,?,?,?,0,0,NULL) ON CONFLICT(key) DO UPDATE SET payload=excluded.payload,succeeded_at=excluded.succeeded_at,expires_at=excluded.expires_at,retry_at=0,lease_until=0,error=NULL`).bind('issuer:'+entry.ticker,JSON.stringify(issuerMetadata),now,now+30*DAY).run();successes++;}
    else if(target.needsClassification&&(entry.classificationFailure||entry.issuerMetadata)){await env.DB.prepare(`INSERT INTO market_cache(key,expires_at,retry_at,lease_until,error) VALUES(?,0,?,0,?) ON CONFLICT(key) DO UPDATE SET retry_at=excluded.retry_at,error=excluded.error`).bind('issuer:'+entry.ticker,now+(entry.classificationFailure===403?DAY:5*60000),'SEC classification request unavailable or failed issuer validation; verified prior metadata is retained.').run();failures++;}
    for(const [kind,raw,needed] of [['history',entry.chart,target.needsPrice],['financial',entry.yahooFinancials,target.needsFinancial]]){
      if(!needed||(!raw&&!entry[kind==='history'?'priceFailure':'financialFailure']))continue;
      let record=null;
      if(raw&&kind==='history'){
        const parsed=parseYahooChart(raw,entry.ticker);
        if(parsed){parsed.quote=parseYahooQuote(raw,entry.ticker,{now});record=normalizeStockHistory(parsed,entry.ticker,{now});}
        if(record&&now-Date.parse(record.historyAsOf)>7*DAY)record=null;
      }else if(raw){const normalized=normalizeYahooFinancials(raw,{ticker:entry.ticker,retrievedAt:new Date(now).toISOString()});if(normalized.available){record=normalized;if(issuerMetadata)record.issuerMetadata=issuerMetadata;}}
      const key=kind+':'+entry.ticker;
      if(record){
        const saved=await env.DB.prepare(`INSERT INTO market_cache(key,payload,succeeded_at,expires_at,retry_at,lease_until,error) VALUES(?,?,?,?,0,0,NULL)
          ON CONFLICT(key) DO UPDATE SET payload=excluded.payload,succeeded_at=excluded.succeeded_at,expires_at=excluded.expires_at,retry_at=0,lease_until=0,error=NULL
          WHERE market_cache.payload IS NULL OR COALESCE(json_extract(market_cache.payload,'$.periodEnd'),json_extract(market_cache.payload,'$.historyAsOf'),'')
            <= COALESCE(json_extract(excluded.payload,'$.periodEnd'),json_extract(excluded.payload,'$.historyAsOf'),'')
            AND COALESCE(json_extract(market_cache.payload,'$.quote.quoteTime'),'') <= COALESCE(json_extract(excluded.payload,'$.quote.quoteTime'),'')`)
          .bind(key,JSON.stringify(record),now,now+(kind==='history'?300000:7*DAY)).run();successes+=saved.meta.changes;
      }else{
        const status=entry[kind==='history'?'priceFailure':'financialFailure'];
        const message=raw?'Scheduled provider data failed identity, period or price validation.':`Scheduled Yahoo ${kind==='history'?'prices':'annual financials'} request failed${Number.isInteger(status)&&status>=400&&status<=599?' (HTTP '+status+')':''}; the last successful observation was retained.`;
        await env.DB.prepare(`INSERT INTO market_cache(key,expires_at,retry_at,lease_until,error) VALUES(?,0,?,0,?) ON CONFLICT(key) DO UPDATE SET expires_at=0,retry_at=excluded.retry_at,error=excluded.error`).bind(key,now+60000,message).run();failures++;
      }
    }
  }
  await env.DB.prepare(`INSERT INTO coverage_scans(user_id,cursor,revision,next_at) VALUES(?,?,?,0) ON CONFLICT(user_id) DO UPDATE SET cursor=excluded.cursor,revision=excluded.revision,next_at=0`).bind(userId+':github',plan.nextOffset??0,plan.revision).run();
  return {successes,failures,complete:plan.nextOffset===null};
}
