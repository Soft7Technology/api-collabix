import { Request, Response, NextFunction } from "express";
import { DashboardService } from "../../services/dashboardService.js";
import { LeaveService } from "../../services/leaveService.js";
import { MeetingService } from "../../services/meetingService.js";
import { SprintService } from "../../services/sprintService.js";
import { MemberService } from "../../services/memberService.js";
import { emailService } from "../../services/emailService.js";
import { sendLeaveNotificationToManager } from "../../utils/mailer.js";

export class DashboardController {
  static async getSprints(req: Request, res: Response, next: NextFunction) {
    try {
      const { projectId } = req.query;
      const userCtx = req.user
        ? {
            id: req.user.id,
            roleName: req.user.role_name || "Teammates",
            roleRank: req.user.role_rank || 4,
            departmentId: req.user.department_id || null,
            organizationId: req.user.organization_id || null,
            isSuperAdmin: req.user.is_super_admin || false,
          }
        : undefined;
      const sprints = await DashboardService.getSprints(
        projectId as string,
        req.user?.organization_id || null,
        userCtx,
      );
      res.json(sprints);
    } catch (error) {
      next(error);
    }
  }

  static async getMeetings(req: Request, res: Response, next: NextFunction) {
    try {
      const userCtx = req.user
        ? {
            id: req.user.id,
            roleName: req.user.role_name || "Teammates",
            roleRank: req.user.role_rank || 4,
            departmentId: req.user.department_id || null,
            organizationId: req.user.organization_id || null,
            isSuperAdmin: req.user.is_super_admin || false,
          }
        : undefined;
      const meetings = await DashboardService.getMeetings(
        req.user?.organization_id || null,
        userCtx,
      );
      res.json(meetings);
    } catch (error) {
      next(error);
    }
  }

  static async getLeaves(req: Request, res: Response, next: NextFunction) {
    try {
      const { memberId } = req.query;
      const userCtx = req.user
        ? {
            id: req.user.id,
            roleName: req.user.role_name || "Teammates",
            roleRank: req.user.role_rank || 4,
            departmentId: req.user.department_id || null,
            organizationId: req.user.organization_id || null,
            isSuperAdmin: req.user.is_super_admin || false,
          }
        : undefined;
      const leaves = await DashboardService.getLeaves(
        memberId as string,
        req.user?.organization_id || null,
        userCtx,
      );
      res.json(leaves);
    } catch (error) {
      next(error);
    }
  }

  static async getMeetingById(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const userCtx = req.user
        ? {
            id: req.user.id,
            roleName: req.user.role_name || "Teammates",
            roleRank: req.user.role_rank || 4,
            departmentId: req.user.department_id || null,
            organizationId: req.user.organization_id || null,
            isSuperAdmin: req.user.is_super_admin || false,
          }
        : undefined;
      const meeting = await DashboardService.getMeetingById(
        id,
        req.user?.organization_id || null,
        userCtx,
      );
      if (!meeting) {
        res
          .status(404)
          .json({ error: { message: "Meeting not found", status: 404 } });
        return;
      }
      res.json(meeting);
    } catch (error) {
      next(error);
    }
  }

  static async getActivity(req: Request, res: Response, next: NextFunction) {
    try {
      const userCtx = req.user
        ? {
            id: req.user.id,
            roleName: req.user.role_name || "Teammates",
            roleRank: req.user.role_rank || 4,
            departmentId: req.user.department_id || null,
            organizationId: req.user.organization_id || null,
            isSuperAdmin: req.user.is_super_admin || false,
          }
        : null;
      const activity = await DashboardService.getActivityItems(
        req.user?.organization_id || null,
        userCtx,
        {
          startDate: req.query.startDate as string | undefined,
          endDate: req.query.endDate as string | undefined,
        },
      );
      res.json(activity);
    } catch (error) {
      next(error);
    }
  }

 static async createLeave(req: Request, res: Response, next: NextFunction) {
    try {
      const userCtx = req.user;
      const leaveData = req.body;

      // Enforce teammate (rank 4) can only create leave for themselves
      if (
        userCtx &&
        userCtx.role_rank === 4 &&
        leaveData.memberId !== userCtx.id
      ) {
        res.status(403).json({
          error: {
            message: "Teammates can only apply for their own leaves",
            status: 403,
          },
        });
        return;
      }

      const leave = await LeaveService.create(
        leaveData,
        req.user?.organization_id || null,
      );
      if (leave && req.user?.organization_id) {
        const recipients = await LeaveService.getLeaveRequestRecipients(
          leave.memberId,
          req.user.organization_id,
        );

        const emailResults = await Promise.allSettled(
          recipients.map((recipient) =>
            emailService.sendLeaveRequestEmail(
              recipient.email,
              recipient.employee_name,
              leave.type,
              leave.startDate,
              leave.endDate,
            ),
          ),
        );

        emailResults.forEach((result, index) => {
          if (result.status === "rejected") {
            console.error(
              `Failed to notify ${recipients[index].email}:`,
              result.reason,
            );
          }
        });
      }
      if (req.user && leave) {
        await DashboardService.logActivity(
          req.user.id,
          "applied for leave",
          `${leave.type} leave`,
        );
      }

      if (leave) {
        const applicant =
          (await MemberService.getById(
            leave.memberId,
            req.user?.organization_id || null,
            userCtx
              ? {
                  id: userCtx.id,
                  roleName: userCtx.role_name || "Teammates",
                  roleRank: userCtx.role_rank || 4,
                  departmentId: userCtx.department_id || null,
                  organizationId: userCtx.organization_id || null,
                  isSuperAdmin: userCtx.is_super_admin || false,
                }
              : undefined,
          )) || req.user;

        sendLeaveNotificationToManager({
          applicantName: applicant?.name || "Workspace Member",
          applicantEmail: applicant?.email || "",
          leaveType: leave.type,
          startDate: leave.startDate,
          endDate: leave.endDate,
          reason: leave.reason || leaveData.reason,
          attachmentUrl: leave.attachmentUrl || leaveData.attachmentUrl,
          attachmentName: leave.attachmentName || leaveData.attachmentName,
        }).catch((err) => {
          console.error("Failed to send leave notification email to manager:", err);
        });
      }

      res.status(201).json(leave);
    } catch (error) {
      next(error);
    }
  }

  static async deleteLeave(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const userCtx = req.user;

      const existingLeave = await LeaveService.getById(
        id,
        req.user?.organization_id || null,
      );
      if (!existingLeave) {
        res
          .status(404)
          .json({ error: { message: "Leave not found", status: 404 } });
        return;
      }

      // Enforce teammate (rank 4) can only delete their own leave
      if (
        userCtx &&
        userCtx.role_rank === 4 &&
        existingLeave.memberId !== userCtx.id
      ) {
        res.status(403).json({
          error: {
            message: "Teammates can only cancel their own leaves",
            status: 403,
          },
        });
        return;
      }

      await LeaveService.delete(id, req.user?.organization_id || null);
      if (req.user && existingLeave) {
        await DashboardService.logActivity(
          req.user.id,
          "cancelled leave",
          `${existingLeave.type} leave`,
        );
      }
      res.json(existingLeave);
    } catch (error) {
      next(error);
    }
  }

  static async createMeeting(req: Request, res: Response, next: NextFunction) {
    try {
      const meeting = await MeetingService.create(
        req.body,
        req.user?.organization_id || null,
      );
      if (req.user && meeting) {
        await DashboardService.logActivity(
          req.user.id,
          "scheduled meeting",
          meeting.title,
        );
      }
      res.status(201).json(meeting);
    } catch (error) {
      next(error);
    }
  }

  static async updateMeeting(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const meeting = await MeetingService.update(
        id,
        req.body,
        req.user?.organization_id || null,
      );
      if (!meeting) {
        res
          .status(404)
          .json({ error: { message: "Meeting not found", status: 404 } });
        return;
      }
      if (req.user && meeting) {
        await DashboardService.logActivity(
          req.user.id,
          "updated meeting",
          meeting.title,
        );
      }
      res.json(meeting);
    } catch (error) {
      next(error);
    }
  }

  static async deleteMeeting(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const meeting = await MeetingService.delete(
        id,
        req.user?.organization_id || null,
      );
      if (!meeting) {
        res
          .status(404)
          .json({ error: { message: "Meeting not found", status: 404 } });
        return;
      }
      if (req.user && meeting) {
        await DashboardService.logActivity(
          req.user.id,
          "cancelled meeting",
          meeting.title,
        );
      }
      res.json(meeting);
    } catch (error) {
      next(error);
    }
  }

  static async createSprint(req: Request, res: Response, next: NextFunction) {
    try {
      const sprint = await SprintService.create(
        req.body,
        req.user?.organization_id || null,
      );
      if (req.user && sprint) {
        await DashboardService.logActivity(
          req.user.id,
          "created sprint",
          sprint.name,
          sprint.projectId,
        );
      }
      res.status(201).json(sprint);
    } catch (error) {
      next(error);
    }
  }

  static async updateSprint(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const sprint = await SprintService.update(
        id,
        req.body,
        req.user?.organization_id || null,
      );
      if (!sprint) {
        res
          .status(404)
          .json({ error: { message: "Sprint not found", status: 404 } });
        return;
      }
      if (req.user && sprint) {
        await DashboardService.logActivity(
          req.user.id,
          "updated sprint",
          sprint.name,
          sprint.projectId,
        );
      }
      res.json(sprint);
    } catch (error) {
      next(error);
    }
  }

  static async deleteSprint(req: Request, res: Response, next: NextFunction) {
    try {
      const { id } = req.params;
      const sprint = await SprintService.delete(
        id,
        req.user?.organization_id || null,
      );
      if (!sprint) {
        res
          .status(404)
          .json({ error: { message: "Sprint not found", status: 404 } });
        return;
      }
      if (req.user && sprint) {
        await DashboardService.logActivity(
          req.user.id,
          "deleted sprint",
          sprint.name,
          sprint.projectId,
        );
      }
      res.json(sprint);
    } catch (error) {
      next(error);
    }
  }

  static async updateLeaveStatus(
    req: Request,
    res: Response,
    next: NextFunction,
  ) {
    try {
      const { id } = req.params;
      const { rejectionReason } = req.body;
      const rawStatus =
        typeof req.body.status === "string"
          ? req.body.status.trim().toUpperCase()
          : "";
      const status: "APPROVED" | "REJECTED" | null =
        rawStatus === "ACCEPT"
          ? "APPROVED"
          : rawStatus === "REJECT"
            ? "REJECTED"
            : rawStatus === "APPROVED"
              ? "APPROVED"
              : rawStatus === "REJECTED"
                ? "REJECTED"
                : null;
      const userCtx = req.user;

      if (
        !userCtx ||
        userCtx.is_super_admin ||
        !["Admin", "Manager"].includes(userCtx.role_name || "")
      ) {
        res.status(403).json({
          error: {
            message:
              "Only organization Admins and assigned Managers can review leave requests.",
            status: 403,
          },
        });
        return;
      }

      const organizationId = userCtx.organization_id;

      if (!organizationId) {
        res.status(403).json({
          error: { message: "Organization access is required.", status: 403 },
        });
        return;
      }

      if (status === null) {
        res.status(400).json({
          error: {
            message: "Status must be APPROVED or REJECTED.",
            status: 400,
          },
        });
        return;
      }

      const existingLeave = await LeaveService.getById(
        id,
        organizationId,
        false,
      );

      if (!existingLeave) {
        res.status(404).json({
          error: { message: "Leave request not found.", status: 404 },
        });
        return;
      }
     const roleName = userCtx.role_name ?? "";
      const canReview = await LeaveService.canReview(
        id,
        organizationId,
        userCtx.id,
        roleName,
      );

      if (!canReview) {
        res.status(403).json({
          error: {
            message: "You are not authorized to review this employee's leave.",
            status: 403,
          },
        });
        return;
      }

      const updated = await LeaveService.updateStatus(
        id,
        status,
        organizationId,
        userCtx.id,
        rejectionReason,
      );

      if (!updated) {
        res.status(409).json({
          error: {
            message: "This leave request has already been reviewed or changed.",
            status: 409,
          },
        });
        return;
      }

      const member = await MemberService.getById(
        updated.memberId,
        organizationId,
        {
          id: userCtx.id,
          roleName,
          roleRank: userCtx.role_rank ?? 4,
          departmentId: userCtx.department_id || null,
          organizationId,
          isSuperAdmin: false,
        },
      );

      if (member?.email) {
        emailService
          .sendLeaveStatusEmail(
            member.email,
            updated.type,
            updated.startDate,
            updated.endDate,
            status,
          )
          .catch((err) => {
            console.error("Failed to send leave status email:", err);
          });
      }

      await DashboardService.logActivity(
        userCtx.id,
        `${status.toLowerCase()} leave request`,
        `for ${member?.name || "Member"}`,
      );

      res.json(updated);
    } catch (error) {
      next(error);
    }
  }
}
