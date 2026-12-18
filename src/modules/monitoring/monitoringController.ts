import { Request, Response, NextFunction } from "express";
import { db } from "../../db/index.js";
import multer from "multer";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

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
    const ext = path.extname(file.originalname) || ".jpg";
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

import { uploadToR2, deleteFromR2 } from "../../services/storageService.js";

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
          }
        } catch (r2Error) {
          console.error("[Cloudflare R2] Upload warning, falling back to disk:", r2Error);
        }
      }

      const capturedAtParam = req.body?.captured_at ? new Date(req.body.captured_at) : new Date();
      const activeRaw = req.body?.active_seconds;
      const idleRaw = req.body?.idle_seconds;
      const hasActivityCounters =
        activeRaw !== undefined && idleRaw !== undefined &&
        Number.isFinite(Number(activeRaw)) && Number.isFinite(Number(idleRaw));
      const activeSeconds = hasActivityCounters ? Math.max(0, Math.floor(Number(activeRaw))) : 0;
      const idleSeconds = hasActivityCounters ? Math.max(0, Math.floor(Number(idleRaw))) : 0;
      const statusParam = hasActivityCounters
        ? ((idleSeconds > activeSeconds && idleSeconds > 0) ||
           (activeSeconds === 0 && idleSeconds === 0 && (req.body?.status === "inactive" || req.body?.status === "idle"))
            ? "inactive"
            : "active")
        : ((req.body?.status === "inactive" || req.body?.status === "idle") ? "inactive" : "active");

      // Prefer exact system-wide active/idle samples from Electron. Fall back to
      // the legacy capture interval calculation for older desktop clients.
      let durationSeconds = activeSeconds + idleSeconds;
      if (!hasActivityCounters) {
        durationSeconds = 0;
        const { maxGapMs, maxDurationSec } = await MonitoringController.getGapLimits(req.user.organization_id);
        const prevLogRes = await db.query(
          `SELECT captured_at, status FROM screen_logs
           WHERE user_id = $1
             AND (captured_at AT TIME ZONE 'Asia/Kolkata')::date = ($2::timestamptz AT TIME ZONE 'Asia/Kolkata')::date
           ORDER BY captured_at DESC
           LIMIT 1;`,
          [userId, capturedAtParam.toISOString()]
        );
        if (prevLogRes.rows.length > 0) {
          const prev = prevLogRes.rows[0];
          if (prev.status === "active" || prev.status === "inactive") {
            const elapsed = capturedAtParam.getTime() - new Date(prev.captured_at).getTime();
            // Ignore stale gaps (e.g. unstopped tabs/sessions) so a new session starts at 0.
            if (elapsed > 0 && elapsed <= maxGapMs) {
              durationSeconds = Math.min(maxDurationSec, Math.floor(elapsed / 1000));
            }
          }
        }
      }

      // Store exact active/idle seconds for the interval represented by this capture.
      const result = await db.query(
        `INSERT INTO screen_logs
          (user_id, screenshot_path, status, duration_seconds, active_seconds, idle_seconds, captured_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id, captured_at;`,
        [userId, screenshotPath, statusParam, durationSeconds, activeSeconds, idleSeconds, capturedAtParam]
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
      const { startDate, endDate, userId, limit } = req.query;

      const roleRank = req.user.role_rank ?? 4;
      const isAdmin =
        req.user.is_super_admin ||
        roleRank <= 1 ||
        (req.user.role_name && req.user.role_name.toLowerCase() === "admin") ||
        (req.user.role_name && req.user.role_name.toLowerCase() === "super admin");

      const params: any[] = [orgId];
      let queryStr = `
        SELECT sl.id, sl.screenshot_path, sl.captured_at, sl.display_width, sl.display_height, sl.status, sl.duration_seconds, sl.active_seconds, sl.idle_seconds, sl.user_id, u.name as user_name, u.email as user_email
        FROM screen_logs sl
        JOIN users u ON sl.user_id = u.id
        WHERE u.organization_id IS NOT DISTINCT FROM $1
          AND sl.screenshot_path != 'SESSION_STOPPED'
      `;

      if (!isAdmin) {
        if (roleRank > 3) {
          // Regular teammates can only query their own screenshots
          params.push(req.user.id);
          queryStr += ` AND sl.user_id = $${params.length}`;
        } else {
          // Managers / Team Leaders can only query their own or shared project teammates' screenshots
          params.push(req.user.id);
          const uIdx = params.length;
          queryStr += ` AND (
            sl.user_id = $${uIdx}
            OR sl.user_id IN (
              SELECT pm2.member_id 
              FROM project_members pm2 
              WHERE pm2.project_id IN (
                SELECT pm1.project_id 
                FROM project_members pm1 
                WHERE pm1.member_id = $${uIdx}
              )
            )
          )`;
        }
      }

      if (userId) {
        params.push(userId);
        queryStr += ` AND (sl.user_id = $${params.length} OR u.email = $${params.length})`;
      }

      if (startDate) {
        params.push(startDate);
        queryStr += ` AND (sl.captured_at AT TIME ZONE 'Asia/Kolkata')::date >= $${params.length}::date`;
      }

      if (endDate) {
        params.push(endDate);
        queryStr += ` AND (sl.captured_at AT TIME ZONE 'Asia/Kolkata')::date <= $${params.length}::date`;
      }

      const queryLimit = limit ? Math.min(parseInt(limit as string, 10), 10000) : 5000;
      queryStr += ` ORDER BY sl.captured_at DESC LIMIT ${queryLimit};`;

      const result = await db.query(queryStr, params);
      res.status(200).json(result.rows);
    } catch (error) {
      next(error);
    }
  }

  private static async getGapLimits(organizationId?: string | null) {
    const screenshotInterval = await MonitoringController.getOrgScreenshotInterval(organizationId);
    const maxGapMs = Math.max(10 * 60 * 1000, (screenshotInterval + 180) * 1000);
    const maxDurationSec = Math.max(300, screenshotInterval + 60);
    return { screenshotInterval, maxGapMs, maxDurationSec };
  }

  private static async ensureSessionStartedLog(userId: string, organizationId?: string | null) {
    const latestTodayLog = await db.query(
      `SELECT id, status, screenshot_path, captured_at FROM screen_logs
       WHERE user_id = $1 AND (captured_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date
       ORDER BY captured_at DESC
       LIMIT 1;`,
      [userId]
    );

    const latest = latestTodayLog.rows[0];
    const { maxGapMs } = await MonitoringController.getGapLimits(organizationId);
    const isStaleSession =
      !!latest?.captured_at &&
      Date.now() - new Date(latest.captured_at).getTime() > maxGapMs;

    if (
      !latest ||
      latest.status === "stopped" ||
      latest.status === "lunch" ||
      latest.screenshot_path === "SESSION_STOPPED" ||
      latest.screenshot_path === "LUNCH_STOP" ||
      isStaleSession
    ) {
      await db.query(
        `INSERT INTO screen_logs (user_id, screenshot_path, status, duration_seconds)
         VALUES ($1, 'SESSION_STARTED', 'active', 0);`,
        [userId]
      );
    }
  }

  private static async getOrgScreenshotInterval(organizationId?: string | null): Promise<number> {
    if (!organizationId) return 300;
    const { rows } = await db.query(
      "SELECT screenshot_interval FROM organizations WHERE id = $1;",
      [organizationId]
    );
    return Number(rows[0]?.screenshot_interval) || 300;
  }

  static async startMonitoring(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: { message: "Unauthorized", status: 401 } });
        return;
      }

      await MonitoringController.ensureSessionStartedLog(req.user.id, req.user.organization_id);

      res.status(200).json({ success: true, message: "Monitoring session started." });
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

      const activeRaw = req.body?.active_seconds;
      const idleRaw = req.body?.idle_seconds;
      const hasActivityCounters =
        activeRaw !== undefined &&
        idleRaw !== undefined &&
        Number.isFinite(Number(activeRaw)) &&
        Number.isFinite(Number(idleRaw));
      let activeSeconds = hasActivityCounters ? Math.max(0, Math.floor(Number(activeRaw))) : 0;
      let idleSeconds = hasActivityCounters ? Math.max(0, Math.floor(Number(idleRaw))) : 0;

      let durationSeconds = activeSeconds + idleSeconds;
      if (!hasActivityCounters) {
        const { maxGapMs, maxDurationSec } = await MonitoringController.getGapLimits(req.user.organization_id);

        const prevLogRes = await db.query(
          `SELECT captured_at, status FROM screen_logs WHERE user_id = $1 ORDER BY captured_at DESC LIMIT 1;`,
          [req.user.id]
        );
        if (prevLogRes.rows.length > 0) {
          const prev = prevLogRes.rows[0];
          if (prev.status === "active" || prev.status === "inactive") {
            const elapsed = Date.now() - new Date(prev.captured_at).getTime();
            if (elapsed > 0 && elapsed <= maxGapMs) {
              durationSeconds = Math.min(maxDurationSec, Math.floor(elapsed / 1000));
              if (prev.status === "inactive") {
                idleSeconds = durationSeconds;
              } else {
                activeSeconds = durationSeconds;
              }
            }
          }
        }
      }

      await db.query(
        `INSERT INTO screen_logs (user_id, screenshot_path, status, duration_seconds, active_seconds, idle_seconds)
         VALUES ($1, 'SESSION_STOPPED', 'stopped', $2, $3, $4);`,
        [req.user.id, durationSeconds, activeSeconds, idleSeconds]
      );

      res.status(200).json({ message: "Monitoring stopped successfully." });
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
      const { device_uuid } = req.body;
      const session_id = `sess-${Date.now()}-${Math.floor(Math.random() * 100000)}`;

      await db.query(
        "INSERT INTO monitoring_sessions (id, user_id, device_uuid) VALUES ($1, $2, $3);",
        [session_id, req.user.id, device_uuid || "unknown"]
      );

      await MonitoringController.ensureSessionStartedLog(req.user.id, req.user.organization_id);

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

      console.log(`[API Session] Started session ${session_id} for user ${req.user.id}. Rules: Interval=${screenshotInterval}s, Blurred=${screenshotsBlurred}`);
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
        "UPDATE monitoring_sessions SET stopped_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $2;",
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

      await db.query(
        "INSERT INTO monitoring_heartbeats (session_id, active_app, active_domain, window_title) VALUES ($1, $2, $3, $4);",
        [session_id, active_app || null, active_domain || null, window_title || null]
      );

      res.status(200).json({ success: true, message: "Heartbeat acknowledged." });
    } catch (error: any) {
      if (error.code === "23503") { // Foreign key constraint violation (session doesn't exist)
        console.warn(`[API Heartbeat] Rejected heartbeat: session_id ${req.body.session_id} does not exist.`);
        res.status(404).json({ error: { message: "Session not found.", code: "SESSION_NOT_FOUND", status: 404 } });
        return;
      }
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
      const userId = req.user.id;
      const roleRank = req.user.role_rank ?? 4;

      // Find the log entry
      const logResult = await db.query(
        "SELECT user_id, screenshot_path FROM screen_logs WHERE id = $1;",
        [id]
      );

      if (logResult.rows.length === 0) {
        res.status(404).json({ error: { message: "Log not found", status: 404 } });
        return;
      }

      const log = logResult.rows[0];

      // Check permissions: users can delete their own logs, managers/admins can delete any
      if (roleRank > 2 && log.user_id !== userId) {
        res.status(403).json({ error: { message: "Forbidden", status: 403 } });
        return;
      }

      // Instead of hard-deleting the row (which alters logged worked time),
      // we soft-delete by setting the screenshot_path to 'DELETED'
      await db.query("UPDATE screen_logs SET screenshot_path = 'DELETED' WHERE id = $1;", [id]);

      // Delete file from Cloudflare R2 or local disk
      if (log.screenshot_path.startsWith("http://") || log.screenshot_path.startsWith("https://")) {
        await deleteFromR2(log.screenshot_path);
      } else {
        const filePath = path.resolve(process.cwd(), log.screenshot_path.replace(/^\//, ""));
        if (fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }
      }

      res.status(200).json({ message: "Screenshot deleted successfully." });
    } catch (error) {
      next(error);
    }
  }

  static async startLunch(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res.status(401).json({ error: { message: "Unauthorized", status: 401 } });
        return;
      }
      const userId = req.user.id;

      // 1. Calculate exact duration since previous capture to cleanly stop working log
      const prevLogRes = await db.query(
        `SELECT captured_at, status FROM screen_logs WHERE user_id = $1 ORDER BY captured_at DESC LIMIT 1;`,
        [userId]
      );
      let durationSeconds = 0;
      if (prevLogRes.rows.length > 0) {
        const prev = prevLogRes.rows[0];
        if (prev.status === "active" || prev.status === "inactive") {
          const elapsed = Date.now() - new Date(prev.captured_at).getTime();
          if (elapsed > 0 && elapsed <= 10 * 60 * 1000) {
            durationSeconds = Math.min(300, Math.floor(elapsed / 1000));
          }
        }
      }

      // Stop any existing session
      await db.query(
        `INSERT INTO screen_logs (user_id, screenshot_path, status, duration_seconds)
         VALUES ($1, 'SESSION_STOPPED', 'stopped', $2);`,
        [userId, durationSeconds]
      );

      // Start lunch break
      await db.query(
        `INSERT INTO screen_logs (user_id, screenshot_path, status, duration_seconds)
         VALUES ($1, 'LUNCH_START', 'lunch', 0);`,
        [userId]
      );

      res.status(200).json({ success: true, message: "Lunch break started." });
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

      // Find the last LUNCH_START entry
      const lastLunchStartRes = await db.query(
        `SELECT captured_at FROM screen_logs 
         WHERE user_id = $1 AND screenshot_path = 'LUNCH_START' AND status = 'lunch'
         ORDER BY captured_at DESC LIMIT 1;`,
        [userId]
      );

      let durationSeconds = 0;
      if (lastLunchStartRes.rows.length > 0) {
        const lastStart = lastLunchStartRes.rows[0];
        const elapsed = Date.now() - new Date(lastStart.captured_at).getTime();
        if (elapsed > 0) {
          durationSeconds = Math.floor(elapsed / 1000);
        }
      }

      // Insert LUNCH_STOP entry with calculated duration
      await db.query(
        `INSERT INTO screen_logs (user_id, screenshot_path, status, duration_seconds)
         VALUES ($1, 'LUNCH_STOP', 'lunch', $2);`,
        [userId, durationSeconds]
      );

      res.status(200).json({ success: true, message: "Lunch break stopped.", durationSeconds });
    } catch (error) {
      next(error);
    }
  }
}