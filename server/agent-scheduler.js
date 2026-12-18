// Durable wall-clock routines. The host authorizes the workspace and rechecks
// current permissions and provider settings in execute() on every invocation.
import { randomUUID } from 'node:crypto';

const DAY = 86400000;
const TIMEOUT = 30 * 60000;
const LEASE = TIMEOUT + 60000;
const MAX_RUNNING = 6;
const MAX_PER_USER = 2;
const MAX_FAILURES = 3;

function fail(message, status = 400) { throw Object.assign(new Error(message), { status }); }
function text(value, max, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail('Enter a valid ' + label + '.');
  return value.trim();
}
function checkEnabled(value) {
  if (typeof value !== 'boolean') fail('Choose whether to enable this routine.');
  return value;
}

function wallClock(timezone) {
  if (typeof timezone !== 'string' || timezone.length > 100 || !/^[A-Za-z]/.test(timezone)) fail('Choose a valid time zone.');
  let format;
  try {
    format = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric', month: 'numeric',
      day: 'numeric', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' });
  } catch { fail('Choose a valid time zone.'); }
  // Represent local calendar components on a UTC axis for date arithmetic.
  return ms => {
    const p = {};
    for (const part of format.formatToParts(ms)) p[part.type] = Number(part.value);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  };
}

// Strictly after "after". A missing spring-forward time slides forward by the
// gap. During fall-back only the first instance of an ambiguous time is used.
export function nextRoutineRun({ frequency, time, timezone, weekday, monthday }, after) {
  if (!['daily', 'weekdays', 'weekly', 'monthly'].includes(frequency)) fail('Choose a routine frequency.');
  if (typeof time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) fail('Choose a time in HH:MM format.');
  if (frequency === 'weekly' && (!Number.isInteger(weekday) || weekday < 0 || weekday > 6)) fail('Choose a day of the week.');
  if (frequency === 'monthly' && (!Number.isInteger(monthday) || monthday < 1 || monthday > 31)) fail('Choose a day of the month.');
  const wall = wallClock(timezone);
  const [hour, minute] = time.split(':').map(Number);
  const today = Math.floor(wall(after) / DAY) * DAY;
  for (let i = 0; i <= 62; i++) {
    const date = new Date(today + i * DAY);
    const day = date.getUTCDay();
    if (frequency === 'weekdays' && (day === 0 || day === 6)) continue;
    if (frequency === 'weekly' && day !== weekday) continue;
    if (frequency === 'monthly') {
      const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
      if (date.getUTCDate() !== Math.min(monthday, end)) continue;
    }
    const target = date.getTime() + (hour * 60 + minute) * 60000;
    // Sample both sides of possible offset changes. For a gap only the later
    // candidate maps to a time on or after the desired local minute.
    const candidates = [target - DAY, target + DAY].map(t => target + t - wall(t)).sort((a, b) => a - b);
    const instant = candidates.find(t => wall(t) >= target);
    if (instant > after) return instant;
  }
  fail('Unable to calculate the next occurrence.');
}

const schema = `
CREATE TABLE IF NOT EXISTS agent_routines (
  id TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant TEXT NOT NULL, business_id INTEGER NOT NULL, config TEXT NOT NULL,
  next_run INTEGER, failures INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS routine_owner ON agent_routines(user_id,tenant,business_id);
CREATE INDEX IF NOT EXISTS routine_due ON agent_routines(next_run) WHERE next_run IS NOT NULL;
CREATE TABLE IF NOT EXISTS agent_routine_runs (
  id TEXT PRIMARY KEY, routine TEXT NOT NULL REFERENCES agent_routines(id) ON DELETE CASCADE,
  scheduled_at INTEGER, started_at INTEGER NOT NULL, finished_at INTEGER, status TEXT NOT NULL,
  thread TEXT REFERENCES agent_threads(id) ON DELETE SET NULL, error TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS routine_active ON agent_routine_runs(routine) WHERE status='running';
CREATE INDEX IF NOT EXISTS routine_history ON agent_routine_runs(routine);
`;

function configFor(input) {
  const { frequency, time, timezone, settings = {} } = input;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings) ||
      Buffer.byteLength(JSON.stringify(settings)) > 16384) fail('Invalid routine settings.');
  return {
    name: text(input.name, 100, 'routine name'), agent: text(input.agent, 100, 'routine agent'),
    message: settings.mode === 'overview' && !input.message ? '' : text(input.message, 8000, 'routine message'),
    books: input.books === true, frequency, time, timezone,
    weekday: frequency === 'weekly' ? input.weekday : null,
    monthday: frequency === 'monthly' ? input.monthday : null, settings,
  };
}

function owner({ uid, tenant, bid }) {
  if (!Number.isSafeInteger(uid) || !Number.isSafeInteger(bid) || typeof tenant !== 'string' || !tenant) fail('Invalid routine workspace.');
  return [uid, tenant, bid];
}

export function createAgentScheduler({ db, execute, clock = Date.now }) {
  db.exec(schema);
  const active = new Map();
  let timer;

  // No network calls inside SQLite transactions. A claim and schedule advance
  // commit together before the executor can see a job, including after restart.
  function atomic(action) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = action(); db.exec('COMMIT'); return result; }
    catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  const where = 'user_id=? AND tenant=? AND business_id=?';
  const byId = db.prepare('SELECT * FROM agent_routines WHERE ' + where + ' AND id=?');
  const history = db.prepare(`SELECT id,scheduled_at AS scheduledAt,started_at AS startedAt,
      finished_at AS finishedAt,status,thread,error FROM agent_routine_runs WHERE routine=?
      ORDER BY rowid DESC LIMIT 20`);
  const busy = db.prepare("SELECT 1 FROM agent_routine_runs WHERE routine=? AND status='running'");
  function find(scope, id) {
    const row = typeof id === 'string' && byId.get(...owner(scope), id);
    if (!row) fail('Routine not found.', 404);
    return row;
  }
  function view(row) {
    const runs = history.all(row.id).map(r => ({ ...r, manual: r.scheduledAt === null }));
    return { ...JSON.parse(row.config), id: row.id, enabled: row.next_run !== null, nextRun: row.next_run,
      failures: row.failures, running: runs.some(r => r.status === 'running'), history: runs };
  }
  const get = (scope, id) => view(find(scope, id));
  function list(scope) {
    return db.prepare('SELECT * FROM agent_routines WHERE ' + where + ' ORDER BY rowid DESC').all(...owner(scope)).map(view);
  }
  function save(scope, input) {
    const config = configFor(input);
    const next = nextRoutineRun(config, clock());
    return atomic(() => {
      const existing = input.id == null ? null : find(scope, input.id);
      const id = existing?.id || randomUUID();
      const enabled = input.enabled === undefined ? !existing || existing.next_run !== null : checkEnabled(input.enabled);
      if (existing) {
        if (busy.get(id)) fail('Wait for the running routine to finish before editing it.', 409);
        db.prepare('UPDATE agent_routines SET config=?,next_run=?,failures=0 WHERE id=?')
          .run(JSON.stringify(config), enabled ? next : null, id);
      } else {
        if (db.prepare('SELECT count(*) n FROM agent_routines WHERE ' + where).get(...owner(scope)).n >= 20)
          fail('Remove an old routine before adding another.');
        db.prepare('INSERT INTO agent_routines(id,user_id,tenant,business_id,config,next_run) VALUES(?,?,?,?,?,?)')
          .run(id, ...owner(scope), JSON.stringify(config), enabled ? next : null);
      }
      return get(scope, id);
    });
  }
  function setEnabled(scope, id, enabled) {
    checkEnabled(enabled);
    return atomic(() => {
      const row = find(scope, id);
      if (enabled !== (row.next_run !== null)) {
        const next = enabled ? nextRoutineRun(JSON.parse(row.config), clock()) : null;
        db.prepare('UPDATE agent_routines SET next_run=?, failures=0 WHERE id=?').run(next, id);
      }
      return get(scope, id);
    });
  }
  function remove(scope, id) {
    return atomic(() => {
      find(scope, id);
      if (busy.get(id)) fail('Wait for the running routine to finish before removing it.', 409);
      db.prepare('DELETE FROM agent_routines WHERE id=?').run(id);
    });
  }

  function finish(id, runId, status, error, thread, disable = false) {
    const row = db.prepare('SELECT * FROM agent_routines WHERE id=?').get(id);
    if (!row) return;
    const now = clock();
    const link = typeof thread === 'string' && db.prepare('SELECT id FROM agent_threads WHERE id=? AND user_id=? AND tenant=?')
      .get(thread, row.user_id, row.tenant);
    const changed = db.prepare(`UPDATE agent_routine_runs SET status=?,finished_at=?,error=?,thread=?
      WHERE id=? AND routine=? AND status='running'`).run(status, now, error, link?.id ?? null, runId, id);
    if (!changed.changes) return; // A late result cannot overwrite an expired lease.
    const config = JSON.parse(row.config);
    const remote = ['grok', 'hermes'].includes(config.settings.mode);
    const failed = status === 'failed' || status === 'interrupted';
    const failures = failed ? row.failures + 1 : 0;
    let next = row.next_run;
    // The remote side may already have acted even when a callback never arrives.
    // Keep the report available and require a deliberate resume after review.
    if (disable || status === 'review' || (remote && failed) || failures >= MAX_FAILURES) next = null;
    else if (next !== null && next <= now) next = nextRoutineRun(config, now);
    db.prepare('UPDATE agent_routines SET failures=?,next_run=? WHERE id=?').run(failures, next, id);
  }

  function recover(now) {
    const stale = db.prepare(`SELECT id,routine FROM agent_routine_runs
      WHERE status='running' AND started_at<=?`).all(now - LEASE);
    for (const r of stale) finish(r.routine, r.id, 'interrupted', 'Routine interrupted. Check prior actions before running again.');
  }
  function claim(row, manual, now) {
    if (busy.get(row.id) || active.has(row.id)) fail('This routine is already running.', 409);
    const routine = view(row);
    const runId = randomUUID();
    const scope = { uid: row.user_id, tenant: row.tenant, bid: row.business_id };
    // Coalesce missed occurrences into a single task. A manual start also
    // consumes a due occurrence so the poller cannot immediately repeat it.
    if (row.next_run !== null && row.next_run <= now) {
      db.prepare('UPDATE agent_routines SET next_run=? WHERE id=?').run(nextRoutineRun(routine, now), row.id);
    }
    db.prepare(`INSERT INTO agent_routine_runs(id,routine,scheduled_at,started_at,status)
      VALUES(?,?,?,?,'running')`).run(runId, row.id, manual ? null : row.next_run, now);
    db.prepare(`DELETE FROM agent_routine_runs WHERE routine=? AND rowid IN
      (SELECT rowid FROM agent_routine_runs WHERE routine=? ORDER BY rowid DESC LIMIT -1 OFFSET 20)`)
      .run(row.id, row.id);
    return { scope, routine, runId, manual };
  }

  function launch(task) {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT)]);
    const { id } = task.routine;
    const work = Promise.resolve().then(async () => {
      let outcome;
      try {
        signal.throwIfAborted();
        outcome = await execute({ ...task, signal });
      } catch (e) {
        outcome = { status: e?.status, error: e?.status && e.message || 'Routine could not finish.' };
      }
      const thread = outcome?.thread;
      const error = signal.aborted ? 'Routine stopped or timed out. Check prior actions before retrying.' :
        outcome?.error ? String(outcome.error).slice(0, 300) : outcome?.status >= 400 ? 'Routine could not finish.' : null;
      const status = error ? 'failed' : outcome?.review === true ? 'review' : 'completed';
      atomic(() => finish(id, task.runId, status, error, thread, [401,403,404].includes(outcome?.status)));
    }).catch(() => console.error('Unable to record a routine result.')).finally(() => active.delete(id));
    active.set(id, { controller, work });
    return work;
  }

  function capacity() {
    const byUser = new Map();
    let available = MAX_RUNNING;
    for (const { user_id, n } of db.prepare(`SELECT r.user_id,count(*) n FROM agent_routines r
      JOIN agent_routine_runs h ON h.routine=r.id WHERE h.status='running' GROUP BY r.user_id`).all()) {
      available -= n;
      byUser.set(user_id, n);
    }
    return uid => {
      const count = byUser.get(uid) || 0;
      if (available <= 0 || count >= MAX_PER_USER) return false;
      available--;
      byUser.set(uid, count + 1);
      return true;
    };
  }

  function runNow(scope, id) {
    const task = atomic(() => {
      const now = clock();
      recover(now);
      const row = find(scope, id);
      const takeSlot = capacity();
      if (!takeSlot(scope.uid)) fail('Wait for another routine to finish.', 429);
      return claim(row, true, now);
    });
    void launch(task);
    return { id: task.runId };
  }
  async function tick() {
    const tasks = atomic(() => {
      const now = clock();
      recover(now);
      const pending = [];
      const takeSlot = capacity();
      const rows = db.prepare(`SELECT id,user_id FROM agent_routines WHERE next_run<=?
        AND NOT EXISTS (SELECT 1 FROM agent_routine_runs h WHERE h.routine=agent_routines.id AND h.status='running')
        ORDER BY next_run`).all(now);
      for (const row of rows) {
        if (pending.length >= MAX_RUNNING) break;
        if (!active.has(row.id) && takeSlot(row.user_id)) {
          const routine = db.prepare('SELECT * FROM agent_routines WHERE id=?').get(row.id);
          pending.push(claim(routine, false, now));
        }
      }
      return pending;
    });
    await Promise.all(tasks.map(launch));
  }
  function start() {
    if (timer) return;
    const poll = () => tick().catch(() => console.error('Unable to check scheduled routines.'));
    timer = setInterval(poll, 30000);
    timer.unref();
    poll();
  }
  async function stop() {
    clearInterval(timer);
    timer = null;
    const pending = [...active.values()];
    for (const job of pending) job.controller.abort();
    await Promise.all(pending.map(job => job.work));
  }
  return { list, get, save, setEnabled, remove, runNow, tick, start, stop };
}
