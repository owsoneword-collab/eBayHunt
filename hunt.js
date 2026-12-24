/*
  api/cron/hunt.js   (runs by itself on a schedule: see "crons" in vercel.json)

  Plain English: once a day Vercel visits this address. It looks at the saved Hunt Presets, finds the ones that are due
  (daily or weekly), runs a hunt for each market in the preset, saves the verified winners and sets the next run time.
  Webhooks (n8n, Slack, Sheets) fire exactly like a hand-started hunt.

  Safety: it only answers when Vercel sends your CRON_SECRET, so nobody else can start hunts.
  Setup: add a Vercel variable CRON_SECRET (any long random text). Without it this scheduler stays switched off.
  Each visit runs at most CONFIG.CRON_MAX_RUNS market sweeps (api/config.js) so it finishes inside the time limit;
  anything left over is picked up on the next visit.
*/
const crypto = require('crypto');
const { CONFIG } = require('../config');
const { executeHunt } = require('../hunt');
const { httpError, isReady, route, db } = require('../_lib/core');

const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };

module.exports = route(async (req, res) => {
  if (!process.env.CRON_SECRET) throw httpError(503, 'Scheduled hunts are off. Add CRON_SECRET in Vercel to switch them on.');
  if (!eq(req.headers.authorization || '', 'Bearer ' + process.env.CRON_SECRET)) throw httpError(401, 'Not allowed');
  if (!isReady()) throw httpError(503, 'Setup is not finished');
  const due = await db('hunt_presets?enabled=eq.true&next_run_at=lte.' + encodeURIComponent(new Date().toISOString()) + '&select=*,workspace:workspaces(*)&order=next_run_at.asc&limit=20');
  const report = []; let runs = 0;
  for (const p of due) {
    if (runs >= CONFIG.CRON_MAX_RUNS) break;
    let status = 'ok', saved = 0;
    for (const market of p.markets) {
      if (runs >= CONFIG.CRON_MAX_RUNS) { status = 'partial'; break; }
      runs++;
      try { const r = await executeHunt({ ctx: { workspace: p.workspace, user: null }, market, niche: p.niche, batch: p.batch_size, seeds: p.seeds || [], repeat: false }); saved += r.sample ? 0 : r.metrics.saved; if (r.sample) status = 'sample mode (no SoldComps key)'; }
      catch (e) { status = 'error: ' + e.message; }   // quota reached, billing paused, provider error: recorded, never crashes the scheduler
      p.workspace = (await db('workspaces?id=eq.' + p.workspace_id + '&select=*'))[0] || p.workspace;
    }
    if (status !== 'partial') {
      const next = new Date(Date.now() + (p.frequency === 'weekly' ? 7 : 1) * 86400000 - 3600000).toISOString();   // an hour early so the daily visit never misses it
      await db('hunt_presets?id=eq.' + p.id, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: { last_run_at: new Date().toISOString(), next_run_at: next, last_status: status.slice(0, 120) + (saved ? ' (' + saved + ' saved)' : '') } });
    }
    report.push({ preset: p.name, status, saved });
  }
  res.status(200).json({ ok: true, due: due.length, ran: runs, report });
});
