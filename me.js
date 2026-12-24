/*
  api/me.js  (GET /api/me)
  Called right after sign-in. Tells the browser who the user is, which workspace they are in and whether
  hunts are enabled. Only the owner also receives the setup status (which environment variables are present).
  GET /api/me?diagnostics=1 (owner only) runs a quick database check for the Test Connection button.
*/
const { CONFIG } = require('./config');
const { httpError, envStatus, huntConfigured, route, db, requireUser } = require('./_lib/core');

module.exports = route(async (req, res) => {
  if (req.method !== 'GET') throw httpError(405, 'Use GET');
  const ctx = await requireUser(req), ws = ctx.workspace, owner = ctx.role === 'owner', env = envStatus();
  const period = new Date().toISOString().slice(0, 7) + '-01';
  const out = {
    user: { id: ctx.user.id, email: ctx.user.email, role: ctx.role },
    workspace: { id: ws.id, name: ws.name, plan_tier: ws.plan_tier, billing_status: ws.billing_status,
      monthly_hunt_quota: ws.monthly_hunt_quota != null ? ws.monthly_hunt_quota : CONFIG.PLAN_QUOTAS[ws.plan_tier], hunts_used: ws.quota_period_start < period ? 0 : ws.hunts_used_this_month },
    huntsEnabled: huntConfigured()
  };
  if (owner) {
    out.workspace.stripe_customer_id = ws.stripe_customer_id;
    out.setup = { env };
    if (req.query && req.query.diagnostics) {
      const checks = [];
      for (const [name, path] of [['Users table', 'users?select=id&limit=1'], ['SKUs table', 'skus?select=id&limit=1'], ['Hunt runs table', 'hunt_runs?select=id&limit=1'], ['Integrations table', 'integrations?select=id&limit=1']]) {
        try { await db(path); checks.push({ name, ok: true }); } catch (e) { checks.push({ name, ok: false, detail: e.message }); }
      }
      out.diagnostics = checks;
    }
  }
  res.status(200).json(out);
});
