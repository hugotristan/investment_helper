import {normalizeTransaction,portfolioToday,compareTransactionTime,projectPortfolioBook,validatePortfolioBook} from '../js/analysis/portfolio-ledger.js';
import {ApiError} from './request-body.mjs';
const fail=(status,code,message)=>{throw new ApiError(status,code,message);};
export const saleSchema={type:'object',additionalProperties:false,required:['ticker','quantity','executed_at','price_per_share','currency','fees','gross_proceeds','net_proceeds','eur_settlement','cash_treatment','idempotency_key'],properties:{ticker:{type:'string',pattern:'^[A-Z0-9][A-Z0-9.-]{0,19}$'},quantity:{type:'number',exclusiveMinimum:0},executed_at:{type:'string',description:'Executed ISO date/time with explicit timezone'},price_per_share:{type:'number',exclusiveMinimum:0},currency:{type:'string',enum:['EUR','USD','GBP','JPY','CHF','CAD','AUD']},fees:{type:'number',minimum:0},gross_proceeds:{type:'number',exclusiveMinimum:0},net_proceeds:{type:'number',minimum:0},eur_settlement:{type:'number',minimum:0},cash_treatment:{type:'string',enum:['credit','already_recorded']},idempotency_key:{type:'string',minLength:8,maxLength:80}}};
export function saleInput(input,now) {
 if(typeof input.executed_at!=='string'||! /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(input.executed_at)||!Number.isFinite(Date.parse(input.executed_at))||Date.parse(input.executed_at)>now||new Date(input.executed_at.slice(0,10)).toISOString().slice(0,10)!==input.executed_at.slice(0,10))fail(400,'INVALID_SALE','Supply a valid past execution timestamp with explicit timezone.');
 if(typeof input.ticker!=='string'||! /^[A-Z0-9][A-Z0-9.-]{0,19}$/.test(input.ticker)||!['EUR','USD','GBP','JPY','CHF','CAD','AUD'].includes(input.currency))fail(400,'INVALID_SALE','Supply an exact uppercase stock/ETF ticker and supported execution currency.');
 for(const key of ['quantity','price_per_share','gross_proceeds'])if(!Number.isFinite(input[key])||input[key]<=0||input[key]>1e9)fail(400,'INVALID_SALE','Quantity, price and gross proceeds must be finite positive numbers up to one billion.');
 for(const key of ['fees','net_proceeds','eur_settlement'])if(!Number.isFinite(input[key])||input[key]<0||input[key]>1e9)fail(400,'INVALID_SALE','Fees, net proceeds and exact EUR settlement must be finite nonnegative numbers up to one billion.');
 const factor=input.currency==='JPY'?1:100;
 if([input.gross_proceeds,input.net_proceeds].some(v=>Math.abs(v*factor-Math.round(v*factor))>0.00001)||Math.abs(input.eur_settlement*100-Math.round(input.eur_settlement*100))>0.00001||Math.abs(input.gross_proceeds-input.quantity*input.price_per_share)>0.5/factor+1e-8||input.fees>input.gross_proceeds||Math.abs(input.net_proceeds-(input.gross_proceeds-input.fees))>0.5/factor+1e-8)fail(400,'INVALID_SALE_TOTALS','Gross proceeds must match quantity × price, net must match gross less fees, and settlements must use minor-unit precision.');
 if(input.currency==='EUR'&&Math.abs(input.eur_settlement-input.net_proceeds)>1e-8)fail(400,'INVALID_SALE_TOTALS','EUR net proceeds and EUR settlement must match.');
 if(input.net_proceeds>0&&input.eur_settlement===0||input.net_proceeds===0&&input.eur_settlement!==0)fail(400,'INVALID_SALE_TOTALS','Positive native proceeds require the actual positive EUR settlement; zero net proceeds require zero settlement.');
 if(!['credit','already_recorded'].includes(input.cash_treatment))fail(400,'INVALID_CASH_TREATMENT','Explicitly choose credit or already_recorded. No cash treatment or exchange rate is inferred.');
 return {kind:'sale',ticker:input.ticker,quantity:input.quantity,executedAt:new Date(input.executed_at).toISOString(),currency:input.currency,price:input.price_per_share,fees:input.fees,grossProceeds:input.gross_proceeds,netProceeds:input.net_proceeds,eurSettlement:input.eur_settlement,cashTreatment:input.cash_treatment};
}
export function saleEntry(request,id) {
 return {id,type:'sell',date:portfolioToday(Date.parse(request.executedAt)),executedAt:request.executedAt,ticker:request.ticker,currency:request.currency,quantity:request.quantity,price:request.price,fee:request.fees,grossProceeds:request.grossProceeds,totalProceeds:request.netProceeds,cashCurrency:'EUR',cashAmount:request.eurSettlement,cashAlreadyRecorded:request.cashTreatment==='already_recorded',note:request.cashTreatment==='already_recorded'?'MCP sale: cash already recorded; no additional credit.':'MCP sale: exact EUR settlement credited once.'};
}
export function validateSaleForBook(request,book,now) {
 if(book.settings.baseCurrency!=='EUR')fail(409,'EUR_REPORTING_REQUIRED','Exact sale accounting requires a EUR-reporting portfolio.');
 const normalized=normalizeTransaction(saleEntry(request,'sale-preview'),{startDate:book.settings.startDate,baseCurrency:'EUR',now});
 if(!normalized.ok)fail(400,'INVALID_SALE',normalized.error);
 const entry=normalized.transaction;
 const samePosition=t=>t.ticker===entry.ticker&&t.currency===entry.currency&&['buy','sell'].includes(t.type);
 if(book.transactions.some(t=>samePosition(t)&&t.executedAt===entry.executedAt))fail(409,'DUPLICATE_OR_AMBIGUOUS_SALE','A trade in this position has the same execution instant. Review it; do not use another key to bypass duplicate protection.');
 if(book.transactions.some(t=>samePosition(t)&&t.date===entry.date&&!t.executedAt))fail(409,'AMBIGUOUS_TRADE_ORDER','This date includes untimed trades in this position. Review their execution order on the website before inserting a timed sale.');
 const beforeBook={...book,transactions:book.transactions.filter(t=>compareTransactionTime(t,entry)<0)};
 const before=projectPortfolioBook(beforeBook),holding=before.holdings.find(h=>h.kind==='position'&&h.ticker===entry.ticker&&h.currency===entry.currency);
 if(!holding||entry.quantity-holding.shares>Number.EPSILON*8*Math.max(holding?.shares||0,entry.quantity))fail(409,'INSUFFICIENT_SHARES','The recorded position has insufficient shares at execution time.');
 const cost=before.eurCostBases.find(h=>h.ticker===entry.ticker&&h.currency===entry.currency)?.costBasis;
 if(!Number.isFinite(cost))fail(409,'INCOMPLETE_COST_BASIS','The EUR acquisition basis is incomplete. Review the older opening positions/purchases before recording this sale.');
 const valid=validatePortfolioBook({...book,transactions:[...book.transactions,entry]},{now});if(!valid.ok)fail(409,'SALE_HISTORY_CONFLICT',valid.error);
 const after=projectPortfolioBook({...beforeBook,transactions:[...beforeBook.transactions,entry]});
 const realized=after.realizedSales.find(s=>s.transactionId===entry.id),remaining=after.holdings.find(h=>h.ticker===entry.ticker&&h.currency===entry.currency);
 return {entry,preview:{...realized,sharesBefore:holding.shares,sharesAfter:remaining?.shares??0,averageCostAfter:remaining?.averageCost??0,eurCostBasisAfter:after.eurCostBases.find(h=>h.ticker===entry.ticker&&h.currency===entry.currency)?.costBasis??0,cashMovement:request.cashTreatment==='already_recorded'?0:request.eurSettlement}};
}
