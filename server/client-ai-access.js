import { randomUUID } from 'node:crypto';

const TIME_ZONE = 'America/New_York';
const LEASE_MS = 15 * 60 * 1000;
const dateFormatter = new Intl.DateTimeFormat('en-CA', {
  timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
});

function fail(status, message) { throw Object.assign(new Error(message), {status}); }
function localDay(ms) { return dateFormatter.format(ms); }
let cachedDay;
export function budgetDay(ms) {
  if (cachedDay && ms >= cachedDay.observed && ms < cachedDay.reset) return cachedDay;
  const day = localDay(ms);
  // Locate the next local midnight, including 23- and 25-hour days at DST changes.
  let low = Math.floor(ms / 1000);
  let high = low + 26 * 3600;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (localDay(middle * 1000) === day) low = middle;
    else high = middle;
  }
  const reset = high * 1000;
  cachedDay = {day, observed: ms, reset, resetAt: new Date(reset).toISOString()};
  return cachedDay;
}

export function createClientAiAccess(db, atomic, currentTenantKey, clock = Date.now) {
  const settings = db.prepare('SELECT provider,model,effort,daily_limit AS dailyLimit,revision FROM client_ai_settings WHERE user_id=?');
  const defaults = {provider:null, model:null, effort:null, dailyLimit:null, revision:0};
  const usage = db.prepare("SELECT count(*) AS n FROM client_ai_requests WHERE user_id=? AND day=? AND (state='completed' OR expires>?)");
  const getRequest = db.prepare('SELECT * FROM client_ai_requests WHERE user_id=? AND request_id=?');

  function status(userId) {
    const {revision, ...selection} = settings.get(userId) || defaults;
    const now = clock();
    const {day,resetAt} = budgetDay(now);
    const usedToday = usage.get(userId, day, now).n;
    const remaining = selection.dailyLimit === null ? null : Math.max(0, selection.dailyLimit - usedToday);
    return {...selection, day, timeZone:TIME_ZONE, resetAt, usedToday, remaining};
  }

  // Called inside the user-management write transaction. Unchanged selections can
  // keep their limit even when the provider is offline or its model list is stale.
  function configure(userId, input, validateSelection, privateCatalogId) {
    if (!input || typeof input !== 'object' || Array.isArray(input) ||
        Object.keys(input).some(k => !['provider','model','effort','dailyLimit'].includes(k))) {
      fail(400, 'Choose valid AI access settings.');
    }
    const old = settings.get(userId) || defaults;
    const next = {...old, ...input};
    if (next.dailyLimit !== null && (!Number.isSafeInteger(next.dailyLimit) || next.dailyLimit < 0)) {
      fail(400, 'Enter a nonnegative whole number for the daily limit, or choose unlimited.');
    }
    if (next.provider === null || next.model === null) {
      if (next.provider !== null || next.model !== null || next.effort !== null) fail(400, 'Select both a provider and a model, or disable AI access.');
    } else if (next.provider !== old.provider || next.model !== old.model || next.effort !== old.effort) {
      if (typeof next.provider !== 'string' || typeof next.model !== 'string' || (next.effort !== null && typeof next.effort !== 'string')) {
        fail(400, 'Choose a provider, model and supported effort.');
      }
      const accepted = validateSelection({provider:next.provider, model:next.model, effort:next.effort}, privateCatalogId);
      next.provider = accepted.provider;
      next.model = accepted.model;
      next.effort = accepted.effort ?? null;
    }
    if (['provider','model','effort','dailyLimit'].every(k => next[k] === old[k])) return;
    db.prepare('INSERT INTO client_ai_settings(user_id,provider,model,effort,daily_limit,revision) VALUES(?,?,?,?,?,1) ' +
      'ON CONFLICT(user_id) DO UPDATE SET provider=excluded.provider,model=excluded.model,effort=excluded.effort,daily_limit=excluded.daily_limit,revision=revision+1')
      .run(userId, next.provider, next.model, next.effort, next.dailyLimit);
  }

  // Only Agents may pass a selection resolved from a saved accountant assignment.
  function reserve(userId, businessId, requestId, assignedModel) {
    if (typeof requestId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(requestId)) fail(400, 'Provide a valid message request ID.');
    return atomic(() => {
      const tenantKey = currentTenantKey(userId, businessId);
      if (!tenantKey) fail(403, 'You do not have AI access to this business.');
      const base = settings.get(userId) || defaults;
      const config = assignedModel ? {...base,provider:assignedModel.provider,model:assignedModel.model,effort:assignedModel.effort} : base;
      if (!config.provider || !config.model) fail(403, 'Your accountant has not enabled AI for this login.');
      const previous = getRequest.get(userId, requestId);
      const now = clock();
      if (previous) {
        if (previous.business_id !== businessId || previous.tenant_key !== tenantKey) fail(409, 'This message ID was used for a different business.');
        if (previous.state === 'completed') return {state:'completed', userId, businessId, requestId};
        if (previous.expires > now) fail(409, 'This message is already being processed.');
      }
      const {day} = budgetDay(now);
      if (config.dailyLimit !== null && usage.get(userId, day, now).n >= config.dailyLimit) {
        fail(429, 'Your daily AI message limit has been reached.');
      }
      const leaseId = randomUUID();
      db.prepare("INSERT INTO client_ai_requests(user_id,request_id,business_id,tenant_key,day,state,lease_id,expires,revision) VALUES(?,?,?,?,?,'pending',?,?,?) " +
        "ON CONFLICT(user_id,request_id) DO UPDATE SET day=excluded.day,state='pending',lease_id=excluded.lease_id,expires=excluded.expires,revision=excluded.revision")
        .run(userId, requestId, businessId, tenantKey, day, leaseId, now + LEASE_MS, config.revision);
      return {state:'reserved', userId, businessId, requestId, leaseId, day, provider:config.provider, model:config.model, effort:config.effort};
    });
  }

  // Persist the chat reply and finalize the counter under the same SQLite commit.
  // Failed or expired leases cannot finalize another attempt's turn.
  function finish(reservation, onFinish) {
    if (!reservation || reservation.state !== 'reserved') return false;
    const {userId, businessId, requestId, leaseId} = reservation;
    return atomic(() => {
      const row = getRequest.get(userId, requestId);
      if (row?.state !== 'pending' || row.lease_id !== leaseId || row.business_id !== businessId || row.expires <= clock()) return false;
      if (row.revision !== (settings.get(userId) || defaults).revision || row.tenant_key !== currentTenantKey(userId, businessId)) return false;
      if (onFinish) {
        const result = onFinish(db);
        if (result && typeof result.then === 'function') throw new Error('A chat completion callback must be synchronous.');
      }
      db.prepare("UPDATE client_ai_requests SET state='completed' WHERE user_id=? AND request_id=? AND lease_id=?").run(userId, requestId, leaseId);
      return true;
    });
  }
  function release(reservation) {
    if (!reservation || reservation.state !== 'reserved') return false;
    return !!db.prepare("DELETE FROM client_ai_requests WHERE user_id=? AND request_id=? AND lease_id=? AND state='pending'")
      .run(reservation.userId, reservation.requestId, reservation.leaseId).changes;
  }
  return {status, configure, reserve, finish, release};
}
