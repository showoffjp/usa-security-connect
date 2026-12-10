/**
 * An officer's shift in the phone app, as on an iPhone and as on an Android
 * phone (see jest.config.js), against a real, freshly seeded API.
 *
 * The officer signs in through the keypad (a wrong PIN first), sees their
 * post, slides to clock in from 1,450 ft away (inside the 1,500 ft fence, so
 * on post), and finds the check-in card saying when the next one is due. The
 * clock runs forward: five minutes before it is due the Check in button
 * appears by itself, and answering it at the post says so. At the next one
 * they answer from 2,000 ft away, past the fence, which the app tells them
 * their supervisor will see, and the server flags. They look through every tab,
 * then slide to clock out through the wrap-up. No screen logs an error on the
 * way.
 *
 * The two platforms run side by side against one server, so each takes its
 * own officers and post.
 */
import { Platform } from 'react-native';
import { act, fireEvent, screen } from 'expo-router/testing-library';
import {
  call, collectErrors, enterCodeAndPin, expectAccessible, officerOnShift, open, postByCode, press, seeText, settle, texts,
  tokenFor, until,
} from './helpers';

const IOS = Platform.OS === 'ios';
const CANDIDATES = IOS ? ['1041', '1039', '1037', '1035'] : ['1042', '1040', '1038', '1036'];
const POST_CODE = IOS ? 'CP-01' : 'PR-01';
const north = (lat, lng, m) => ({ latitude: Number((lat + m / 111320).toFixed(6)), longitude: lng });
const FT = 0.3048;

const errors = collectErrors();

let admin;
let officer;
let post;

beforeAll(async () => {
  admin = await tokenFor('1001', '2468');
  post = await postByCode(admin, POST_CODE);
  officer = await officerOnShift({ admin, candidates: CANDIDATES, post });
  global.__setPosition({ latitude: post.latitude, longitude: post.longitude, accuracy: 6 });
});

afterAll(async () => {
  // Leave nobody on the clock, whatever happened above.
  if (officer && (await call('/timeclock/status', { token: officer.token })).data?.onDuty) {
    await call('/timeclock/clock-out', { token: officer.token, method: 'POST', body: { latitude: post.latitude, longitude: post.longitude, accuracy: 5 } });
  }
});

/** Move the phone's clock forward a minute at a time, as the screen would live through it. */
async function liveThrough(minutes) {
  for (let i = 0; i < minutes; i++) {
    await act(async () => {
      jest.advanceTimersByTime(60000);
    });
    await settle(40);
  }
}

/**
 * Live through the time until the officer's next check-in opens, five minutes
 * before it is due. Each post sets its own interval (an hour, or 90 minutes at
 * some), so this goes by the one the server queued.
 */
async function liveUntilCheckInOpens() {
  const { checkIn } = (await call('/timeclock/check-in', { token: officer.token })).data;
  const opens = new Date(checkIn.due_at).getTime() - 5 * 60000;
  await liveThrough(Math.max(0, Math.ceil((opens - Date.now()) / 60000)) + 1);
}

/** Slide to clock in or out, the way VoiceOver and TalkBack do it: activate. */
async function slide(label) {
  await until(() => screen.getByLabelText(label), { what: `the "${label}" slider` });
  fireEvent(screen.getByLabelText(label), 'accessibilityAction', { nativeEvent: { actionName: 'activate' } });
  await settle();
}

test(`${Platform.OS}: an officer's shift, from sign-in to clock-out`, async () => {
  // The officer is 1,450 ft up the road from the post, inside its 1,500 ft fence.
  global.__setPosition({ ...north(post.latitude, post.longitude, 1450 * FT), accuracy: 8 });

  // Signing in: a wrong PIN is refused on the PIN pad, then the right one goes home.
  await open();
  expectAccessible('Sign-in');
  await enterCodeAndPin(officer.code, officer.pin === '0000' ? '1111' : '0000');
  await seeText(/incorrect|invalid|not right|wrong/i);
  expect(texts()).toContain('Enter your PIN');
  expectAccessible('PIN pad');
  for (const d of officer.pin) fireEvent.press(screen.getByText(d));
  await settle();
  await press('Sign in');
  await seeText(new RegExp(`Good (morning|afternoon|evening), ${officer.first}`));

  // Off duty: the shift's post, GPS ready, and the slider.
  await seeText('Your next post');
  await seeText(post.name);
  await seeText(/^GPS ready/);
  await seeText(/^Inside the geofence - 1,4[45]0 ft from the post\.$/);
  // Before clocking in, the post card says this post asks for check-ins, and how often.
  const ahead = (await call('/timeclock/status', { token: officer.token })).data.shift;
  expect(ahead.check_ins.every_min).toBe(IOS ? 60 : 90);
  await seeText(IOS ? 'Every hour, from clock-in to clock-out' : 'Every 1 h 30 min, from clock-in to clock-out');
  expectAccessible('Home, off duty');

  // Slide to clock in from there: on post, with no reason asked.
  await slide('Slide to clock in');
  await seeText('Clocked in. Have a safe shift.');
  await seeText('Current post');
  await seeText('On post');
  const onDuty = (await call('/timeclock/status', { token: officer.token })).data;
  expect(onDuty.onDuty).toBe(true);
  expect(onDuty.entry.clock_in_geofence).toBe('inside');
  expect(onDuty.entry.clock_in_distance_m).toBeGreaterThan(1400 * FT);
  global.__setPosition({ latitude: post.latitude, longitude: post.longitude, accuracy: 6 });

  // The check-in card says when; the button appears by itself five minutes before.
  await seeText(/^Next check-in at /);
  await seeText(/The Check in button appears here at/);
  expect(screen.queryByText("Check in: I'm on post and OK")).toBeNull();
  await liveUntilCheckInOpens();
  await seeText("Check in: I'm on post and OK");
  await press("Check in: I'm on post and OK");
  await seeText('Checked in, at your post.');
  await seeText(/Last checked in .*, at your post\./);

  // The next one, from 2,000 ft up the road: it counts, says how far, and is flagged.
  global.__setPosition({ ...north(post.latitude, post.longitude, 2000 * FT), accuracy: 7 });
  await liveUntilCheckInOpens();
  await press("Check in: I'm on post and OK");
  await seeText(/^Checked in, (1,99|2,0[01])0 ft from your post\. Your supervisor will see where you were\.$/);
  const flags = (await call(`/admin/flags?type=check_in_away&userId=${officer.id}`, { token: admin })).data.flags;
  expect(flags.length).toBeGreaterThan(0);
  expect(flags[0].detail.distance_m).toBeGreaterThan(1500 * FT);
  global.__setPosition({ latitude: post.latitude, longitude: post.longitude, accuracy: 6 });

  // Every tab opens with its own content.
  await press('Schedule');
  await seeText('My schedule');
  await seeText(post.name);
  expectAccessible('Schedule');
  await press('Tours');
  await seeText('Tours & tasks');
  await press('Reports');
  await seeText('My reports');
  await press('Updates');
  await seeText('Updates');
  expectAccessible('Updates');
  await press('Home');
  await seeText('Current post');
  expectAccessible('Home, on duty');

  // Slide to clock out, through the wrap-up.
  await slide('Slide to clock out');
  await seeText('Before you go');
  expectAccessible('Before you go');
  await press('Clock out');
  await seeText(/^Clocked out\. .* on post\.$/);
  // The finished shift is no longer the officer's post.
  await until(() => expect(screen.queryByText('Current post')).toBeNull(), { what: 'the post card to drop the finished shift' });
  await seeText(/^(Your next post|No post assigned)$/);
  expect((await call('/timeclock/status', { token: officer.token })).data.onDuty).toBe(false);

  expect(errors).toEqual([]);
});
