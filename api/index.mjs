/**
 * Vercel serverless entry.
 *
 * Express apps are request handlers, so the app is called directly.
 * Everything under /api (and /work/usa-security-connect/api, where the web
 * app now lives) is routed here by the rewrites in vercel.json. The sub-path
 * is stripped so the Express routes keep matching /api/... as before.
 *
 * Nothing that needs a persistent process lives in here: the compliance sweep
 * runs from Vercel Cron against /api/cron/sweep, and incident photos go to blob
 * storage rather than a local disk.
 */
import './timezone.mjs';
import { app } from '../apps/server/src/app.js';

const PREFIX = '/work/usa-security-connect';

export default function handler(req, res) {
  if (req.url.startsWith(`${PREFIX}/`)) req.url = req.url.slice(PREFIX.length);
  return app(req, res);
}
