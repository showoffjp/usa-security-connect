/**
 * Driving the real app under the test renderer.
 *
 * expo-router's renderRouter runs the app on jest's fake timers, and they
 * stay on (switching back to real ones mid-test leaves jest unable to finish).
 * The app's own intervals - the minute reload, the check-in countdown - then
 * only move when a test moves the clock. Answers from the real API arrive on
 * the real event loop, so every wait sleeps a little in real time, inside
 * act, and moves the fake clock by as much.
 */
import path from 'node:path';
import { act, fireEvent, renderRouter, screen } from 'expo-router/testing-library';

const real = jest.requireActual('timers');
const realSleep = (ms) => new Promise((resolve) => real.setTimeout(resolve, ms));
const nowMs = () => Number(process.hrtime.bigint() / 1000000n);

export const APP = path.resolve(__dirname, '../app');
export const API = process.env.EXPO_PUBLIC_API_URL;

/** Let the app and the server talk for a moment. */
export async function settle(ms = 60) {
  await act(async () => {
    await realSleep(ms);
    jest.advanceTimersByTime(ms);
  });
}

const flat = (c) => (Array.isArray(c) ? c.map(flat).join('') : typeof c === 'string' || typeof c === 'number' ? String(c) : '');
/** Every piece of text on screen, in order. */
export const texts = () =>
  screen.UNSAFE_root.findAll((n) => n.type === 'Text').map((n) => flat(n.props.children)).filter(Boolean);

/** Wait, in real time, until `check` stops throwing. */
export async function until(check, { timeout = 20000, what = 'the screen' } = {}) {
  const end = nowMs() + timeout;
  for (;;) {
    let last;
    try {
      return check();
    } catch (err) {
      last = err;
    }
    if (nowMs() > end) {
      last.message = `Waited ${timeout / 1000}s for ${what}. On screen: ${texts().slice(0, 40).join(' | ')}\n${last.message}`;
      throw last;
    }
    await settle();
  }
}

export const seeText = (re, opts) =>
  until(() => {
    if (!texts().some((t) => (re instanceof RegExp ? re.test(t) : t === re))) throw new Error(`No text matching ${re}`);
  }, { what: String(re), ...opts });

/** Press whatever shows this text: a button, a key, a tab. */
export async function press(text) {
  await until(() => screen.getByText(text), { what: `"${text}" to press` });
  fireEvent.press(screen.getByText(text));
  await settle();
}

/** Tap the control a screen reader would call this: a button, tab, radio or checkbox by its name. */
export async function tap(role, name) {
  await until(() => screen.getByRole(role, { name }), { what: `the ${role} "${name}"` });
  fireEvent.press(screen.getByRole(role, { name }));
  await settle();
}

/** Type into the field a screen reader announces by this name. */
export async function fill(label, text) {
  await until(() => screen.getByLabelText(label), { what: `the field "${label}"` });
  fireEvent.changeText(screen.getByLabelText(label), text);
  await settle(20);
}

/** The real API, straight: for setting up and for checking what the app did. */
export async function call(pathname, { token, method = 'GET', body } = {}) {
  const res = await fetch(API + pathname, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}
export const tokenFor = async (code, pin) => (await call('/auth/login', { method: 'POST', body: { employeeCode: code, pin } })).data?.token;
export const pinFor = (code) => String(((Number(code) * 7919) % 9000) + 1000);

/** Open the app signed out, at the employee code screen. */
export async function open() {
  global.__keystore.clear();
  renderRouter(APP, { initialUrl: '/' });
  await until(() => screen.getByPlaceholderText('0000'), { what: 'the sign-in screen' });
}

/** Type an employee code and a PIN on the keypad, like an officer. */
export async function enterCodeAndPin(code, pin) {
  fireEvent.changeText(screen.getByPlaceholderText('0000'), code);
  await press('Continue');
  for (const d of pin) fireEvent.press(screen.getByText(d));
  await settle();
  if (pin.length < 6) await press('Sign in');
}

/** Sign in from the start, past the employee code and PIN. */
export async function signIn(code, pin) {
  await open();
  await enterCodeAndPin(code, pin);
  await seeText(/^Good (morning|afternoon|evening), /);
}

/**
 * What VoiceOver and TalkBack would stumble on in what is on screen now: a
 * control they cannot say the purpose of ("button", or nothing at all), a
 * text field with no name, a switch with no name. Anything inside an element
 * marked accessible is read as part of it, so is not counted on its own.
 */
export function accessibilityProblems() {
  const problems = [];
  const hidden = (n) => {
    for (let p = n; p; p = p.parent) {
      if (typeof p.type !== 'string') continue;
      if (p.props.importantForAccessibility === 'no-hide-descendants' || p.props.accessibilityElementsHidden) return true;
      if (p !== n && p.props.accessible) return true;
    }
    return false;
  };
  const words = (n) => n.findAll((c) => c.type === 'Text').map((c) => flat(c.props.children)).join(' ').trim();
  for (const n of screen.UNSAFE_root.findAll((x) => typeof x.type === 'string')) {
    const p = n.props;
    if (hidden(n)) continue;
    if (typeof p.onClick === 'function' && typeof p.onStartShouldSetResponder === 'function') {
      // A Pressable or a touchable. One dimmed with no role is decoration.
      if (!p.accessibilityRole && !p.role && p.accessibilityState?.disabled) continue;
      const name = p.accessibilityLabel || p['aria-label'] || words(n);
      if (!p.accessibilityRole && !p.role) problems.push(`a control with no role: "${name || '(no name)'}"`);
      else if (!name) problems.push(`a ${p.accessibilityRole || p.role} with no name`);
    } else if (n.type === 'TextInput') {
      if (!p.accessibilityLabel && !p.placeholder) problems.push('a text field with no name');
    } else if (/Switch/.test(n.type)) {
      if (!p.accessibilityLabel) problems.push('a switch with no name');
    }
  }
  return [...new Set(problems)];
}

/** Fail, naming each one, if a screen reader would stumble on anything on screen now. */
export function expectAccessible(where) {
  const problems = accessibilityProblems();
  if (problems.length) throw new Error(`${where}: ${problems.length} thing(s) a screen reader cannot name:\n  ${problems.join('\n  ')}`);
}

/**
 * Errors any screen logs during a test, React's notes about updates outside
 * act() aside (answers from a real server arrive outside it). A test ends
 * with expect(errors).toEqual([]).
 */
export function collectErrors() {
  const errors = [];
  const realError = console.error;
  let spy;
  beforeEach(() => {
    errors.length = 0;
    spy = jest.spyOn(console, 'error').mockImplementation((...args) => {
      const text = args.map(String).join(' ');
      if (/not wrapped in act|wrap-tests-with-act/.test(text)) return;
      errors.push(text.slice(0, 400));
      realError(...args);
    });
  });
  afterEach(() => spy?.mockRestore());
  return errors;
}

/**
 * The first of these officers who is off duty, given a shift at the post that
 * started five minutes ago. Their own demo shifts in the way make room: this
 * is a throwaway test server. iPhone and Android run side by side against one
 * server, so each passes its own officers.
 */
export async function officerOnShift({ admin, candidates, post, reason = 'Phone app test shift' }) {
  const people = (await call('/admin/employees', { token: admin })).data.employees;
  const now = Date.now();
  for (const code of candidates) {
    const person = people.find((e) => e.employee_code === code);
    const token = person && (await tokenFor(code, pinFor(code)));
    if (!token || (await call('/timeclock/status', { token })).data?.onDuty) continue;
    const body = {
      userId: person.id,
      postId: post.id,
      startsAt: new Date(now - 5 * 60000).toISOString(),
      endsAt: new Date(now + 4 * 3600000).toISOString(),
      override: true,
      overrideReason: reason,
    };
    let shift = await call('/admin/shifts', { token: admin, method: 'POST', body });
    for (let i = 0; i < 3 && shift.status === 409 && shift.data?.details?.conflictingShiftId; i++) {
      await call(`/admin/shifts/${shift.data.details.conflictingShiftId}`, { token: admin, method: 'DELETE' });
      shift = await call('/admin/shifts', { token: admin, method: 'POST', body });
    }
    if (shift.status === 201) return { code, pin: pinFor(code), id: person.id, first: person.first_name, last: person.last_name, token };
  }
  throw new Error(`No free officer among ${candidates.join(', ')} for a test shift at ${post.post_code}.`);
}

/** A post by its code, as an administrator sees it. */
export const postByCode = async (admin, code) => (await call('/admin/sites', { token: admin })).data.posts.find((p) => p.post_code === code);
