import test from 'node:test';
import assert from 'node:assert/strict';
import {matchesScreen,screenBatch,validateScreen} from '../server/stock-screening.mjs';
import {createMcpData} from '../server/mcp-data.mjs';
import {createLocalDatabase} from '../server/local-database.mjs';
const NOW=Date.parse('2026-11-13T12:00Z');
const row=(ticker='MSFT')=>({ticker,status:'available',identification:{companyName:ticker},fundamental:{score:70,metricCoverage:'18/21',metrics:{pe:{value:15},roic:{value:.2},fcfYield:{value:.05},dilution:{value:-.01}},comparisons:{pe:{peers:6}}},technical:{score:80,indicators:{latest:100,sma50:90,sma200:80,rsi14:60,oneMonth:.1,volatility:.2,averageDollarVolume:2e8}},dataConfidence:{value:80,stale:false},observation:{quoteTimestamp:'2026-11-12T21:00Z',financialRetrievedAt:'2026-11-12T10:00Z'},errors:[]});
test('combined numerical filters use consistent fractions, SMA conditions and mandatory finite inputs',()=>{
 const r=row();assert(matchesScreen(r,{min_fundamental:60,max_pe:20,min_roic:.15,min_fcf_yield:.04,max_share_dilution:0,min_technical:70,min_rsi:50,max_rsi:70,min_momentum:.05,max_volatility:.3,min_liquidity_usd:1e7,sma50:'above',sma200:'above',min_data_confidence:70,min_financial_coverage:.8,require_peers:true,max_data_age_days:7},NOW).matches);
 for(const key of ['max_ps','min_eps_growth','min_current_ratio'])assert(matchesScreen(r,{[key]:100},NOW).excludedMissing);
 r.fundamental.metrics.pe.value=null;assert(!matchesScreen(r,{max_pe:100},NOW).matches);
 r.dataConfidence.stale=true;assert(matchesScreen(r,{min_roic:0},NOW).excludedMissing);
 r.observation.financialRetrievedAt='2027-01-01';assert(matchesScreen(r,{max_data_age_days:10},NOW).excludedMissing);
});
test('sorting, result pagination, missing exclusions, empty sets and independent failures are deterministic',async()=>{
 const tickers=['Z','B','A','FAIL'];const analyze=async t=>{if(t==='FAIL')throw Error('private');return row(t);};
 const args={universe:'explicit',tickers,sort:'ticker',direction:'asc',limit:1};
 const first=await screenBatch(tickers,args,analyze,{now:NOW});assert.equal(first.results[0].ticker,'A');assert.equal(first.counts.excludedMissing,1);assert.equal(first.pagination.next.result_offset,1);
 const second=await screenBatch(tickers,{...args,...first.pagination.next},analyze,{now:NOW});assert.equal(second.results[0].ticker,'B');
 const empty=await screenBatch(tickers,{...args,filters:{min_technical:100}},analyze,{now:NOW});assert.equal(empty.results.length,0);assert.equal(empty.counts.excludedCriteria,3);
});
test('large universes process bounded batches and peer/financial exceptions cannot pass score filters',async()=>{
 const tickers=Array.from({length:250},(_,i)=>'T'+i);let calls=0,active=0,peak=0;
 const r=await screenBatch(tickers,{offset:20,batchSize:10},async t=>{calls++;peak=Math.max(peak,++active);await Promise.resolve();active--;const v=row(t);v.fundamental.score=null;return v;},{now:NOW});
 assert.equal(calls,10);assert(peak<=2);assert.equal(r.counts.notEvaluated,240);assert.equal(r.pagination.next.offset,30);
 const bank=row();bank.fundamental.score=null;bank.fundamental.comparisons={};assert(matchesScreen(bank,{min_fundamental:0,require_peers:true},NOW).excludedMissing);
});
test('malformed, impossible and nonfinite criteria fail validation',()=>{
 for(const args of [{filters:{bad:1}},{filters:{max_pe:null}},{filters:{min_data_confidence:101}},{filters:{min_financial_coverage:80}},{universe:'global'},{universe:'explicit'},{filters:{min_rsi:80,max_rsi:20}},{batchSize:30}])assert.throws(()=>validateScreen(args));
});
test('cached screening does not call providers or mutate portfolio/watchlists',async t=>{
 const DB=createLocalDatabase();t.after(()=>DB.close());let calls=0;
 const data=createMcpData({market:{loadHistory:()=>{calls++;throw Error('must not fetch');}},now:NOW,fetchImpl:async()=>{calls++;throw Error('must not fetch');}});
 const r=await data.screen({DB},'workspace',{universe:'explicit',tickers:['MSFT','VICR','TTWO'],filters:{min_fundamental:0}});
 assert.equal(calls,0);assert.equal(r.counts.excludedMissing,3);assert.deepEqual((await DB.prepare('SELECT * FROM portfolio_books').all()).results,[]);assert.deepEqual((await DB.prepare('SELECT * FROM watchlists').all()).results,[]);
});
