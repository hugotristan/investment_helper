import {createSecFetcher} from './update-fundamentals.mjs';
import {createYahooPriceFetcher} from './update-prices.mjs';
import {createYahooFetcher} from './yahoo-fundamentals.mjs';
import {publishCoverageBatch} from './coverage-batch.mjs';
const origin='https://investment-helper.ingrvi.chatgpt.site';
const oidcURL=new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
if(oidcURL.protocol!=='https:'||!oidcURL.hostname.endsWith('.actions.githubusercontent.com'))throw Error('GitHub identity endpoint unavailable');
let token,until=0;
async function call(path,body){
  if(!token||Date.now()>until){oidcURL.searchParams.set('audience',origin);const r=await fetch(oidcURL,{headers:{Authorization:`Bearer ${process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN}`},signal:AbortSignal.timeout(10000)});if(!r.ok)throw Error('GitHub identity acquisition failed');token=(await r.json()).value;if(typeof token!=='string')throw Error('GitHub identity unavailable');until=Date.now()+240000;}
  const r=await fetch(origin+path,{method:'POST',headers:{Authorization:`Bearer ${token}`,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(30000)});
  if(!r.ok){
    const body=await r.json().catch(()=>null);
    const code=/^[A-Z_]{1,60}$/.test(body?.code||'')?body.code:null;
    throw Object.assign(Error(`Private market-cache refresh returned HTTP ${r.status}${code?' ('+code+')':''}.`),{status:r.status,code});
  }
  return r.json();
}
const prices=createYahooPriceFetcher({maxRetries:1,timeoutMs:7000}),financials=createYahooFetcher({timeoutMs:7000});
const sec=createSecFetcher({timeoutMs:5000,maxRetries:0});let mappings,indexStatus;
async function lookupCik(ticker) {
  if (!mappings) {
    mappings = {};
    try {const raw=await sec('https://www.sec.gov/files/company_tickers.json');mappings=Object.fromEntries(Object.values(raw).map(row=>[row.ticker,row]));}
    catch(error) {indexStatus=error.status||503;console.log(`SEC ticker directory unavailable (HTTP ${indexStatus}).`);}
  }
  return mappings[ticker.replace(/\.([AB])$/,'-$1')]?.cik_str;
}
const started=Date.now();let successes=0,failures=0,priceRetryAt=0,financialRetryAt=0,classificationRetryAt=0,revisionConflicts=0;
for(let batch=0;batch<160&&Date.now()-started<25*60000;batch++){
  const plan=await call('/api/market/refresh');
  if(!Array.isArray(plan.tickers)||plan.tickers.length>2)throw Error('Invalid bounded coverage plan');
  const entries=[];
  for(const target of plan.tickers){
    const entry={ticker:target.ticker};
    if(target.needsPrice&&Date.now()>=priceRetryAt)try{entry.chart=await prices(target.ticker);}catch(error){entry.priceFailure=error.status||503;priceRetryAt=Date.now()+([403,429].includes(error.status)?300000:30000);}
    if(target.needsFinancial&&Date.now()>=financialRetryAt)try{entry.yahooFinancials=await financials(target.ticker);}catch(error){entry.financialFailure=error.status||503;financialRetryAt=Date.now()+([403,429].includes(error.status)?300000:30000);}
    if(target.needsClassification&&Date.now()>=classificationRetryAt){
      const cikHint=target.cikHint||await lookupCik(target.ticker);
      if(!cikHint)entry.classificationFailure=indexStatus||404;
      else try {
        const cik=String(cikHint).padStart(10,'0'),metadata=await sec('https://data.sec.gov/submissions/CIK'+cik+'.json');
        entry.issuerMetadata={cik:metadata.cik,name:metadata.name,sic:String(metadata.sic),sicDescription:metadata.sicDescription,tickers:metadata.tickers,exchanges:metadata.exchanges,addresses:metadata.addresses,source:'SEC submissions'};
      }catch(error){
        entry.classificationFailure=error.status||503;
        classificationRetryAt=Date.now()+(error.status===403?25*60000:error.status===429?300000:30000);
        console.log(`SEC submissions unavailable (HTTP ${entry.classificationFailure}).`);
      }
    }
    entries.push(entry);await new Promise(resolve=>setTimeout(resolve,600));
  }
  const result=await publishCoverageBatch(call,plan,entries);
  if(!result){
    if(++revisionConflicts>3)throw Error('Coverage revision changed repeatedly. The persisted scan cursor can resume in the next run.');
    console.log('Coverage revision changed. Discarding the old batch and reading the current cursor.');
    continue;
  }
  revisionConflicts=0;
  successes+=result.successes;failures+=result.failures;
  if(result.complete){console.log(`Tracked market-data scan completed; ${successes} successful updates, ${failures} explicit provider failures. Details remain in private coverage diagnostics.`);process.exit(0);}
}
throw Error('Bounded scan paused; its persistent cursor will resume next run. No financial records were changed.');
