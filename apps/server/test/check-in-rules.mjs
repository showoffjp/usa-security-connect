/**
 * Status check-ins whose time has passed, against a real database but no
 * server.
 *
 * A check-in left unanswered past its window is missed. The sweep finds it
 * on a timer, but a serverless deployment sweeps rarely, and until then the
 * officer's screen kept showing the same one, overdue, with no next one
 * queued. Now the officer's own screen counts it missed when it looks, which
 * flags it and queues the next, and the sweep after that does not flag it
 * again. And an administrator turning check-ins off, for the company or one
 * post, withdraws the ones already waiting, so nobody is pushed for one or
 * marked as having missed it.
 *
 * Check-ins are set post by post: hourly where the officer patrols, off where
 * they stay inside the store. Turned on part way through a shift, the officer
 * on duty is asked from then on, an interval from now, and never flagged for
 * the ones they would have had before; made more frequent, the one waiting is
 * brought forward.
 *
 * USC_PGLITE_MEMORY gives this its own throwaway database, like flags.mjs.
 */

process.env.USC_PGLITE_MEMORY = '1';

const { db, migrate } = await import('../src/lib/db.js');
const { sweep, toSql, scheduleNextCheckIn, currentCheckIn, withdrawCheckInsTurnedOff, applyCheckInSettings } = await import('../src/services/compliance.js');
const { setSetting } = await import('../src/services/settings.js');

let failed = 0;
const log = (ok, label, extra = '') => {
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`);
};

await migrate();

const MIN = 60000;
const ago = (minutes) => new Date(Date.now() - minutes * MIN);
const id = async (sql, ...args) => Number((await db.prepare(sql).run(...args)).lastInsertRowid);
const row = (sql, ...args) => db.prepare(sql).get(...args);

const siteId = await id(`INSERT INTO sites (name) VALUES ('Check-in Test Site')`);
// The lobby follows the company's interval (an hour); the dock sets 30 minutes of its own.
const lobby = await id(`INSERT INTO posts (site_id, name, requires_gps) VALUES (?, 'Lobby', false)`, siteId);
const dock = await id(`INSERT INTO posts (site_id, name, requires_gps, check_in_interval_min) VALUES (?, 'Dock', false, 30)`, siteId);
let code = 9300;
const officer = () => id(`INSERT INTO users (employee_code, first_name, last_name, role) VALUES (?, 'Test', 'Officer', 'officer')`, String(code++));
const onDuty = async (postId, minutesAgo) => {
  const entryId = await id(`INSERT INTO time_entries (user_id, post_id, clock_in_at) VALUES (?,?,?)`, await officer(), postId, toSql(ago(minutesAgo)));
  return row(`SELECT * FROM time_entries WHERE id = ?`, entryId);
};
const post = (postId) => row(`SELECT * FROM posts WHERE id = ?`, postId);
const missedFlags = (checkId) => row(`SELECT COUNT(*) AS n FROM flags WHERE type = 'missed_check_in' AND ref_id = ?`, checkId).then((r) => Number(r.n));

// A check-in as the clock-in queued it, due `minutesAgo` ago and not answered.
const queuedAtClockIn = async (entry, minutesAgo) => {
  const checkId = await id(`INSERT INTO status_checks (time_entry_id, user_id, due_at, window_minutes) VALUES (?,?,?,10)`,
    entry.id, entry.user_id, toSql(ago(minutesAgo)));
  return row(`SELECT * FROM status_checks WHERE id = ?`, checkId);
};

/* An officer clocked in 75 minutes ago: the first was due 15 minutes ago, and its 10 minutes to answer ran out 5 minutes ago. */
const late = await onDuty(lobby, 75);
const first = await queuedAtClockIn(late, 15);

const next = await scheduleNextCheckIn(late, await post(lobby));
const firstNow = await row(`SELECT status FROM status_checks WHERE id = ?`, first.id);
log(firstNow.status === 'missed', 'looked at again with its window run out, it is counted missed', firstNow.status);
log((await missedFlags(first.id)) === 1, 'and flagged');
log(next && next.id !== first.id && Math.abs(new Date(next.due_at) - (new Date(first.due_at).getTime() + 60 * MIN)) < 1000,
  'and the next is queued an hour after it was due, without waiting for the sweep');
const shown = await currentCheckIn(late.id);
log(shown?.id === next.id && !shown.is_overdue, "so the officer's screen moves on to the next one");

await sweep(new Date());
log((await missedFlags(first.id)) === 1, 'the sweep after that does not flag it a second time');
log((await scheduleNextCheckIn(late, await post(lobby)))?.id === next.id, 'nor queue another');

/* One clocked in 65 minutes ago: due 5 minutes ago, still inside its 10 minutes. */
const answering = await onDuty(lobby, 65);
const due = await queuedAtClockIn(answering, 5);
const again = await scheduleNextCheckIn(answering, await post(lobby));
log(again.id === due.id && (await row(`SELECT status FROM status_checks WHERE id = ?`, due.id)).status === 'pending',
  'one overdue but still inside its window waits to be answered');

/* At the dock, 30 minutes of its own. */
const docked = await onDuty(dock, 10);
const dockCheck = await scheduleNextCheckIn(docked, await post(dock));
log(Math.abs(new Date(dockCheck.due_at) - (new Date(docked.clock_in_at).getTime() + 30 * MIN)) < 1000, 'a post with its own interval keeps it');

/* An administrator turns the company's check-ins off. */
await setSetting('checkIns.everyMin', 0);
const withdrawn = await withdrawCheckInsTurnedOff();
const status = async (checkId) => (await row(`SELECT status FROM status_checks WHERE id = ?`, checkId)).status;
log(withdrawn === 2 && (await status(next.id)) === 'cancelled' && (await status(due.id)) === 'cancelled',
  'turning them off withdraws the two waiting at the post that follows the company', `${withdrawn}`);
log((await status(dockCheck.id)) === 'pending', 'but not the one at the post with its own interval');
log((await scheduleNextCheckIn(late, await post(lobby))) === null && (await currentCheckIn(late.id)) === null, 'and none is queued there after');

/* Then the dock's own turned off. */
await db.prepare(`UPDATE posts SET check_in_interval_min = 0 WHERE id = ?`).run(dock);
log((await withdrawCheckInsTurnedOff()) === 1 && (await status(dockCheck.id)) === 'cancelled', "turning one post's off withdraws its one too");

await sweep(new Date(Date.now() + 3 * 60 * MIN));
log((await missedFlags(next.id)) + (await missedFlags(due.id)) + (await missedFlags(dockCheck.id)) === 0,
  'so the sweep, hours later, holds none of them against anybody');

/* ---------------------------------------- set post by post, mid-shift --- */

await setSetting('checkIns.everyMin', 60);
const near = (a, b, label) => log(Math.abs(new Date(a) - new Date(b)) < MIN, label, `${new Date(a).toISOString()} vs ${new Date(b).toISOString()}`);
const pendingFor = (entryId) => row(`SELECT * FROM status_checks WHERE time_entry_id = ? AND status = 'pending'`, entryId);
const flagsFor = (entryId) => row(
  `SELECT COUNT(*) AS n FROM flags f JOIN status_checks sc ON sc.id = f.ref_id
   WHERE f.type = 'missed_check_in' AND sc.time_entry_id = ?`, entryId).then((r) => Number(r.n));

/* A clock-in entered after the fact, three hours back: nothing is queued already due. */
const backdated = await onDuty(lobby, 180);
const fresh = await scheduleNextCheckIn(backdated, await post(lobby));
near(fresh.due_at, Date.now() + 60 * MIN, 'a clock-in entered three hours late gets its first check-in an hour from now, not three already missed');
await sweep(new Date());
log((await flagsFor(backdated.id)) === 0, 'so the sweep flags nothing for the hours before');

/* The store: the officer stays inside, so no check-ins. */
const store = await id(`INSERT INTO posts (site_id, name, requires_gps, check_in_interval_min) VALUES (?, 'Inside the Store', false, 0)`, siteId);
const shopper = await onDuty(store, 150);
log((await scheduleNextCheckIn(shopper, await post(store))) === null && (await pendingFor(shopper.id)) == null,
  'a post with check-ins off queues none for the officer inside');

/* The administrator turns hourly check-ins on there, two and a half hours into the shift. */
const justIn = await onDuty(store, 10);
await db.prepare(`UPDATE posts SET check_in_interval_min = 60 WHERE id = ?`).run(store);
const turnedOn = await applyCheckInSettings({ postId: store });
log(turnedOn.queued === 2 && turnedOn.checkingIn === 2, 'turned on, the two officers on shift there get a check-in queued straight away', JSON.stringify(turnedOn));
const shopperFirst = await pendingFor(shopper.id);
near(shopperFirst.due_at, Date.now() + 60 * MIN, 'the one 2.5 hours in is first asked an hour from now');
near((await pendingFor(justIn.id)).due_at, new Date(justIn.clock_in_at).getTime() + 60 * MIN, 'the one who clocked in ten minutes ago, an hour after their clock-in');
await sweep(new Date());
log((await flagsFor(shopper.id)) === 0 && !(await currentCheckIn(shopper.id)).is_overdue, 'and nobody is flagged for the hours check-ins were off');
log((await applyCheckInSettings({ postId: store })).queued === 0, 'applied again, nothing more is queued');

/* Made every 15 minutes: the one waiting an hour off is brought forward. */
await db.prepare(`UPDATE posts SET check_in_interval_min = 15 WHERE id = ?`).run(store);
const tighter = await applyCheckInSettings({ postId: store });
log(tighter.moved === 2, 'made every 15 minutes, the two waiting are brought forward', JSON.stringify(tighter));
near((await pendingFor(shopper.id)).due_at, Date.now() + 15 * MIN, 'to 15 minutes from now');
log((await pendingFor(shopper.id)).id === shopperFirst.id, 'the same check-in, moved, not a second one');

/* Made every two hours: one already due sooner stays where it is. */
await db.prepare(`UPDATE posts SET check_in_interval_min = 120 WHERE id = ?`).run(store);
const looser = await applyCheckInSettings({ postId: store });
log(looser.moved === 0 && looser.queued === 0, 'made every two hours, the one due sooner is left alone');

/* Off again, then back on: picks up after the last one actually asked for. */
await db.prepare(`UPDATE posts SET check_in_interval_min = 0 WHERE id = ?`).run(store);
const off = await applyCheckInSettings({ postId: store });
log(off.withdrawn === 2 && (await pendingFor(shopper.id)) == null, 'turned off, the two waiting are withdrawn', JSON.stringify(off));
await db.prepare(`UPDATE posts SET check_in_interval_min = 60 WHERE id = ?`).run(store);
await applyCheckInSettings({ postId: store });
near((await pendingFor(shopper.id)).due_at, Date.now() + 60 * MIN, 'back on, the withdrawn one does not count and the next is an hour from now');
log((await flagsFor(shopper.id)) === 0, 'still nothing held against the officer inside the store');

/* A change to one post leaves the officers at other posts alone. */
const lobbyWaiting = await pendingFor(backdated.id);
await db.prepare(`UPDATE posts SET check_in_interval_min = 15 WHERE id = ?`).run(store);
await applyCheckInSettings({ postId: store });
log((await pendingFor(backdated.id)).due_at.toString() === lobbyWaiting.due_at.toString(), "the lobby's check-in did not move when the store's changed");

/* The company's interval, at the posts that follow it. */
await setSetting('checkIns.everyMin', 30);
const company = await applyCheckInSettings({ following: true });
log(company.moved >= 1, 'the company made every 30 minutes, the lobby that follows it is brought forward', JSON.stringify(company));
near((await pendingFor(backdated.id)).due_at, Date.now() + 30 * MIN, 'to 30 minutes from now');

console.log(`\nCheck-in rules: ${failed ? `${failed} CHECK(S) FAILED.` : 'all checks passed.'}`);
process.exit(failed ? 1 : 0);
