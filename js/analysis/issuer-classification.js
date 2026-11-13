const DAY=86400000;
export const canonicalSecTicker=ticker=>typeof ticker==='string'?ticker.toUpperCase().replace(/\.([AB])$/,'-$1'):'';
export function normalizeIssuerClassification(raw,{ticker,cik,verifiedAt=new Date().toISOString()}={}) {
 const expected=String(cik??'').replace(/^0+/,'');
 if(!/^\d{1,10}$/.test(expected)||String(raw?.cik??'').replace(/^0+/,'')!==expected||!Array.isArray(raw.tickers)||!raw.tickers.some(t=>canonicalSecTicker(t)===canonicalSecTicker(ticker))||!/^\d{4}$/.test(String(raw.sic))||!Number.isFinite(Date.parse(verifiedAt)))return null;
 return {cik:expected,ticker,companyName:typeof raw.name==='string'?raw.name.slice(0,200):null,sic:String(raw.sic),industry:typeof raw.sicDescription==='string'?raw.sicDescription.slice(0,200):null,source:'SEC submissions',sourceUrl:'https://data.sec.gov/submissions/CIK'+expected.padStart(10,'0')+'.json',taxonomy:'SEC SIC',level:'four-digit SIC industry',verificationStatus:'verified',verifiedAt:new Date(verifiedAt).toISOString(),tickers:raw.tickers.filter(t=>typeof t==='string').slice(0,100),businessComparability:'Same SIC activity class is a screening proxy, not proof of identical products or business models.'};
}
export function verifiedClassification(metadata,{now=Date.now(),maxAgeDays=90}={}) {
 const time=Date.parse(metadata?.verifiedAt);
 return metadata?.source==='SEC submissions'&&metadata.taxonomy==='SEC SIC'&&metadata.verificationStatus==='verified'&&/^\d{1,10}$/.test(String(metadata.cik))&&typeof metadata.ticker==='string'&&/^\d{4}$/.test(String(metadata.sic))&&Number.isFinite(time)&&time<=now&&now-time<=maxAgeDays*DAY?metadata:null;
}
