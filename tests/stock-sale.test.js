import test from 'node:test';
import assert from 'node:assert/strict';
import {createApp} from '../server/worker.mjs';
import {createLocalDatabase} from '../server/local-database.mjs';
import {generatePasswordSecrets} from '../server/auth.mjs';
import {createPortfolioBook,projectPortfolioBook} from '../js/analysis/portfolio-ledger.js';
import {readCloudRecord} from '../server/cloud-store.mjs';
import {transactionReport} from '../js/analysis/portfolio-reports.js';
import {calculatePortfolioPerformance} from '../js/analysis/portfolio-performance.js';
import {serializePortfolioBackup,parsePortfolioBackup} from '../js/data/portfolio-book-store.js';
const NOW=Date.parse('2026-11-13T12:00Z'),ORIGIN='https://investment.example';
const secrets=await generatePasswordSecrets('synthetic-sale-test-password');
const identity={'oai-authenticated-user-id':'owner','oai-authenticated-user-email':'owner@example.com'};
const sale=(overrides={})=>({ticker:'MSFT',quantity:2,executed_at:'2026-02-01T14:00:00Z',currency:'USD',price_per_share:150,fees:2,gross_proceeds:300,net_proceeds:298,eur_settlement:270,cash_treatment:'credit',idempotency_key:'sale-test-001',...overrides});
async function setup(t,{currency='USD',entries,holdings=[]}={}) {
 const DB=createLocalDatabase();t.after(()=>DB.close());
 const book=createPortfolioBook({now:NOW,startDate:'2026-01-01',holdings});
 book.transactions=[{id:'fund',type:'deposit',date:'2026-01-01',currency:'EUR',amount:1000,cashCurrency:'EUR',cashAmount:1000},...(entries??[
 {id:'buy1',type:'buy',date:'2026-01-02',executedAt:'2026-01-02T14:00:00.000Z',ticker:'MSFT',currency,quantity:4,price:100,fee:4,cashCurrency:'EUR',cashAmount:currency==='EUR'?404:360},
 {id:'buy2',type:'buy',date:'2026-01-04',executedAt:'2026-01-04T14:00:00.000Z',ticker:'MSFT',currency,quantity:1,price:200,fee:1,cashCurrency:'EUR',cashAmount:currency==='EUR'?201:180}])];
 await DB.prepare('INSERT INTO password_workspace(workspace_key,user_id) VALUES (?,?)').bind('personal','workspace').run();
 await DB.prepare('INSERT INTO portfolio_books(user_id,book,revision,updated_at) VALUES (?,?,?,?)').bind('workspace',JSON.stringify(book),3,new Date(NOW).toISOString()).run();
 const app=createApp({}, {authMode:'password',now:NOW,fetchImpl:()=>{throw Error('No provider or brokerage calls allowed');}}),env={DB,...secrets,INVESTMENT_MCP_OWNER_EMAIL:'owner@example.com'};
 const login=await app.fetch(new Request(ORIGIN+'/login',{method:'POST',headers:{Origin:ORIGIN,'content-type':'application/x-www-form-urlencoded'},body:'password=synthetic-sale-test-password'}),env),Cookie=login.headers.get('set-cookie').split(';')[0];
 const tool=async(args=sale(),headers=identity,name='record_stock_sale')=>{const response=await app.fetch(new Request(ORIGIN+'/mcp',{method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})}),env);const body=await response.json();return {response,value:body.result?.structuredContent,body};};
 const review=async p=>{const response=await app.fetch(new Request(p.confirmationUrl,{headers:{Cookie}}),env),html=await response.text();return {html,csrf:html.match(/name="csrf" value="([a-f0-9]+)"/)?.[1]};};
 const confirm=(p,csrf,{ack=true,origin=ORIGIN,action='confirm'}={})=>app.fetch(new Request(p.confirmationUrl,{method:'POST',headers:{Cookie,Origin:origin,'content-type':'application/x-www-form-urlencoded'},body:new URLSearchParams({csrf,action,...(ack?{sale_ack:'yes'}:{})})}),env);
 const saved=()=>readCloudRecord(env,'workspace','portfolio',NOW);
 return {DB,app,env,book,tool,review,confirm,saved,Cookie};
}
test('partial sale previews exact weighted native/EUR basis, fees and realized gain; confirm updates once',async t=>{
 const s=await setup(t),before=await s.saved(),p=(await s.tool()).value;
 assert.equal(p.status,'confirmation_required');assert.deepEqual((await s.saved()).book,before.book);
 assert.equal(p.proposal.salePreview.eurCostBasis,216);assert.equal(p.proposal.salePreview.eurRealizedGain,54);assert.equal(p.proposal.salePreview.nativeRealizedGain,56);
 const page=await s.review(p);assert.match(page.html,/Review recorded stock sale/);assert.match(page.html,/Realized EUR gain/);
 assert.equal((await s.confirm(p,page.csrf,{ack:false})).status,400);assert.equal((await s.confirm(p,page.csrf)).status,303);
 const saved=await s.saved(),projection=projectPortfolioBook(saved.book);assert.equal(projection.holdings[0].shares,3);assert.equal(projection.holdings[0].averageCost,121);assert.equal(projection.eurCostBases[0].costBasis,324);assert.equal(projection.reportingCash.amount,730);
 assert.deepEqual(saved.book.transactions.slice(0,3),before.book.transactions);assert.equal(projection.realizedSales[0].eurRealizedGain,54);
 assert.equal((await s.confirm(p,page.csrf)).status,409);assert.equal((await s.saved()).revision,4);
 const receipt=(await s.tool({operation_id:p.operationId},identity,'get_cash_operation')).value;assert.equal(receipt.status,'confirmed');assert.equal(receipt.audit.length,2);assert.equal(receipt.result.realized.eurRealizedGain,54);
});
test('full EUR sale removes position and basis, preserves gains and credits net proceeds',async t=>{
 const s=await setup(t,{currency:'EUR'}),p=(await s.tool(sale({currency:'EUR',quantity:5,gross_proceeds:750,fees:5,net_proceeds:745,eur_settlement:745}))).value;
 assert.equal(p.proposal.salePreview.eurRealizedGain,140);const page=await s.review(p);assert.equal((await s.confirm(p,page.csrf)).status,303);
 const projection=projectPortfolioBook((await s.saved()).book);assert.equal(projection.holdings.length,0);assert.equal(projection.reportingCash.amount,1140);assert.equal(projection.realizedSales[0].eurRealizedGain,140);
});
test('cash already recorded retains settlement and realized gain without a second credit; backups/reports preserve metadata',async t=>{
 const s=await setup(t),p=(await s.tool(sale({cash_treatment:'already_recorded'}))).value,page=await s.review(p);await s.confirm(p,page.csrf);
 const {book}=await s.saved(),projection=projectPortfolioBook(book);assert.equal(projection.reportingCash.amount,460);assert.equal(projection.realizedSales[0].eurRealizedGain,54);
 const entry=book.transactions.at(-1);assert.equal(transactionReport(book,{now:NOW}).rows.find(r=>r.id===entry.id).cash.amount,0);
 assert.deepEqual(parsePortfolioBackup(serializePortfolioBackup(book,{now:NOW}),{now:NOW}).book.transactions.at(-1),entry);
 assert(calculatePortfolioPerformance({book,now:NOW}).reasons.some(r=>r.includes('already reflected in recorded cash')));
});
test('idempotency prevents duplicate sale proposals and separate-key same-instant trades require review',async t=>{
 const s=await setup(t),p=(await s.tool()).value;assert.equal((await s.tool()).value.operationId,p.operationId);
 assert.equal((await s.tool(sale({net_proceeds:297}))).value.errors[0].code,'INVALID_SALE_TOTALS');
 assert.equal((await s.tool(sale({eur_settlement:269}))).value.errors[0].code,'IDEMPOTENCY_CONFLICT');
 const page=await s.review(p);await s.confirm(p,page.csrf);assert.equal((await s.tool()).value.status,'confirmed');
 assert.equal((await s.tool(sale({idempotency_key:'sale-test-002'}))).value.errors[0].code,'DUPLICATE_OR_AMBIGUOUS_SALE');
});
test('overselling, unknown EUR basis and untimed same-day history reject without proposals',async t=>{
 const s=await setup(t);assert.equal((await s.tool(sale({quantity:6,gross_proceeds:900,net_proceeds:898}))).value.errors[0].code,'INSUFFICIENT_SHARES');
 const opening=await setup(t,{entries:[],holdings:[{id:'opening',kind:'position',ticker:'MSFT',label:'Microsoft',currency:'USD',shares:5,averageCost:100}]});assert.equal((await opening.tool()).value.errors[0].code,'INCOMPLETE_COST_BASIS');
 const ambiguous=await setup(t,{entries:[{id:'untimed',type:'buy',date:'2026-02-01',ticker:'MSFT',currency:'USD',quantity:3,price:100,fee:0,cashCurrency:'EUR',cashAmount:270}]});assert.equal((await ambiguous.tool()).value.errors[0].code,'AMBIGUOUS_TRADE_ORDER');
 assert.equal((await s.DB.prepare('SELECT COUNT(*) n FROM cash_operations').first()).n,0);
});
test('historical sales use basis at execution, preserve later buys and reject future oversell conflicts',async t=>{
 const s=await setup(t),p=(await s.tool(sale({executed_at:'2026-01-03T17:00:00+03:00'}))).value;assert.equal(p.proposal.salePreview.eurCostBasis,180);const page=await s.review(p);await s.confirm(p,page.csrf);
 const projection=projectPortfolioBook((await s.saved()).book);assert.equal(projection.holdings[0].shares,3);assert.equal(projection.eurCostBases[0].costBasis,360);
 const conflict=await setup(t,{entries:[{id:'buy',type:'buy',date:'2026-01-02',ticker:'MSFT',currency:'USD',quantity:3,price:100,fee:0,cashCurrency:'EUR',cashAmount:270},{id:'later',type:'sell',date:'2026-03-01',ticker:'MSFT',currency:'USD',quantity:3,price:120,fee:0,cashCurrency:'EUR',cashAmount:300}]});assert.equal((await conflict.tool()).value.errors[0].code,'SALE_HISTORY_CONFLICT');
});
test('cancelled/expired and revision-conflicting proposals fail closed; audit failure rolls back all sale changes',async t=>{
 const s=await setup(t),p=(await s.tool()).value,page=await s.review(p);
 await s.DB.prepare('UPDATE portfolio_books SET revision=4').run();assert.equal((await s.confirm(p,page.csrf)).status,409);
 const fresh=(await s.tool(sale({idempotency_key:'sale-cancelled'}))).value,review=await s.review(fresh);await s.confirm(fresh,review.csrf,{action:'cancel'});assert.equal((await s.confirm(fresh,review.csrf)).status,409);
 const expired=(await s.tool(sale({idempotency_key:'sale-expired'}))).value,expiredPage=await s.review(expired);await s.DB.prepare('UPDATE cash_operations SET expires_at=? WHERE id=?').bind(NOW-1,expired.operationId).run();assert.equal((await s.confirm(expired,expiredPage.csrf)).status,409);
 const fail=(await s.tool(sale({idempotency_key:'sale-audit-fail'}))).value,failPage=await s.review(fail);await s.DB.prepare("CREATE TRIGGER fail_sale BEFORE INSERT ON cash_audit WHEN NEW.event='confirmed' BEGIN SELECT RAISE(ABORT,'synthetic'); END").run();assert.equal((await s.confirm(fail,failPage.csrf)).status,503);assert.equal((await s.saved()).book.transactions.length,3);
});
test('unauthorized access, CSRF/origin bypass and invalid settlements/timezones are rejected',async t=>{
 const s=await setup(t);for(const headers of [{},{Cookie:s.Cookie},{...identity,'oai-authenticated-user-email':'other@example.com'}])assert([401,403].includes((await s.tool(sale(),headers)).response.status));
 for(const change of [{executed_at:'2026-02-01'},{executed_at:'2027-01-01T12:00:00Z'},{cash_treatment:'guess'},{eur_settlement:0},{gross_proceeds:301},{net_proceeds:300},{currency:'EUR',eur_settlement:270},{confirmed:true}])assert((await s.tool(sale(change))).body.error||(await s.tool(sale(change))).value.errors.length);
 const p=(await s.tool()).value,page=await s.review(p);assert.equal((await s.confirm(p,'wrong')).status,403);assert.equal((await s.confirm(p,page.csrf,{origin:'https://evil.example'})).status,403);assert.equal((await s.saved()).revision,3);
});
test('historical performance realized gain agrees with the shared ledger and rounded broker net totals',async t=>{
 const s=await setup(t,{currency:'EUR'}),p=(await s.tool(sale({currency:'EUR',eur_settlement:298}))).value,page=await s.review(p);await s.confirm(p,page.csrf);
 const {book}=await s.saved(),projection=projectPortfolioBook(book),history={source:'Yahoo Finance published snapshot',currency:'EUR',splitsComplete:true,splits:[],prices:Array.from({length:316},(_,i)=>({date:new Date(Date.parse('2026-01-01')+i*86400000).toISOString(),close:150}))};
 const perf=calculatePortfolioPerformance({book,now:NOW,histories:{MSFT:{...history,ticker:'MSFT'},SPY:{...history,ticker:'SPY'}}});assert.equal(perf.summary.realizedGain,projection.realizedSales[0].eurRealizedGain,perf.reasons.join('; '));
});
test('fractional rounded broker totals survive accounting and concurrent proposals cannot both consume shares',async t=>{
 const s=await setup(t),p=(await s.tool(sale({quantity:.33333333,price_per_share:100,gross_proceeds:33.33,fees:.33,net_proceeds:33,eur_settlement:30}))).value,page=await s.review(p);assert.equal((await s.confirm(p,page.csrf)).status,303);
 const entry=(await s.saved()).book.transactions.at(-1);assert.equal(entry.amount,33.33);assert.equal(entry.totalProceeds,33);assert.equal(projectPortfolioBook((await s.saved()).book).realizedSales[0].netNativeProceeds,33);
 const one=(await s.tool(sale({executed_at:'2026-03-01T14:00:00Z',idempotency_key:'sale-concurrent-one'}))).value,two=(await s.tool(sale({executed_at:'2026-03-02T14:00:00Z',idempotency_key:'sale-concurrent-two'}))).value;
 const a=await s.review(one),b=await s.review(two),responses=await Promise.all([s.confirm(one,a.csrf),s.confirm(two,b.csrf)]);assert.deepEqual(responses.map(r=>r.status).sort(),[303,409]);assert.equal((await s.saved()).revision,5);
});
