import {deriveFundamentals, rateFundamentals} from './fundamental-rating.js';
import {assessDataConfidence} from './data-confidence.js';

export function selectAnalysisPeers(record,rows=[]) {
  if(!record?.issuerMetadata?.sic)return [];
  const group=String(record.issuerMetadata.sic).slice(0,2);
  return rows.filter(row=>row.ticker!==record.ticker&&String(row.issuerMetadata?.sic).slice(0,2)===group).sort((a,b)=>a.ticker.localeCompare(b.ticker)).slice(0,40);
}

// Shared by the website and MCP. No model formulas or weights live in adapters.
export function analyzeCompany(item, snapshot, {now=Date.now()}={}) {
  const financial=snapshot?.byTicker?.[item.ticker] ?? null;
  const facts=deriveFundamentals(financial,item,{now});
  const peers=selectAnalysisPeers(financial,snapshot?.peers).map(row=>deriveFundamentals(row,{...row.analysisMarket,quote:row.analysisQuote,ticker:row.ticker},{now}));
  const etf=item.isFund || item.instrumentType==='ETF';
  const rating=rateFundamentals(facts,peers,{now});
  if(etf) Object.assign(rating,{score:null,label:'Not applicable',reasons:['Company fundamental ratings do not apply to ETFs.']});
  return {facts,rating,confidence:assessDataConfidence(item,{financial,now})};
}
