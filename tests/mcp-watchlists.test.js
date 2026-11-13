import test from 'node:test';
import assert from 'node:assert/strict';
import {createLocalDatabase} from '../server/local-database.mjs';
import {prepareWatchlistOperation,confirmWatchlistOperation} from '../server/watchlist-operations.mjs';
import {cashOperationStatus} from '../server/cash-operations.mjs';
import {createMcpHandler} from '../server/mcp.mjs';
import {cashConfirmation} from '../server/cash-confirmation.mjs';
const NOW=Date.parse('2026-11-13T12:00Z'),origin='https://example.com';
async function setup(t){const DB=createLocalDatabase();t.after(()=>DB.close());await DB.prepare('INSERT INTO watchlists (user_id,tickers,revision,updated_at) VALUES (?,?,?,?)').bind('workspace','["MSFT","VWCE.DE"]',3,new Date(NOW).toISOString()).run();return {DB};}
const input=(overrides={})=>({watchlist_id:'primary',ticker:' ttwo ',idempotency_key:'watchlist-test-001',...overrides});
const prepare=(env,args=input(),options={})=>prepareWatchlistOperation(env,'workspace','owner',args,{action:'add',origin,now:NOW,validateTicker:async ticker=>ticker!=='INVALID',...options});
async function csrf(env,p){return (await env.DB.prepare('SELECT csrf FROM cash_operations WHERE id=?').bind(p.operationId).first()).csrf;}
test('browser-confirmed normalized additions preserve other records; exact retries audit only once',async t=>{
 const env=await setup(t),p=await prepare(env);assert.equal(p.status,'confirmation_required');assert.equal((await env.DB.prepare('SELECT tickers FROM watchlists').first()).tickers,'["MSFT","VWCE.DE"]');
 const page=await cashConfirmation(new Request(p.confirmationUrl),env,'workspace',p.operationId,NOW);assert.match(await page.text(),/Confirm watchlist change/);assert.match(page.headers.get('content-security-policy'),/frame-ancestors 'none'/);
 const r=await confirmWatchlistOperation(env,'workspace',p.operationId,await csrf(env,p),{now:NOW});assert.deepEqual(r.result.changes,[{action:'add',ticker:'TTWO'}]);
 assert.deepEqual(JSON.parse((await env.DB.prepare('SELECT tickers FROM watchlists').first()).tickers),['MSFT','VWCE.DE','TTWO']);
 const retry=await prepare(env);assert.equal(retry.operationId,p.operationId);assert.equal(retry.status,'confirmed');assert.equal((await cashOperationStatus(env,'workspace',p.operationId,origin,NOW)).audit.length,2);
 assert.equal((await env.DB.prepare('SELECT COUNT(*) n FROM portfolio_books').first()).n,0);
});
test('duplicate additions and absent removals are explicit no-ops without duplicate tickers',async t=>{
 const env=await setup(t);
 for(const [ticker,action]of [['MSFT','add'],['ABSENT','remove']]){const p=await prepare(env,input({ticker,idempotency_key:'watchlist-test-'+action}),{action});assert.equal(p.proposal.watchlistPreview.changed,false);const r=await confirmWatchlistOperation(env,'workspace',p.operationId,await csrf(env,p),{now:NOW});assert.equal(r.result.changed,false);assert.deepEqual(r.result.changes,[]);}
 assert.deepEqual(JSON.parse((await env.DB.prepare('SELECT tickers FROM watchlists').first()).tickers),['MSFT','VWCE.DE']);
});
test('invalid identities/tickers, ambiguous lists and idempotency conflicts fail closed',async t=>{
 const env=await setup(t);
 for(const args of [input({watchlist_id:'other'}),input({watchlist_id:''}),input({ticker:'INVALID'}),input({ticker:'../../BAD'}),input({ticker:'BTC-USD'})])await assert.rejects(prepare(env,args));
 const p=await prepare(env);await assert.rejects(prepare(env,input({ticker:'VICR'})),e=>e.code==='IDEMPOTENCY_CONFLICT');
 await assert.rejects(confirmWatchlistOperation(env,'other',p.operationId,await csrf(env,p),{now:NOW}),e=>e.code==='OPERATION_NOT_FOUND');
 await assert.rejects(confirmWatchlistOperation(env,'workspace',p.operationId,'wrong',{now:NOW}),e=>e.code==='INVALID_CONFIRMATION');
});
test('concurrent/stale edits, expired/cancelled proposals and cross-origin approvals cannot alter tickers',async t=>{
 const env=await setup(t),p=await prepare(env),second=await prepare(env,input({ticker:'VICR',idempotency_key:'watchlist-test-002'}));
 await confirmWatchlistOperation(env,'workspace',p.operationId,await csrf(env,p),{now:NOW});
 await assert.rejects(confirmWatchlistOperation(env,'workspace',second.operationId,await csrf(env,second),{now:NOW}),e=>e.code==='WATCHLIST_CHANGED');
 const third=await prepare(env,input({ticker:'VICR',idempotency_key:'watchlist-test-003'}));
 await assert.rejects(confirmWatchlistOperation(env,'workspace',third.operationId,await csrf(env,third),{now:NOW+900001}),e=>e.code==='CONFIRMATION_EXPIRED');
 const cancel=await prepare(env,input({idempotency_key:'watchlist-cancel'}));await confirmWatchlistOperation(env,'workspace',cancel.operationId,await csrf(env,cancel),{cancel:true,now:NOW});await assert.rejects(confirmWatchlistOperation(env,'workspace',cancel.operationId,await csrf(env,cancel),{now:NOW}));
 await assert.rejects(cashConfirmation(new Request(third.confirmationUrl,{method:'POST',headers:{origin:'https://evil.example','content-type':'application/x-www-form-urlencoded'},body:'action=confirm'}),env,'workspace',third.operationId,NOW));
});
test('audit failures roll back ticker changes atomically',async t=>{
 const env=await setup(t),p=await prepare(env);await env.DB.prepare("CREATE TRIGGER fail_watch_audit BEFORE INSERT ON cash_audit WHEN NEW.event='confirmed' BEGIN SELECT RAISE(ABORT,'synthetic failure'); END").run();
 await assert.rejects(confirmWatchlistOperation(env,'workspace',p.operationId,await csrf(env,p),{now:NOW}),e=>e.code==='WATCHLIST_WRITE_UNCONFIRMED');
 assert.equal((await env.DB.prepare('SELECT revision FROM watchlists').first()).revision,3);assert.equal((await env.DB.prepare('SELECT status FROM cash_operations').first()).status,'pending');
});
test('every watchlist tool rejects anonymous and non-owner MCP callers',async t=>{
 const env=await setup(t);env.INVESTMENT_MCP_OWNER_EMAIL='owner@example.com';
 const handler=createMcpHandler({data:{watchlists:()=>{throw Error('must not reach data');}},now:NOW});
 for(const name of ['list_watchlists','add_watchlist_ticker','remove_watchlist_ticker'])for(const headers of [{},{'oai-authenticated-user-id':'other','oai-authenticated-user-email':'other@example.com'}]){
 const response=await handler(new Request(origin+'/mcp',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:name==='list_watchlists'?{}:input()}})}),env);assert([401,403].includes(response.status));}
});
