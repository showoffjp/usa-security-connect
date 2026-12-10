/**
 * Signing in and out, PINs, and the supervisor's screens, in the phone app, as
 * on an iPhone and as on an Android phone (see jest.config.js), against a
 * real, freshly seeded API:
 *
 *  - an officer changes their PIN, with every mistake caught first: nothing
 *    typed, a PIN anyone could guess, two that differ, and a wrong current
 *    PIN, which is refused against the field without signing them out; then
 *    they sign out, and only the new PIN lets them back in;
 *  - an officer given a temporary PIN by the office has to choose their own
 *    before they reach the app;
 *  - a supervisor logs a visit to a post, with an equipment problem, a rating
 *    and notes, and opens Late & no-shows, neither of which officers see.
 *
 * Each screen is checked for controls VoiceOver and TalkBack could not name.
 */
import { Platform } from 'react-native';
import { fireEvent, screen } from 'expo-router/testing-library';
import {
  call, collectErrors, enterCodeAndPin, expectAccessible, fill, open, pinFor, postByCode, press, seeText, settle, signIn,
  tap, tokenFor, until,
} from './helpers';

const IOS = Platform.OS === 'ios';
const CHANGER = IOS ? '1026' : '1025';
const RESET = IOS ? '1024' : '1023';
const SUPERVISOR = IOS ? '1009' : '1010';
const VISIT_POST = IOS ? 'RF-01' : 'RP-01';
const CHOSEN = IOS ? '5826' : '6937';

const errors = collectErrors();

let admin;
let people;
beforeAll(async () => {
  admin = await tokenFor('1001', '2468');
  people = (await call('/admin/employees', { token: admin })).data.employees;
});

/** Put an officer's PIN back to the published one, whatever the test did. */
async function restorePin(code, current) {
  const original = pinFor(code);
  if (current === original) return;
  const token = await tokenFor(code, current);
  if (token) await call('/auth/change-pin', { token, method: 'POST', body: { currentPin: current, newPin: original, confirmPin: original } });
}

describe('PINs', () => {
  afterAll(() => restorePin(CHANGER, CHOSEN));

  test(`${Platform.OS}: changing a PIN, with every mistake caught first`, async () => {
    const old = pinFor(CHANGER);
    await signIn(CHANGER, old);
    await press('Updates');
    await tap('button', 'Change PIN');
    await seeText('Change your PIN');
    expectAccessible('Change PIN');

    // Nothing typed.
    await tap('button', 'Save PIN');
    await seeText('Enter your current PIN.');
    await seeText('Choose a 4-6 digit PIN.');

    // A PIN anyone could guess.
    await fill('Current PIN, required', old);
    await fill('New PIN, required', '1234');
    await fill('Confirm new PIN, required', '1234');
    await tap('button', 'Save PIN');
    await seeText('Avoid repeated digits (1111) and simple runs (1234).');

    // Two that differ.
    await fill('New PIN, required', CHOSEN);
    await fill('Confirm new PIN, required', `${CHOSEN.slice(0, 3)}0`);
    await tap('button', 'Save PIN');
    await seeText('The two PINs do not match.');

    // The wrong current PIN: refused against the field, still signed in.
    await fill('Current PIN, required', old === '9182' ? '9183' : '9182');
    await fill('Confirm new PIN, required', CHOSEN);
    await tap('button', 'Save PIN');
    await seeText('Your current PIN is incorrect.');
    await seeText('That is not your current PIN.');
    expect(screen.queryByPlaceholderText('0000')).toBeNull();
    expect(screen.getByText('Change your PIN')).toBeTruthy();

    // Right at last.
    await fill('Current PIN, required', old);
    await tap('button', 'Save PIN');
    await until(() => expect(screen.queryByText('Change your PIN')).toBeNull(), { what: 'the PIN screen to close' });
    await seeText('Account');

    // Signed out, the old PIN no longer works and the new one does.
    await tap('button', 'Sign out');
    await until(() => screen.getByPlaceholderText('0000'), { what: 'the sign-in screen' });
    await enterCodeAndPin(CHANGER, old);
    await seeText(/incorrect|invalid|not right|wrong/i);
    for (const d of CHOSEN) fireEvent.press(screen.getByText(d));
    await settle();
    await press('Sign in');
    await seeText(/^Good (morning|afternoon|evening), /);

    expect(errors).toEqual([]);
  });

  test(`${Platform.OS}: a temporary PIN from the office must be replaced at sign-in`, async () => {
    const person = people.find((e) => e.employee_code === RESET);
    const reset = await call(`/admin/employees/${person.id}/reset-pin`, { token: admin, method: 'POST' });
    expect(reset.status).toBe(200);
    const temp = reset.data.pin;
    const own = temp === '4826' ? '4827' : '4826';
    try {
      await open();
      await enterCodeAndPin(RESET, temp);
      await seeText('Choose your PIN');
      await seeText('One more step');
      expectAccessible('Choose your PIN');
      // The app goes nowhere else until it is done.
      expect(screen.queryByText(/^Good (morning|afternoon|evening), /)).toBeNull();

      await fill('Temporary PIN, required', temp);
      await fill('New PIN, required', own);
      await fill('Confirm new PIN, required', own);
      await tap('button', 'Save PIN');
      await seeText(new RegExp(`^Good (morning|afternoon|evening), ${person.first_name}`));

      const again = await call('/auth/login', { method: 'POST', body: { employeeCode: RESET, pin: own } });
      expect(again.status).toBe(200);
      expect(again.data.mustChangePin).toBeFalsy();
      expect(errors).toEqual([]);
    } finally {
      await restorePin(RESET, own);
    }
  });
});

describe('supervisors', () => {
  let post;
  beforeAll(async () => {
    post = await postByCode(admin, VISIT_POST);
    global.__setPosition({ latitude: post.latitude, longitude: post.longitude, accuracy: 8 });
  });

  test(`${Platform.OS}: officers do not get the supervisor's tools`, async () => {
    await signIn(CHANGER, (await tokenFor(CHANGER, pinFor(CHANGER))) ? pinFor(CHANGER) : CHOSEN);
    await press('Reports');
    await seeText('My reports');
    expect(screen.queryByRole('button', { name: 'Log a supervisor visit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Late & no-shows' })).toBeNull();
    expect(errors).toEqual([]);
  });

  test(`${Platform.OS}: a supervisor logs a post visit, then checks late and no-shows`, async () => {
    const token = await tokenFor(SUPERVISOR, pinFor(SUPERVISOR));
    const officer = (await call('/messages/contacts', { token })).data.contacts.find((c) => c.role === 'officer');
    const note = `Officer alert and in uniform; radio battery failing, swapped from the spare (${Platform.OS} test).`;
    const forClient = 'Post visited; all in order apart from a radio battery, replaced on the spot.';

    await signIn(SUPERVISOR, pinFor(SUPERVISOR));
    await press('Reports');
    await tap('button', 'Log a supervisor visit');
    await seeText('Log a post visit');
    expectAccessible('Log a post visit');
    expect(screen.getByRole('button', { name: 'Log visit', disabled: true })).toBeTruthy();

    await tap('radio', post.name);
    await tap('radio', officer.name);
    fireEvent(screen.getByLabelText('Equipment present and working'), 'valueChange', false);
    await settle();
    await tap('radio', 'Rating 3 of 5');
    await until(() => screen.getByRole('radio', { name: 'Rating 3 of 5', checked: true }), { what: 'the rating to take' });
    await fill('Notes (internal)', note);
    await fill('Note for the client', forClient);
    await tap('button', 'Log visit');
    await seeText('Visit logged.');
    await seeText('My reports');

    const visit = (await call('/visits?days=1', { token })).data.visits.find((v) => v.notes === note);
    expect(visit).toMatchObject({
      post_id: post.id,
      officer_id: officer.id,
      equipment_ok: false,
      uniform_ok: true,
      rating: 3,
      client_note: forClient,
    });
    expect(Math.abs(visit.latitude - post.latitude)).toBeLessThan(0.0001);

    await tap('button', 'Late & no-shows');
    await seeText(/^Late after \d+ minutes, a no-show after \d+\. Updates every 15 seconds\.$/);
    await seeText(/^Right now \(\d+\)$/);
    expectAccessible('Late & no-shows');

    expect(errors).toEqual([]);
  });
});
