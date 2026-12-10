import { Router } from 'express';
import { z } from 'zod';
import { db, audit, demoInstance } from '../lib/db.js';
import { HttpError, wrap, parse, isoFields, idParam, limitParam } from '../lib/http.js';
import { requireAuth } from '../lib/auth.js';
import { toSql } from '../services/compliance.js';

export const toursRouter = Router();
toursRouter.use(requireAuth);

/** Tours available at the site the officer is currently posted to. */
toursRouter.get(
  '/',
  wrap(async (req, res) => {
    const open = (await db
      .prepare(
        `SELECT te.*, p.site_id FROM time_entries te
         JOIN posts p ON p.id = te.post_id
         WHERE te.user_id = ? AND te.clock_out_at IS NULL LIMIT 1`
      )
      .get(req.user.id));

    const siteId = idParam(req.query.siteId, 'site') || open?.site_id || req.user.default_site_id;
    if (!siteId) return res.json({ tours: [], activeRun: null });

    const tours = (await db
      .prepare(
        `SELECT t.*, s.name AS site_name,
                (SELECT COUNT(*) FROM checkpoints c WHERE c.tour_id = t.id) AS checkpoint_count
         FROM tours t JOIN sites s ON s.id = t.site_id
         WHERE t.site_id = ? AND t.active = 1
         ORDER BY t.name`
      )
      .all(siteId));

    const activeRun = (await db
      .prepare(
        `SELECT tr.*, t.name AS tour_name FROM tour_runs tr
         JOIN tours t ON t.id = tr.tour_id
         WHERE tr.user_id = ? AND tr.status = 'in_progress'
         ORDER BY tr.started_at DESC LIMIT 1`
      )
      .get(req.user.id));

    res.json({
      tours,
      activeRun: activeRun ? isoFields(activeRun, ['started_at', 'completed_at']) : null,
    });
  })
);

/** Full detail for a run: checkpoints in order, each with its task list. */
async function runDetail(runId, userId) {
  const run = (await db
    .prepare(
      `SELECT tr.*, t.name AS tour_name, t.description, t.expected_minutes, s.name AS site_name
       FROM tour_runs tr
       JOIN tours t ON t.id = tr.tour_id
       JOIN sites s ON s.id = t.site_id
       WHERE tr.id = ?`
    )
    .get(runId));
  if (!run) throw new HttpError(404, 'Tour not found.');
  if (userId && run.user_id !== userId) throw new HttpError(403, 'That tour belongs to another officer.');

  const checkpoints = (await db
    .prepare(
      `SELECT trc.*, c.name, c.sequence, c.instructions, c.nfc_tag_id, c.qr_code,
              c.required, c.latitude, c.longitude
       FROM tour_run_checkpoints trc
       JOIN checkpoints c ON c.id = trc.checkpoint_id
       WHERE trc.tour_run_id = ?
       ORDER BY c.sequence, c.id`
    )
    .all(runId));

  const tasks = (await db
    .prepare(
      `SELECT trt.*, ct.label, ct.required, ct.sequence, trt.tour_run_checkpoint_id
       FROM tour_run_tasks trt
       JOIN checkpoint_tasks ct ON ct.id = trt.checkpoint_task_id
       JOIN tour_run_checkpoints trc ON trc.id = trt.tour_run_checkpoint_id
       WHERE trc.tour_run_id = ?
       ORDER BY ct.sequence, ct.id`
    )
    .all(runId));

  const done = checkpoints.filter((c) => c.status !== 'pending').length;

  return {
    run: isoFields(run, ['started_at', 'completed_at']),
    progress: { done, total: checkpoints.length },
    checkpoints: checkpoints.map(({ nfc_tag_id: nfc, qr_code: qr, ...c }) => ({
      ...isoFields(c, ['scanned_at']),
      // The officer is never told a tag's code: a scan proves they were at the
      // tag only if the code came off the tag. They learn whether there is an
      // NFC tag to tap; every checkpoint has a printed one.
      has_nfc_tag: Boolean((nfc || '').trim()),
      // The demo has no tags on any wall, so there the code is offered, marked
      // as the demo's, so a visitor can still try a scan.
      ...(demoInstance ? { demo_tag_code: tagCode({ id: c.checkpoint_id, nfc_tag_id: nfc, qr_code: qr }) } : {}),
      tasks: tasks
        .filter((t) => t.tour_run_checkpoint_id === c.id)
        .map((t) => isoFields(t, ['completed_at'])),
    })),
  };
}

toursRouter.post(
  '/:tourId/start',
  wrap(async (req, res) => {
    const tour = (await db.prepare(`SELECT * FROM tours WHERE id = ? AND active = 1`).get(req.params.tourId));
    if (!tour) throw new HttpError(404, 'Tour not found.');

    const existing = (await db
      .prepare(`SELECT * FROM tour_runs WHERE user_id = ? AND status = 'in_progress' LIMIT 1`)
      .get(req.user.id));
    if (existing) {
      throw new HttpError(409, 'Finish your current tour before starting another. Skip, with a reason, any checkpoint you cannot reach.', {
        activeRunId: existing.id,
      });
    }

    const entry = (await db
      .prepare(`SELECT id FROM time_entries WHERE user_id = ? AND clock_out_at IS NULL LIMIT 1`)
      .get(req.user.id));

    const runId = await db.transaction(async () => {
      const info = (await db
        .prepare(
          `INSERT INTO tour_runs (tour_id, user_id, time_entry_id, started_at)
           VALUES (?,?,?,?)`
        )
        .run(tour.id, req.user.id, entry?.id ?? null, toSql(new Date())));
      const id = Number(info.lastInsertRowid);

      // Snapshot the checkpoints + tasks so later edits to the tour template
      // never rewrite the history of a walk that already happened.
      const checkpoints = (await db
        .prepare(`SELECT * FROM checkpoints WHERE tour_id = ? ORDER BY sequence, id`)
        .all(tour.id));

      for (const cp of checkpoints) {
        const cpInfo = (await db
          .prepare(`INSERT INTO tour_run_checkpoints (tour_run_id, checkpoint_id) VALUES (?,?)`)
          .run(id, cp.id));
        const tasks = (await db
          .prepare(`SELECT * FROM checkpoint_tasks WHERE checkpoint_id = ? ORDER BY sequence, id`)
          .all(cp.id));
        for (const task of tasks) {
          (await db.prepare(
            `INSERT INTO tour_run_tasks (tour_run_checkpoint_id, checkpoint_task_id) VALUES (?,?)`
          ).run(Number(cpInfo.lastInsertRowid), task.id));
        }
      }
      return id;
    })();

    await audit(req.user.id, 'tour.started', 'tour_run', runId, { tour: tour.name }, req.ip);
    res.status(201).json(await runDetail(runId, req.user.id));
  })
);

toursRouter.get(
  '/runs/:runId',
  wrap(async (req, res) => {
    res.json(await runDetail(Number(req.params.runId), req.user.id));
  })
);

/** The code printed on a checkpoint's QR tag when it has no tag ID of its own. */
export const checkpointCode = (id) => `USC-CP-${id}`;

/** What the printed tag carries: its QR code, else its NFC ID, else its own code. */
const tagCode = (cp) => ((cp.qr_code || '').trim() || (cp.nfc_tag_id || '').trim() || checkpointCode(cp.id));

const scanSchema = z.object({
  method: z.enum(['nfc', 'qr', 'manual', 'gps']).default('manual'),
  tagId: z.string().trim().max(200).optional(),
  latitude: z.number().nullable().optional(),
  longitude: z.number().nullable().optional(),
});

toursRouter.post(
  '/runs/:runId/checkpoints/:checkpointId/scan',
  wrap(async (req, res) => {
    const body = parse(scanSchema, req.body);
    const run = (await db.prepare(`SELECT * FROM tour_runs WHERE id = ?`).get(req.params.runId));
    if (!run || run.user_id !== req.user.id) throw new HttpError(404, 'Tour not found.');
    if (run.status !== 'in_progress') throw new HttpError(409, 'This tour is already finished.');

    const trc = (await db
      .prepare(`SELECT * FROM tour_run_checkpoints WHERE tour_run_id = ? AND checkpoint_id = ?`)
      .get(run.id, req.params.checkpointId));
    if (!trc) throw new HttpError(404, 'Checkpoint is not part of this tour.');

    // A tag scan is only as good as the tag: one recorded as NFC or QR has to
    // carry the code it read, and that code has to be this checkpoint's.
    if ((body.method === 'nfc' || body.method === 'qr') && !body.tagId) {
      throw new HttpError(422, 'A scan has to include the tag it read. Mark the checkpoint visited instead.', [
        { field: 'tagId', message: 'Scan or type the tag.' },
      ]);
    }
    if (body.tagId) {
      const cp = (await db.prepare(`SELECT * FROM checkpoints WHERE id = ?`).get(req.params.checkpointId));
      // A checkpoint may carry an NFC tag, a QR sticker, or both, and every one
      // has its own printed code, which is what its tag carries when neither is set.
      const accepted = [cp.nfc_tag_id, cp.qr_code, checkpointCode(cp.id)]
        .map((v) => String(v || '').trim().toLowerCase())
        .filter(Boolean);
      const given = body.tagId.toLowerCase();
      if (!accepted.includes(given)) {
        // Say which mistake it was: another checkpoint's tag, or a code that is nobody's.
        const printed = /^usc-cp-(\d+)$/.exec(given);
        const elsewhere = printed
          ? await db.prepare(`SELECT id FROM checkpoints WHERE id = ?`).get(Number(printed[1]))
          : await db
              .prepare(`SELECT id FROM checkpoints WHERE LOWER(TRIM(nfc_tag_id)) = ? OR LOWER(TRIM(qr_code)) = ? LIMIT 1`)
              .get(given, given);
        throw new HttpError(
          409,
          elsewhere ? 'That tag belongs to a different checkpoint.' : 'That code is not on any checkpoint. Check it against the tag and try again.'
        );
      }
    }

    (await db.prepare(
      `UPDATE tour_run_checkpoints
       SET status = 'done', scanned_at = ?, method = ?, latitude = ?, longitude = ?
       WHERE id = ?`
    ).run(toSql(new Date()), body.method, body.latitude ?? null, body.longitude ?? null, trc.id));

    res.json(await runDetail(run.id, req.user.id));
  })
);

const skipSchema = z.object({ reason: z.string().trim().min(3, 'Say why you are skipping it.').max(500) });

toursRouter.post(
  '/runs/:runId/checkpoints/:checkpointId/skip',
  wrap(async (req, res) => {
    const body = parse(skipSchema, req.body);
    const run = (await db.prepare(`SELECT * FROM tour_runs WHERE id = ?`).get(req.params.runId));
    if (!run || run.user_id !== req.user.id) throw new HttpError(404, 'Tour not found.');

    const trc = (await db
      .prepare(`SELECT * FROM tour_run_checkpoints WHERE tour_run_id = ? AND checkpoint_id = ?`)
      .get(run.id, req.params.checkpointId));
    if (!trc) throw new HttpError(404, 'Checkpoint is not part of this tour.');

    (await db.prepare(
      `UPDATE tour_run_checkpoints SET status = 'skipped', skip_reason = ?, scanned_at = ? WHERE id = ?`
    ).run(body.reason, toSql(new Date()), trc.id));

    res.json(await runDetail(run.id, req.user.id));
  })
);

const taskSchema = z.object({
  status: z.enum(['done', 'skipped', 'pending']),
  note: z.string().max(500).optional(),
});

toursRouter.patch(
  '/runs/:runId/tasks/:taskId',
  wrap(async (req, res) => {
    const body = parse(taskSchema, req.body);
    const row = (await db
      .prepare(
        `SELECT trt.*, tr.user_id, tr.id AS run_id
         FROM tour_run_tasks trt
         JOIN tour_run_checkpoints trc ON trc.id = trt.tour_run_checkpoint_id
         JOIN tour_runs tr ON tr.id = trc.tour_run_id
         WHERE trt.id = ? AND tr.id = ?`
      )
      .get(req.params.taskId, req.params.runId));
    if (!row || row.user_id !== req.user.id) throw new HttpError(404, 'Task not found.');

    (await db.prepare(
      `UPDATE tour_run_tasks SET status = ?, note = ?, completed_at = ? WHERE id = ?`
    ).run(body.status, body.note ?? null, body.status === 'pending' ? null : toSql(new Date()), row.id));

    res.json(await runDetail(row.run_id, req.user.id));
  })
);

toursRouter.post(
  '/runs/:runId/complete',
  wrap(async (req, res) => {
    const run = (await db.prepare(`SELECT * FROM tour_runs WHERE id = ?`).get(req.params.runId));
    if (!run || run.user_id !== req.user.id) throw new HttpError(404, 'Tour not found.');
    if (run.status !== 'in_progress') throw new HttpError(409, 'This tour is already finished.');

    const outstanding = (await db
      .prepare(
        `SELECT COUNT(*) AS n FROM tour_run_checkpoints trc
         JOIN checkpoints c ON c.id = trc.checkpoint_id
         WHERE trc.tour_run_id = ? AND trc.status = 'pending' AND c.required = 1`
      )
      .get(run.id)).n;

    if (outstanding > 0) {
      throw new HttpError(409, `${outstanding} required checkpoint${outstanding === 1 ? '' : 's'} still outstanding. Scan or skip them first.`);
    }

    const skipped = (await db
      .prepare(`SELECT COUNT(*) AS n FROM tour_run_checkpoints WHERE tour_run_id = ? AND status = 'skipped'`)
      .get(run.id)).n;

    (await db.prepare(`UPDATE tour_runs SET status = ?, completed_at = ? WHERE id = ?`).run(
      skipped > 0 ? 'completed_with_skips' : 'completed',
      toSql(new Date()),
      run.id
    ));

    await audit(req.user.id, 'tour.completed', 'tour_run', run.id, { skipped }, req.ip);
    res.json(await runDetail(run.id, req.user.id));
  })
);

toursRouter.get(
  '/runs',
  wrap(async (req, res) => {
    const limit = limitParam(req.query.limit, 25, 100);
    const rows = (await db
      .prepare(
        `SELECT tr.*, t.name AS tour_name, s.name AS site_name,
                (SELECT COUNT(*) FROM tour_run_checkpoints x WHERE x.tour_run_id = tr.id) AS total,
                (SELECT COUNT(*) FROM tour_run_checkpoints x WHERE x.tour_run_id = tr.id AND x.status = 'done') AS done
         FROM tour_runs tr
         JOIN tours t ON t.id = tr.tour_id
         JOIN sites s ON s.id = t.site_id
         WHERE tr.user_id = ?
         ORDER BY tr.started_at DESC LIMIT ?`
      )
      .all(req.user.id, limit));
    res.json({ runs: rows.map((r) => isoFields(r, ['started_at', 'completed_at'])) });
  })
);
