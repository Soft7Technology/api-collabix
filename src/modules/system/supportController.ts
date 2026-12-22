import { Request, Response, NextFunction } from "express";
import { SuperService } from "../../services/superService.js";
import { query, queryOne } from "../../db/index.js";
import { isOrgAdmin, ticketScopeSql, type PolicyViewer } from "../../utils/accessPolicy.js";

/**
 * Tenant-facing support tickets.
 *
 * Access rules (enforced in SQL through ticketScopeSql, never only in the UI):
 * - Organization admins see every ticket of their organization.
 * - Managers see their own tickets and those opened by their reporting chain.
 * - Everyone else sees only the tickets they opened.
 * A ticket outside the caller's scope is reported as 404 so ticket IDs cannot be probed.
 */
function viewerFrom(req: Request): PolicyViewer | null {
  if (!req.user) return null;
  return {
    id: req.user.id,
    organization_id: req.user.organization_id,
    role_rank: req.user.role_rank,
    role_name: req.user.role_name,
    is_super_admin: req.user.is_super_admin,
    permissions: req.user.permissions,
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Loads a ticket only if the viewer may access it; returns null otherwise. */
async function findAccessibleTicket(viewer: PolicyViewer, ticketId: string) {
  if (!UUID_RE.test(ticketId)) return null;
  const params: unknown[] = [ticketId];
  const scope = ticketScopeSql(viewer, params, "t");
  return queryOne<any>(
    `SELECT t.id, t.organization_id, t.user_id, t.escalated_to_super
     FROM support_tickets t
     WHERE t.id = $1 AND ${scope};`,
    params,
  );
}

function ticketNotFound(res: Response) {
  return res.status(404).json({ error: { message: "Support ticket not found", status: 404 } });
}

export class SupportController {
  /**
   * Lists the support tickets the authenticated user is allowed to see.
   */
  static async getTenantTickets(req: Request, res: Response, next: NextFunction) {
    try {
      const viewer = viewerFrom(req);
      if (!viewer?.organization_id) {
        return res.status(400).json({ error: { message: "User organization not found", status: 400 } });
      }

      const params: unknown[] = [];
      const scope = ticketScopeSql(viewer, params, "t");
      const rows = await query(
        `SELECT t.id, t.ticket_number AS "ticketNumber", t.title, t.description,
                t.status, t.priority, t.opened_at AS "openedAt",
                t.escalated_to_super AS "escalatedToSuper",
                t.user_id AS "userId", owner.name AS "openedByName",
                COALESCE(o.name, 'Workspace') AS "orgName",
                o.id AS "organizationId"
         FROM support_tickets t
         LEFT JOIN organizations o ON t.organization_id = o.id
         LEFT JOIN users owner ON owner.id = t.user_id
         WHERE ${scope}
         ORDER BY t.opened_at DESC;`,
        params,
      );

      res.json(rows);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Creates a new support ticket owned by the authenticated user.
   */
  static async createTenantTicket(req: Request, res: Response, next: NextFunction) {
    try {
      const viewer = viewerFrom(req);
      if (!viewer?.organization_id) {
        return res.status(400).json({ error: { message: "User organization not found", status: 400 } });
      }

      const { title, description, priority } = req.body || {};
      if (typeof title !== "string" || !title.trim()) {
        return res.status(400).json({ error: { message: "Ticket subject/title is required", status: 400 } });
      }
      const allowedPriorities = ["low", "medium", "high", "urgent"];
      const safePriority = allowedPriorities.includes(priority) ? priority : "medium";
      const safeDescription = typeof description === "string" ? description.trim() : "";

      const ticket = await SuperService.createSupportTicket({
        title: title.trim(),
        organizationId: viewer.organization_id,
        description: safeDescription,
        priority: safePriority,
        userId: viewer.id,
      });

      // Record the opening message in the conversation thread.
      if (safeDescription) {
        await SuperService.createTicketReply(ticket.id, {
          senderId: viewer.id,
          senderName: req.user?.name || "Client",
          senderRole: req.user?.role_name || "Member",
          message: safeDescription,
        });
      }

      res.status(201).json(ticket);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Retrieves the conversation of a ticket the user may access.
   */
  static async getTenantTicketReplies(req: Request, res: Response, next: NextFunction) {
    try {
      const viewer = viewerFrom(req);
      if (!viewer?.organization_id) return ticketNotFound(res);

      const ticket = await findAccessibleTicket(viewer, req.params.id);
      if (!ticket) return ticketNotFound(res);

      const replies = await SuperService.getTicketReplies(ticket.id);
      res.json(replies);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Adds a reply to a ticket the user may access.
   */
  static async createTenantTicketReply(req: Request, res: Response, next: NextFunction) {
    try {
      const viewer = viewerFrom(req);
      const { message } = req.body || {};

      if (!message || typeof message !== "string" || !message.trim()) {
        return res.status(400).json({ error: { message: "Message content is required", status: 400 } });
      }
      if (!viewer?.organization_id) return ticketNotFound(res);

      const ticket = await findAccessibleTicket(viewer, req.params.id);
      if (!ticket) return ticketNotFound(res);

      const reply = await SuperService.createTicketReply(ticket.id, {
        senderId: viewer.id,
        senderName: req.user?.name || "Client",
        senderRole: req.user?.role_name || "Member",
        message: message.trim(),
      });

      res.status(201).json(reply);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Escalates a ticket to the platform Super Admin. Organization admins only.
   */
  static async escalateTenantTicket(req: Request, res: Response, next: NextFunction) {
    try {
      const viewer = viewerFrom(req);
      if (!viewer?.organization_id) return ticketNotFound(res);

      const ticket = await findAccessibleTicket(viewer, req.params.id);
      if (!ticket) return ticketNotFound(res);

      if (!isOrgAdmin(viewer)) {
        return res.status(403).json({
          error: { message: "Only workspace admins can escalate tickets to Super Admin", status: 403 },
        });
      }
      if (ticket.escalated_to_super) {
        return res.status(400).json({ error: { message: "Ticket is already escalated to Super Admin", status: 400 } });
      }

      const result = await SuperService.escalateTicket(ticket.id, viewer.id);
      res.json(result);
    } catch (error) {
      next(error);
    }
  }
}
