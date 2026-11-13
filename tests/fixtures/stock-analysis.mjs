export const NOW=Date.parse('2026-11-13T12:00:00Z');
export function history(ticker='MSFT',count=400) {
 const prices=Array.from({length:count},(_,i)=>({date:new Date(NOW-(count+1-i)*86400000).toISOString(),close:100+i/10,high:102+i/10,low:98+i/10,volume:1e6}));
 return {ticker,currency:'USD',source:'Yahoo Finance chart',instrumentType:'EQUITY',prices,splits:[],splitsComplete:true,quote:{ticker,currency:'USD',price:140,marketCap:1e9,quoteTime:'2026-11-12T21:00:00.000Z',source:'Yahoo Finance quote'}};
}
export function financial(ticker='MSFT') {
 const cik=String([...ticker].reduce((n,c)=>n*31+c.charCodeAt(0),1)%1000000000);
 const values={revenue:1e8,netIncome:1e7,operatingIncome:2e7,freeCashFlow:1.5e7,operatingCashFlow:2e7,capitalExpenditures:5e6,debt:5e7,cash:2e7,currentAssets:2e8,currentLiabilities:1e8,equity:1e8,taxExpense:4e6,pretaxIncome:2e7,depreciation:5e6,interestExpense:5e6,dilutedEPS:10,dilutedShares:1e6,preferredStock:0,minorityInterest:0};
 const annualHistory=Array.from({length:6},(_,i)=>{const end=`${2020+i}-12-31`;return {end,periodType:'annual',currency:'USD',values:{...values},sources:Object.fromEntries(Object.keys(values).map(k=>[k,[{provider:'SEC companyfacts',end,unit:k==='dilutedEPS'?'USD/shares':k==='dilutedShares'?'shares':'USD'}]]))};});
 return {ticker,cik,available:true,currency:'USD',periodEnd:'2025-12-31',provider:'SEC companyfacts',retrievedAt:'2026-11-12T12:00:00Z',historyVersion:1,annualHistory,metrics:values,issuerMetadata:{ticker,cik,source:'SEC submissions',taxonomy:'SEC SIC',verificationStatus:'verified',sic:'3571',industry:'Computer equipment',verifiedAt:'2026-11-12T12:00:00Z'}};
}
export const snapshot=ticker=>({schemaVersion:1,generatedAt:'2026-11-12T12:00:00Z',byTicker:{[ticker]:financial(ticker)},peers:Array.from({length:6},(_,i)=>({...financial('P'+i),analysisQuote:history('P'+i).quote,analysisMarket:{splitsComplete:true,splits:[],splitHistoryFrom:'2020-01-01'}}))});
