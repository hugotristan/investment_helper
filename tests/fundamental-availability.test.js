import assert from 'node:assert/strict';
import test from 'node:test';
import {NOW,history,financial,snapshot} from './fixtures/stock-analysis.mjs';
import {normalizeIssuerClassification} from '../js/analysis/issuer-classification.js';
import {peerSelection,analyzeCompany} from '../js/analysis/stock-analysis.js';
import {selectFinancialRecord,upgradeFinancialRecord} from '../js/analysis/financial-records.js';
import {deriveFundamentals} from '../js/analysis/fundamental-rating.js';
import {stockAnalysis} from '../server/stock-analysis.mjs';
import {normalizeErrors} from '../server/data-errors.mjs';
import {createMcpData} from '../server/mcp-data.mjs';
import {createLocalDatabase} from '../server/local-database.mjs';
import {createCompanyProvider,createPersistentMarketCache} from '../server/market-coverage.mjs';
import {coveragePlan,acceptCoverageResults} from '../server/coverage-updater.mjs';
import {renderFundamentalRating} from '../js/features/fundamental-rating.js';
import {createApp} from '../server/worker.mjs';
import {generatePasswordSecrets} from '../server/auth.mjs';
import {readFile} from 'node:fs/promises';
import {quoteWithMarketCap,readIssuerEvidence} from '../server/issuer-evidence.mjs';
const offline=async()=>{throw Error('synthetic provider failure');};
const metadata=(ticker,cik='1000',sic='3571')=>normalizeIssuerClassification({cik,tickers:[ticker],sic,sicDescription:'Synthetic verified activity class'},{ticker,cik,verifiedAt:new Date(NOW).toISOString()});
const filingTime=Date.parse('2026-12-08T15:00:00Z');
const catalog=JSON.parse(await readFile(new URL('../data/issuer-evidence.json',import.meta.url)));
async function cacheRecord(DB,key,value,expires=NOW+300000){await DB.prepare('INSERT INTO market_cache(key,payload,succeeded_at,expires_at,retry_at,lease_until) VALUES(?,?,?,?,0,0)').bind(key,JSON.stringify(value),NOW,expires).run();}
test('classification normalizes verified SEC identities for all requested tickers, suffix aliases and international issuers',()=>{
 for(const [i,ticker]of ['MSFT','TTWO','VICR','NVDA','AAPL','FOREIGN'].entries()){const m=metadata(ticker,String(1000+i));assert.equal(m.taxonomy,'SEC SIC');assert.equal(m.verificationStatus,'verified');assert.match(m.sourceUrl,/data.sec.gov\/submissions/);}
 assert(metadata('BRK.B','1067983'));assert(normalizeIssuerClassification({cik:1067983,tickers:['BRK-B'],sic:'6331'},{ticker:'BRK.B',cik:'1067983'}));
 assert.equal(normalizeIssuerClassification({cik:2,tickers:['MSFT'],sic:'7372'},{ticker:'MSFT',cik:'1'}),null);
 assert.equal(normalizeIssuerClassification({cik:2,tickers:['SAP'],sic:'7372'},{ticker:'SAP.DE',cik:'2'}),null);
});
test('public filing evidence validates exact listings, keeps the taxonomy and refuses unrelated same-SIC peers',()=>{
 const entries=readIssuerEvidence(catalog,filingTime);
 const row=ticker=>({...financial(ticker),cik:entries.get(ticker).cik,issuerMetadata:entries.get(ticker),retrievedAt:'2026-12-07T21:00:00Z'});
 for(const [ticker,sic] of Object.entries({MSFT:'7372',TTWO:'7372',VICR:'3679',NVDA:'3674',AAPL:'3571'})){
  assert.equal(entries.get(ticker).sic,sic);
  assert.match(entries.get(ticker).sourceUrl,/^https:\/\/www.sec.gov\/Archives\/edgar\/data\//);
 }
 assert.equal(entries.get('SAP').securityType,'ADR');
 assert.equal(entries.get('SAP').country,'DE');
 assert.equal(entries.has('SAP.DE'),false);
 assert.equal(readIssuerEvidence(catalog,NOW).size,0);
 const selected=peerSelection(row('MSFT'),['TTWO','ORCL','SAP','OTEX','BOX'].map(row),{now:filingTime});
 assert.deepEqual(selected.peers.map(r=>r.ticker),['BOX','ORCL','SAP']);
 assert.deepEqual(selected.excluded,[{ticker:'OTEX',reason:'DIFFERENT_SIC_INDUSTRY'},{ticker:'TTWO',reason:'COMPARABLE_ACTIVITY_UNVERIFIED'}]);
 assert.equal(new Set(entries.get('MSFT').comparableActivities.map(p=>p.ticker)).size,entries.get('MSFT').comparableActivities.length);
 const submissions=normalizeIssuerClassification({cik:2,tickers:['A','B'],exchanges:['Nasdaq','NYSE'],sic:'7372',addresses:{business:{isForeignLocation:0}}},{ticker:'B',cik:'2'});
 assert.equal(submissions.exchange,'NYSE');
 assert.equal(submissions.country,'US');
});
test('market cap uses reported shares only when quote, exchange, currency, disclosure and split basis agree',()=>{
 const entries=readIssuerEvidence(catalog,filingTime),subject=entries.get('MSFT');
 const raw=history();
 const series={...raw,quote:{...raw.quote,exchange:'NasdaqGS',marketCap:null,quoteTime:'2026-12-07T21:00:00Z'}};
 const quote=quoteWithMarketCap(series,subject,filingTime);
 assert.equal(quote.marketCap,series.quote.price*7426194552);
 assert.equal(quote.marketCapEvidence.sourceUrl,subject.listingSourceUrl);
 assert.equal(quote.marketCapEvidence.asOf,'2026-10-22');
 for(const invalid of [{...series,quote:{...series.quote,currency:'EUR'}},{...series,quote:{...series.quote,exchange:'NYSE'}},
  {...series,quote:{...series.quote,quoteTime:'2026-12-10'}},{...series,splitsComplete:false},
  {...series,splits:[{date:'2026-11-30'}]},{...series,prices:[{date:'2026-12-01'}]}]){
  assert.equal(quoteWithMarketCap(invalid,subject,filingTime).marketCap,null);
 }
 for(const ticker of ['SAP','VICR']) assert.equal(quoteWithMarketCap({...series,quote:{...series.quote,ticker}},entries.get(ticker),filingTime).marketCap,null);
 assert.equal(quoteWithMarketCap({...series,quote:{...series.quote,marketCap:2}},subject,filingTime).marketCap,2);
 const result=stockAnalysis('MSFT',series,{byTicker:{MSFT:{...financial(),cik:subject.cik,issuerMetadata:subject,retrievedAt:'2026-12-07'}},peers:[]},{now:filingTime});
 assert.equal(result.fundamental.metrics.ps.value,quote.marketCap/1e8);
 assert.equal(result.fundamental.metrics.fcfYield.value,1.5e7/quote.marketCap);
 assert.equal(result.fundamental.score,null);
});
test('scheduled refresh covers verified candidates outside tracked tickers and persists their classification',async t=>{
 const DB=createLocalDatabase(':memory:');t.after(()=>DB.close());
 const env={DB};
 const data={portfolio:async()=>({revision:1,holdings:[{ticker:'MSFT'}]}),watchlists:async()=>({revision:2,watchlists:[{tickers:['VICR']}]})};
 const provider=createCompanyProvider({DB,cache:createPersistentMarketCache(DB,{now:()=>filingTime}),now:()=>filingTime,fetchImpl:offline,
  readAsset:async name=>name==='data/issuer-evidence.json'?catalog:null});
 const first=await coveragePlan(env,'owner',data,provider,{now:filingTime});
 assert.deepEqual(first.tickers.map(row=>row.ticker),['MSFT','VICR']);
 await acceptCoverageResults(env,'owner',{revision:first.revision,offset:first.offset,entries:first.tickers.map(({ticker})=>({ticker}))},data,provider,{now:filingTime});
 const second=await coveragePlan(env,'owner',data,provider,{now:filingTime});
 assert.deepEqual(second.tickers.map(row=>row.ticker),['AMD','BOX']);
 assert.equal(second.tickers[1].needsFinancial,true);
 const row=await DB.prepare('SELECT payload FROM market_cache WHERE key = ?').bind('issuer:BOX').first();
 assert.equal(JSON.parse(row.payload).source,'SEC filing index');
});
test('peers require exact industry, deduplicate issuer identities and explain stale/missing/incomparable exclusions',()=>{
 const subject={...financial(),cik:'1000',issuerMetadata:metadata('MSFT')};const peer=(ticker,cik,sic='3571')=>({...financial(ticker),cik,issuerMetadata:metadata(ticker,cik,sic)});
 const rows=[peer('MATCH','2'),peer('ALIAS','2'),peer('OTHER','3','3572'),{...peer('STALE','4'),retrievedAt:'2026-01-01'}, {...peer('PERIOD','5'),periodEnd:'2023-12-31'}, {...peer('UNKNOWN','6'),issuerMetadata:null}];
 const r=peerSelection(subject,rows,{now:NOW});assert.equal(r.peers.length,1);for(const code of ['DUPLICATE_ISSUER','DIFFERENT_SIC_INDUSTRY','METRICS_STALE','INCOMPARABLE_REPORTING_PERIOD','PEER_CLASSIFICATION_UNAVAILABLE'])assert(r.excluded.some(e=>e.reason===code));
});
test('legacy VICR source facts reconstruct actual annual observations without inferring prior values from growth',()=>{
 const r={ticker:'VICR',available:true,provider:'Yahoo Finance',currency:'USD',periodEnd:'2025-12-31',retrievedAt:'2026-11-12T12:00:00Z',metrics:{revenue:120,revenueGrowth:.2,operatingCashFlow:20,capitalExpenditures:5,totalDebt:10},metricSources:{}};
 const source=(tag,value,end='2025-12-31')=>({tag,value,end,start:null,periodType:'12M',provider:'Yahoo Finance',unit:'USD'});
 r.metricSources={revenue:[source('annualTotalRevenue',120)],revenueGrowth:[source('annualTotalRevenue',120),source('annualTotalRevenue',100,'2024-12-31')],operatingCashFlow:[source('annualOperatingCashFlow',20)],capitalExpenditures:[source('annualCapitalExpenditure',-5)],totalDebt:[source('annualTotalDebt',10)]};
 const upgraded=upgradeFinancialRecord(r),a=deriveFundamentals(upgraded,history('VICR'),{now:NOW});assert.equal(upgraded.annualHistory.length,2);assert(Math.abs(a.metrics.revenueGrowth.value-.2)<1e-10);assert.equal(a.values.debt,10);assert.equal(a.metrics.freeCashFlow.value,15);
 delete r.metricSources.revenueGrowth;assert.equal(upgradeFinancialRecord(r).annualHistory.length,1);
 r.metricSources.freeCashFlowGrowth=[source('annualFreeCashFlow',15),source('annualFreeCashFlow',10,'2024-12-31')];assert.equal(deriveFundamentals(upgradeFinancialRecord(r),history('VICR'),{now:NOW}).metrics.fcfGrowth.value,.5);
});
test('canonical selection preserves complementary validated observations and never accepts a future period/currency mix',()=>{
 const full=financial(),partial={...financial(),retrievedAt:'2026-11-13T10:00:00Z',annualHistory:financial().annualHistory.map(r=>({...r,values:{revenue:r.values.revenue},sources:{revenue:r.sources.revenue}}))};
 const chosen=selectFinancialRecord('MSFT',[partial,full],{now:NOW});assert.equal(chosen.annualHistory.at(-1).values.cash,2e7);assert.equal(chosen.retrievedAt,partial.retrievedAt);
 assert.equal(selectFinancialRecord('MSFT',[{...full,periodEnd:'2027-12-31'}],{now:NOW}),null);
 assert.equal(selectFinancialRecord('MSFT',[{...full,periodType:'3M',periodEnd:'2026-09-30'},full],{now:NOW}).periodEnd,'2025-12-31');
 const conflict={...partial,annualHistory:partial.annualHistory.map(r=>({...r,values:{revenue:null},sources:{revenue:[]}}))};assert.equal(selectFinancialRecord('MSFT',[full,conflict],{now:NOW}).annualHistory.at(-1).values.revenue,null);
 assert.equal(selectFinancialRecord('MSFT',[{...partial,currency:'EUR'},full],{now:NOW}).annualHistory.at(-1).values.cash,undefined);
});
test('credible complete fixtures receive scores without reducing the policy; absent cohorts remain unscored',()=>{
 for(const ticker of ['VICR','TTWO','MSFT']){const s=snapshot(ticker),r=stockAnalysis(ticker,history(ticker,1600),s,{now:NOW});assert.equal(r.fundamental.score,50);assert.equal(r.fundamental.weights.valuation,30);assert.equal(r.fundamental.peerCount,6);assert.equal(r.fundamental.coverage,1);}
 const s=snapshot('MSFT');s.peers=s.peers.slice(0,4);assert.equal(stockAnalysis('MSFT',history('MSFT',1600),s,{now:NOW}).fundamental.score,null);
});
test('timestamps are strings after nested MCP normalization, invalid Date becomes null',()=>{
 const r=normalizeErrors({quoteTimestamp:new Date(NOW),nested:[{time:new Date('invalid')}],errors:[]});assert.equal(r.quoteTimestamp,new Date(NOW).toISOString());assert.equal(r.nested[0].time,null);
 const a=normalizeErrors(stockAnalysis('MSFT',history('MSFT',1600),snapshot('MSFT'),{now:NOW}));assert.equal(typeof a.observation.quoteTimestamp,'string');assert.equal(typeof a.dataConfidence.quoteTimestamp,'string');
});
test('VICR TTWO MSFT analysis/screening/website share persistent snapshots despite independent public-cache refreshes',async t=>{
 const DB=createLocalDatabase();t.after(()=>DB.close());
 const records={};for(const ticker of ['VICR','TTWO','MSFT']){records[ticker]=financial(ticker);await cacheRecord(DB,'history:'+ticker,history(ticker,1600));await cacheRecord(DB,'financial:'+ticker,records[ticker]);}
 const data=createMcpData({market:{loadHistory:async ticker=>history(ticker,1600)},now:NOW,assets:{'data/fundamentals.json':JSON.stringify({schemaVersion:1,generatedAt:'2026-11-12T12:00:00Z',byTicker:records})},fetchImpl:offline});
 for(const ticker of Object.keys(records)){
  const single=await data.analysis({DB},'workspace',{ticker}),view=await data.analysisView({DB},'workspace',{ticker});
  await DB.prepare('UPDATE market_cache SET payload=? WHERE key=?').bind(JSON.stringify({...records[ticker],annualHistory:[]}), 'financial:'+ticker).run();
  const screen=await data.screen({DB},'workspace',{universe:'explicit',tickers:[ticker]}),row=screen.results[0];
  assert.equal(row.snapshotId,single.snapshotId);assert.equal(row.fundamental.metricCoverage,single.fundamental.metricCoverage);assert.equal(row.dataConfidence.value,single.dataConfidence.value);assert.equal(row.technical.score,single.technical.score);assert.deepEqual(view.analysis,single);assert.match(renderFundamentalRating(view.item,view,{now:NOW}),new RegExp(single.fundamental.metricCoverage));
 }
 const restarted=createMcpData({market:{loadHistory:offline},now:NOW,fetchImpl:offline});assert.equal((await restarted.analysis({DB},'workspace',{ticker:'MSFT'})).snapshotId,(await data.analysis({DB},'workspace',{ticker:'MSFT'})).snapshotId);
 assert.equal((await DB.prepare('SELECT COUNT(*) n FROM portfolio_books').first()).n,0);assert.equal((await DB.prepare('SELECT COUNT(*) n FROM watchlists').first()).n,0);
});
test('classification is independently persisted and reused after provider reconstruction',async t=>{
 const DB=createLocalDatabase();t.after(()=>DB.close());let time=NOW,calls=0;
 const provider=()=>createCompanyProvider({cache:createPersistentMarketCache(DB,{now:()=>time}),readAsset:async()=>null,now:()=>time,fetchImpl:async url=>{calls++;time+=1000;return Response.json(String(url).includes('company_tickers.json')?{0:{ticker:'VICR',cik_str:1000}}:{cik:1000,tickers:['VICR'],sic:'3679',sicDescription:'Synthetic components'});}});
 const first=await provider().classification('VICR');assert.equal(first.metadata.sic,'3679');const count=calls;const second=await provider().classification('VICR');assert.equal(calls,count);assert.deepEqual(second.metadata,first.metadata);
});
test('new observations invalidate a shared snapshot before its TTL and an expired retained score is historical',async t=>{
 const DB=createLocalDatabase();t.after(()=>DB.close());let time=NOW;
 let raw=history('MSFT',400);
 await cacheRecord(DB,'history:MSFT',raw);
 const data=createMcpData({market:{loadHistory:async()=>raw},now:()=>time,
  fetchImpl:async()=>Response.json({schemaVersion:1,generatedAt:'2026-11-12',byTicker:{}})});
 const first=await data.analysis({DB},'workspace',{ticker:'MSFT'});
 assert(Number.isFinite(first.technical.score));
 time+=1000;
 raw={...raw,quote:{...raw.quote,quoteTime:'2026-11-13T11:00:00.000Z',price:142}};
 await DB.prepare('UPDATE market_cache SET payload=?, succeeded_at=? WHERE key=?').bind(JSON.stringify(raw),time,'history:MSFT').run();
 const screen=await data.screen({DB},'workspace',{universe:'explicit',tickers:['MSFT']});
 const fresh=await data.analysis({DB},'workspace',{ticker:'MSFT'});
 assert.notEqual(fresh.snapshotId,first.snapshotId);
 assert.equal(fresh.snapshotId,screen.results[0].snapshotId);
 assert.equal(fresh.observation.quoteTimestamp,raw.quote.quoteTime);
 time+=30*86400000;
 await DB.prepare('UPDATE market_cache SET retry_at=? WHERE key=?').bind(time+60000,'analysis:v10:MSFT').run();
 const retained=await data.analysis({DB},'workspace',{ticker:'MSFT'});
 assert.equal(retained.analysisSnapshotStale,true);
 assert.equal(retained.technical.score,null);
 assert.equal(retained.technical.historicalScore,fresh.technical.score);
 assert.equal(retained.observation.quoteTimestamp,fresh.observation.quoteTimestamp);
});
test('a documented cohort ignores unrelated imports but a peer observation invalidates its snapshot',async t=>{
 const DB=createLocalDatabase();t.after(()=>DB.close());let time=filingTime;
 const data=createMcpData({market:{loadHistory:async()=>null},now:()=>time,fetchImpl:offline,
  assets:{'data/issuer-evidence.json':JSON.stringify(catalog)}});
 const first=await data.analysis({DB},'owner',{ticker:'MSFT'});
 time+=1000;
 await cacheRecord(DB,'history:VICR',history('VICR'));
 const same=await data.analysis({DB},'owner',{ticker:'MSFT'});
 assert.equal(same.snapshotId,first.snapshotId);
 await cacheRecord(DB,'history:BOX',history('BOX'));
 const fresh=await data.analysis({DB},'owner',{ticker:'MSFT'});
 assert.notEqual(fresh.snapshotId,first.snapshotId);
});
test('a cold cache-only screen uses the current shared annual publication without querying individual providers',async t=>{
 const DB=createLocalDatabase();t.after(()=>DB.close());let requests=0;
 await cacheRecord(DB,'history:VICR',history('VICR',1100));
 const embedded={schemaVersion:1,generatedAt:'2026-11-11',byTicker:{}};
 const published={...embedded,generatedAt:'2026-11-13',byTicker:{VICR:financial('VICR'),MSFT:financial('MSFT')}};
 const options={market:{loadHistory:offline},companyProvider:{company:offline},now:NOW,
  assets:{'data/fundamentals.json':JSON.stringify(embedded)},fetchImpl:async()=>{requests++;return Response.json(published);}};
 const initial=createMcpData(options);
 const cold=await initial.screen({DB},'owner',{universe:'explicit',tickers:['VICR']});
 assert.equal(requests,0);
 assert.equal(cold.results[0].fundamental.metrics.freeCashFlow.value,null);
 const warmed=await initial.analysis({DB},'owner',{ticker:'VICR'});
 assert.equal(warmed.fundamental.metrics.freeCashFlow.value,1.5e7);
 await cacheRecord(DB,'history:MSFT',history('MSFT',1100));
 const restarted=createMcpData(options);
 const screen=await restarted.screen({DB},'owner',{universe:'explicit',tickers:['MSFT']});
 const direct=await restarted.analysis({DB},'owner',{ticker:'MSFT'});
 assert.equal(requests,1);
 assert.equal(screen.results[0].snapshotId,direct.snapshotId);
 assert.equal(screen.results[0].fundamental.metrics.freeCashFlow.value,1.5e7);
});
test('SEC index access denial does not suppress permitted submissions; SEC 429 still blocks both hosts',async t=>{
 const DB=createLocalDatabase();t.after(()=>DB.close());let time=NOW,indexCalls=0,submissionCalls=0;
 const assets={'data/sec-tickers.json':{schemaVersion:1,companyTickers:{MSFT:{ticker:'MSFT',cik_str:1000}}}};
 const provider=createCompanyProvider({cache:createPersistentMarketCache(DB,{now:()=>time}),readAsset:async name=>assets[name]||null,DB,now:()=>time,fetchImpl:async url=>{time+=1000;if(String(url).includes('company_tickers.json')){indexCalls++;return new Response('',{status:403});}submissionCalls++;return Response.json({cik:1000,tickers:['MSFT'],sic:'7372',sicDescription:'Synthetic software'});}});
 assert.equal((await provider.classification('UNKNOWN')).metadata,null);
 const result=await provider.classification('MSFT');assert.equal(result.metadata.sic,'7372');assert.equal(indexCalls,1);assert.equal(submissionCalls,1);
 const DB2=createLocalDatabase();t.after(()=>DB2.close());let total=0;
 const throttled=createCompanyProvider({cache:createPersistentMarketCache(DB2,{now:()=>time}),readAsset:async name=>assets[name]||null,DB:DB2,now:()=>time,fetchImpl:async()=>{total++;time+=1000;return new Response('',{status:429});}});
 assert.equal((await throttled.classification('UNKNOWN')).metadata,null);assert.equal((await throttled.classification('MSFT')).metadata,null);assert.equal(total,1);
});
test('failed company accounts do not suppress independently verified classification',async()=>{
 const meta=metadata('VICR'),data=createMcpData({market:{loadHistory:async()=>history('VICR')},now:NOW,fetchImpl:offline,companyProvider:{identity:async()=>({type:'stock'}),company:offline,classification:async()=>({status:'verified',metadata:meta})}});
 const result=await data.analysis({},'owner',{ticker:'VICR'});assert.equal(result.identification.classification.sic,'3571');assert.equal(result.fundamental.score,null);assert(result.fundamental.errors.some(e=>e.code==='METRICS_UNAVAILABLE'));assert(!result.fundamental.errors.some(e=>e.code==='CLASSIFICATION_UNAVAILABLE'));
});
test('known issuer classification precedes company refresh and avoids an unnecessary global index request',async t=>{
 const DB=createLocalDatabase();t.after(()=>DB.close());let time=NOW;const urls=[];
 await cacheRecord(DB,'financial:MSFT',financial());
 const provider=createCompanyProvider({cache:createPersistentMarketCache(DB,{now:()=>time}),readAsset:async name=>name==='data/sec-tickers.json'?{companyTickers:{MSFT:{ticker:'MSFT',cik_str:1000}}}:null,now:()=>time,fetchImpl:async url=>{urls.push(String(url));time+=1000;if(String(url).includes('company_tickers'))return new Response('',{status:429});return Response.json({cik:1000,tickers:['MSFT'],sic:'7372',sicDescription:'Synthetic software'});}});
 const result=await provider.company('MSFT');assert.equal(result.issuerMetadata.sic,'7372');assert.equal(urls.length,1);assert.match(urls[0],/data.sec.gov\/submissions/);
});
test('scheduled classification repairs run even with fresh financial statements and preserve them on failure',async t=>{
 const DB=createLocalDatabase();t.after(()=>DB.close());const env={DB},data={portfolio:async()=>({status:'available',revision:1,holdings:[{ticker:'VICR'}]}),watchlists:async()=>({status:'available',revision:1,watchlists:[]})},provider={identity:async ticker=>({ticker,type:'stock'})};
 await cacheRecord(DB,'financial:VICR',financial('VICR'),NOW+7*86400000);await cacheRecord(DB,'history:VICR',history('VICR'),NOW+300000);
 let plan=await coveragePlan(env,'owner',data,provider,{now:NOW});assert.equal(plan.tickers[0].needsFinancial,false);assert.equal(plan.tickers[0].needsClassification,true);
 await acceptCoverageResults(env,'owner',{revision:plan.revision,offset:plan.offset,entries:[{ticker:'VICR',issuerMetadata:{source:'SEC submissions',cik:1000,tickers:['VICR'],sic:'3679',sicDescription:'Synthetic components'}}]},data,provider,{now:NOW});
 plan=await coveragePlan(env,'owner',data,provider,{now:NOW});assert.equal(plan.tickers[0].needsClassification,false);assert.equal(JSON.parse((await DB.prepare('SELECT payload FROM market_cache WHERE key=?').bind('financial:VICR').first()).payload).periodEnd,'2025-12-31');
});
test('website and actual MCP dispatch return the same persisted analysis, valid timestamps and protected read-only endpoints',async t=>{
 const DB=createLocalDatabase();t.after(()=>DB.close());
 await cacheRecord(DB,'financial:MSFT',financial());await cacheRecord(DB,'history:MSFT',history('MSFT',1600));await cacheRecord(DB,'issuer:MSFT',financial().issuerMetadata,NOW+30*86400000);
 const env={DB,...await generatePasswordSecrets('synthetic-analysis-password'),INVESTMENT_MCP_OWNER_EMAIL:'owner@example.com'},app=createApp({}, {authMode:'password',now:NOW,fetchImpl:offline}),origin='https://investment.example';
 assert.equal((await app.fetch(new Request(origin+'/api/stock-analysis?ticker=MSFT'),env)).status,401);
 const login=await app.fetch(new Request(origin+'/login',{method:'POST',headers:{Origin:origin,'content-type':'application/x-www-form-urlencoded'},body:'password=synthetic-analysis-password'}),env),Cookie=login.headers.get('set-cookie').split(';')[0];
 const read=async path=>{const response=await app.fetch(new Request(origin+path,{headers:{Cookie}}),env);assert.equal(response.status,200);return response.json();};
 const single=await read('/api/stock-analysis?ticker=MSFT'),screen=await read('/api/stock-screen?tickers=MSFT'),view=await read('/api/stock-analysis?ticker=MSFT&view=1');
 const mcp=await app.fetch(new Request(origin+'/mcp',{method:'POST',headers:{'content-type':'application/json','oai-authenticated-user-id':'owner','oai-authenticated-user-email':'owner@example.com'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_stock_analysis',arguments:{ticker:'MSFT'}}})}),env),value=(await mcp.json()).result.structuredContent;
 assert.equal(single.snapshotId,value.snapshotId);assert.equal(view.analysis.snapshotId,value.snapshotId);assert.equal(screen.results[0].snapshotId,value.snapshotId);assert.equal(screen.results[0].dataConfidence.value,value.dataConfidence.value);assert.equal(value.observation.quoteTimestamp,'2026-11-12T21:00:00.000Z');
 assert.equal((await app.fetch(new Request(origin+'/api/stock-screen?tickers=MSFT',{method:'POST',headers:{Cookie}}),env)).status,405);
 assert.equal((await DB.prepare('SELECT COUNT(*) n FROM portfolio_books').first()).n,0);assert.equal((await DB.prepare('SELECT COUNT(*) n FROM watchlists').first()).n,0);
});
