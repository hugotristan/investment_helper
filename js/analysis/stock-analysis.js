import {deriveFundamentals, rateFundamentals} from './fundamental-rating.js';
import {assessDataConfidence} from './data-confidence.js';
import {verifiedClassification,canonicalSecTicker} from './issuer-classification.js';

export function peerSelection(record,rows=[],{now=Date.now()}={}) {
  const valid=row=>{const m=verifiedClassification(row?.issuerMetadata,{now});return m&&canonicalSecTicker(m.ticker)===canonicalSecTicker(row?.ticker)&&(!row.cik||String(row.cik).replace(/^0+/,'')===m.cik)?m:null;};
  const classification=valid(record),excluded=[],seen=new Set([classification?.cik||record?.cik||record?.ticker]);
  const peers=[];
  for(const row of [...rows].sort((a,b)=>String(a.ticker).localeCompare(String(b.ticker)))) {
    if(row.ticker===record?.ticker)continue;
    const meta=valid(row),identity=meta?.cik||row.cik||row.ticker;
    let reason;
    if (!classification) reason='SUBJECT_CLASSIFICATION_UNAVAILABLE';
    else if (!meta) reason='PEER_CLASSIFICATION_UNAVAILABLE';
    else if (meta.sic!==classification.sic) reason='DIFFERENT_SIC_INDUSTRY';
    else if (classification.source==='SEC filing index' && !classification.comparableActivities?.some(peer=>peer.ticker===row.ticker)) reason='COMPARABLE_ACTIVITY_UNVERIFIED';
    else if (seen.has(identity)) reason='DUPLICATE_ISSUER';
    else if (!row.available) reason='METRICS_UNAVAILABLE';
    else if (row.stale||!Number.isFinite(Date.parse(row.retrievedAt))||Date.parse(row.retrievedAt)>now||now-Date.parse(row.retrievedAt)>10*86400000) reason='METRICS_STALE';
    else if (!Number.isFinite(Date.parse(record.periodEnd))||!Number.isFinite(Date.parse(row.periodEnd))||Math.abs(Date.parse(row.periodEnd)-Date.parse(record.periodEnd))>400*86400000) reason='INCOMPARABLE_REPORTING_PERIOD';
    else if (Date.parse(row.periodEnd)>now||now-Date.parse(row.periodEnd)>550*86400000) reason='STALE_FINANCIAL_REPORTING';
    if(reason){excluded.push({ticker:row.ticker,reason});continue;}seen.add(identity);
    if(peers.length<40)peers.push(row);else excluded.push({ticker:row.ticker,reason:'BOUNDED_PEER_LIMIT'});
  }
  return {peers,excluded,classification,taxonomy:'SEC SIC',matchingRule:'Exact four-digit SEC SIC with documented product overlap for filing-sourced cohorts',limitation:'Peer comparisons reflect overlapping activities. Product mix, geography and operating models can differ.'};
}
export const selectAnalysisPeers=(record,rows=[],options={})=>peerSelection(record,rows,options).peers;

// Shared by the website and MCP. No model formulas or weights live in adapters.
export function analyzeCompany(item, snapshot, {now=Date.now()}={}) {
  const financial=snapshot?.byTicker?.[item.ticker] ?? null;
  const facts=deriveFundamentals(financial,item,{now});
  const selection=peerSelection(financial,snapshot?.peers,{now});
  selection.excluded=[...(snapshot?.peerExclusions||[]),...selection.excluded];
  const peers=selection.peers.map(row=>deriveFundamentals(row,{...row.analysisMarket,quote:row.analysisQuote,ticker:row.ticker},{now}));
  selection.metricCoverage = Object.fromEntries(peers.map(peer=>[peer.ticker,
    Object.values(peer.metrics).filter(metric=>Number.isFinite(metric.value)).map(metric=>metric.key)]));
  const etf=item.isFund || item.instrumentType==='ETF';
  const rating=rateFundamentals(facts,peers,{now});
  if(etf) Object.assign(rating,{score:null,label:'Not applicable',reasons:['Company fundamental ratings do not apply to ETFs.']});
  return {facts,rating,selection,confidence:assessDataConfidence(item,{financial,now})};
}
