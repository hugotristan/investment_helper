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
    let reason=!classification?'SUBJECT_CLASSIFICATION_UNAVAILABLE':!meta?'PEER_CLASSIFICATION_UNAVAILABLE':meta.sic!==classification.sic?'DIFFERENT_SIC_INDUSTRY':seen.has(identity)?'DUPLICATE_ISSUER':!row.available?'METRICS_UNAVAILABLE':row.stale||!Number.isFinite(Date.parse(row.retrievedAt))||Date.parse(row.retrievedAt)>now||now-Date.parse(row.retrievedAt)>10*86400000?'METRICS_STALE':!Number.isFinite(Date.parse(row.periodEnd))||Math.abs(Date.parse(row.periodEnd)-Date.parse(record.periodEnd))>400*86400000?'INCOMPARABLE_REPORTING_PERIOD':Date.parse(row.periodEnd)>now||now-Date.parse(row.periodEnd)>550*86400000?'STALE_FINANCIAL_REPORTING':null;
    if(reason){excluded.push({ticker:row.ticker,reason});continue;}seen.add(identity);
    if(peers.length<40)peers.push(row);else excluded.push({ticker:row.ticker,reason:'BOUNDED_PEER_LIMIT'});
  }
  return {peers,excluded,classification,taxonomy:'SEC SIC',matchingRule:'Exact verified four-digit SIC; not two-digit sector proximity',limitation:'SIC is an activity-class proxy; product mix, geography and business-model differences still require research.'};
}
export const selectAnalysisPeers=(record,rows=[],options={})=>peerSelection(record,rows,options).peers;

// Shared by the website and MCP. No model formulas or weights live in adapters.
export function analyzeCompany(item, snapshot, {now=Date.now()}={}) {
  const financial=snapshot?.byTicker?.[item.ticker] ?? null;
  const facts=deriveFundamentals(financial,item,{now});
  const selection=peerSelection(financial,snapshot?.peers,{now});
  selection.excluded=[...(snapshot?.peerExclusions||[]),...selection.excluded];
  const peers=selection.peers.map(row=>deriveFundamentals(row,{...row.analysisMarket,quote:row.analysisQuote,ticker:row.ticker},{now}));
  const etf=item.isFund || item.instrumentType==='ETF';
  const rating=rateFundamentals(facts,peers,{now});
  if(etf) Object.assign(rating,{score:null,label:'Not applicable',reasons:['Company fundamental ratings do not apply to ETFs.']});
  return {facts,rating,selection,confidence:assessDataConfidence(item,{financial,now})};
}
