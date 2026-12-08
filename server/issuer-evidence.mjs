import {sicSector,verifiedClassification} from '../js/analysis/issuer-classification.js';
import {normalizeExchangeRate} from '../js/data/exchange-rate.js';

const DAY = 86400000;
const industries = {
  3571: 'Electronic Computers',
  3674: 'Semiconductors & Related Devices',
  3679: 'Electronic Components, NEC',
  7372: 'Services-Prepackaged Software',
  7373: 'Services-Computer Integrated Systems Design',
};

export function readIssuerEvidence(catalog, now) {
  const entries = new Map();
  for (const row of catalog?.issuers || []) {
    if (!/^[A-Z][A-Z0-9.-]{0,19}$/.test(row.ticker) || !/^\d{1,10}$/.test(row.cik) ||
      !/^\d{10}-\d{2}-\d{6}$/.test(row.accession) || !/^[a-z0-9.-]+\.htm$/i.test(row.document) ||
      !/^[A-Z]{2}$/.test(row.country) || !/^[A-Z]{2,12}$/.test(row.exchange) || !industries[row.sic] ||
      !(Date.parse(row.filed) <= Date.parse(catalog.verifiedAt))) continue;
    const base = `https://www.sec.gov/Archives/edgar/data/${row.cik}/${row.accession.replaceAll('-', '')}/`;
    const classification = {
      ticker: row.ticker, cik: row.cik, companyName: row.companyName, exchange: row.exchange, country: row.country,
      sic: row.sic, industry: industries[row.sic], sector: sicSector(row.sic),
      source: 'SEC filing index', sourceUrl: `${base}${row.accession}-index.${row.extension === 'html' ? 'html' : 'htm'}`,
      listingSourceUrl: base + row.document, taxonomy: 'SEC SIC', level: 'four-digit SIC industry',
      verificationStatus: 'verified', verifiedAt: catalog.verifiedAt, filed: row.filed,
      securityType: row.securityType || 'common',
    };
    if (!verifiedClassification(classification, {now})) continue;
    if (classification.securityType === 'ADR' && Number.isFinite(row.ordinarySharesPerReceipt) && row.ordinarySharesPerReceipt > 0) {
      classification.depositaryRatio = {ordinarySharesPerReceipt:row.ordinarySharesPerReceipt,sourceUrl:classification.listingSourceUrl,
        filed:row.filed,verifiedAt:classification.verifiedAt};
    }
    if (Number.isSafeInteger(row.shares) && row.shares > 0 && classification.securityType === 'common' &&
        Date.parse(row.sharesAsOf) <= Date.parse(row.filed)) {
      classification.outstandingShares = {value:row.shares, unit:'shares', asOf:row.sharesAsOf, filed:row.filed,
        currency:'USD', classBasis:'single common share class', sourceUrl:classification.listingSourceUrl};
    }
    entries.set(row.ticker, classification);
  }
  for (const [ticker, classification] of entries) {
    const peers = new Map();
    for (const comparison of catalog.comparisons || []) {
      if (!Array.isArray(comparison.tickers) || !comparison.tickers.includes(ticker) ||
        typeof comparison.activity !== 'string' || !/^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\//.test(comparison.sourceUrl)) continue;
      for (const candidate of comparison.tickers) {
        if (entries.has(candidate) && entries.get(candidate).cik !== classification.cik && !peers.has(candidate)) {
          peers.set(candidate, {ticker:candidate, activity:comparison.activity, sourceUrl:comparison.sourceUrl});
        }
      }
    }
    classification.comparableActivities = [...peers.values()];
  }
  return entries;
}

export function quoteWithMarketCap(history, classification, now) {
  const quote = history?.quote;
  if (!quote || Number.isFinite(quote.marketCap) && quote.marketCap > 0) return quote;
  const shares = classification?.outstandingShares;
  const quoteAt = Date.parse(quote.quoteTime);
  const shareTime = Date.parse(shares?.asOf);
  const exchange = String(quote.exchange || '').toUpperCase();
  if (!verifiedClassification(classification,{now}) || classification.ticker !== quote.ticker || !matchesExchange(classification.exchange,exchange) ||
    history.instrumentType !== 'EQUITY' || classification.securityType !== 'common' || shares?.classBasis !== 'single common share class' || shares.unit !== 'shares' ||
    shares.currency !== quote.currency || !Number.isSafeInteger(shares.value) || shares.value <= 0 ||
    !(Date.parse(shares.filed) <= quoteAt && quoteAt <= now && now-quoteAt <= 7*DAY && quoteAt-shareTime >= 0 && quoteAt-shareTime <= 120*DAY) ||
    history.splitsComplete !== true || !Array.isArray(history.splits) || !(Date.parse(history.prices?.[0]?.date) <= shareTime) ||
    history.splits.some(split => Date.parse(split.date) >= shareTime) || !Number.isFinite(quote.price) || quote.price <= 0) return quote;
  const marketCap = quote.price * shares.value;
  if (!Number.isFinite(marketCap)) return quote;
  return {...quote,marketCap,marketCapEvidence:{method:'Dated quote × most recently verified reported shares',
    estimate:true,quoteTimestamp:quote.quoteTime,currency:quote.currency,...shares}};
}

function matchesExchange(listing,exchange) {
  if(listing==='NASDAQ')return /^NASDAQ(?:GS|GM|CM| GLOBAL (?:SELECT )?MARKET)?$/.test(exchange);
  return listing==='NYSE'&&/^(?:NYSE|NEW YORK STOCK EXCHANGE)$/.test(exchange);
}

export function valuationQuote(quote, financial, fx, now) {
  const company=financial?.issuerMetadata, terms=company?.depositaryRatio;
  const observed=Date.parse(quote?.quoteTime);
  const reference=normalizeExchangeRate(fx,{now});
  if(!quote || !terms || !verifiedClassification(company,{now}) || company.ticker!==quote.ticker ||
    !matchesExchange(company.exchange,String(quote.exchange||'').toUpperCase()) ||
    quote.currency!=='USD' || financial.currency!=='EUR' || !reference || !(observed<=now && now-observed<=7*DAY) ||
    !Number.isFinite(terms.ordinarySharesPerReceipt) || terms.ordinarySharesPerReceipt<=0 ||
    !Number.isFinite(quote.price) || quote.price<=0) return null;
  const quoteDay=Date.parse(new Date(observed).toISOString().slice(0,10));
  const rateDay=Date.parse(reference.date);
  if (!(Date.parse(terms.filed)<=quoteDay && rateDay<=quoteDay && quoteDay-rateDay<=3*DAY)) return null;
  const price=quote.price*reference.rate/terms.ordinarySharesPerReceipt;
  if(!Number.isFinite(price)||price<=0)return null;
  // An ADR quote supports ordinary-share P/E. Its provider market cap may
  // describe a different share basis, so it is left out of the valuation.
  return {...quote,price,currency:financial.currency,marketCap:null,
    valuationBasis:{method:'Depositary receipt price per ordinary share in reporting currency',originalPrice:quote.price,
      originalCurrency:quote.currency,...terms,fxDate:reference.date,fxRate:reference.rate,fxSource:reference.source}};
}
