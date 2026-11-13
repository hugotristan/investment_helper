import {readCloudRecord,validateCloudTickers} from './cloud-store.mjs';
import {receipt} from './cash-operations.mjs';
import {ApiError} from './request-body.mjs';
import {isBlockedAssetTicker} from '../js/shared/symbols.js';
const fail=(status,code,message)=>{throw new ApiError(status,code,message);};
const id=()=>crypto.randomUUID().replaceAll('-','');
function desired(tickers,input){return validateCloudTickers(input.action==='add'?[...new Set([...tickers,input.ticker])]:tickers.filter(t=>t!==input.ticker));}
export async function prepareWatchlistOperation(env,userId,actor,args,{action,origin,now=Date.now(),validateTicker}) {
 if(args.watchlist_id!=='primary')fail(400,'INVALID_WATCHLIST_ID','Use the explicit primary watchlist ID returned by list_watchlists. This app stores one cloud watchlist.');
 const ticker=typeof args.ticker==='string'?args.ticker.trim().toUpperCase():'';
 if(!/^[A-Z0-9][A-Z0-9.-]{0,19}$/.test(ticker)||isBlockedAssetTicker(ticker))fail(400,'INVALID_TICKER','Supply a supported stock/ETF ticker with its exact exchange suffix.');
 if(typeof args.idempotency_key!=='string'||! /^[A-Za-z0-9_-]{8,80}$/.test(args.idempotency_key))fail(400,'INVALID_IDEMPOTENCY_KEY','Supply an 8–80 character idempotency key; reuse it only for identical retries.');
 const input={kind:'watchlist',action,watchlistId:'primary',ticker};
 const previous=await env.DB.prepare('SELECT * FROM cash_operations WHERE user_id = ? AND idempotency_key = ?').bind(userId,args.idempotency_key).first();
 if(previous){if(JSON.stringify(JSON.parse(previous.request).input)!==JSON.stringify(input))fail(409,'IDEMPOTENCY_CONFLICT','This key belongs to a different operation.');return receipt(previous,origin,now);}
 const record=await readCloudRecord(env,userId,'watchlist',now);
 if(record.tickers===null)fail(409,'NO_WATCHLIST','Save your primary cloud watchlist on the website before editing it through MCP.');
 if(action==='add'&&!record.tickers.includes(ticker)&&!await validateTicker(ticker))fail(503,'TICKER_VALIDATION_UNAVAILABLE','The stock/ETF identity could not be verified. No watchlist change was made; retry when provider data is available.');
 const next=desired(record.tickers,input),changed=JSON.stringify(next)!==JSON.stringify(record.tickers);
 const operationId=id(),timestamp=new Date(now).toISOString(),proposal={input,watchlistPreview:{changed,tickersBefore:record.tickers,tickersAfter:next}};
 try{await env.DB.batch([
 env.DB.prepare("INSERT INTO cash_operations (id,user_id,actor,idempotency_key,request,status,expected_revision,csrf,created_at,expires_at) VALUES (?,?,?,?,?,'pending',?,?,?,?) ON CONFLICT(user_id,idempotency_key) DO NOTHING").bind(operationId,userId,actor,args.idempotency_key,JSON.stringify(proposal),record.revision,id()+id(),timestamp,now+900000),
 env.DB.prepare("INSERT INTO cash_audit (id,user_id,operation_id,event,actor,occurred_at) SELECT ?,?,?,'prepared',?,? WHERE changes()=1").bind(operationId+':prepared',userId,operationId,actor,timestamp)
 ]);}catch{fail(503,'WATCHLIST_OPERATION_UNAVAILABLE','Proposal creation was not confirmed; retry with the same key.');}
 const saved=await env.DB.prepare('SELECT * FROM cash_operations WHERE user_id = ? AND idempotency_key = ?').bind(userId,args.idempotency_key).first();
 if(!saved||JSON.stringify(JSON.parse(saved.request).input)!==JSON.stringify(input))fail(409,'IDEMPOTENCY_CONFLICT','Another request used this key.');
 return receipt(saved,origin,now);
}
export async function confirmWatchlistOperation(env,userId,operationId,csrf,{cancel=false,now=Date.now()}={}) {
 const row=await env.DB.prepare('SELECT * FROM cash_operations WHERE user_id = ? AND id = ?').bind(userId,operationId).first();
 if(!row||JSON.parse(row.request).input.kind!=='watchlist')fail(404,'OPERATION_NOT_FOUND','Watchlist proposal not found.');
 if(typeof csrf!=='string'||csrf!==row.csrf)fail(403,'INVALID_CONFIRMATION','Open the authenticated review page.');
 if(row.status==='confirmed')return {status:'confirmed',duplicate:true};
 if(row.status!=='pending'||row.expires_at<=now)fail(409,'CONFIRMATION_EXPIRED','This proposal expired or was cancelled. Prepare and review a new proposal.');
 const timestamp=new Date(now).toISOString();
 if(cancel){await env.DB.batch([env.DB.prepare("UPDATE cash_operations SET status='cancelled' WHERE user_id=? AND id=? AND status='pending'").bind(userId,row.id),env.DB.prepare("INSERT INTO cash_audit (id,user_id,operation_id,event,actor,occurred_at) SELECT ?,?,?,'cancelled','password-confirmation',? WHERE changes()=1").bind(row.id+':cancelled',userId,row.id,timestamp)]);return {status:'cancelled'};}
 const record=await readCloudRecord(env,userId,'watchlist',now);
 if(record.tickers===null||record.revision!==row.expected_revision)fail(409,'WATCHLIST_CHANGED','The watchlist changed after review was prepared. Nothing was changed; create a new proposal/key.');
 const input=JSON.parse(row.request).input,next=desired(record.tickers,input),changed=JSON.stringify(next)!==JSON.stringify(record.tickers);
 const result={watchlistId:'primary',ticker:input.ticker,action:input.action,changed,changes:changed?[{action:input.action,ticker:input.ticker}]:[],watchlistRevision:record.revision+1};
 let updated;
 try{updated=await env.DB.batch([
 env.DB.prepare("UPDATE watchlists SET tickers=?,revision=revision+1,updated_at=? WHERE user_id=? AND revision=? AND EXISTS (SELECT 1 FROM cash_operations WHERE id=? AND user_id=? AND status='pending' AND expires_at>?)").bind(JSON.stringify(next),timestamp,userId,record.revision,row.id,userId,now),
 env.DB.prepare("UPDATE cash_operations SET status='confirmed',confirmed_at=?,result=? WHERE id=? AND user_id=? AND status='pending' AND changes()=1").bind(timestamp,JSON.stringify(result),row.id,userId),
 env.DB.prepare("INSERT INTO cash_audit (id,user_id,operation_id,event,actor,occurred_at) SELECT ?,?,?,'confirmed','password-confirmation',? WHERE changes()=1").bind(row.id+':confirmed',userId,row.id,timestamp)
 ]);}catch{fail(503,'WATCHLIST_WRITE_UNCONFIRMED','Check get_cash_operation before retrying the same key.');}
 if(updated[0].meta.changes!==1)fail(409,'WATCHLIST_CHANGED','Concurrent edits prevented confirmation. Read the operation receipt.');
 return {status:'confirmed',result};
}

export function watchlistReview(view,escape,headers) {
 const input=view.proposal.input,p=view.proposal.watchlistPreview;
 return new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Review watchlist change</title><style>body{background:#dedfdd;color:#222823;font:16px/1.6 system-ui;margin:0;padding:24px;min-height:90vh;display:grid;place-items:center}main{max-width:560px;padding:32px;background:#eeefed;border:1px solid #bfc3be}button{padding:12px;font:inherit;margin:8px;border-radius:0}button[value=confirm]{background:#234634;color:white}</style><main><h1>Review watchlist change</h1><p>${escape(input.action)} ${escape(input.ticker)} · primary Watchlist</p><p>${p.changed?'The selected ticker will be '+(input.action==='add'?'added.':'removed.'):'No ticker change: already '+(input.action==='add'?'present.':'absent.')}</p><p>Other tickers, holdings, cash and transactions are preserved.</p><p>Status: ${escape(view.status)}. Expires: ${escape(view.expiresAt)}</p>${view.status==='confirmation_required'?`<form method="post" action="/cash-operations/${escape(view.operationId)}"><input type="hidden" name="csrf" value="${escape(view.csrf)}"><button name="action" value="confirm">Confirm watchlist change</button><button name="action" value="cancel">Cancel</button></form>`:'<p>'+escape(view.message)+'</p>'}<a href="/#watchlist">Back to watchlist</a></main></html>`,{headers});
}
