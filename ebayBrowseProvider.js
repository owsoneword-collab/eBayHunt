/*
  api/providers/ebayBrowseProvider.js   (eBay's official free Browse API: LIVE competition)

  Plain English: this file asks eBay itself how many sellers are listing a product right now, what they charge
  and what they charge for delivery. It is free. Nobody has to log in: it uses eBay's "application" sign-in,
  which only needs EBAY_CLIENT_ID and EBAY_CLIENT_SECRET (from developer.ebay.com, "Production" keys).

  The temporary eBay access pass is remembered on the server until it expires, so we do not ask for a new one on every search.
  If the keys are missing, isConfigured() says so and the hunt quietly uses SoldComps instead.
*/
const { httpError } = require('../_lib/core');

const EBAY = {
  AUTH_URL: 'https://api.ebay.com/identity/v1/oauth2/token',
  SEARCH_URL: 'https://api.ebay.com/buy/browse/v1/item_summary/search',
  SCOPE: 'https://api.ebay.com/oauth/api_scope',
  MARKETPLACE: { UK: 'EBAY_GB', US: 'EBAY_US', AU: 'EBAY_AU' },   // sent in the X-EBAY-C-MARKETPLACE-ID header
  TIMEOUT_MS: 12000, RETRIES: 2, BACKOFF_MS: 700, LIMIT: 200
};
const sleep = ms => new Promise(r => setTimeout(r, ms));
const round = (n, d) => { const f = Math.pow(10, d); return Math.round(n * f) / f; };
const isConfigured = () => !!(process.env.EBAY_CLIENT_ID && process.env.EBAY_CLIENT_SECRET);

// ---- The remembered access pass ----
const pass = { token: '', expiresAt: 0, pending: null };
async function getToken(force) {
  if (!force && pass.token && Date.now() < pass.expiresAt) return pass.token;
  if (pass.pending) return pass.pending;              // someone else is already fetching it: wait for the same answer
  pass.pending = (async () => {
    try {
      const basic = Buffer.from(process.env.EBAY_CLIENT_ID + ':' + process.env.EBAY_CLIENT_SECRET).toString('base64');
      const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), EBAY.TIMEOUT_MS);
      const res = await fetch(EBAY.AUTH_URL, { method: 'POST', headers: { Authorization: 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=client_credentials&scope=' + encodeURIComponent(EBAY.SCOPE), signal: ctl.signal });
      clearTimeout(timer);
      if (!res.ok) throw httpError(502, 'eBay rejected EBAY_CLIENT_ID / EBAY_CLIENT_SECRET (HTTP ' + res.status + '). Use the Production keys.');
      const d = await res.json();
      pass.token = d.access_token; pass.expiresAt = Date.now() + Math.max(60, (Number(d.expires_in) || 7200) - 120) * 1000;   // renew two minutes early
      return pass.token;
    } catch (e) { if (e.name === 'AbortError') throw httpError(504, 'eBay sign-in timed out'); throw e; }
    finally { pass.pending = null; }
  })();
  return pass.pending;
}

const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
const avg = a => a.length ? round(a.reduce((n, x) => n + x, 0) / a.length, 2) : null;

// Turns eBay's answer into the numbers the hunt needs.
function summarize(d) {
  const items = Array.isArray(d.itemSummaries) ? d.itemSummaries : [], bySeller = new Map(), prices = [], ships = [], images = [];
  items.forEach(i => {
    const s = (i.seller && i.seller.username) || 'unknown', p = num(i.price && i.price.value), sh = i.shippingOptions && i.shippingOptions[0] ? num(i.shippingOptions[0].shippingCost && i.shippingOptions[0].shippingCost.value) : null, img = i.image && i.image.imageUrl;
    bySeller.set(s, (bySeller.get(s) || 0) + 1); if (p !== null) prices.push(p); if (sh !== null) ships.push(sh); if (img && images.length < 4 && !images.includes(img)) images.push(img);
  });
  const total = Number.isFinite(+d.total) ? +d.total : items.length;
  return { source: 'ebay_browse', sellersKnown: true, activeCount: total, uniqueSellers: bySeller.size, topSellerShare: items.length ? round(Math.max(...bySeller.values()) / items.length * 100, 1) : 0, sampled: total > items.length,
    lowPrice: prices.length ? Math.min(...prices) : null, avgPrice: avg(prices), avgShipping: avg(ships), images };
}

// Live competition for one search phrase in one marketplace (new items only).
async function fetchActiveCompetition({ query, market }) {
  if (!isConfigured()) throw httpError(503, 'eBay keys are not set');
  const url = EBAY.SEARCH_URL + '?q=' + encodeURIComponent(query) + '&limit=' + EBAY.LIMIT + '&filter=' + encodeURIComponent('conditionIds:{1000}');
  let refreshed = false;
  for (let attempt = 0; ; attempt++) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), EBAY.TIMEOUT_MS);
    try {
      const res = await fetch(url, { headers: { Authorization: 'Bearer ' + await getToken(false), 'X-EBAY-C-MARKETPLACE-ID': EBAY.MARKETPLACE[market], Accept: 'application/json' }, signal: ctl.signal });
      clearTimeout(timer);
      if (res.status === 401 && !refreshed) { refreshed = true; await getToken(true); continue; }     // the pass expired early: get a fresh one once
      if (res.status === 429 || res.status >= 500) {
        const wait = (Number(res.headers.get('retry-after')) || 0) * 1000 || EBAY.BACKOFF_MS * Math.pow(2, attempt);
        if (attempt < EBAY.RETRIES && wait <= 8000) { await sleep(wait); continue; }
        const e = httpError(res.status === 429 ? 429 : 502, res.status === 429 ? 'eBay is rate limiting us' : 'eBay is having problems (HTTP ' + res.status + ')'); e.retryAfter = Math.ceil(wait / 1000); throw e;
      }
      if (!res.ok) throw httpError(502, 'eBay Browse API answered HTTP ' + res.status);
      return summarize(await res.json());
    } catch (e) {
      clearTimeout(timer);
      if (e.name === 'AbortError') { if (attempt < EBAY.RETRIES) { await sleep(EBAY.BACKOFF_MS * Math.pow(2, attempt)); continue; } throw httpError(504, 'eBay timed out'); }
      throw e;
    }
  }
}

// This file is a library, not an endpoint. Calling it directly returns 404.
module.exports = (req, res) => res.status(404).json({ error: 'Not an endpoint' });
module.exports.fetchActiveCompetition = fetchActiveCompetition;
module.exports.isConfigured = isConfigured;
module.exports.getToken = getToken;
module.exports.summarize = summarize;
