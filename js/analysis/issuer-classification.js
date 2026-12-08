const DAY=86400000;
export const canonicalSecTicker=ticker=>typeof ticker==='string'?ticker.toUpperCase().replace(/\.([AB])$/,'-$1'):'';
export function sicSector(sic) {
 const groups={'35':'Industrial and Commercial Machinery','36':'Electronic and Other Electrical Equipment','73':'Business Services'};
 const code=String(sic).slice(0,2);
 return groups[code]?'SIC '+code+' · '+groups[code]:'SIC major group '+code;
}
export function normalizeIssuerClassification(raw,{ticker,cik,verifiedAt=new Date().toISOString()}={}) {
 const expected=String(cik??'').replace(/^0+/,'');
 if(!/^\d{1,10}$/.test(expected)||String(raw?.cik??'').replace(/^0+/,'')!==expected||!Array.isArray(raw.tickers)||!/^\d{4}$/.test(String(raw.sic))||!Number.isFinite(Date.parse(verifiedAt)))return null;
 const listing=raw.tickers.findIndex(t=>canonicalSecTicker(t)===canonicalSecTicker(ticker));
 if(listing<0)return null;
 const address=raw.addresses?.business;
 const country=/^[A-Z]{2}$/.test(address?.countryCode||'')?address.countryCode:address?.isForeignLocation===0?'US':null;
 const exchange=raw.exchanges?.length===raw.tickers.length&&typeof raw.exchanges[listing]==='string'?raw.exchanges[listing].slice(0,100):null;
 return {cik:expected,ticker,companyName:typeof raw.name==='string'?raw.name.slice(0,200):null,sic:String(raw.sic),industry:typeof raw.sicDescription==='string'?raw.sicDescription.slice(0,200):null,exchange,country,sector:sicSector(raw.sic),source:'SEC submissions',sourceUrl:'https://data.sec.gov/submissions/CIK'+expected.padStart(10,'0')+'.json',taxonomy:'SEC SIC',level:'four-digit SIC industry',verificationStatus:'verified',verifiedAt:new Date(verifiedAt).toISOString(),tickers:raw.tickers.filter(t=>typeof t==='string').slice(0,100),businessComparability:'The SIC code identifies the reporting industry.'};
}
export function verifiedClassification(metadata,{now=Date.now(),maxAgeDays=90}={}) {
 const time=Date.parse(metadata?.verifiedAt);
 return ['SEC submissions','SEC filing index'].includes(metadata?.source)&&metadata.taxonomy==='SEC SIC'&&metadata.verificationStatus==='verified'&&/^\d{1,10}$/.test(String(metadata.cik))&&typeof metadata.ticker==='string'&&/^\d{4}$/.test(String(metadata.sic))&&Number.isFinite(time)&&time<=now&&now-time<=maxAgeDays*DAY?metadata:null;
}
