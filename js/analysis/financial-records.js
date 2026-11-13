// Canonical selection for legacy metrics, annual analysis and cache-only screens.
// Only original dated provider observations are merged, never inferred values.
export function upgradeFinancialRecord(record) {
 if(!record?.available)return record;
 const rows=new Map((record.annualHistory||[]).map(row=>[row.end,{...row,values:{...row.values},sources:{...row.sources}}]));
 const aliases={totalDebt:'debt',revenue:'revenue',netIncome:'netIncome',operatingCashFlow:'operatingCashFlow',capitalExpenditures:'capitalExpenditures',freeCashFlow:'freeCashFlow',dilutedEPS:'dilutedEPS'};
 for(const [metric,sources]of Object.entries(record.metricSources||{}))for(const source of sources||[]) {
  const key=aliases[metric]||({'annualTotalRevenue':'revenue','annualNetIncome':'netIncome','annualOperatingCashFlow':'operatingCashFlow','annualCapitalExpenditure':'capitalExpenditures','annualFreeCashFlow':'freeCashFlow','annualDilutedEPS':'dilutedEPS','annualTotalDebt':'debt'})[source.tag];
  const unit=key==='dilutedEPS'?record.currency+'/shares':record.currency;
  if(!key||!Number.isFinite(source.value)||source.unit!==unit||!/^\d{4}-\d{2}-\d{2}$/.test(source.end)||Date.parse(source.end)>Date.parse(record.retrievedAt))continue;
  const duration=(Date.parse(source.end)-Date.parse(source.start))/86400000+1;
  const periodType=source.periodType==='12M'?'provider_12M':duration>=335&&duration<=400?'annual':null;
  if(!periodType&&key!=='debt')continue;
  const existing=rows.get(source.end),type=periodType||existing?.periodType;
  if(!type||existing&&existing.periodType!==type)continue;
  const row=existing||{end:source.end,start:source.start||null,currency:record.currency,periodType:type,fiscalYear:null,values:{},sources:{}};
  if(!Object.hasOwn(row.values,key)){row.values[key]=key==='capitalExpenditures'?Math.abs(source.value):source.value;row.sources[key]=[source];rows.set(row.end,row);}
 }
 for(const row of rows.values()) {
  if(!Object.hasOwn(row.values,'freeCashFlow')&&Number.isFinite(row.values.operatingCashFlow)&&Number.isFinite(row.values.capitalExpenditures)&&row.values.capitalExpenditures>=0) {
   const a=row.sources.operatingCashFlow?.[0],b=row.sources.capitalExpenditures?.[0];
   if(a&&b&&a.start===b.start&&a.end===b.end){row.values.freeCashFlow=row.values.operatingCashFlow-row.values.capitalExpenditures;row.sources.freeCashFlow=[...row.sources.operatingCashFlow,...row.sources.capitalExpenditures];}
  }
 }
 return {...record,annualHistory:[...rows.values()].sort((a,b)=>a.end.localeCompare(b.end)).slice(-6),historyVersion:1,...(!record.annualHistory?.length?{historyOrigin:'legacy_source_reconstruction'}:{})};
}
export function selectFinancialRecord(ticker,records,{now=Date.now()}={}) {
 const valid=records.filter(r=>r?.ticker===ticker&&r.available&&(!r.periodType||['12M','annual'].includes(r.periodType))&&/^[A-Z]{3}$/.test(r.currency||'')&&Number.isFinite(Date.parse(r.retrievedAt))&&Date.parse(r.retrievedAt)<=now&&Number.isFinite(Date.parse(r.periodEnd))&&Date.parse(r.periodEnd)<=now).map(upgradeFinancialRecord);
 if(!valid.length)return null;
 const ordered=valid.sort((a,b)=>String(b.periodEnd).localeCompare(String(a.periodEnd))||Date.parse(b.retrievedAt)-Date.parse(a.retrievedAt));
 const preferred=ordered[0],rows=new Map();
 // Same-provider/currency annual periods can supplement missing concepts.
 // Conflicting reported values always retain the selected latest source.
 for(const record of [...ordered].reverse().filter(r=>r.provider===preferred.provider&&r.currency===preferred.currency))for(const row of record.annualHistory||[]) {
  const existing=rows.get(row.end);
  rows.set(row.end,existing&&existing.periodType===row.periodType?{...row,values:{...existing.values,...row.values},sources:{...existing.sources,...row.sources}}:row);
 }
 const metadata=ordered.find(r=>r.issuerMetadata&&(!preferred.cik||!r.issuerMetadata.cik||String(preferred.cik)===String(r.issuerMetadata.cik)))?.issuerMetadata;
 return {...preferred,annualHistory:[...rows.values()].sort((a,b)=>a.end.localeCompare(b.end)).slice(-6),sourceSnapshots:ordered.map(r=>({provider:r.provider,periodEnd:r.periodEnd,retrievedAt:r.retrievedAt})),...(metadata?{issuerMetadata:metadata}:{})};
}
