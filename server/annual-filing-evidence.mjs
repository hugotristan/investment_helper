import {FUNDAMENTAL_METRICS} from '../js/analysis/fundamentals.js';
import {growthRate} from '../js/analysis/fundamental-rating.js';

const DAY = 86400000;
const SOURCE = 'SEC annual filing';
const pointInTime = new Set(['cash','currentAssets','currentLiabilities','debt','equity','preferredStock','minorityInterest']);
const annual = new Set(['revenue','operatingIncome','netIncome','pretaxIncome','taxExpense','interestExpense','depreciation',
  'operatingCashFlow','capitalExpenditures','dilutedEPS','basicEPS','dilutedShares']);
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,10) === value;

export function withAnnualFilingEvidence(record, classification, catalog, now) {
  const ticker = classification?.ticker;
  const evidence = catalog?.issuers?.[ticker];
  const verifiedAt = Date.parse(catalog?.verifiedAt);
  if (!evidence || evidence.cik !== classification.cik || !(verifiedAt <= now) ||
      !/^[A-Z]{3}$/.test(evidence.currency) || (record && (record.ticker !== ticker || record.currency !== evidence.currency ||
        record.cik && String(record.cik).replace(/^0+/,'') !== evidence.cik))) return record;
  const filings = (evidence.filings || []).map(filing => {
    if (!['10-K','20-F'].includes(filing.form) || !date(filing.filed) || !date(filing.reportEnd) ||
        !(Date.parse(filing.reportEnd) < Date.parse(filing.filed) && Date.parse(filing.filed) <= verifiedAt) ||
        !/^\d{18}$/.test(filing.accession) || !/^[a-z0-9.-]+\.htm$/i.test(filing.document)) return null;
    return {...filing,url:`https://www.sec.gov/Archives/edgar/data/${evidence.cik}/${filing.accession}/${filing.document}`};
  });
  const latest = filings.filter(Boolean).sort((a,b)=>b.reportEnd.localeCompare(a.reportEnd))[0];
  if (!latest || record?.periodEnd > latest.reportEnd) return record;
  const split = evidence.splitBasis;
  const splitFiling = filings[split?.filing];
  const tradingDate=split?.tradingDate;
  const tradingDateValid=!tradingDate||date(tradingDate)&&Date.parse(tradingDate)-Date.parse(split.date)===DAY;
  const splitBasis = splitFiling && date(split.date) && split.date <= splitFiling.reportEnd && tradingDateValid &&
    Number.isInteger(split.numerator) && split.numerator>0 && Number.isInteger(split.denominator) && split.denominator>0 ?
    {date:split.date,tradingDate,numerator:split.numerator,denominator:split.denominator,url:splitFiling.url,filed:splitFiling.filed} : null;
  const byEnd = new Map();
  for (const year of evidence.years || []) {
    const filing = filings[year.filing];
    if (!filing || !date(year.end) || year.end>filing.reportEnd || Date.parse(filing.reportEnd)-Date.parse(year.end)>3*366*DAY ||
        (year.preSplit && !(splitBasis && filing.filed<splitBasis.date))) continue;
    const values={},sources={};
    for (const [key, reportedValue] of Object.entries(year.values || {})) {
      if ((!annual.has(key) && !pointInTime.has(key)) || !Number.isFinite(reportedValue) ||
          (key==='dilutedShares' && (!Number.isSafeInteger(reportedValue) || reportedValue<=0)) ||
          (['capitalExpenditures','debt','preferredStock','minorityInterest'].includes(key) && reportedValue<0)) continue;
      const shareMetric=key==='dilutedShares'||key==='dilutedEPS'||key==='basicEPS';
      const adjustment=year.preSplit&&shareMetric?splitBasis.numerator/splitBasis.denominator:1;
      values[key]=key==='dilutedShares'?reportedValue*adjustment:reportedValue/adjustment;
      const basis=shareMetric&&splitBasis&&(year.preSplit||filing.filed>=splitBasis.filed)?splitBasis:undefined;
      sources[key]=[{provider:SOURCE,unit:key==='dilutedShares'?'shares':key.endsWith('EPS')?evidence.currency+'/shares':evidence.currency,
        end:year.end,filed:filing.filed,url:filing.url,tag:key,value:reportedValue,accountingNote:evidence.notes?.[key],splitBasis:basis}];
    }
    if (Number.isFinite(values.operatingCashFlow) && Number.isFinite(values.capitalExpenditures)) {
      values.freeCashFlow=values.operatingCashFlow-values.capitalExpenditures;
      sources.freeCashFlow=[...sources.operatingCashFlow,...sources.capitalExpenditures];
    }
    byEnd.set(year.end,{end:year.end,currency:evidence.currency,periodType:'annual',values,sources});
  }
  const current=byEnd.get(latest.reportEnd);
  if(!current)return record;
  const complete=Number.isFinite(current.values.revenue);
  // Partial evidence such as a split disclosure requires matching accounts.
  if (!complete && record?.periodEnd!==latest.reportEnd) return record;
  const history=[];
  for (const row of record?.annualHistory || []) {
    if(row.currency!==evidence.currency || !['annual','provider_12M'].includes(row.periodType) ||
      !date(row.end) || row.end>latest.reportEnd)continue;
    // Historical sections without filing evidence are kept on their original basis.
    if (!byEnd.has(row.end)) {history.push(row);continue;}
    const audited=byEnd.get(row.end);
    byEnd.set(row.end,{...audited,values:{...row.values,...audited.values},sources:{...row.sources,...audited.sources}});
  }
  const rows=[...history,...byEnd.values()].sort((a,b)=>a.end.localeCompare(b.end)).slice(-6);
  const selected=byEnd.get(latest.reportEnd), metrics={...record?.metrics},metricSources={...record?.metricSources};
  for(const key of FUNDAMENTAL_METRICS){
    const annualKey=key==='totalDebt'?'debt':key;
    if(!Number.isFinite(selected.values[annualKey]))continue;
    metrics[key]=selected.values[annualKey];
    metricSources[key]=selected.sources[annualKey];
  }
  const prior=rows.filter(row=>row.periodType===selected.periodType && Date.parse(selected.end)-Date.parse(row.end)>=335*DAY &&
    Date.parse(selected.end)-Date.parse(row.end)<=400*DAY).at(-1);
  for (const key of ['revenue','netIncome','operatingCashFlow','freeCashFlow']) {
    const name=key+'Growth';
    const audited=selected.sources[key]?.some(source=>source.provider===SOURCE)||prior?.sources[key]?.some(source=>source.provider===SOURCE);
    if(!audited)continue;
    metrics[name]=growthRate(selected.values[key],prior?.values[key]);
    metricSources[name]=metrics[name]===null?[]:[...selected.sources[key],...(prior?.sources[key]||[])];
  }
  return {...record,ticker,cik:evidence.cik,companyName:classification.companyName,available:true,
    provider:complete?SOURCE:record.provider,currency:evidence.currency,periodEnd:selected.end,periodType:'annual',
    retrievedAt:complete&&(!record||Date.parse(record.retrievedAt)<verifiedAt)?catalog.verifiedAt:record.retrievedAt,issuerMetadata:classification,
    annualHistory:rows,historyVersion:1,historyOrigin:'filing_evidence',filingEvidenceAt:catalog.verifiedAt,metrics,metricSources,
    sourceSnapshots:[...(record?.sourceSnapshots||[]),{provider:SOURCE,periodEnd:latest.reportEnd,retrievedAt:catalog.verifiedAt,url:latest.url}]};
}
