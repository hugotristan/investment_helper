import assert from 'node:assert/strict';
import test from 'node:test';
import {readFile} from 'node:fs/promises';
import {deriveFundamentals,rateFundamentals,FUNDAMENTAL_MODEL} from '../js/analysis/fundamental-rating.js';
import {EXCHANGE_RATE_SOURCE,EXCHANGE_RATE_SOURCE_URL} from '../js/data/exchange-rate.js';
import {readIssuerEvidence,quoteWithMarketCap,valuationQuote} from '../server/issuer-evidence.mjs';
import {withAnnualFilingEvidence} from '../server/annual-filing-evidence.mjs';
import {financial} from './fixtures/stock-analysis.mjs';

const now=Date.parse('2026-12-08T15:00:00Z');
const catalog=JSON.parse(await readFile(new URL('../data/annual-filing-evidence.json',import.meta.url)));
const issuerCatalog=JSON.parse(await readFile(new URL('../data/issuer-evidence.json',import.meta.url)));
const issuers=readIssuerEvidence(issuerCatalog,now);
const splits={splits:[],splitsComplete:true,splitHistoryFrom:'2021-12-01'};
const fx={schemaVersion:1,base:'USD',quote:'EUR',rate:.92,date:'2026-12-07',retrievedAt:'2026-12-07T18:00:00Z',
  source:EXCHANGE_RATE_SOURCE,sourceUrl:EXCHANGE_RATE_SOURCE_URL};
const marketQuote=ticker=>({ticker,currency:'USD',exchange:'NYSE',price:100,quoteTime:'2026-12-07T21:00:00Z'});

test('audited BOX and SAP histories recover margins, valuations and growth with their source dates',()=>{
  const box=withAnnualFilingEvidence(null,issuers.get('BOX'),catalog,now);
  const sap=withAnnualFilingEvidence(null,issuers.get('SAP'),catalog,now);
  assert.equal(box.metrics.revenue,1177253000);
  assert.equal(box.metrics.freeCashFlow,315202000);
  assert.equal(box.metricSources.freeCashFlow.length,2);
  assert.equal(box.metricSources.revenue[0].filed,'2026-03-09');
  assert.equal(sap.metrics.revenue,36800000000);
  assert.equal(sap.metrics.freeCashFlow,8417000000);
  const boxQuote=quoteWithMarketCap({...splits,instrumentType:'EQUITY',prices:[{date:'2021-12-01'}],quote:marketQuote('BOX')},issuers.get('BOX'),now);
  const boxFacts=deriveFundamentals(box,{...splits,quote:boxQuote},{now});
  assert.equal(boxFacts.metrics.ps.value,13821349700/1177253000);
  assert.equal(boxFacts.metrics.roic.value,null);
  const sapQuote=valuationQuote(marketQuote('SAP'),sap,fx,now);
  const sapFacts=deriveFundamentals(sap,{...splits,valuationQuote:sapQuote},{now});
  assert.equal(sapFacts.metrics.pe.value,92/6.1);
  assert.equal(sapFacts.metrics.ps.value,null);
  assert.equal(sapFacts.metrics.epsGrowth.value,6.1/2.65-1);
  assert.equal(sapFacts.metrics.revenueCagr.value,(36800/29520)**(1/3)-1);
  for(const invalid of [{...fx,date:'2026-12-08',retrievedAt:'2026-12-08T14:00:00Z'},{...fx,source:'Unknown'}])
    assert.equal(valuationQuote(marketQuote('SAP'),sap,invalid,now),null);
  assert.equal(valuationQuote({...marketQuote('SAP'),exchange:'XETRA'},sap,fx,now),null);
});

test('historical cutoffs, CIKs, currencies and newer fiscal periods are enforced',()=>{
  const issuer=issuers.get('BOX');
  assert.equal(withAnnualFilingEvidence(null,issuer,catalog,Date.parse('2026-12-07')),null);
  assert.equal(withAnnualFilingEvidence(null,{...issuer,cik:'9'},catalog,now),null);
  const changed={...financial('BOX'),cik:issuer.cik,currency:'EUR'};
  assert.equal(withAnnualFilingEvidence(changed,issuer,catalog,now),changed);
  const newer={...changed,currency:'USD',periodEnd:'2027-01-31'};
  assert.equal(withAnnualFilingEvidence(newer,issuer,catalog,now),newer);
  const old=withAnnualFilingEvidence(null,issuer,catalog,now+11*86400000);
  assert.equal(deriveFundamentals(old,{}, {now:now+11*86400000}).stale,true);
});

test('NOW annual EPS and dilution use the issuer-documented stock split exactly once',()=>{
  const issuer=issuers.get('NOW');
  const source={...financial('NOW'),cik:issuer.cik,currency:'USD',retrievedAt:'2026-12-08T10:00:00Z'};
  const record=withAnnualFilingEvidence(source,issuer,catalog,now);
  const day={date:'2025-12-18T14:30:00Z',numerator:5,denominator:1};
  const facts=deriveFundamentals(record,{...splits,splits:[day]},{now});
  assert.equal(record.annualHistory.find(r=>r.end==='2022-12-31').values.dilutedShares,1017675000);
  assert.equal(facts.metrics.epsGrowth.value,1.67/1.37-1);
  assert.equal(facts.metrics.epsCagr.value,(1.67/.32)**(1/3)-1);
  assert(Number.isFinite(facts.metrics.dilution.value));
  assert.equal(deriveFundamentals(record,{...splits,splits:[{...day,numerator:10}]},{now}).metrics.dilution.value,null);
  assert.equal(deriveFundamentals(record,{...splits,splits:[{...day,date:'2025-12-19'}]},{now}).metrics.dilution.value,null);
});

test('five peers still need five observations per metric and the established coverage gates',()=>{
  const asset={...financial(),retrievedAt:'2026-12-08T12:00:00Z'};
  const base=deriveFundamentals(asset,{...splits,quote:{...marketQuote('MSFT'),marketCap:1000000000}},{now});
  const peers=Array.from({length:5},(_,i)=>({...base,ticker:'PEER'+i}));
  assert.equal(rateFundamentals(base,peers,{now}).coverage,1);
  const incomplete={...peers[0],metrics:{...peers[0].metrics,pe:{value:null},ps:{value:null},evEbitda:{value:null},fcfYield:{value:null}}};
  const result=rateFundamentals(base,[incomplete,...peers.slice(1)],{now});
  assert.equal(result.peerCount,5);
  assert.equal(result.categories.valuation.coverage,0);
  assert.equal(result.score,null);
  assert.equal(FUNDAMENTAL_MODEL.minimumCoverage,.75);
});
