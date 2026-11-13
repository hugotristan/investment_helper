import { isBlockedAssetTicker } from "../shared/symbols.js";
import { normalizePortfolioOrganization } from "./portfolio-organization.js";
import { normalizeDividendAssumptions } from "./dividend-assumptions.js";
import { normalizeRetirementScenario } from "./retirement-assumptions.js";

const CURRENCIES = new Set(["USD", "EUR", "GBP", "JPY", "CHF", "CAD", "AUD"]);
const TYPES = new Set(["buy", "sell", "deposit", "withdrawal", "dividend", "fee", "opening_cash"]);
const BOOK_KEYS = ["schemaVersion", "id", "settings", "openingHoldings", "transactions", "createdAt", "updatedAt", "legacyPortfolioInput", "organization", "dividendAssumptions", "retirementScenario"];
const TRANSACTION_KEYS = ["id", "type", "date", "currency", "ticker", "quantity", "price", "amount", "fee", "note", "cashCurrency", "cashAmount", "executedAt", "totalCost", "cashAlreadyRecorded", "grossProceeds", "totalProceeds"];
const tallinnDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Tallinn", year: "numeric", month: "2-digit", day: "2-digit" });

export function portfolioToday(now = Date.now()) {
  if (typeof now === "string" && /^\d{4}-\d{2}-\d{2}$/.test(now)) return calendarDate(now, "Current date");
  const date = new Date(now);
  if (!Number.isFinite(date.getTime())) throw new TypeError("Current time is invalid.");
  const parts = Object.fromEntries(tallinnDate.formatToParts(date).map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function compareTransactionTime(a, b) {
  return a.date.localeCompare(b.date) || Number(!!a.executedAt) - Number(!!b.executedAt)
    || (a.executedAt && b.executedAt ? a.executedAt.localeCompare(b.executedAt) : 0);
}

export function createPortfolioBook({ holdings = [], legacyPortfolioInput = "", baseCurrency = "EUR", startDate, now = Date.now() } = {}) {
  if (!Array.isArray(holdings) || holdings.length > 500) throw new TypeError("Opening holdings must contain at most 500 positions.");
  const timestamp = instant(now, "Current time");
  const book = {
    schemaVersion: 1, id: "personal",
    settings: { baseCurrency: currencyCode(baseCurrency), startDate: startDate ?? portfolioToday(now) },
    openingHoldings: holdings.map((holding, index) => normalizeOpening(holding, false, `opening:${index}`)),
    transactions: [], createdAt: timestamp, updatedAt: timestamp, legacyPortfolioInput
  };
  const validated = validatePortfolioBook(book, { now });
  if (!validated.ok) throw new TypeError(validated.error);
  return validated.book;
}

export function normalizeTransaction(input, { startDate, now = Date.now(), baseCurrency } = {}) {
  try {
    const firstDate = calendarDate(startDate, "Portfolio start date");
    const reportingCurrency = baseCurrency === undefined ? null : currencyCode(baseCurrency);
    return { ok: true, transaction: transaction(input, firstDate, portfolioToday(now), false, reportingCurrency, now), error: null };
  } catch (error) {
    return { ok: false, transaction: null, error: error.message };
  }
}

export function validatePortfolioBook(input, { now = Date.now() } = {}) {
  try {
    const book = normalizeBook(input, now);
    projectNormalized(book);
    return { ok: true, book, error: null };
  } catch (error) {
    return { ok: false, book: null, error: error.message };
  }
}

// Projection is independent of the clock; reads/restores use validatePortfolioBook first.
export function projectPortfolioBook(input) {
  return projectNormalized(normalizeBook(input));
}

function normalizeBook(input, now) {
  allowedKeys(input, BOOK_KEYS, "Portfolio book");
  if (input.schemaVersion !== 1 || input.id !== "personal") throw new TypeError("This is not a supported personal portfolio book.");
  allowedKeys(input.settings, ["baseCurrency", "startDate"], "Portfolio settings");
  const baseCurrency = currencyCode(input.settings.baseCurrency, true);
  const startDate = calendarDate(input.settings.startDate, "Portfolio start date");
  const today = now === undefined ? null : portfolioToday(now);
  if (today && startDate > today) throw new TypeError("Portfolio start date cannot be in the future.");
  const createdAt = instant(input.createdAt, "Created time", true);
  const updatedAt = instant(input.updatedAt, "Updated time", true);
  if (Date.parse(createdAt) > Date.parse(updatedAt)) throw new TypeError("Updated time cannot precede created time.");
  if (today) {
    const dateOnly = typeof now === "string" && /^\d{4}-\d{2}-\d{2}$/.test(now);
    // A monotonic revision may advance a millisecond when consecutive saves share a clock tick.
    if (dateOnly ? portfolioToday(Date.parse(updatedAt) - 1000) > today : Date.parse(updatedAt) > new Date(now).getTime() + 1000) {
      throw new TypeError("Portfolio timestamps cannot be in the future.");
    }
  }
  if (!Array.isArray(input.openingHoldings) || input.openingHoldings.length > 500) throw new TypeError("Opening holdings must contain at most 500 positions.");
  if (!Array.isArray(input.transactions) || input.transactions.length > 10000) throw new TypeError("Transactions must contain at most 10,000 entries.");
  const legacyPortfolioInput = boundedText(input.legacyPortfolioInput, 1000000, "Legacy portfolio source");
  const openingHoldings = input.openingHoldings.map((holding) => normalizeOpening(holding, true));
  const transactions = input.transactions.map((entry) => transaction(entry, startDate, today, true, baseCurrency, now));
  const ids = new Set();
  for (const entry of [...openingHoldings, ...transactions]) {
    if (ids.has(entry.id)) throw new TypeError("Portfolio entry IDs must be unique.");
    ids.add(entry.id);
  }
  const openingCurrencies = new Set();
  for (const entry of transactions.filter(({ type }) => type === "opening_cash")) {
    const cashCurrency = entry.cashCurrency || entry.currency;
    if (openingCurrencies.has(cashCurrency)) throw new TypeError("Only one opening cash entry is allowed per cash currency.");
    openingCurrencies.add(cashCurrency);
  }
  const organization = Object.hasOwn(input, "organization") ? normalizePortfolioOrganization(input.organization) : null;
  const dividendAssumptions = Object.hasOwn(input, "dividendAssumptions") ? normalizeDividendAssumptions(input.dividendAssumptions) : null;
  const retirementScenario = Object.hasOwn(input, "retirementScenario") ? { retirementScenario: normalizeRetirementScenario(input.retirementScenario) } : {};
  return { schemaVersion: 1, id: "personal", settings: { baseCurrency, startDate }, openingHoldings, transactions, createdAt, updatedAt, legacyPortfolioInput,
    ...(organization ? { organization } : {}), ...(dividendAssumptions ? { dividendAssumptions } : {}), ...retirementScenario };
}

function normalizeOpening(input, strict, fallbackId) {
  if (!plainObject(input)) throw new TypeError("Opening holding must be an object.");
  const position = input.kind === "position";
  if (!position && input.kind !== "manual") throw new TypeError("Opening holding kind is unsupported.");
  allowedKeys(input, position ? ["id", "kind", "ticker", "label", "shares", "averageCost", "currency"] : ["id", "kind", "ticker", "label", "amount", "status", "currency"], "Opening holding");
  const ticker = tickerCode(input.ticker, strict);
  const label = input.label === undefined && !strict ? ticker : boundedText(input.label, 120, "Holding label");
  const id = entryId(input.id == null && !strict ? fallbackId : input.id);
  const currency = currencyCode(input.currency, strict);
  if (position) {
    const shares = number(input.shares, "Share quantity", strict, true);
    const averageCost = number(input.averageCost, "Average cost", strict);
    finite(shares * averageCost);
    return { id, kind: "position", ticker, label: label || ticker, shares, averageCost, currency };
  }
  const amount = number(input.amount, "Manual holding amount", strict);
  if (!["up", "down", "flat", "unknown"].includes(input.status)) throw new TypeError("Manual holding status is unsupported.");
  return { id, kind: "manual", ticker, label: label || ticker, amount, status: input.status, currency };
}

function transaction(input, startDate, today, strict, baseCurrency, now) {
  allowedKeys(input, TRANSACTION_KEYS, "Transaction");
  const id = entryId(input.id);
  if (!TYPES.has(input.type)) throw new TypeError("Choose a supported transaction type.");
  const type = input.type;
  const date = calendarDate(input.date, "Transaction date");
  if (date < startDate) throw new TypeError("Transaction date cannot precede the portfolio start date.");
  if (today && date > today) throw new TypeError("Transaction date cannot be in the future.");
  const currency = currencyCode(input.currency, strict);
  const result = { id, type, date, currency };
  if (Object.hasOwn(input, "note")) result.note = boundedText(input.note, 500, "Transaction note");
  const isTrade = type === "buy" || type === "sell";
  const applicable = isTrade ? ["ticker", "quantity", "price", "amount", "fee"] : type === "dividend" ? ["ticker", "amount"] : ["amount"];
  for (const key of ["ticker", "quantity", "price", "amount", "fee"]) {
    if (!applicable.includes(key) && Object.hasOwn(input, key) && (strict || ![undefined, null, ""].includes(input[key]))) {
      throw new TypeError(`${key} does not apply to ${type} transactions.`);
    }
  }
  if (isTrade || type === "dividend") result.ticker = tickerCode(input.ticker, strict);
  if (isTrade) {
    result.quantity = number(input.quantity, "Share quantity", strict, true);
    result.price = number(input.price, "Trade price", strict);
    result.amount = finite(result.quantity * result.price);
    result.fee = input.fee === undefined ? 0 : number(input.fee, "Trade fee", strict);
    finite(result.amount + result.fee);
  } else {
    result.amount = number(input.amount, "Transaction amount", strict, type !== "opening_cash");
    if (type === "opening_cash" && date !== startDate) throw new TypeError("Opening cash must be dated on the portfolio start date.");
  }
  const hasCashCurrency = Object.hasOwn(input, "cashCurrency");
  const hasCashAmount = Object.hasOwn(input, "cashAmount");
  if (hasCashCurrency !== hasCashAmount) throw new TypeError("Settled cash currency and amount must be supplied together.");
  if (hasCashCurrency) {
    result.cashCurrency = currencyCode(input.cashCurrency, strict);
    result.cashAmount = number(input.cashAmount, "Settled cash amount", strict);
    if (baseCurrency && result.cashCurrency !== baseCurrency) throw new TypeError("Settled cash currency must match the portfolio reporting currency. Update the settlement records before changing reporting currency.");
    if (type === "sell" && result.fee > result.amount) throw new TypeError("A settled sale cannot have fees above gross proceeds. Record the resulting cash debit separately.");
  }
  if (Object.hasOwn(input, "executedAt")) {
    if (!isTrade) throw new TypeError("Execution time applies only to trades.");
    result.executedAt = instant(input.executedAt, "Execution time", true);
    if (portfolioToday(Date.parse(result.executedAt)) !== date || now !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(String(now)) && Date.parse(result.executedAt) > new Date(now).getTime()) throw new TypeError("Execution time must match the Tallinn transaction date and cannot be in the future.");
  }
  if (Object.hasOwn(input, "totalCost")) {
    if (type !== "buy") throw new TypeError("Broker total cost applies only to purchases.");
    result.totalCost = number(input.totalCost, "Broker total cost", strict, true);
    const unit = currency === "JPY" ? 1 : 0.01;
    if (Math.abs(result.totalCost - (result.amount + result.fee)) > unit / 2 + 1e-8) throw new TypeError("Broker total cost must reconcile with quantity × price plus fees within native currency rounding.");
  }
  if (Object.hasOwn(input, "cashAlreadyRecorded")) {
    if (!isTrade || typeof input.cashAlreadyRecorded !== "boolean" || !hasCashCurrency || result.cashCurrency !== "EUR" || (type==='buy' && result.cashAmount <= 0)) throw new TypeError("Previously recorded cash applies only to trades with exact EUR settlement (positive EUR cost for purchases).");
    result.cashAlreadyRecorded = input.cashAlreadyRecorded;
  }
  if(Object.hasOwn(input,'grossProceeds')||Object.hasOwn(input,'totalProceeds')) {
    if(type!=='sell'||!Object.hasOwn(input,'grossProceeds')||!Object.hasOwn(input,'totalProceeds'))throw new TypeError('Exact gross and net proceeds apply together only to sales.');
    const factor=currency==='JPY'?1:100;
    result.grossProceeds=number(input.grossProceeds,'Broker gross proceeds',strict,true);
    result.totalProceeds=number(input.totalProceeds,'Broker net proceeds',strict);
    if([result.grossProceeds,result.totalProceeds].some(v=>Math.abs(v*factor-Math.round(v*factor))>0.00001)||Math.abs(result.grossProceeds-result.amount)>0.5/factor+1e-8||result.fee>result.grossProceeds||Math.abs(result.totalProceeds-(result.grossProceeds-result.fee))>0.5/factor+1e-8)throw new TypeError('Broker proceeds must reconcile to quantity × price less fees within native minor-unit rounding.');
    result.amount=result.grossProceeds;
    if(result.cashCurrency==='EUR'&&currency==='EUR'&&Math.abs(result.cashAmount-result.totalProceeds)>1e-8)throw new TypeError('EUR sale settlement must match net EUR proceeds.');
  }
  return result;
}

function projectNormalized(book) {
  const realizedSales=[];
  const positions = new Map();
  const eurCosts = new Map();
  const manual = [];
  const cash = new Map();
  const baseCurrency = book.settings.baseCurrency;
  const missingTransactionIds = [];
  const missingCurrencies = new Set();
  const reservedIds = new Set(book.openingHoldings.map(({ id }) => id));
  for (const holding of book.openingHoldings) {
    if (holding.kind === "manual") { manual.push({ ...holding }); continue; }
    const key = `${holding.ticker}|${holding.currency}`;
    const openingCost = holding.currency === "EUR" ? finite(holding.shares * holding.averageCost) : null;
    eurCosts.set(key, eurCosts.has(key) ? addKnownCost(eurCosts.get(key), openingCost) : openingCost);
    const previous = positions.get(key);
    if (!previous) { positions.set(key, { ...holding }); continue; }
    const shares = finite(previous.shares + holding.shares);
    const cost = finite(finite(previous.shares * previous.averageCost) + finite(holding.shares * holding.averageCost));
    previous.shares = shares;
    previous.averageCost = finite(cost / shares);
  }
  const entries = book.transactions.map((entry, index) => ({ entry, index }))
    .sort((a, b) => compareTransactionTime(a.entry, b.entry) || a.index - b.index);
  for (const { entry } of entries) {
    const { type, currency, amount, fee = 0 } = entry;
    let change = amount;
    if (type === "buy" || type === "sell") {
      const key = `${entry.ticker}|${currency}`;
      let holding = positions.get(key);
      if (type === "buy") {
        if (!holding) {
          const id = `ledger:${entry.ticker}:${currency}`;
          if (reservedIds.has(id)) throw new TypeError("An opening holding ID conflicts with a generated ledger position ID.");
          reservedIds.add(id);
          holding = { id, kind: "position", ticker: entry.ticker, label: entry.ticker, shares: 0, averageCost: 0, currency };
          positions.set(key, holding);
        }
        const shares = finite(holding.shares + entry.quantity);
        const cost = finite(finite(holding.shares * holding.averageCost) + finite(entry.totalCost ?? amount + fee));
        const eurPaid = entry.cashCurrency === "EUR" ? entry.cashAmount
          : !entry.cashCurrency && currency === "EUR" ? finite(amount + fee) : null;
        eurCosts.set(key, addKnownCost(eurCosts.has(key) ? eurCosts.get(key) : 0, eurPaid));
        holding.shares = shares;
        holding.averageCost = finite(cost / shares);
        change = -finite(entry.totalCost ?? amount + fee);
      } else {
        const tolerance = Number.EPSILON * 8 * Math.max(holding?.shares || 0, entry.quantity);
        if (!holding || entry.quantity - holding.shares > tolerance) throw new TypeError(`Cannot sell more ${entry.ticker} shares than are held in ${currency} on ${entry.date}.`);
        const remaining = holding.shares - entry.quantity;
        const previousShares = holding.shares;
        const nativeCost=finite(entry.quantity*holding.averageCost);
        holding.shares = Math.abs(remaining) <= tolerance ? 0 : remaining;
        const eurCost = eurCosts.get(key);
        const disposedEurCost=eurCost===null?null:finite(eurCost*entry.quantity/previousShares);
        const net=entry.totalProceeds??finite(amount-fee);
        const eurProceeds=entry.cashCurrency==='EUR'?entry.cashAmount:!entry.cashCurrency&&currency==='EUR'?net:null;
        realizedSales.push({transactionId:entry.id,ticker:entry.ticker,currency,quantity:entry.quantity,nativeCostBasis:nativeCost,netNativeProceeds:net,nativeRealizedGain:finite(net-nativeCost),eurCostBasis:disposedEurCost,eurProceeds,eurRealizedGain:disposedEurCost===null||eurProceeds===null?null:finite(eurProceeds-disposedEurCost)});
        eurCosts.set(key, holding.shares === 0 ? 0 : eurCost === null ? null : finite(eurCost * (holding.shares / previousShares)));
        if (!holding.shares) holding.averageCost = 0;
        change = entry.totalProceeds??finite(amount - fee);
      }
    } else if (type === "withdrawal" || type === "fee") change = -amount;
    const cashCurrency = entry.cashCurrency || currency;
    if (entry.cashCurrency) change = ["buy", "withdrawal", "fee"].includes(type) ? -entry.cashAmount : entry.cashAmount;
    if (entry.cashAlreadyRecorded === true) change = 0;
    cash.set(cashCurrency, finite((cash.get(cashCurrency) || 0) + change));
    if (!entry.cashCurrency && currency !== baseCurrency) {
      missingTransactionIds.push(entry.id);
      missingCurrencies.add(currency);
    }
  }
  const balances = [...cash].sort(([a], [b]) => a.localeCompare(b)).map(([currency, amount]) => ({ currency, amount: Object.is(amount, -0) ? 0 : amount }));
  const knownAmount = cash.get(baseCurrency) || 0;
  const complete = missingTransactionIds.length === 0;
  const reportingCash = { currency: baseCurrency, amount: complete ? knownAmount : null, knownAmount, complete, missingTransactionIds };
  const warnings = balances.filter(({ currency, amount }) => amount < 0 && !missingCurrencies.has(currency) && (currency !== baseCurrency || complete))
    .map(({ currency }) => `${currency} cash is negative. Funding history may be incomplete.`);
  if (!complete) warnings.push(`Reporting cash in ${baseCurrency} needs actual converted cash amounts for ${missingTransactionIds.length} foreign-currency transaction${missingTransactionIds.length === 1 ? "" : "s"}. The balance is incomplete.`);
  if (manual.length) warnings.push("Amount-only legacy holdings do not provide share quantities or cost basis.");
  return { realizedSales,holdings: [...positions.values()].filter(({ shares }) => shares > 0).map((holding) => ({ ...holding })).concat(manual),
    eurCostBases: [...positions.entries()].filter(([, holding]) => holding.shares > 0)
      .map(([key, holding]) => ({ id: holding.id, ticker: holding.ticker, currency: holding.currency, costBasis: eurCosts.get(key) ?? null })),
    cash: balances, reportingCash, warnings };
}

function addKnownCost(first, second) {
  return first === null || second === null ? null : finite(first + second);
}

function plainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
}
function allowedKeys(value, keys, label) {
  if (!plainObject(value) || Object.keys(value).some((key) => !keys.includes(key))) throw new TypeError(`${label} contains unsupported fields.`);
}
function boundedText(value, max, label) {
  if (typeof value !== "string" || value.length > max) throw new TypeError(`${label} must be text of at most ${max.toLocaleString("en-US")} characters.`);
  return value;
}
function entryId(value) {
  const id = boundedText(value, 120, "Entry ID");
  if (!id.trim() || /[\u0000-\u001f]/.test(id)) throw new TypeError("Entry ID must be nonempty text without control characters.");
  return id;
}
function tickerCode(value, strict = false) {
  if (typeof value !== "string") throw new TypeError("Enter a valid stock or ETF ticker.");
  const ticker = value.trim().toUpperCase();
  if ((strict && ticker !== value) || !/^[A-Z0-9][A-Z0-9.-]{0,19}$/.test(ticker) || isBlockedAssetTicker(ticker)) throw new TypeError("Enter a valid stock or ETF ticker.");
  return ticker;
}
function currencyCode(value, strict = false) {
  if (typeof value !== "string") throw new TypeError("Choose a supported currency.");
  const currency = value.trim().toUpperCase();
  if (!CURRENCIES.has(currency) || (strict && currency !== value)) throw new TypeError("Choose a supported currency.");
  return currency;
}
function number(value, label, strict, positive = false) {
  const parsed = typeof value === "number" ? value : !strict && typeof value === "string" && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim()) ? Number(value.trim()) : NaN;
  if (!Number.isFinite(parsed) || (positive ? parsed <= 0 : parsed < 0)) throw new TypeError(`${label} must be ${positive ? "positive" : "zero or positive"} and finite.`);
  return Object.is(parsed, -0) ? 0 : parsed;
}
function finite(value) {
  if (!Number.isFinite(value)) throw new TypeError("Portfolio amounts exceed the supported number range.");
  return value;
}
function calendarDate(value, label) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw new TypeError(`${label} must be a valid YYYY-MM-DD calendar date.`);
  return value;
}
function instant(value, label, strict = false) {
  if (strict && (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value))) throw new TypeError(`${label} must be an ISO UTC timestamp.`);
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) calendarDate(value, label);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || (strict && date.toISOString().slice(0, 10) !== value.slice(0, 10))) throw new TypeError(`${label} is invalid.`);
  return date.toISOString();
}
