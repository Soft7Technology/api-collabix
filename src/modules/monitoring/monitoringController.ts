import { Request, Response, NextFunction } from "express";
import type { PoolClient } from "pg";
import { db, pool } from "../../db/index.js";
import multer from "multer";
import fs from "fs";
import path from "path";
import { monitoringScopeSql, viewerRank, type PolicyViewer } from "../../utils/accessPolicy.js";
import { uploadToR2, deleteFromR2 } from "../../services/storageService.js";

const uploadDir = path.resolve(process.cwd(), "uploads/screenshots");

// Ensure upload directory exists
if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir, { recursive: true });
}

// Multer storage engine configuration
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, uploadDir);
  },
  filename: (req, file, cb) => {
    const uniqueSuffix = Date.now() + "-" + Math.round(Math.random() * 1e9);
    const ext = path.extname(file.originalname).replace(/[^a-zA-Z0-9.]/g, "") || ".jpg";
    cb(null, `screenshot-${req.user?.id || "unknown"}-${uniqueSuffix}${ext}`);
  }
});

export const upload = multer({
  storage: storage,
  limits: {
    fileSize: 10 * 1024 * 1024 // 10MB limit
  },
  fileFilter: (req, file, cb) => {
    if (file.mimetype.startsWith("image/")) {
      cb(null, true);
    } else {
      cb(new Error("Invalid file type. Only images are allowed."));
    }
  }
});

/** Minimal query interface shared by the pool wrapper and a checked-out client. */
type Queryable = Pick<PoolClient, "query"> | typeof db;

const SESSION_MARKERS = "('SESSION_STARTED', 'SESSION_STOPPED', 'LUNCH_START', 'LUNCH_STOP')";
// Non-image rows (session/lunch markers and deleted captures); safe to show org-wide.
const MARKER_PATHS_SQL = "('SESSION_STARTED', 'SESSION_STOPPED', 'LUNCH_START', 'LUNCH_STOP', 'DELETED')";
const IST_TODAY_START = "(date_trunc('day', NOW() AT TIME ZONE 'Asia/Kolkata') AT TIME ZONE 'Asia/Kolkata')";
/** Queued offline captures older than this are kept as images but never booked as work. */
const MAX_BACKDATE_MS = 7 * 24 * 60 * 60 * 1000;
/** Captures stamped within this window of the server clock are treated as live and use server time. */
const LIVE_CLOCK_TOLERANCE_MS = 2 * 60 * 1000;

function policyViewer(req: Request): PolicyViewer {
  return {
    id: req.user!.id,
    organization_id: req.user!.organization_id,
    role_rank: req.user!.role_rank,
    role_name: req.user!.role_name,
    is_super_admin: req.user!.is_super_admin,
    permissions: req.user!.permissions,
  };
}

function toNonNegativeInt(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.floor(n));
}

/** Scales active/idle so their sum never exceeds `cap`, preserving their ratio. */
function clampActivity(active: number, idle: number, cap: number) {
  const total = active + idle;
  if (total <= cap || total <= 0) return { active, idle };
  const scaledActive = Math.floor((active * cap) / total);
  return { active: scaledActive, idle: Math.max(0, cap - scaledActive) };
}

/**
 * Serializes all timer-mutating requests of one user (stop, offline sync, lunch)
 * with a transaction-scoped advisory lock, so concurrent duplicates (keepalive
 * stop + explicit stop, desktop agent + web app) cannot both book the same time.
 * Every query inside `fn` must use the provided client.
 */
async function withUserTimerLock<T>(userId: string, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN;");
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1));", [`collabix-timer:${userId}`]);
    const result = await fn(client);
    await client.query("COMMIT;");
    return result;
  } catch (err) {
    await client.query("ROLLBACK;").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export class MonitoringController {
  static async uploadScreenshot(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.file) {
        res.status(400).json({ error: { message: "No file uploaded", status: 400 } });
        return;
      }

      if (!req.user) {
        res.status(401).json({ error: { message: "Unauthorized", status: 401 } });
        return;
      }

      const userId = req.user.id;
      const filename = req.file.filename;
      let screenshotPath = `/uploads/screenshots/${filename}`;

      // Upload to Cloudflare R2 if configured
      if (process.env.CLOUDFLARE_R2_ACCESS_KEY_ID && process.env.CLOUDFLARE_R2_SECRET_ACCESS_KEY) {
        try {
          const fileBuffer = req.file.buffer || (req.file.path ? fs.readFileSync(req.file.path) : null);
          if (fileBuffer) {
            screenshotPath = await uploadToR2(
              "screenshots",
              fileBuffer,
              filename,
              req.file.mimetype || "image/jpeg"
            );
            // The local copy is only a fallback; remove it once R2 has the object.
            if (req.file.path) fs.promises.unlink(req.file.path).catch(() => {});
          }
        } catch (r2Error) {
          console.error("[Cloudflare R2] Upload warning, falling back to disk:", r2Error);
        }
      }

      // Server time is authoritative for live captures. Client timestamps are only
      // honoured for genuinely queued (offline) captures, and never in the future.
      const nowMs = Date.now();
      const clientCaptured = req.body?.captured_at ? new Date(req.body.captured_at) : null;
      let capturedAt = new Date(nowMs);
      if (clientCaptured && !Number.isNaN(clientCaptured.getTime())) {
        if (clientCaptured.getTime() < nowMs - LIVE_CLOCK_TOLERANCE_MS) {
          capturedAt = clientCaptured;
        }
      }
      const isTooOld = capturedAt.getTime() < nowMs - MAX_BACKDATE_MS;

      const activeRaw = toNonNegativeInt(req.body?.active_seconds);
      const idleRaw = toNonNegativeInt(req.body?.idle_seconds);
      const hasActivityCounters = activeRaw !== null && idleRaw !== null;
      let activeSeconds = hasActivityCounters ? activeRaw! : 0;
      let idleSeconds = hasActivityCounters ? idleRaw! : 0;
      const reportedIdle = req.body?.status === "inactive" || req.body?.status === "idle";
      const statusParam = hasActivityCounters
        ? (reportedIdle && (idleSeconds > 0 || activeSeconds === 0)
            ? "inactive"
            : (!reportedIdle && activeSeconds > 0
                ? "active"
                : (idleSeconds > activeSeconds ? "inactive" : "active")))
        : (reportedIdle ? "inactive" : "active");

      const { maxGapMs, maxDurationSec } = await MonitoringController.getGapLimits(req.user.organization_id);

      // The latest session marker at or before this capture decides whether the
      // capture belongs to an open work session. Captures taken after a stop or
      // during lunch (e.g. a desktop agent still running after sign-out) are kept
      // as images but never add work time.
      const markerRes = await db.query(
        `SELECT screenshot_path, captured_at FROM screen_logs
         WHERE user_id = $1
           AND screenshot_path IN ${SESSION_MARKERS}
           AND captured_at <= $2::timestamptz
         ORDER BY captured_at DESC
         LIMIT 1;`,
        [userId, capturedAt.toISOString()]
      );
      const marker = markerRes.rows[0];
      const inOpenSession = !marker || marker.screenshot_path === "SESSION_STARTED";

      // A late-arriving queued capture for a segment already reconciled by a later
      // SESSION_STOPPED / SESSION_STARTED is kept with 0 duration (no double count).
      const closedAfterRes = await db.query(
        `SELECT 1 FROM screen_logs
         WHERE user_id = $1
           AND screenshot_path IN ('SESSION_STOPPED', 'SESSION_STARTED')
           AND captured_at > $2::timestamptz
         LIMIT 1;`,
        [userId, capturedAt.toISOString()]
      );
      const alreadyReconciled = closedAfterRes.rows.length > 0;

      // Previous record of this user (by capture time, so out-of-order queued uploads
      // are handled). A capture can never represent more time than has elapsed since it.
      const prevLogRes = await db.query(
        `SELECT captured_at, status FROM screen_logs
         WHERE user_id = $1
           AND captured_at < $2::timestamptz
           AND (captured_at AT TIME ZONE 'Asia/Kolkata')::date = ($2::timestamptz AT TIME ZONE 'Asia/Kolkata')::date
         ORDER BY captured_at DESC
         LIMIT 1;`,
        [userId, capturedAt.toISOString()]
      );
      const prev = prevLogRes.rows[0];
      const sincePrevSec = prev
        ? Math.max(0, Math.floor((capturedAt.getTime() - new Date(prev.captured_at).getTime()) / 1000))
        : null;

      let durationSeconds = 0;
      if (alreadyReconciled || !inOpenSession || isTooOld) {
        activeSeconds = 0;
        idleSeconds = 0;
      } else if (hasActivityCounters) {
        // Exact system-wide active/idle samples from the desktop agent, clamped to
        // the capture interval and to the wall-clock time since the previous record.
        let cap = Math.floor(maxGapMs / 1000);
        if (sincePrevSec !== null) cap = Math.min(cap, sincePrevSec + 30);
        ({ active: activeSeconds, idle: idleSeconds } = clampActivity(activeSeconds, idleSeconds, cap));
        durationSeconds = activeSeconds + idleSeconds;
      } else if (prev && (prev.status === "active" || prev.status === "inactive")) {
        // Legacy clients: derive the interval from the previous capture.
        const elapsedMs = (sincePrevSec ?? 0) * 1000;
        // Ignore stale gaps (e.g. unstopped tabs/sessions) so a new session starts at 0.
        if (elapsedMs > 0 && elapsedMs <= maxGapMs) {
          durationSeconds = Math.min(maxDurationSec, Math.floor(elapsedMs / 1000));
        }
        if (statusParam === "inactive") {
          idleSeconds = durationSeconds;
          activeSeconds = 0;
        } else {
          activeSeconds = durationSeconds;
          idleSeconds = 0;
        }
      }

      const result = await db.query(
        `INSERT INTO screen_logs
          (user_id, screenshot_path, status, duration_seconds, active_seconds, idle_seconds, captured_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, captured_at;`,
        [userId, screenshotPath, statusParam, durationSeconds, activeSeconds, idleSeconds, capturedAt]
      );

      res.status(200).json({
        message: "Screenshot successfully logged.",
        data: {
          id: result.rows[0].id,
          screenshotPath,
          capturedAt: result.rows[0].captured_at
        }
      });
    } catch (error) {
      next(error);
    }
  }

  static async getScreenshots(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: { message: "Unauthorized", status: 401 } });
        return;
      }

      const orgId = req.user.organization_id || null;
      const { startDate, endDate, userId, limit, imagesOnly } = req.query;

      const params: any[] = [orgId];
      // Work-time rows (durations, status) are visible to everyone in the organization.
      // The screen capture itself is only returned for employees the caller is
      // authorized to monitor (enforced in SQL); for everyone else the image path is
      // withheld and the row is flagged with image_restricted.
      const imageScope = monitoringScopeSql(policyViewer(req), params, "sl.user_id");
      let queryStr = `
        SELECT sl.id,
               CASE WHEN (${imageScope}) OR sl.screenshot_path IN ${MARKER_PATHS_SQL} THEN sl.screenshot_path ELSE NULL END AS screenshot_path,
               NOT (${imageScope}) AS image_restricted,
               sl.captured_at, sl.display_width, sl.display_height, sl.status, sl.duration_seconds, sl.active_seconds, sl.idle_seconds, sl.user_id, u.name as user_name, u.email as user_email
        FROM screen_logs sl
        JOIN users u ON sl.user_id = u.id
        WHERE u.organization_id IS NOT DISTINCT FROM $1
          AND sl.screenshot_path != 'SESSION_STOPPED'
      `;

      if (typeof userId === "string" && userId) {
        params.push(userId);
        queryStr += ` AND (sl.user_id = $${params.length} OR u.email = $${params.length})`;
      }

      if (imagesOnly === "true") {
        queryStr += ` AND sl.screenshot_path NOT IN ${MARKER_PATHS_SQL} AND (${imageScope})`;
      }

      // Date bounds are IST calendar days, applied as half-open timestamp ranges so
      // the (user_id, captured_at) index can be used.
      if (typeof startDate === "string" && startDate) {
        params.push(startDate);
        queryStr += ` AND sl.captured_at >= ($${params.length}::date::timestamp AT TIME ZONE 'Asia/Kolkata')`;
      }

      if (typeof endDate === "string" && endDate) {
        params.push(endDate);
        queryStr += ` AND sl.captured_at < (($${params.length}::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata')`;
      }

      const parsedLimit = typeof limit === "string" ? parseInt(limit, 10) : NaN;
      const queryLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 10000) : 5000;
      params.push(queryLimit);
      queryStr += ` ORDER BY sl.captured_at DESC LIMIT $${params.length};`;

      const result = await db.query(queryStr, params);
      res.status(200).json(result.rows);
    } catch (error) {
      next(error);
    }
  }

  private static async getGapLimits(organizationId?: string | null, q: Queryable = db) {
    const screenshotInterval = await MonitoringController.getOrgScreenshotInterval(organizationId, q);
    const maxGapMs = Math.max(10 * 60 * 1000, (screenshotInterval + 180) * 1000);
    const maxDurationSec = Math.max(300, screenshotInterval + 60);
    return { screenshotInterval, maxGapMs, maxDurationSec };
  }

  private static async getTodayPersistedTotals(userId: string, q: Queryable = db) {
    const { rows } = await q.query(
      `SELECT
         COALESCE(SUM(CASE WHEN (status = 'active' OR status = 'inactive' OR (status = 'stopped' AND duration_seconds > 0)) THEN duration_seconds ELSE 0 END), 0)::int AS today_seconds,
         COALESCE(SUM(CASE WHEN COALESCE(idle_seconds, 0) > 0 THEN idle_seconds WHEN status = 'inactive' THEN duration_seconds ELSE 0 END), 0)::int AS today_idle_seconds,
         COALESCE(SUM(CASE WHEN status = 'lunch' THEN duration_seconds ELSE 0 END), 0)::int AS today_lunch_seconds
       FROM screen_logs
       WHERE user_id = $1
         AND captured_at >= ${IST_TODAY_START}
         AND captured_at < ${IST_TODAY_START} + INTERVAL '1 day';`,
      [userId]
    );
    return {
      todaySeconds: Number(rows[0]?.today_seconds) || 0,
      todayIdleSeconds: Number(rows[0]?.today_idle_seconds) || 0,
      todayLunchSeconds: Number(rows[0]?.today_lunch_seconds) || 0,
    };
  }

  private static resolveSplitForDuration(
    durationSeconds: number,
    activeSeconds: number,
    idleSeconds: number,
    isIdle: boolean,
  ) {
    const total = Math.max(0, Math.floor(durationSeconds));
    const counterTotal = activeSeconds + idleSeconds;
    if (counterTotal > 0) {
      if (counterTotal >= total) {
        const scaledIdle = Math.round((idleSeconds / counterTotal) * total);
        const finalIdle = Math.min(total, Math.max(0, scaledIdle));
        return { activeSeconds: total - finalIdle, idleSeconds: finalIdle };
      }
      const remainder = total - counterTotal;
      return isIdle
        ? { activeSeconds, idleSeconds: idleSeconds + remainder }
        : { activeSeconds: activeSeconds + remainder, idleSeconds };
    }
    return isIdle
      ? { activeSeconds: 0, idleSeconds: total }
      : { activeSeconds: total, idleSeconds: 0 };
  }

  /**
   * Returns the user's currently open work session, using the server-written
   * SESSION_STARTED / SESSION_STOPPED / LUNCH_* markers as the source of truth.
   *
   * `windowStart` is the later of the session start and today's IST midnight,
   * because work time is booked per IST calendar day. `elapsedSeconds` is the
   * wall-clock time since `windowStart` measured by the database clock; no
   * client-reported duration may exceed it.
   */
  private static async getOpenSessionWindow(userId: string, q: Queryable = db): Promise<
    | { open: false }
    | { open: true; startedAt: Date; windowStart: Date; elapsedSeconds: number }
  > {
    const { rows } = await q.query(
      `SELECT b.captured_at AS started_at, b.screenshot_path,
              GREATEST(b.captured_at, ${IST_TODAY_START}) AS window_start,
              GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - GREATEST(b.captured_at, ${IST_TODAY_START})))))::int AS elapsed_seconds
       FROM screen_logs b
       WHERE b.user_id = $1
         AND b.screenshot_path IN ${SESSION_MARKERS}
       ORDER BY b.captured_at DESC
       LIMIT 1;`,
      [userId]
    );
    const boundary = rows[0];
    if (!boundary || boundary.screenshot_path !== "SESSION_STARTED") {
      return { open: false };
    }
    return {
      open: true,
      startedAt: new Date(boundary.started_at),
      windowStart: new Date(boundary.window_start),
      elapsedSeconds: Number(boundary.elapsed_seconds) || 0,
    };
  }

  private static async getCurrentSessionLoggedTotals(userId: string, windowStart: Date, q: Queryable = db) {
    const { rows } = await q.query(
      `SELECT
         COALESCE(SUM(duration_seconds), 0)::int AS duration_seconds,
         COALESCE(SUM(CASE WHEN COALESCE(active_seconds, 0) > 0 THEN active_seconds WHEN status = 'active' THEN duration_seconds ELSE 0 END), 0)::int AS active_seconds,
         COALESCE(SUM(CASE WHEN COALESCE(idle_seconds, 0) > 0 THEN idle_seconds WHEN status = 'inactive' THEN duration_seconds ELSE 0 END), 0)::int AS idle_seconds
       FROM screen_logs
       WHERE user_id = $1
         AND status IN ('active', 'inactive')
         AND screenshot_path != 'SESSION_STARTED'
         AND captured_at > $2;`,
      [userId, windowStart]
    );

    return {
      durationSeconds: Number(rows[0]?.duration_seconds) || 0,
      activeSeconds: Number(rows[0]?.active_seconds) || 0,
      idleSeconds: Number(rows[0]?.idle_seconds) || 0,
    };
  }

  /**
   * Computes the not-yet-booked tail of the open session from a client-reported
   * `session_seconds`, clamped to the server-measured elapsed time so a client
   * can never book more time than has actually passed (fast timers, tampered
   * requests). Returns 0 when no session is open (duplicate stop).
   */
  private static async computeSessionTail(userId: string, sessionSecondsRaw: unknown, q: Queryable = db) {
    const session = await MonitoringController.getOpenSessionWindow(userId, q);
    if (!session.open) {
      return { open: false as const, tailSeconds: 0, elapsedSeconds: 0 };
    }
    const logged = await MonitoringController.getCurrentSessionLoggedTotals(userId, session.windowStart, q);
    const reported = Math.max(0, Math.floor(Number(sessionSecondsRaw) || 0));
    // Small tolerance for request latency between the client clock and the DB clock.
    const target = Math.min(reported, session.elapsedSeconds + 5);
    return {
      open: true as const,
      tailSeconds: Math.max(0, target - logged.durationSeconds),
      elapsedSeconds: session.elapsedSeconds,
    };
  }

  /**
   * Work time since the last capture of an open session, derived from server
   * timestamps only (used when a client stops without reporting counters).
   */
  private static async computeServerTail(userId: string, organizationId: string | null | undefined, q: Queryable) {
    const { maxGapMs, maxDurationSec } = await MonitoringController.getGapLimits(organizationId, q);
    const prevLogRes = await q.query(
      `SELECT captured_at, status,
              GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - captured_at)) * 1000))::bigint AS elapsed_ms
       FROM screen_logs WHERE user_id = $1 ORDER BY captured_at DESC LIMIT 1;`,
      [userId]
    );
    const prev = prevLogRes.rows[0];
    if (!prev || (prev.status !== "active" && prev.status !== "inactive")) {
      return { activeSeconds: 0, idleSeconds: 0 };
    }
    const elapsedMs = Number(prev.elapsed_ms) || 0;
    if (elapsedMs <= 0 || elapsedMs > maxGapMs) return { activeSeconds: 0, idleSeconds: 0 };
    const seconds = Math.min(maxDurationSec, Math.floor(elapsedMs / 1000));
    return prev.status === "inactive"
      ? { activeSeconds: 0, idleSeconds: seconds }
      : { activeSeconds: seconds, idleSeconds: 0 };
  }

  private static async ensureSessionStartedLog(userId: string, q: Queryable = db) {
    const latest = await q.query(
      `SELECT screenshot_path,
              (NOW() - captured_at) < INTERVAL '15 seconds' AS is_recent
       FROM screen_logs
       WHERE user_id = $1 AND screenshot_path IN ${SESSION_MARKERS}
       ORDER BY captured_at DESC
       LIMIT 1;`,
      [userId]
    );

    const marker = latest.rows[0];
    // Re-use a just-written start marker (double click / agent + web app both starting).
    if (marker?.screenshot_path === "SESSION_STARTED" && marker.is_recent) {
      return;
    }

    await q.query(
      `INSERT INTO screen_logs (user_id, screenshot_path, status, duration_seconds)
       VALUES ($1, 'SESSION_STARTED', 'active', 0);`,
      [userId]
    );
  }

  private static async getOrgScreenshotInterval(organizationId?: string | null, q: Queryable = db): Promise<number> {
    if (!organizationId) return 300;
    const { rows } = await q.query(
      "SELECT screenshot_interval FROM organizations WHERE id = $1;",
      [organizationId]
    );
    return Number(rows[0]?.screenshot_interval) || 300;
  }

  /**
   * Closes an open session (if any) by writing SESSION_STOPPED with the remaining
   * unbooked work time computed from server timestamps.
   */
  private static async closeOpenSession(userId: string, organizationId: string | null | undefined, q: Queryable) {
    const session = await MonitoringController.getOpenSessionWindow(userId, q);
    if (!session.open) return false;
    const tail = await MonitoringController.computeServerTail(userId, organizationId, q);
    await q.query(
      `INSERT INTO screen_logs (user_id, screenshot_path, status, duration_seconds, active_seconds, idle_seconds)
       VALUES ($1, 'SESSION_STOPPED', 'stopped', $2, $3, $4);`,
      [userId, tail.activeSeconds + tail.idleSeconds, tail.activeSeconds, tail.idleSeconds]
    );
    return true;
  }

  /** Latest lunch marker; an open lunch is a LUNCH_START without a later LUNCH_STOP. */
  private static async getOpenLunch(userId: string, q: Queryable) {
    const { rows } = await q.query(
      `SELECT screenshot_path, captured_at,
              GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (
                LEAST(NOW(), (date_trunc('day', captured_at AT TIME ZONE 'Asia/Kolkata') + INTERVAL '1 day') AT TIME ZONE 'Asia/Kolkata')
                - captured_at
              ))))::int AS elapsed_in_day_seconds,
              (captured_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date AS is_today
       FROM screen_logs
       WHERE user_id = $1 AND screenshot_path IN ('LUNCH_START', 'LUNCH_STOP')
       ORDER BY captured_at DESC
       LIMIT 1;`,
      [userId]
    );
    const row = rows[0];
    if (!row || row.screenshot_path !== "LUNCH_START") return null;
    return {
      startedAt: new Date(row.captured_at),
      elapsedInDaySeconds: Number(row.elapsed_in_day_seconds) || 0,
      isToday: !!row.is_today,
    };
  }

  static async startMonitoring(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: { message: "Unauthorized", status: 401 } });
        return;
      }
      const userId = req.user.id;

      const totals = await withUserTimerLock(userId, async (client) => {
        // Starting work ends a lunch break that was left open (e.g. tab closed during lunch).
        const lunch = await MonitoringController.getOpenLunch(userId, client);
        if (lunch) {
          await MonitoringController.insertLunchStop(userId, lunch, client);
        }
        await MonitoringController.ensureSessionStartedLog(userId, client);
        return MonitoringController.getTodayPersistedTotals(userId, client);
      });

      res.status(200).json({
        success: true,
        message: "Monitoring session started.",
        todaySeconds: totals.todaySeconds,
        todayIdleSeconds: totals.todayIdleSeconds,
        todayLunchSeconds: totals.todayLunchSeconds,
      });
    } catch (error) {
      next(error);
    }
  }

  static async stopMonitoring(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: { message: "Unauthorized", status: 401 } });
        return;
      }
      const userId = req.user.id;
      const organizationId = req.user.organization_id;

      const sessionSeconds = toNonNegativeInt(req.body?.session_seconds);
      const activeRaw = toNonNegativeInt(req.body?.active_seconds);
      const idleRaw = toNonNegativeInt(req.body?.idle_seconds);
      const hasActivityCounters = activeRaw !== null && idleRaw !== null;
      const isIdle = req.body?.is_idle === true;

      const result = await withUserTimerLock(userId, async (client) => {
        const session = await MonitoringController.getOpenSessionWindow(userId, client);
        if (!session.open) {
          // Duplicate stop (pagehide keepalive + explicit stop, or agent + web app):
          // the session is already closed, so nothing more may be booked.
          return { alreadyStopped: true, totals: await MonitoringController.getTodayPersistedTotals(userId, client) };
        }

        let activeSeconds = 0;
        let idleSeconds = 0;
        if (sessionSeconds !== null) {
          const tail = await MonitoringController.computeSessionTail(userId, sessionSeconds, client);
          ({ activeSeconds, idleSeconds } = MonitoringController.resolveSplitForDuration(
            tail.tailSeconds,
            activeRaw ?? 0,
            idleRaw ?? 0,
            isIdle,
          ));
        } else if (hasActivityCounters) {
          // Never accept more than the wall-clock time since the session window opened.
          ({ active: activeSeconds, idle: idleSeconds } = clampActivity(
            activeRaw!, idleRaw!, session.elapsedSeconds + 5,
          ));
        } else {
          ({ activeSeconds, idleSeconds } = await MonitoringController.computeServerTail(userId, organizationId, client));
        }

        await client.query(
          `INSERT INTO screen_logs (user_id, screenshot_path, status, duration_seconds, active_seconds, idle_seconds)
           VALUES ($1, 'SESSION_STOPPED', 'stopped', $2, $3, $4);`,
          [userId, activeSeconds + idleSeconds, activeSeconds, idleSeconds]
        );

        // Close the user's open desktop sessions so their heartbeats stop showing as active.
        await client.query(
          "UPDATE monitoring_sessions SET stopped_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND stopped_at IS NULL;",
          [userId]
        );

        return { alreadyStopped: false, totals: await MonitoringController.getTodayPersistedTotals(userId, client) };
      });

      res.status(200).json({
        success: true,
        message: result.alreadyStopped ? "Monitoring already stopped." : "Monitoring stopped successfully.",
        todaySeconds: result.totals.todaySeconds,
        todayIdleSeconds: result.totals.todayIdleSeconds,
        todayLunchSeconds: result.totals.todayLunchSeconds,
      });
    } catch (error) {
      next(error);
    }
  }

  static async syncOfflineBreak(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: { message: "Unauthorized", status: 401 } });
        return;
      }

      const userId = req.user.id;
      const reportedBreak = Math.min(12 * 3600, toNonNegativeInt(req.body?.break_seconds) ?? 0);
      const sessionSeconds = toNonNegativeInt(req.body?.session_seconds);
      const shouldResume = req.body?.resume !== false;
      const isIdle = req.body?.is_idle === true;
      const activeRaw = toNonNegativeInt(req.body?.active_seconds);
      const idleRaw = toNonNegativeInt(req.body?.idle_seconds);
      const reqActiveSeconds = activeRaw ?? 0;
      const reqIdleSeconds = idleRaw ?? 0;

      const outcome = await withUserTimerLock(userId, async (client) => {
        const session = await MonitoringController.getOpenSessionWindow(userId, client);

        // Work + break can never exceed the wall-clock time of the open session window.
        let remainingWorkSeconds = 0;
        let breakSeconds = 0;
        if (session.open) {
          if (sessionSeconds !== null) {
            const tail = await MonitoringController.computeSessionTail(userId, sessionSeconds, client);
            remainingWorkSeconds = tail.tailSeconds;
          }
          const logged = await MonitoringController.getCurrentSessionLoggedTotals(userId, session.windowStart, client);
          const unaccounted = Math.max(0, session.elapsedSeconds + 5 - logged.durationSeconds - remainingWorkSeconds);
          breakSeconds = Math.min(reportedBreak, unaccounted);

          const split = MonitoringController.resolveSplitForDuration(
            remainingWorkSeconds,
            reqActiveSeconds,
            reqIdleSeconds,
            isIdle,
          );
          await client.query(
            `INSERT INTO screen_logs (user_id, screenshot_path, status, duration_seconds, active_seconds, idle_seconds, captured_at)
             VALUES ($1, 'SESSION_STOPPED', 'stopped', $2, $3, $4, NOW() - INTERVAL '3 milliseconds');`,
            [userId, remainingWorkSeconds, split.activeSeconds, split.idleSeconds]
          );
        }

        if (breakSeconds > 0) {
          await client.query(
            `INSERT INTO screen_logs (user_id, screenshot_path, status, duration_seconds, captured_at)
             VALUES ($1, 'LUNCH_START', 'lunch', 0, NOW() - INTERVAL '2 milliseconds');`,
            [userId]
          );
          await client.query(
            `INSERT INTO screen_logs (user_id, screenshot_path, status, duration_seconds, captured_at)
             VALUES ($1, 'LUNCH_STOP', 'lunch', $2, NOW() - INTERVAL '1 millisecond');`,
            [userId, breakSeconds]
          );
        }

        if (shouldResume) {
          await client.query(
            `INSERT INTO screen_logs (user_id, screenshot_path, status, duration_seconds, captured_at)
             VALUES ($1, 'SESSION_STARTED', 'active', 0, NOW());`,
            [userId]
          );
        }

        return {
          breakSeconds,
          totals: await MonitoringController.getTodayPersistedTotals(userId, client),
        };
      });

      res.status(200).json({
        success: true,
        message: "Offline break synced successfully.",
        breakSecondsAdded: outcome.breakSeconds,
        todaySeconds: outcome.totals.todaySeconds,
        todayIdleSeconds: outcome.totals.todayIdleSeconds,
        todayLunchSeconds: outcome.totals.todayLunchSeconds,
      });
    } catch (error) {
      next(error);
    }
  }

  static async startSession(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: { message: "Unauthorized", status: 401 } });
        return;
      }
      const userId = req.user.id;
      const deviceUuid = typeof req.body?.device_uuid === "string" && req.body.device_uuid
        ? req.body.device_uuid.slice(0, 256)
        : "unknown";
      const session_id = `sess-${Date.now()}-${Math.floor(Math.random() * 100000)}`;

      await withUserTimerLock(userId, async (client) => {
        // A device restarting its agent supersedes its previous, never-stopped session.
        await client.query(
          "UPDATE monitoring_sessions SET stopped_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND device_uuid = $2 AND stopped_at IS NULL;",
          [userId, deviceUuid]
        );
        await client.query(
          "INSERT INTO monitoring_sessions (id, user_id, device_uuid) VALUES ($1, $2, $3);",
          [session_id, userId, deviceUuid]
        );
        const lunch = await MonitoringController.getOpenLunch(userId, client);
        if (lunch) {
          await MonitoringController.insertLunchStop(userId, lunch, client);
        }
        await MonitoringController.ensureSessionStartedLog(userId, client);
      });

      // Fetch organization-level settings for screen monitoring rules (Phase 21 Admin Controls)
      let screenshotInterval = 300; // default: 5 minutes (in seconds)
      let screenshotsBlurred = false; // default: no blur

      if (req.user.organization_id) {
        const { rows } = await db.query(
          "SELECT screenshot_interval, screenshots_blurred FROM organizations WHERE id = $1;",
          [req.user.organization_id]
        );
        if (rows.length > 0) {
          screenshotInterval = rows[0].screenshot_interval ?? 300;
          screenshotsBlurred = !!rows[0].screenshots_blurred;
        }
      }

      console.log(`[API Session] Started session ${session_id} for user ${userId}. Rules: Interval=${screenshotInterval}s, Blurred=${screenshotsBlurred}`);
      res.status(200).json({
        success: true,
        session_id,
        settings: {
          screenshotInterval,
          screenshotsBlurred
        }
      });
    } catch (error) {
      next(error);
    }
  }

  static async stopSession(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: { message: "Unauthorized", status: 401 } });
        return;
      }
      const { session_id } = req.body;

      await db.query(
        "UPDATE monitoring_sessions SET stopped_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $2 AND stopped_at IS NULL;",
        [session_id, req.user.id]
      );

      console.log(`[API Session] Stopped session ${session_id} for user ${req.user.id}`);
      res.status(200).json({ success: true, message: "Session stopped successfully." });
    } catch (error) {
      next(error);
    }
  }

  static async heartbeatSession(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: { message: "Unauthorized", status: 401 } });
        return;
      }
      const { session_id, active_app, active_domain, window_title } = req.body;

      // Only the owner of an open session may record heartbeats for it; otherwise a
      // caller could make another employee appear "Active".
      const result = await db.query(
        `INSERT INTO monitoring_heartbeats (session_id, active_app, active_domain, window_title)
         SELECT ms.id, $3, $4, $5
         FROM monitoring_sessions ms
         WHERE ms.id = $1 AND ms.user_id = $2 AND ms.stopped_at IS NULL;`,
        [session_id, req.user.id, active_app || null, active_domain || null, window_title || null]
      );

      if (!result.rowCount) {
        res.status(404).json({ error: { message: "Session not found.", code: "SESSION_NOT_FOUND", status: 404 } });
        return;
      }

      res.status(200).json({ success: true, message: "Heartbeat acknowledged." });
    } catch (error: any) {
      next(error);
    }
  }

  static async deleteScreenshot(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: { message: "Unauthorized", status: 401 } });
        return;
      }

      const { id } = req.params;
      const viewer = policyViewer(req);

      // Load the capture only if it is inside the caller's monitoring scope (which
      // also pins it to the caller's organization).
      const params: unknown[] = [id];
      const scope = monitoringScopeSql(viewer, params, "sl.user_id");
      const logResult = await db.query(
        `SELECT sl.user_id, sl.screenshot_path FROM screen_logs sl WHERE sl.id = $1 AND ${scope};`,
        params
      );

      if (logResult.rows.length === 0) {
        res.status(404).json({ error: { message: "Log not found", status: 404 } });
        return;
      }

      const log = logResult.rows[0];

      // Users can delete their own captures; only managers and admins can delete
      // captures of employees they are authorized to monitor.
      if (log.user_id !== viewer.id && viewerRank(viewer) > 2 && !viewer.is_super_admin) {
        res.status(403).json({ error: { message: "Forbidden", status: 403 } });
        return;
      }

      const rawPath: string = log.screenshot_path || "";
      const isImage = rawPath.startsWith("http://") || rawPath.startsWith("https://") || rawPath.startsWith("/uploads/screenshots/");
      if (!isImage) {
        // Session/lunch markers carry work time and must never be removed.
        res.status(400).json({ error: { message: "Only screenshot captures can be deleted.", status: 400 } });
        return;
      }

      // Soft-delete (keeps logged work time) by clearing the image reference.
      await db.query("UPDATE screen_logs SET screenshot_path = 'DELETED' WHERE id = $1;", [id]);

      // Delete file from Cloudflare R2 or local disk (only inside uploads/screenshots).
      if (rawPath.startsWith("http://") || rawPath.startsWith("https://")) {
        await deleteFromR2(rawPath);
      } else {
        const filePath = path.resolve(process.cwd(), rawPath.replace(/^\//, ""));
        if (filePath.startsWith(uploadDir + path.sep) && fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }
      }

      res.status(200).json({ message: "Screenshot deleted successfully." });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Serves a locally stored screenshot only to users allowed to monitor its owner.
   * Mounted on /uploads/screenshots behind authentication.
   */
  static async serveLocalScreenshot(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: { message: "Unauthorized", status: 401 } });
        return;
      }
      const filename = path.basename(req.path);
      if (!filename || filename !== req.path.replace(/^\//, "") || !/^[\w.-]+$/.test(filename)) {
        res.status(404).end();
        return;
      }
      const params: unknown[] = [`/uploads/screenshots/${filename}`];
      const scope = monitoringScopeSql(policyViewer(req), params, "sl.user_id");
      const { rows } = await db.query(
        `SELECT 1 FROM screen_logs sl WHERE sl.screenshot_path = $1 AND ${scope} LIMIT 1;`,
        params
      );
      const filePath = path.join(uploadDir, filename);
      if (!rows.length || !fs.existsSync(filePath)) {
        res.status(404).end();
        return;
      }
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.sendFile(filePath);
    } catch (error) {
      next(error);
    }
  }

  private static async insertLunchStop(
    userId: string,
    lunch: { startedAt: Date; elapsedInDaySeconds: number; isToday: boolean },
    q: Queryable,
  ) {
    // A break is booked on the day it started and never runs past that day's
    // midnight, so a break left open overnight cannot inflate the next day.
    const durationSeconds = lunch.elapsedInDaySeconds;
    const stopAt = lunch.isToday ? null : new Date(lunch.startedAt.getTime() + durationSeconds * 1000);
    await q.query(
      `INSERT INTO screen_logs (user_id, screenshot_path, status, duration_seconds, captured_at)
       VALUES ($1, 'LUNCH_STOP', 'lunch', $2, COALESCE($3::timestamptz, NOW()));`,
      [userId, durationSeconds, stopAt]
    );
    return durationSeconds;
  }

  static async startLunch(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: { message: "Unauthorized", status: 401 } });
        return;
      }
      const userId = req.user.id;
      const organizationId = req.user.organization_id;

      const alreadyOnBreak = await withUserTimerLock(userId, async (client) => {
        const openLunch = await MonitoringController.getOpenLunch(userId, client);
        if (openLunch?.isToday) {
          return true; // Idempotent: a second click must not start a second break.
        }
        if (openLunch) {
          await MonitoringController.insertLunchStop(userId, openLunch, client);
        }

        // Close the running work session (if any) with server-measured remaining time.
        await MonitoringController.closeOpenSession(userId, organizationId, client);

        await client.query(
          `INSERT INTO screen_logs (user_id, screenshot_path, status, duration_seconds)
           VALUES ($1, 'LUNCH_START', 'lunch', 0);`,
          [userId]
        );
        return false;
      });

      res.status(200).json({
        success: true,
        message: alreadyOnBreak ? "Lunch break already in progress." : "Lunch break started.",
      });
    } catch (error) {
      next(error);
    }
  }

  static async stopLunch(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: { message: "Unauthorized", status: 401 } });
        return;
      }
      const userId = req.user.id;

      const durationSeconds = await withUserTimerLock(userId, async (client) => {
        const openLunch = await MonitoringController.getOpenLunch(userId, client);
        if (!openLunch) {
          return 0; // No break in progress: never re-book an old break (double counting).
        }
        return MonitoringController.insertLunchStop(userId, openLunch, client);
      });

      res.status(200).json({ success: true, message: "Lunch break stopped.", durationSeconds });
    } catch (error) {
      next(error);
    }
  }
}
