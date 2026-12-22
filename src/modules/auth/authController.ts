import { Request, Response, NextFunction } from "express";
import crypto from "crypto";
import { AuthService, hashToken } from "../../services/authService.js";
import { SuperService } from "../../services/superService.js";
import { RazorpayService } from "../../services/razorpayService.js";
import {
  generateAccessToken,
  comparePassword,
  hashPassword,
  REFRESH_TOKEN_TTL_MS,
  getRefreshTokenExpiresAt,
} from "../../utils/auth.js";
import { db } from "../../db/index.js";
import { config } from "../../config/index.js";

// Cookie configurations
const cookieOptions = {
  httpOnly: true,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax" as const,
  path: "/",
  domain: config.COOKIE_DOMAIN || undefined,
};
const ACCESS_COOKIE_MAX_AGE = 4 * 60 * 60 * 1000;
const REFRESH_COOKIE_MAX_AGE = REFRESH_TOKEN_TTL_MS;

export class AuthController {
  /**
   * Helper to set access, refresh, and CSRF cookies in response.
   */
  public static setAuthCookies(
    req: Request,
    res: Response,
    userId: string,
    rawRefreshToken: string,
    options?: { rotateCsrf?: boolean },
  ) {
    const isLocalhost = req.hostname === "localhost" || req.hostname === "127.0.0.1";
    const domainValue = isLocalhost ? undefined : (config.COOKIE_DOMAIN || undefined);
    const shouldRotateCsrf = options?.rotateCsrf ?? true;

    // 1. Access Token Cookie
    const accessToken = generateAccessToken({ userId });
    res.cookie("access_token", accessToken, {
      ...cookieOptions,
      domain: domainValue,
      maxAge: ACCESS_COOKIE_MAX_AGE,
    });

    // 2. Refresh Token Cookie
    res.cookie("refresh_token", rawRefreshToken, {
      ...cookieOptions,
      domain: domainValue,
      maxAge: REFRESH_COOKIE_MAX_AGE,
    });

    // 3. CSRF Token Cookie (non-httpOnly so client can read it)
    // Preserve existing token on silent refresh to avoid invalidating concurrent tabs/requests.
    const existingCsrf = req.cookies?.csrf_token;
    const csrfToken =
      !shouldRotateCsrf && typeof existingCsrf === "string" && existingCsrf.length > 0
        ? existingCsrf
        : crypto.randomBytes(32).toString("hex");
    res.cookie("csrf_token", csrfToken, {
      httpOnly: false,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      domain: domainValue,
      maxAge: REFRESH_COOKIE_MAX_AGE,
    });
  }

  /**
   * Helper to clear auth and CSRF cookies across both host-only and configured domain scopes.
   */
  public static clearAuthCookies(req: Request, res: Response) {
    const isLocalhost = req.hostname === "localhost" || req.hostname === "127.0.0.1";
    const clearOptions = {
      path: "/",
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax" as const,
    };
    const cookieNames = ["access_token", "refresh_token", "csrf_token"];

    for (const name of cookieNames) {
      res.clearCookie(name, clearOptions);
      if (!isLocalhost && config.COOKIE_DOMAIN) {
        res.clearCookie(name, {
          ...clearOptions,
          domain: config.COOKIE_DOMAIN,
        });
      }
    }
  }

  /**
   * POST /auth/register
   */
  static async register(req: Request, res: Response, next: NextFunction) {
    try {
      const { companyName, fullName, email, phone, password } = req.body;
      const result = await AuthService.register({
        companyName,
        fullName,
        email,
        phone,
        password,
      });

      res.status(201).json({
        message: "Organization registered successfully. Please sign in.",
        user: result.user,
        organization: result.organization,
      });
    } catch (error: any) {
      res.status(400).json({ error: { message: error.message, status: 400 } });
    }
  }

  /**
   * POST /auth/login
   */
  static async login(req: Request, res: Response, next: NextFunction) {
    try {
      const { email, password } = req.body;
      const user = await AuthService.login(email, password);

      // Backend role-based origin gate
      const origin = req.headers.origin;
      if (origin) {
        const isFromAdminApp =
          origin.includes("localhost:8081") ||
          origin.includes("localhost:8002") ||
          origin.includes("admin.") ||
          origin.includes("portal.");

        if (user.isSuperAdmin && !isFromAdminApp) {
          res.status(403).json({
            error: {
              message:
                "Super-admins are not allowed to log in via the customer application.",
              status: 403,
            },
          });
          return;
        }

        if (!user.isSuperAdmin && isFromAdminApp) {
          res.status(403).json({
            error: {
              message:
                "Only platform administrators are allowed to log in here.",
              status: 403,
            },
          });
          return;
        }
      }

      // Block non-superadmins during system maintenance mode
      if (!user.isSuperAdmin) {
        const isMaint = await SuperService.isMaintenanceModeActive();
        if (isMaint) {
          res.status(503).json({
            error: {
              message: "Collabix platform is currently undergoing scheduled maintenance. Customer access is temporarily suspended.",
              code: "MAINTENANCE_MODE",
              status: 503,
            },
          });
          return;
        }
      }

      // Generate Refresh Token
      const rawRefreshToken = crypto.randomBytes(40).toString("hex");
      const rfHash = hashToken(rawRefreshToken);
      const rfExpires = getRefreshTokenExpiresAt();

      // Save refresh token in DB
      await db.query(
        "INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3);",
        [user.id, rfHash, rfExpires],
      );

      // Set cookies
      AuthController.setAuthCookies(req, res, user.id, rawRefreshToken);

      res.json({
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          roleId: user.roleId,
          roleName: user.roleName,
          roleRank: user.roleRank,
          canCreateTasks: user.canCreateTasks,
          isSuperAdmin: user.isSuperAdmin,
          organizationId: user.organizationId,
          organization: user.organization,
        },
        permissions: user.permissions,
      });
    } catch (error: any) {
      res.status(400).json({ error: { message: error.message, status: 400 } });
    }
  }

  /**
   * POST /auth/refresh
   */
  static async refresh(req: Request, res: Response, next: NextFunction) {
    try {
      const refreshToken = req.cookies?.refresh_token;
      if (!refreshToken) {
        res.status(401).json({
          error: { message: "Refresh token is missing.", status: 401 },
        });
        return;
      }

      const { user, newRawRefreshToken } =
        await AuthService.refreshSession(refreshToken);

      // Set new rotated cookies (keep existing CSRF token to prevent concurrent tab/request 403s)
      AuthController.setAuthCookies(req, res, user.id, newRawRefreshToken, {
        rotateCsrf: false,
      });

      res.json({
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          roleId: user.roleId,
          roleName: user.roleName,
          roleRank: user.roleRank,
          isSuperAdmin: user.isSuperAdmin,
          organizationId: user.organizationId,
          organization: user.organization,
        },
        permissions: user.permissions,
      });
    } catch (error: any) {
      res.status(401).json({ error: { message: error.message, status: 401 } });
    }
  }

  /**
   * POST /auth/setup-password
   */
  static async setupPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const { token, password } = req.body;
      const user = await AuthService.setupPassword(token, password);

      // Generate Refresh Token
      const rawRefreshToken = crypto.randomBytes(40).toString("hex");
      const rfHash = hashToken(rawRefreshToken);
      const rfExpires = getRefreshTokenExpiresAt();

      // Save refresh token in DB
      await db.query(
        "INSERT INTO refresh_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, $3);",
        [user.id, rfHash, rfExpires],
      );

      // Set cookies
      AuthController.setAuthCookies(req, res, user.id, rawRefreshToken);

      res.json({
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          roleId: user.roleId,
          roleName: user.roleName,
          roleRank: user.roleRank,
          isSuperAdmin: user.isSuperAdmin,
          organizationId: user.organizationId,
          organization: user.organization,
        },
        permissions: user.permissions,
      });
    } catch (error: any) {
      res.status(400).json({ error: { message: error.message, status: 400 } });
    }
  }

  /**
   * POST /auth/logout
   */
  static async logout(req: Request, res: Response, next: NextFunction) {
    try {
      const refreshToken = req.cookies?.refresh_token;
      if (refreshToken) {
        await AuthService.revokeRefreshToken(refreshToken);
      }

      // Clear all authentication and CSRF cookies across both host-only and domain scopes
      AuthController.clearAuthCookies(req, res);

      res.json({ message: "Successfully logged out." });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /auth/verify-invite
   */
  static async verifyInvite(req: Request, res: Response, next: NextFunction) {
    try {
      const token = req.query.token as string;
      const inviteData = await AuthService.verifyInviteToken(token);
      res.json(inviteData);
    } catch (error: any) {
      res.status(400).json({ error: { message: error.message, status: 400 } });
    }
  }

  /**
   * GET /auth/me
   */
  static async me(req: Request, res: Response, next: NextFunction) {
    try {
      const userSession = req.user;
      if (!userSession) {
        res
          .status(401)
          .json({ error: { message: "Unauthorized.", status: 401 } });
        return;
      }

      // Fetch complete user profile data
      const { rows } = await db.query(
        `SELECT u.id, u.name, u.email, u.avatar_color AS "avatarColor", u.initials, u.role_id AS "roleId", u.status, u.is_super_admin AS "isSuperAdmin", u.organization_id AS "organizationId", u.department_id AS "departmentId", u.manager_id AS "managerId", u.can_create_tasks AS "canCreateTasks",
                u.github_username AS "githubUsername",
                r.name AS "roleName", r.rank AS "roleRank",
                d.name AS "departmentName",
                o.name AS "orgName", o.logo_url AS "orgLogoUrl", COALESCE(o.plan, 'Pro') AS "orgPlan", o.subscription_status AS "subscriptionStatus", o.trial_ends_at AS "trialEndsAt", o.is_approved AS "orgIsApproved", o.timezone AS "orgTimezone", o.created_at AS "orgCreatedAt"
         FROM users u
         JOIN roles r ON u.role_id = r.id
         LEFT JOIN departments d ON u.department_id = d.id
         LEFT JOIN organizations o ON u.organization_id = o.id
         WHERE u.id = $1;`,
        [userSession.id],
      );
      const user = rows[0];

      if (!user) {
        res
          .status(404)
          .json({ error: { message: "User not found.", status: 404 } });
        return;
      }

      const mappedUser = {
        id: user.id,
        name: user.name,
        email: user.email,
        avatarColor: user.avatarColor,
        initials: user.initials,
        roleId: user.roleId,
        roleName: user.roleName,
        roleRank: user.roleRank,
        canCreateTasks: !!user.canCreateTasks,
        departmentId: user.departmentId,
        departmentName: user.departmentName,
        managerId: user.managerId || null,
        status: user.status,
        isSuperAdmin: user.isSuperAdmin,
        githubUsername: user.githubUsername || null,
        organizationId: user.organizationId,
        organization: user.organizationId
          ? {
              id: user.organizationId,
              name: user.orgName,
              logoUrl: user.orgLogoUrl || null,
              plan: user.orgPlan || "Pro",
              timezone: user.orgTimezone,
              subscriptionStatus: user.subscriptionStatus,
              trialEndsAt: user.trialEndsAt,
              isApproved: user.orgIsApproved,
              createdAt: user.orgCreatedAt,
            }
          : null,
      };

      res.json({
        user: mappedUser,
        permissions: userSession.permissions,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * PATCH /api/users/profile
   */
  static async updateProfile(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res
          .status(401)
          .json({ error: { message: "Unauthorized.", status: 401 } });
        return;
      }
      const { name, email } = req.body;
      const initials = name
        .split(" ")
        .map((n: string) => n[0])
        .join("")
        .toUpperCase()
        .slice(0, 2);

      // Changing the sign-in email requires the current password, otherwise a
      // hijacked session could redirect password resets and take over the account.
      const normalizedEmail = String(email).toLowerCase().trim();
      const { rows: selfRows } = await db.query(
        "SELECT email, password_hash FROM users WHERE id = $1;",
        [req.user.id],
      );
      const self = selfRows[0];
      if (self && normalizedEmail !== String(self.email || "").toLowerCase().trim()) {
        const currentPassword = req.body?.currentPassword;
        const ok =
          typeof currentPassword === "string" &&
          !!self.password_hash &&
          (await comparePassword(currentPassword, self.password_hash));
        if (!ok) {
          res.status(403).json({
            error: { message: "Enter your current password to change your email.", status: 403 },
          });
          return;
        }
      }

      // Check if email is already taken by another user
      const { rows: existing } = await db.query(
        "SELECT id FROM users WHERE email = $1 AND id != $2;",
        [email.toLowerCase().trim(), req.user.id],
      );
      if (existing.length > 0) {
        res.status(400).json({
          error: {
            message: "Email is already in use by another user.",
            status: 400,
          },
        });
        return;
      }

      await db.query(
        "UPDATE users SET name = $1, email = $2, initials = $3, updated_at = NOW() WHERE id = $4;",
        [name, email.toLowerCase().trim(), initials, req.user.id],
      );

      res.json({ message: "Profile updated successfully." });
    } catch (error: any) {
      res.status(400).json({ error: { message: error.message, status: 400 } });
    }
  }

  /**
   * POST /api/users/change-password
   */
  static async changePassword(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.user) {
        res
          .status(401)
          .json({ error: { message: "Unauthorized.", status: 401 } });
        return;
      }
      const { currentPassword, newPassword } = req.body;
      const { rows } = await db.query(
        "SELECT password_hash FROM users WHERE id = $1;",
        [req.user.id],
      );
      const user = rows[0];
      if (!user || !user.password_hash) {
        res.status(400).json({
          error: {
            message: "User account not configured correctly.",
            status: 400,
          },
        });
        return;
      }

      const isValid = await comparePassword(
        currentPassword,
        user.password_hash,
      );
      if (!isValid) {
        res.status(400).json({
          error: { message: "Incorrect current password.", status: 400 },
        });
        return;
      }

      const newHash = await hashPassword(newPassword);
      await db.query(
        "UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2;",
        [newHash, req.user.id],
      );

      // Sign out every other session: a stolen session must not survive a password change.
      const currentRefresh = req.cookies?.refresh_token;
      await db.query(
        `UPDATE refresh_tokens SET revoked_at = NOW()
         WHERE user_id = $1 AND revoked_at IS NULL AND token_hash <> $2;`,
        [req.user.id, currentRefresh ? hashToken(currentRefresh) : ""],
      );

      res.json({ message: "Password updated successfully." });
    } catch (error: any) {
      res.status(400).json({ error: { message: error.message, status: 400 } });
    }
  }

  /**
   * PATCH /api/organization
   */
  static async updateOrganization(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      if (!req.user || !req.user.organization_id) {
        res.status(400).json({
          error: {
            message: "User is not associated with an organization.",
            status: 400,
          },
        });
        return;
      }
      // Verify admin permission
      const hasAdminManage =
        req.user.permissions.includes("*") ||
        req.user.permissions.includes("admin:manage");
      if (!hasAdminManage) {
        res.status(403).json({
          error: {
            message: "Forbidden: Admin access required.",
            status: 403,
          },
        });
        return;
      }

      const { name, timezone, logoUrl } = req.body;

      if (name && name.trim()) {
        // Check if organization name is already taken
        const { rows: existing } = await db.query(
          "SELECT id FROM organizations WHERE LOWER(name) = LOWER($1) AND id != $2;",
          [name.trim(), req.user.organization_id],
        );
        if (existing.length > 0) {
          res.status(400).json({
            error: {
              message:
                "An organization with this company name is already registered.",
              status: 400,
            },
          });
          return;
        }
      }

      const updates: string[] = ["updated_at = NOW()"];
      const params: any[] = [];

      if (name !== undefined) {
        params.push(name.trim());
        updates.push(`name = $${params.length}`);
      }

      if (timezone !== undefined) {
        params.push(timezone);
        updates.push(`timezone = $${params.length}`);
      }

      if (logoUrl !== undefined) {
        params.push(logoUrl);
        updates.push(`logo_url = $${params.length}`);
      }

      params.push(req.user.organization_id);
      const queryStr = `UPDATE organizations SET ${updates.join(", ")} WHERE id = $${params.length} RETURNING *;`;

      await db.query(queryStr, params);

      res.json({ message: "Organization updated successfully." });
    } catch (error: any) {
      res.status(400).json({ error: { message: error.message, status: 400 } });
    }
  }

  static async forgotPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const { email } = req.body;
      if (!email) {
        res
          .status(400)
          .json({ error: { message: "Email is required.", status: 400 } });
        return;
      }
      await AuthService.requestPasswordReset(email);
      res.json({
        message:
          "If the email is registered, a password reset link has been sent.",
      });
    } catch (error: any) {
      res.status(400).json({ error: { message: error.message, status: 400 } });
    }
  }

  static async verifyResetToken(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { email, token } = req.query;
      if (!email || !token) {
        res.status(400).json({
          error: { message: "Email and token are required.", status: 400 },
        });
        return;
      }
      const isValid = await AuthService.verifyResetToken(
        String(email),
        String(token),
      );
      if (!isValid) {
        res.status(400).json({
          error: {
            message: "Invalid or expired password reset link.",
            status: 400,
          },
        });
        return;
      }
      res.json({ valid: true });
    } catch (error: any) {
      res.status(400).json({ error: { message: error.message, status: 400 } });
    }
  }

  static async resetPassword(req: Request, res: Response, next: NextFunction) {
    try {
      const { email, token, password } = req.body;
      if (!email || !token || !password) {
        res.status(400).json({
          error: {
            message: "Email, token, and password are required.",
            status: 400,
          },
        });
        return;
      }
      await AuthService.resetPassword(email, token, password);
      res.json({ message: "Password updated successfully." });
    } catch (error: any) {
      res.status(400).json({ error: { message: error.message, status: 400 } });
    }
  }

  /**
   * POST /auth/subscription
   */
  static async updateSubscription(req: Request, res: Response, next: NextFunction) {
    try {
      const user = (req as any).user;
      if (!user || !user.organization_id) {
        res.status(400).json({ error: { message: "Organization ID is missing.", status: 400 } });
        return;
      }

      // Strict Admin permission check: Only Admins can manage billing / upgrade plan
      const isAdmin =
        user.is_super_admin ||
        user.role_name === "Admin" ||
        user.role_rank === 1 ||
        (user.permissions && user.permissions.includes("admin:manage"));

      // const isAdmin = true;

      if (!isAdmin) {
        res.status(403).json({
          error: {
            message: "Only organization Admins are authorized to manage billing and upgrade subscription plans.",
            status: 403,
          },
        });
        return;
      }
       console.log("req.body", req.body)
      const { planId, billingCycle } = req.body;
      const result = await AuthService.updateSubscription({
        userId: user.id,
        organizationId: user.organization_id,
        planId,
        billingCycle,
      });

      res.json(result);
    } catch (error: any) {
      res.status(400).json({ error: { message: error.message, status: 400 } });
    }
  }

  /**
   * POST /auth/subscription/verify
   */
  static async verifySubscriptionPayment(
    req: Request,
    res: Response,
    next: NextFunction
  ) {
    try {
      const user = (req as any).user;

      if (!user || !user.organization_id) {
        res.status(400).json({
          error: {
            message: "Organization ID is missing.",
            status: 400,
          },
        });
        return;
      }

      const {
        razorpayPaymentId,
        razorpaySubscriptionId,
        razorpaySignature,
      } = req.body;

      if (
        !razorpayPaymentId ||
        !razorpaySubscriptionId ||
        !razorpaySignature
      ) {
        res.status(400).json({
          error: {
            message: "Payment verification details are required.",
            status: 400,
          },
        });
        return;
      }

      const result =
        await AuthService.verifySubscriptionPayment({
          organizationId: user.organization_id,
          razorpayPaymentId,
          razorpaySubscriptionId,
          razorpaySignature,
        });

      res.json(result);
    } catch (error: any) {
      res.status(400).json({
        error: {
          message: error.message,
          status: 400,
        }, 
      });
    }
  }

  /**
   * POST /auth/subscription/webhook
   */
  static async razorpayWebhook(
    req: Request,
    res: Response,
    next: NextFunction
  ) {
    try {
      const signature = req.headers["x-razorpay-signature"];

      if (typeof signature !== "string") {
        res.status(400).json({
          error: {
            message: "Missing Razorpay webhook signature.",
            status: 400,
          },
        });
        return;
      }

      if (!Buffer.isBuffer(req.body)) {
        res.status(400).json({
          error: {
            message: "Webhook body must be raw.",
            status: 400,
          },
        });
        return;
      }

      const isValid = await RazorpayService.verifyRazorpayWebhookSignature(
        req.body,
        signature,
      );

      if (!isValid) {
        res.status(400).json({
          error: {
            message: "Invalid Razorpay webhook signature.",
            status: 400,
          },
        });
        return;
      }
      const eventId = req.headers["x-razorpay-event-id"];

      if (typeof eventId !== "string" || !eventId.trim()) {
        return res.status(400).json({
          error: { message: "Missing Razorpay event ID." },
        });
      }
      const payload = JSON.parse(req.body.toString("utf8"));

      console.log("Razorpay webhook:", payload.event);

      await AuthService.handleRazorpayWebhook(payload, eventId);

      res.status(200).json({
        success: true,
      });
    } catch (error) {
      if (error instanceof SyntaxError) {
        return res.status(400).json({
          success: false,
          message: "Invalid webhook JSON payload.",
        });
      }

      console.error("Razorpay webhook processing failed:", error);

      return res.status(500).json({
        success: false,
        message: "Failed to process Razorpay webhook.",
      });
    }
  }

  /**
   * POST /auth/subscription/create-order
   */
  static async createSubscriptionOrder(
    req: Request,
    res: Response,
    next: NextFunction
  ) {
    return AuthController.updateSubscription(req, res, next);
  }

  /**
   * POST /auth/subscription/cancel
   */
  static async cancelSubscription(
    req: Request,
    res: Response,
    next: NextFunction
  ) {
    try {
      const user = (req as any).user;

      if (!user || !user.organization_id) {
        res.status(400).json({
          error: {
            message: "Organization ID is missing.",
            status: 400,
          },
        });
        return;
      }

      const isAdmin =
        user.isSuperAdmin ||
        user.is_super_admin ||
        user.role_name === "Admin" ||
        user.role_rank === 1 ||
        (user.permissions &&
          user.permissions.includes("admin:manage"));

      if (!isAdmin) {
        res.status(403).json({
          error: {
            message:
              "Only organization Admins are authorized to cancel subscriptions.",
            status: 403,
          },
        });
        return;
      }

      const result =
        await AuthService.cancelSubscription({
          organizationId: user.organization_id,
        });

      res.json(result);
    } catch (error: any) {
      res.status(400).json({
        error: {
          message: error.message,
          status: 400,
        },
      });
    }
  }

  /**
   * GET /auth/subscription
   */
  static async getOrganizationSubscription(
    req: Request,
    res: Response,
    next: NextFunction
  ) {
    try {
      const user = (req as any).user;

      if (!user?.organization_id) {
        res.status(401).json({
          error: {
            message: "Unauthorized.",
            status: 401,
          },
        });
        return;
      }

      const subscription = await AuthService.getOrganizationSubscription({
        organizationId: user.organization_id,
      });

      res.json({ subscription });
    } catch (error) {
      next(error);
    }
  }

  /**
   * GET /auth/subscription
   */
  static async getSubscription(req: Request, res: Response, next: NextFunction) {
    try {
      const user = (req as any).user;
      if (!user || !user.organization_id) {
        res.status(200).json({ subscription: { subscription: null } });
        return;
      }

      const { rows } = await db.query(
        `SELECT id, name, COALESCE(plan, 'Pro') AS plan, subscription_status, trial_ends_at, created_at
         FROM organizations WHERE id = $1;`,
        [user.organization_id],
      );

      const org = rows[0];
      if (!org) {
        res.status(200).json({ subscription: { subscription: null } });
        return;
      }

      const planName = org.plan || "Pro";
      const status = org.subscription_status || "active";

      const subscriptionObj = {
        id: org.id,
        planName,
        billingCycle: "monthly",
        status: status,
        currentPeriodStart: org.created_at || new Date().toISOString(),
        currentPeriodEnd: org.trial_ends_at || null,
        startedAt: org.created_at || new Date().toISOString(),
        cancelledAt: null,
        cancelAtPeriodEnd: false,
      };

      res.status(200).json({
        subscription: {
          subscription: subscriptionObj,
        },
      });
    } catch (error: any) {
      res.status(200).json({ subscription: { subscription: null } });
    }
  }
}
