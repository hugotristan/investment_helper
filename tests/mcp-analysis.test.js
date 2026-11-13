import test from 'node:test';
import assert from 'node:assert/strict';
import {stockAnalysis} from '../server/stock-analysis.mjs';
import {analyzeCompany,selectAnalysisPeers} from '../js/analysis/stock-analysis.js';
import {scoreSeries} from '../js/analysis/scoring-core.js';
import {normalizeStockHistory} from '../js/data/stock-history.js';
import {renderFundamentalRating} from '../js/features/fundamental-rating.js';
import {createMcpHandler} from '../server/mcp.mjs';
import {createMcpData} from '../server/mcp-data.mjs';
import {ApiError} from '../server/request-body.mjs';
export const NOW=Date.parse('2026-11-13T12:00Z');
export function history(ticker='MSFT') {
 const prices=Array.from({length:400},(_,i)=>({date:new Date(NOW-(401-i)*86400000).toISOString(),close:100+i/10,high:102+i/10,low:98+i/10,volume:1e6}));
 return {ticker,currency:'USD',source:'Yahoo Finance chart',instrumentType:'EQUITY',prices,splits:[],splitsComplete:true,quote:{ticker,currency:'USD',price:140,marketCap:1e9,quoteTime:'2026-11-12T21:00Z',source:'Yahoo Finance chart'}};
}
export function financial(ticker='MSFT') {
 const values={revenue:1e8,netIncome:1e7,operatingIncome:2e7,freeCashFlow:1.5e7,operatingCashFlow:2e7,debt:5e7,cash:2e7,currentAssets:2e8,currentLiabilities:1e8,equity:1e8,taxExpense:4e6,pretaxIncome:2e7,depreciation:5e6,interestExpense:5e6,dilutedEPS:10,dilutedShares:1e6,preferredStock:0,minorityInterest:0};
 const annualHistory=Array.from({length:6},(_,i)=>{const end=`${2020+i}-12-31`;return {end,periodType:'annual',currency:'USD',values:{...values},sources:Object.fromEntries(Object.keys(values).map(k=>[k,[{provider:'SEC companyfacts',end,unit:k==='dilutedEPS'?'USD/shares':k==='dilutedShares'?'shares':'USD'}]]))};});
 return {ticker,available:true,currency:'USD',periodEnd:'2025-12-31',provider:'SEC companyfacts',retrievedAt:'2026-11-12T12:00Z',historyVersion:1,annualHistory,metrics:values,issuerMetadata:{source:'SEC submissions',sic:'3571',industry:'Computer equipment',verifiedAt:'2026-11-12T12:00Z'}};
}
export const snapshot=ticker=>({byTicker:{[ticker]:financial(ticker)},peers:Array.from({length:6},(_,i)=>({...financial('P'+i),analysisQuote:history('P'+i).quote,analysisMarket:{splitsComplete:true,splits:[],splitHistoryFrom:'2019-01-01'}}))});
test('VICR, TTWO and MSFT MCP scores exactly match shared website calculations and display',()=>{
 for(const ticker of ['VICR','TTWO','MSFT']) {
  const raw=history(ticker),s=snapshot(ticker),h=normalizeStockHistory(raw,ticker,{now:NOW});
  // scoreSeries accepts headlines as its second argument.
  const scored=scoreSeries({...h,splitHistoryFrom:h.prices[0].date},[],{now:NOW});
  const web=analyzeCompany(scored,s,{now:NOW}),mcp=stockAnalysis(ticker,raw,s,{now:NOW});
  assert.equal(mcp.technical.score,scored.score);assert.equal(mcp.fundamental.score,web.rating.score);assert.equal(mcp.dataConfidence.value,web.confidence.value);
  assert.match(renderFundamentalRating(scored,s,{now:NOW}),new RegExp(web.rating.score===null?'Insufficient Data':web.rating.score+'/100'));
  assert.deepEqual(mcp.fundamental.categories,web.rating.categories);assert.equal(mcp.modelVersions.technical,scored.scoreVersion);
 }
});
test('missing peers, negative earnings, stale/missing history, ETFs and banks remain explicit',()=>{
 const s=snapshot('MSFT');s.peers=[];
 let r=stockAnalysis('MSFT',history(),s,{now:NOW});assert.equal(r.fundamental.score,null);assert.equal(r.fundamental.errors[0].code,'INSUFFICIENT_COVERAGE');
 s.byTicker.MSFT.annualHistory.at(-1).values.dilutedEPS=-2;r=stockAnalysis('MSFT',history(),s,{now:NOW});assert.equal(r.fundamental.metrics.pe.value,null);
 for(const raw of [null,{...history(),prices:history().prices.map(p=>({...p,date:new Date(Date.parse(p.date)-30*86400000).toISOString()}))}]) assert.equal(stockAnalysis('MSFT',raw,s,{now:NOW}).technical.score,null);
 assert.equal(stockAnalysis('MSFT',{...history(),instrumentType:'ETF'},s,{now:NOW}).fundamental.score,null);
 s.byTicker.MSFT.issuerMetadata.sic='6021';assert.equal(stockAnalysis('MSFT',history(),s,{now:NOW}).fundamental.errors[0].code,'UNSUPPORTED_FINANCIAL_MODEL');
});
test('analysis requires owner authentication, validates options and bounds request bursts',async()=>{
 const handler=createMcpHandler({data:{analysis:async()=>({status:'available'})},now:NOW});
 const env={INVESTMENT_MCP_OWNER_EMAIL:'owner@example.com',DB:{prepare:()=>({bind:()=>({first:async()=>({user_id:'workspace'})})})}};
 const request=(headers={})=>new Request('https://example.com/mcp',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'get_stock_analysis',arguments:{ticker:'MSFT'}}})});
 assert.equal((await handler(request(),env)).status,401);
 let result;for(let i=0;i<21;i++)result=await (await handler(request({'oai-authenticated-user-id':'owner','oai-authenticated-user-email':'owner@example.com'}),env)).json();
 assert.equal(result.result.structuredContent.errors[0].code,'RATE_LIMITED');
});
test('provider rate limits remain structured while independent financial results survive',async()=>{
 const data=createMcpData({market:{loadHistory:async()=>{throw new ApiError(429,'PROVIDER_RATE_LIMITED','Yahoo returned HTTP 429.');}},assets:{'data/fundamentals.json':JSON.stringify({schemaVersion:1,generatedAt:'2026-11-12T12:00Z',...snapshot('MSFT')})},now:NOW,fetchImpl:async()=>{throw Error('synthetic provider outage');}});
 const result=await data.analysis({},'workspace',{ticker:'MSFT'});assert(result.errors.some(e=>e.code==='PROVIDER_RATE_LIMITED'));assert.equal(result.fundamental.metrics.freeCashFlow.value,1.5e7);assert.equal(result.technical.score,null);
});
test('website, single-stock analysis and screening select the same deterministic bounded peer universe',()=>{
 const record=financial('MSFT'),rows=Array.from({length:60},(_,i)=>financial('P'+String(i).padStart(2,'0')));
 const first=selectAnalysisPeers(record,rows),second=selectAnalysisPeers(record,[...rows].reverse());assert.equal(first.length,40);assert.deepEqual(first,second);
 const raw=history(),a=stockAnalysis('MSFT',raw,{byTicker:{MSFT:record},peers:rows},{now:NOW}),b=stockAnalysis('MSFT',raw,{byTicker:{MSFT:record},peers:first},{now:NOW});assert.deepEqual(a.fundamental,b.fundamental);
});
