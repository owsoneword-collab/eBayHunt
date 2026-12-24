/*
  api/providers/supplierProvider.js   (finds a likely supplier for LIST IT titles)

  Plain English: for titles that pass everything, this asks a supplier service (AliExpress, 1688, CJ Dropshipping
  or any similar one) for a matching product and works out a rough landed cost (product + delivery + a little for packaging).
  The result is shown in the SKU drawer as a suggestion. It never changes your own Total Cost on its own.

  To switch it on, add two Vercel variables: SUPPLIER_API_KEY and SUPPLIER_API_URL (the search address of your supplier service).
  Different services name their fields differently, so the PROVIDER block lists the usual names. If yours is different,
  change the names there. If the variables are missing this file does nothing and the hunt carries on.
*/
const { httpError } = require('../_lib/core');

const PROVIDER = {
  BASE_URL: process.env.SUPPLIER_API_URL || '',
  AUTH: { header: 'Authorization', prefix: 'Bearer ' },
  PARAMS: { query: 'q', limit: 'limit' },
  TIMEOUT_MS: 10000,
  FIELDS: {
    list: ['results', 'items', 'products', 'data'],
    name: ['supplierName', 'storeName', 'store', 'supplier', 'title', 'name'],
    url: ['url', 'productUrl', 'product_url', 'link'],
    price: ['price', 'unitPrice', 'unit_price', 'minPrice'],
    shipping: ['shipping', 'shippingCost', 'shipping_cost', 'freight'],
    currency: ['currency', 'priceCurrency'],
    moq: ['moq', 'minOrder', 'min_order', 'minimumOrder']
  }
};
const isConfigured = () => !!(process.env.SUPPLIER_API_KEY && PROVIDER.BASE_URL);
const pick = (o, names) => { if (!o) return undefined; for (const n of names) if (o[n] !== undefined && o[n] !== null) return o[n]; return undefined; };
const num = v => { if (v && typeof v === 'object') v = pick(v, ['value', 'amount']); const n = typeof v === 'number' ? v : parseFloat(String(v === undefined ? '' : v).replace(/[^0-9.]/g, '')); return Number.isFinite(n) ? n : null; };

// Finds the cheapest sensible match and returns { name, url, estLandedCost, currency, moq } in the MARKET's currency, or null.
async function findSupplier({ query, market, config }) {
  if (!isConfigured()) return null;
  const u = new URL(PROVIDER.BASE_URL); u.searchParams.set(PROVIDER.PARAMS.query, query); u.searchParams.set(PROVIDER.PARAMS.limit, '10');
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), PROVIDER.TIMEOUT_MS);
  let raw;
  try {
    const res = await fetch(u.toString(), { headers: { [PROVIDER.AUTH.header]: PROVIDER.AUTH.prefix + process.env.SUPPLIER_API_KEY, Accept: 'application/json' }, signal: ctl.signal });
    if (!res.ok) throw httpError(502, 'Supplier service answered HTTP ' + res.status);
    raw = await res.json();
  } catch (e) { if (e.name === 'AbortError') throw httpError(504, 'Supplier service timed out'); throw e; }
  finally { clearTimeout(timer); }
  const rows = Array.isArray(raw) ? raw : (pick(raw, PROVIDER.FIELDS.list) || []);
  const F = PROVIDER.FIELDS, buf = 1 + config.SUPPLIER_LANDED_BUFFER_PCT / 100;
  const options = (Array.isArray(rows) ? rows : []).map(r => {
    const price = num(pick(r, F.price)); if (price === null) return null;
    const cur = String(pick(r, F.currency) || 'USD').toUpperCase(), fx = (config.FX_TO_MARKET[cur] || {})[market]; if (!fx) return null;   // unknown currency: skip rather than guess
    const url = String(pick(r, F.url) || ''); 
    return { name: String(pick(r, F.name) || 'Supplier').slice(0, 80), url: /^https?:\/\//i.test(url) ? url : '', estLandedCost: Math.round((price + (num(pick(r, F.shipping)) || 0)) * fx * buf * 100) / 100, currency: config.FEE_MODELS[market].currency, moq: num(pick(r, F.moq)) };
  }).filter(Boolean).sort((a, b) => a.estLandedCost - b.estLandedCost);
  return options[0] || null;
}

// This file is a library, not an endpoint. Calling it directly returns 404.
module.exports = (req, res) => res.status(404).json({ error: 'Not an endpoint' });
module.exports.findSupplier = findSupplier;
module.exports.isConfigured = isConfigured;
