/**
 * What an officer does on post, in the phone app, as on an iPhone and as on an
 * Android phone (see jest.config.js), against a real, freshly seeded API:
 *
 *  - an incident report, refused until it says what happened, then filed
 *    with a category, severity, police report number and a photo;
 *  - the post log: a visitor on the company watchlist stopped and let in only
 *    with a reason, a contractor signed in and out, an internal log entry;
 *  - a tour: tasks ticked, a wrong tag refused, the right one typed in, one
 *    checkpoint skipped with a reason, the rest marked by hand;
 *  - a message from their supervisor, answered.
 *
 * Each screen is also checked for controls VoiceOver and TalkBack could not
 * name, and no screen may log an error.
 */
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Platform } from 'react-native';
import { fireEvent, screen } from 'expo-router/testing-library';
import {
  call, collectErrors, expectAccessible, fill, officerOnShift, postByCode, press, seeText, settle, signIn, tap, texts,
  tokenFor, until,
} from './helpers';

const IOS = Platform.OS === 'ios';
const CANDIDATES = IOS ? ['1034', '1032', '1030', '1028'] : ['1033', '1031', '1029', '1027'];
const POST_CODE = IOS ? 'HV-02' : 'PD-01';
const PHOTO = pathToFileURL(path.resolve(__dirname, '../assets/shield.png')).href;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const errors = collectErrors();

let admin;
let supervisor;
let officer;
let post;

beforeAll(async () => {
  admin = await tokenFor('1001', '2468');
  supervisor = await tokenFor('1002', '3571');
  post = await postByCode(admin, POST_CODE);
  officer = await officerOnShift({ admin, candidates: CANDIDATES, post });
  const clockIn = await call('/timeclock/clock-in', {
    token: officer.token,
    method: 'POST',
    body: { postId: post.id, latitude: post.latitude, longitude: post.longitude, accuracy: 5, method: 'gps' },
  });
  if (clockIn.status !== 201) throw new Error(`Could not clock ${officer.code} in at ${POST_CODE}: ${clockIn.data?.error}`);
  global.__setPosition({ latitude: post.latitude, longitude: post.longitude, accuracy: 6 });
});

afterAll(async () => {
  if (officer && (await call('/timeclock/status', { token: officer.token })).data?.onDuty) {
    await call('/timeclock/clock-out', { token: officer.token, method: 'POST', body: { latitude: post.latitude, longitude: post.longitude, accuracy: 5 } });
  }
});

test(`${Platform.OS}: an incident report, with a photo`, async () => {
  await signIn(officer.code, officer.pin);
  await seeText('Current post');
  expectAccessible('Home, on duty');

  await tap('button', 'Report an incident');
  await seeText('Reporting officer');
  expectAccessible('New incident report');

  // Nothing said about what happened: refused, saying so.
  await tap('button', 'Submit report');
  await seeText('Describe what happened in at least a sentence.');
  await seeText('Please correct the highlighted fields.');

  const what = `Man in a grey hoodie tried the stairwell B door at 02:10 (${Platform.OS} test). Left when challenged.`;
  await tap('radio', 'Disturbance');
  await tap('radio', 'Medium');
  await fill('Where exactly?', 'Stairwell B, level 2');
  await fill('What happened?, required', what);
  fireEvent(screen.getByLabelText('Law enforcement was contacted'), 'valueChange', true);
  await settle();
  await fill('Police report number', 'JSO-26-555123');

  // A photo from the library, which can be taken off again.
  global.__setLibrary([{ uri: PHOTO, fileName: 'stairwell-door.png', mimeType: 'image/png' }]);
  await tap('button', 'From library');
  await seeText('Photos (1/8)');
  expect(screen.getByRole('button', { name: 'Remove photo 1' })).toBeTruthy();
  global.__setLibrary(null);
  expectAccessible('Incident report, filled in');

  await tap('button', 'Submit report');
  await seeText(/^Report USC-\d{4}-\d{4} submitted\.$/);
  const ref = texts().find((t) => /^Report USC-/.test(t)).match(/USC-\d{4}-\d{4}/)[0];
  const filed = (await call('/incidents', { token: officer.token })).data.incidents.find((i) => i.ref_number === ref);
  expect(filed).toMatchObject({ category: 'Disturbance', severity: 'medium', location_text: 'Stairwell B, level 2' });
  expect(Number(filed.photo_count)).toBe(1);
  const detail = (await call(`/incidents/${filed.id}`, { token: officer.token })).data;
  expect(JSON.stringify(detail)).toContain('JSO-26-555123');

  // The screen closes by itself, and the report is in My reports.
  await seeText('Current post');
  await press('Reports');
  await seeText('My reports');
  await seeText(ref);
  expectAccessible('My reports');

  expect(errors).toEqual([]);
});

test(`${Platform.OS}: the post log - a watchlist name, a contractor, an internal note`, async () => {
  await signIn(officer.code, officer.pin);
  await tap('button', 'Open the post log');
  await seeText(post.name);
  expectAccessible('Post log');

  // Someone on the company-wide watchlist: stopped, with what to do.
  await tap('button', 'Sign someone in');
  await fill('Full name, required', 'Todd Reardon');
  await fill('Here for, required', 'Collecting a parcel');
  expectAccessible('Sign someone in');
  await tap('button', 'Sign in');
  await seeText('Watchlist match');
  await seeText('Todd Reardon: Call your supervisor');
  expect(screen.getByRole('button', { name: 'Let them in anyway', disabled: true })).toBeTruthy();
  await fill('Why they are being let in, required', 'Checked ID at the desk: a different Todd Reardon, born 1991.');
  await tap('button', 'Let them in anyway');
  await seeText('Todd Reardon signed in.');
  await seeText('Watchlist override');

  // A contractor, in and out.
  await tap('button', 'Sign someone in');
  await fill('Full name, required', 'Pat Delgado');
  await fill('Here for, required', 'Elevator repair');
  await fill('Company', 'Otis Elevator');
  await fill('Vehicle plate', 'ELV 204');
  await tap('button', 'Sign in');
  await seeText('Pat Delgado signed in.');
  await seeText(/^Otis Elevator · Elevator repair · in .+ · ELV 204$/);
  await tap('button', 'Sign Pat Delgado out');
  await seeText('Pat Delgado signed out.');
  await until(() => expect(screen.queryByRole('button', { name: 'Sign Pat Delgado out' })).toBeNull(), { what: 'Pat Delgado to leave the list' });

  // An internal note in the activity log.
  const note = `Alarm panel zone 4 trouble light, reset at the panel (${Platform.OS} test).`;
  await tap('tab', /^Activity \(\d+\)$/);
  await tap('button', 'Log activity');
  await tap('tab', 'Alarm');
  await fill('What happened, required', note);
  fireEvent(screen.getByLabelText('Internal only'), 'valueChange', true);
  await settle();
  expectAccessible('Log activity');
  await tap('button', 'Save to the log');
  await seeText('Logged.');
  await seeText(note);
  const logged = (await call('/post-log/site', { token: officer.token })).data.activity.find((a) => a.body === note);
  expect(logged).toMatchObject({ category: 'alarm', client_visible: false });

  expect(errors).toEqual([]);
});

test(`${Platform.OS}: a tour - tasks, a wrong tag, a typed tag, a skip`, async () => {
  await signIn(officer.code, officer.pin);
  await press('Tours');
  await seeText('Tours & tasks');
  expectAccessible('Tours');

  const { tours, activeRun } = (await call('/tours', { token: officer.token })).data;
  expect(activeRun).toBeFalsy();
  const tour = tours[0];
  await tap('button', `Start ${tour.name}`);
  await seeText(`0/${tour.checkpoint_count}`);
  expectAccessible('Tour run');

  const runId = (await call('/tours', { token: officer.token })).data.activeRun.id;
  const run = (await call(`/tours/runs/${runId}`, { token: officer.token })).data;
  const [first, second, ...rest] = run.checkpoints;
  expect(rest.length).toBeGreaterThan(0);
  // The officer is never sent a tag's code; the tag sheet a supervisor prints has them.
  for (const c of run.checkpoints) expect(c).not.toHaveProperty('nfc_tag_id');
  const sheetOf = (await call(`/admin/tours/${run.run.tour_id}`, { token: admin })).data.checkpoints;
  const printedCode = (c) => {
    const t = sheetOf.find((x) => x.id === c.checkpoint_id);
    return (t.qr_code || t.nfc_tag_id || `USC-CP-${t.id}`).trim();
  };

  /** Open a checkpoint's sheet from the list. An optional one reads "Loading Dock (optional)". */
  const openCheckpoint = async (c) => {
    await press(new RegExp(`^${escape(c.name)}( \\(optional\\))?$`));
    await until(() => screen.getByRole('button', { name: 'Close' }), { what: `${c.name}'s sheet` });
  };
  const tickTasks = async (c) => {
    for (const t of c.tasks) {
      await tap('checkbox', t.label);
      await until(() => screen.getByRole('checkbox', { name: t.label, checked: true }), { what: `"${t.label}" ticked` });
    }
  };

  // The first: every task ticked, the next checkpoint's code and a made-up
  // one refused, then its own typed in from the printed tag.
  await openCheckpoint(first);
  await tickTasks(first);
  expectAccessible('Checkpoint sheet');
  await fill('Code printed on the tag', printedCode(second));
  await tap('button', 'Verify');
  await seeText('That tag belongs to a different checkpoint.');
  await fill('Code printed on the tag', 'USC-NOT-A-REAL-TAG');
  await tap('button', 'Verify');
  await seeText('That code is not on any checkpoint. Check it against the tag and try again.');
  await fill('Code printed on the tag', printedCode(first).toLowerCase());
  await tap('button', 'Verify');
  await seeText(`${first.name} recorded.`);
  await tap('button', 'Close');

  // The second: skipped, with a reason.
  await openCheckpoint(second);
  await tap('button', 'Skip this checkpoint');
  await fill('Why are you skipping it?, required', 'Stairwell closed by the client for painting.');
  expectAccessible('Skip a checkpoint');
  await tap('button', 'Skip checkpoint');
  await seeText('Checkpoint skipped - your supervisor will see the reason.');

  // The rest: marked visited by hand.
  for (const c of rest) {
    await openCheckpoint(c);
    await tickTasks(c);
    await tap('button', 'Mark visited');
    await seeText(`${c.name} recorded.`);
    await tap('button', 'Close');
  }

  await tap('button', 'Finish tour');
  await seeText('Tour finished with skipped checkpoints.');
  const done = (await call(`/tours/runs/${runId}`, { token: officer.token })).data;
  expect(done.run.status).toBe('completed_with_skips');
  const byId = Object.fromEntries(done.checkpoints.map((c) => [c.checkpoint_id, c]));
  // Typed off the printed tag: recorded as a read of that tag.
  expect(byId[first.checkpoint_id]).toMatchObject({ status: 'done', method: 'qr' });
  expect(byId[second.checkpoint_id]).toMatchObject({ status: 'skipped', skip_reason: 'Stairwell closed by the client for painting.' });
  // A tap proves nothing about the tag: recorded as marked by hand.
  for (const c of rest) expect(byId[c.checkpoint_id]).toMatchObject({ status: 'done', method: 'manual' });
  for (const c of [first, ...rest]) for (const t of byId[c.checkpoint_id].tasks) expect(t.status).toBe('done');

  // Back on the list, the walk is in Recent walks and a new one can start.
  await seeText('Recent walks');
  await until(() => screen.getByRole('button', { name: `Start ${tour.name}`, disabled: false }), { what: 'Start to be available again' });

  expect(errors).toEqual([]);
});

test(`${Platform.OS}: a message from their supervisor, answered`, async () => {
  const subject = `Gate code for tonight (${Platform.OS})`;
  const sent = await call('/messages/threads', {
    token: supervisor,
    method: 'POST',
    body: { subject, recipientIds: [officer.id], body: 'The east gate code changes to 4410 at 22:00. Confirm you have it.' },
  });
  expect(sent.status).toBe(201);

  await signIn(officer.code, officer.pin);
  await press('Updates');
  await tap('tab', 'Messages');
  await seeText(subject);
  expectAccessible('Messages');
  await press(subject);
  // The list's preview carries the same words and sender, so wait for the
  // conversation itself: its reply box.
  await until(() => screen.getByLabelText('Reply'), { what: 'the conversation to open' });
  await seeText('The east gate code changes to 4410 at 22:00. Confirm you have it.');
  await seeText('Renata Diaz');
  expectAccessible('Conversation');

  expect(screen.getByRole('button', { name: 'Send', disabled: true })).toBeTruthy();
  await fill('Reply', 'Got it: 4410 from 22:00.');
  await tap('button', 'Send');
  await until(() => expect(screen.getByLabelText('Reply').props.value).toBe(''), { what: 'the reply box to clear' });
  await seeText('Got it: 4410 from 22:00.');

  const thread = (await call(`/messages/threads/${sent.data.threadId}`, { token: supervisor })).data;
  const last = thread.messages[thread.messages.length - 1];
  expect(last.body).toBe('Got it: 4410 from 22:00.');
  expect(last.sender_id).toBe(officer.id);

  expect(errors).toEqual([]);
});
