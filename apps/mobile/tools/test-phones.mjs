/**
 * The phone app's tests, against a real API, in one command:
 *
 *   npm run test:phones --workspace @usc/mobile
 *
 * Seeds a throwaway database (not the one `npm run dev` uses), starts the API
 * on it, runs the app's screens as an iPhone and as an Android phone (see
 * jest.config.js), and stops the API. Anything after the command goes to
 * jest: `-- --selectProjects Android`, `-- -t "incident"`.
 *
 * `npm test` alone runs the same tests against an API you already have
 * running, at USC_API_URL (default http://localhost:4000/api).
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const mobileRoot = path.resolve(here, '..');
const serverRoot = path.resolve(mobileRoot, '../server');
const PORT = process.env.PORT || '4310';
const API = `http://localhost:${PORT}/api`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'usc-phones-'));

const env = {
  ...process.env,
  USC_DATA_DIR: dataDir,
  PORT,
  USC_PUSH_DISABLED: '1',
  USC_EMAIL_DISABLED: '1',
  USC_GEOCODER: 'off',
  CRON_SECRET: process.env.CRON_SECRET || 'phones-only-cron-secret',
  // iPhone and Android run side by side and sign the same people in often.
  USC_LOGIN_LIMIT_PER_IP: '1000',
  USC_LOGIN_LIMIT_PER_CODE: '1000',
  USC_CLIENT_LOGIN_LIMIT_PER_IP: '1000',
};

const run = (cmd, args, cwd, extra = {}) =>
  new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: { ...env, ...extra }, stdio: 'inherit' });
    child.on('exit', (code) => resolve(code ?? 1));
  });

async function waitForHealth(timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${API}/health`)).ok) return true;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

const cleanUp = () => fs.rmSync(dataDir, { recursive: true, force: true });

console.log('Seeding a throwaway database\n');
if ((await run(process.execPath, ['src/seed.js', '--reset'], serverRoot)) !== 0) {
  console.error('\nSeeding failed.');
  cleanUp();
  process.exit(1);
}

console.log(`\nStarting the API on port ${PORT}`);
const server = spawn(process.execPath, ['src/index.js'], { cwd: serverRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
let serverLog = '';
server.stdout.on('data', (d) => (serverLog += d));
server.stderr.on('data', (d) => (serverLog += d));
const stop = () => {
  if (!server.killed) server.kill();
};
process.on('exit', () => {
  stop();
  cleanUp();
});
process.on('SIGINT', () => process.exit(130));

if (!(await waitForHealth())) {
  console.error('\nThe API did not come up. Its output:\n');
  console.error(serverLog.split('\n').slice(-25).join('\n'));
  process.exit(1);
}
console.log('  up\n');

const jest = createRequire(import.meta.url).resolve('jest/bin/jest');
const code = await run(process.execPath, [jest, ...process.argv.slice(2)], mobileRoot, { USC_API_URL: API });
process.exit(code);
