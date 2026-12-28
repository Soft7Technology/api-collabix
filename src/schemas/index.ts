import { z } from "zod";
import { validateDateRange } from "../utils/dateRange.js";

const dateRangeFields = z.object({
  startDate: z.string().optional(),
  endDate: z.string().optional(),
});

const withDateRangeValidation = (schema: typeof dateRangeFields) => schema.superRefine((range, ctx) => {
  const error = validateDateRange(range);
  if (error) {
    const path = range.startDate && !/^\d{4}-\d{2}-\d{2}$/.test(range.startDate)
      ? "startDate"
      : range.endDate && !/^\d{4}-\d{2}-\d{2}$/.test(range.endDate)
        ? "endDate"
        : "startDate";
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: error, path: [path] });
  }
});

export const taskDateRangeQuerySchema = z.object({
  query: withDateRangeValidation(dateRangeFields.extend({
    projectId: z.string().optional(),
    search: z.string().optional(),
    status: z.string().optional(),
    statusGroup: z.enum(["active", "completed"]).optional(),
    priority: z.string().optional(),
    assigneeId: z.string().optional(),
    dueDate: z.enum(["all", "overdue", "today", "week", "week_sunday"]).optional(),
    sortBy: z.enum(["default", "date_asc", "date_desc", "priority_desc", "priority_asc", "none", "asc", "desc"]).optional(),
  }))
});
export const activityDateRangeQuerySchema = z.object({ query: withDateRangeValidation(dateRangeFields) });
export const teamDateRangeQuerySchema = z.object({
  query: withDateRangeValidation(dateRangeFields.extend({
    departmentId: z.string().optional(),
    projectId: z.string().optional(),
    search: z.string().optional(),
    role: z.string().optional(),
    status: z.enum(["all", "Active", "Busy", "Offline", "On Leave"]).optional(),
    taskAssignment: z.enum(["all", "assigned", "unassigned"]).optional(),
    performance: z.enum(["all", "high", "medium", "low"]).optional(),
  })),
});

const projectStatusEnum = z.enum([
  "active",
  "on_hold",
  "completed",
  "archived",
]);
const taskStatusEnum = z.enum([
  "backlog",
  "todo",
  "in_progress",
  "testing",
  "pending",
  "audited",
  "done",
]);
const priorityEnum = z.enum(["low", "medium", "high", "urgent", "critical"]);

// Project schemas
export const createProjectSchema = z.object({
  body: z.object({
    name: z.string().min(1, "Name is required"),
    description: z.string().default(""),
    status: projectStatusEnum.default("active"),
    dueDate: z.string().min(1, "Due date is required"),
    color: z.string().min(1, "Color is required"),
    memberIds: z.array(z.string()).default([]),
  }),
});

export const updateProjectSchema = z.object({
  params: z.object({
    id: z.string(),
  }),
  body: z.object({
    name: z.string().optional(),
    description: z.string().optional(),
    status: projectStatusEnum.optional(),
    progress: z.number().min(0).max(100).optional(),
    dueDate: z.string().optional(),
    color: z.string().optional(),
    memberIds: z.array(z.string()).optional(),
  }),
});

// Task schemas
export const createTaskSchema = z.object({
  body: z.object({
    title: z.string().min(1, "Title is required"),
    description: z.string().optional(),
    status: taskStatusEnum.default("todo"),
    priority: priorityEnum.default("medium"),
    assigneeId: z.string().min(1, "Assignee ID is required"),
    projectId: z.string().min(1, "Project ID is required"),
    dueDate: z
  .string()
  .min(1, "Due date is required")
  .refine((value) => !Number.isNaN(Date.parse(value)), {
    message: "Invalid due date",
  }),
    startDate: z.string().optional().default(""),
    isStartDateAuto: z.boolean().optional(),
    attachments: z.array(z.any()).optional(),
  }),
});

export const updateTaskSchema = z.object({
  params: z.object({
    id: z.string(),
  }),
  body: z.object({
    title: z.string().optional(),
    description: z.string().optional(),
    status: taskStatusEnum.optional(),
    priority: priorityEnum.optional(),
    assigneeId: z.string().optional(),
    projectId: z.string().optional(),
    dueDate: z.string().optional(),
    startDate: z.string().optional(),
    isStartDateAuto: z.boolean().optional(),
    attachments: z.array(z.any()).optional(),
  }),
});

// Member schemas
export const createMemberSchema = z.object({
  body: z.object({
    name: z.string().min(1, "Name is required"),
    role: z.string().min(1, "Role is required"),
    email: z.string().email("Invalid email address"),
    avatarColor: z.string().min(1, "Avatar color is required"),
    initials: z.string().min(1, "Initials are required"),
  }),
});

export const updateMemberRoleSchema = z.object({
  params: z.object({
    id: z.string(),
  }),
  body: z.object({
    role: z.string().min(1, "Role is required"),
  }),
});

export const inviteMemberSchema = z.object({
  body: z.object({
    name: z.string().min(1, "Name is required"),
    email: z.string().email("Invalid email address"),
    roleId: z.string().uuid(),
    role: z.string().optional(),
    departmentId: z.string().optional().nullable(),
    projectId: z.string().optional().nullable(),
    managerId: z.string().min(1).optional().nullable(),
  }),
});

export const updateMemberManagerSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Member ID is required"),
  }),
  body: z.object({
    managerId: z.string().min(1).nullable(),
  }),
});

export const createSprintSchema = z.object({
  body: z.object({
    projectId: z.string().min(1, "Project ID is required"),
    name: z.string().min(1, "Name is required"),
    startDate: z.string().min(1, "Start date is required"),
    endDate: z.string().min(1, "End date is required"),
  }),
});

export const updateSprintSchema = z.object({
  params: z.object({
    id: z.string(),
  }),
  body: z.object({
    projectId: z.string().optional(),
    name: z.string().optional(),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
  }),
});

export const updateProfileSchema = z.object({
  body: z.object({
    name: z.string().min(1, "Name is required"),
    email: z.string().email("Invalid email address"),
  }),
});

export const changePasswordSchema = z.object({
  body: z
    .object({
      currentPassword: z.string().min(1, "Current password is required"),
      newPassword: z
        .string()
        .min(8, "New password must be at least 8 characters long"),
      confirmNewPassword: z
        .string()
        .min(8, "Confirm password must be at least 8 characters long"),
    })
    .refine((data) => data.newPassword === data.confirmNewPassword, {
      message: "New passwords do not match",
      path: ["confirmNewPassword"],
    }),
});

export const updateOrganizationSchema = z.object({
  body: z.object({
    name: z.string().min(1, "Company name is required"),
    timezone: z.string().min(1, "Timezone is required"),
  }),
});


// SMTP validation schemas

const smtpEncryptionSchema = z.enum([
  "SSL",
  "TLS (Recommended)",
]);

const smtpPortSchema = z
  .number()
  .int("SMTP port must be an integer")
  .min(1, "SMTP port must be at least 1")
  .max(65535, "SMTP port cannot exceed 65535");

const smtpEmailSchema = z.string().email("Invalid email address");

const smtpOptionalEmailSchema = z
  .string()
  .email("Invalid email address")
  .or(z.literal(""))
  .optional();

const smtpSettingsFields = {
  provider: z.string().trim().min(1, "Email provider is required"),
  encryption: smtpEncryptionSchema,
  host: z.string().trim().min(1, "SMTP host is required").max(255),
  port: smtpPortSchema,
  username: z.string().trim(),
  fromName: z.string().trim().min(1, "From Name is required").max(100),
  fromEmail: smtpEmailSchema,
  replyTo: smtpOptionalEmailSchema,
  testRecipient: smtpEmailSchema,
};

export const updateSmtpSchema = z.object({
  body: z
    .object({
      ...smtpSettingsFields,
      password: z.string().max(1024, "Password is too long").optional(),
    })
    .partial()
    .refine(
      (data) => Object.keys(data).length > 0,
      "At least one field must be provided",
    ),
});

export const testSmtpSchema = z.object({
  body: z.object({
    host: smtpSettingsFields.host,
    port: smtpPortSchema,
    encryption: smtpEncryptionSchema,
    username: z.string().trim(),
    password: z.string().max(1024).optional(),
    fromName: smtpSettingsFields.fromName,
    fromEmail: smtpEmailSchema,
    testRecipient: smtpEmailSchema,
  }).refine(
    (data) => Boolean(data.username) === Boolean(data.password),
    {
      message: "Both SMTP username and password must be provided for authentication",
      path: ["password"],
    },
  ),
});



export const updateWhatsAppSchema = z.object({
  body: z
    .object({
      enabled: z.boolean().optional(),
      phoneNumber: z.string().optional(),
      apiKey: z.string().max(1024).optional(),
    })
    .refine(
      (data) => Object.keys(data).length > 0,
      "At least one field must be provided",
    ),
});


// Repository and Git Schemas
export const createRepositorySchema = z.object({
  body: z.object({
    name: z.string().min(1, "Name is required"),
    projectId: z.string().min(1, "Project ID is required"),
    defaultBranch: z.string().optional().default("main"),
    visibility: z.string().optional().default("private"),
    repoUrl: z.string().optional().default(""),
    description: z.string().optional().default(""),
    githubOwner: z.string().optional(),
    githubRepoName: z.string().optional(),
  }),
});

export const recordCommitSchema = z.object({
  body: z.object({
    repoId: z.string().optional(),
    commitHash: z.string().optional(),
    message: z.string().min(1, "Commit message is required"),
    authorName: z.string().optional(),
    branch: z.string().optional().default("main"),
    taskId: z.string().optional(),
  }),
});

export const createPRSchema = z.object({
  params: z.object({
    repoId: z.string(),
  }),
  body: z.object({
    title: z.string().min(1, "PR title is required"),
    sourceBranch: z.string().min(1, "Source branch is required"),
    targetBranch: z.string().min(1, "Target branch is required"),
    taskId: z.string().optional(),
    description: z.string().optional().default(""),
  }),
});

export const createBranchSchema = z.object({
  params: z.object({
    repoId: z.string(),
  }),
  body: z.object({
    name: z.string().min(1, "Branch name is required"),
    targetBranch: z.string().optional(),
  }),
});

// Meeting schemas
export const createMeetingSchema = z.object({
  body: z.object({
    title: z.string().min(1, "Title is required"),
    projectId: z.string().nullable().optional(),
    platform: z.string().optional().default("teams"),
    meetingLink: z.string().optional().default(""),
    meetingCode: z.string().optional().default(""),
    passcode: z.string().optional().default(""),
    hostId: z.string().optional(),
    teamDepartment: z.string().optional().default(""),
    description: z.string().optional().default(""),
    agenda: z.array(z.string()).optional().default([]),
    date: z.string().min(1, "Date is required"),
    startTime: z.string().min(1, "Start time is required"),
    endTime: z.string().min(1, "End time is required"),
    durationMinutes: z.number().optional().default(30),
    timezone: z.string().optional().default("Asia/Kolkata"),
    status: z.enum(["upcoming", "live", "completed", "cancelled"]).optional().default("upcoming"),
    recordingUrl: z.string().optional().default(""),
    notes: z.string().optional().default(""),
    attendees: z.array(z.string()).optional().default([]),
  }),
});

export const updateMeetingSchema = z.object({
  params: z.object({
    id: z.string(),
  }),
  body: z.object({
    title: z.string().optional(),
    projectId: z.string().nullable().optional(),
    platform: z.string().optional(),
    meetingLink: z.string().optional(),
    meetingCode: z.string().optional(),
    passcode: z.string().optional(),
    hostId: z.string().optional(),
    teamDepartment: z.string().optional(),
    description: z.string().optional(),
    agenda: z.array(z.string()).optional(),
    date: z.string().optional(),
    startTime: z.string().optional(),
    endTime: z.string().optional(),
    durationMinutes: z.number().optional(),
    timezone: z.string().optional(),
    status: z.enum(["upcoming", "live", "completed", "cancelled"]).optional(),
    recordingUrl: z.string().optional(),
    notes: z.string().optional(),
    attendees: z.array(z.string()).optional(),
  }),
});

// Documentation Work Reports schemas
export const createWorkReportSchema = z.object({
  body: z.object({
    title: z.string().min(1, "Title is required"),
    type: z.enum(["weekly", "monthly", "yearly"]).default("weekly"),
    period: z.string().min(1, "Period is required"),
    startDate: z.string().optional().default(""),
    endDate: z.string().optional().default(""),
    dateRange: z
      .object({
        startDate: z.string().optional(),
        endDate: z.string().optional(),
      })
      .optional(),
    project: z.string().optional().default(""),
    projectId: z.string().nullable().optional(),
    projectName: z.string().optional(),
    workCategory: z.string().optional().default("Development"),
    summary: z.string().optional().default(""),
    tasks: z
      .array(
        z.object({
          id: z.string().optional(),
          title: z.string(),
          project: z.string().optional().default(""),
          status: z.enum(["completed", "in_progress", "todo", "blocked"]).default("completed"),
          hours: z.number().optional().default(0),
          priority: z.enum(["low", "medium", "high", "urgent"]).default("medium"),
        })
      )
      .optional()
      .default([]),
    achievements: z.array(z.string()).optional().default([]),
    challenges: z.string().optional().default(""),
    challengesStatus: z.enum(["resolved", "in_progress", "blocked"]).optional().default("resolved"),
    skills: z.array(z.string()).optional().default([]),
    nextGoals: z.array(z.string()).optional().default([]),
    attachments: z.array(z.any()).optional().default([]),
    dailyActivities: z.array(z.any()).optional().default([]),
    projectBreakdowns: z.array(z.any()).optional().default([]),
    timelineMilestones: z.array(z.any()).optional().default([]),
    yearlyAchievements: z.array(z.string()).optional().default([]),
    status: z.enum(["draft", "submitted", "approved", "changes_requested"]).optional().default("draft"),
    submittedOn: z.string().optional(),
  }),
});

export const updateWorkReportSchema = z.object({
  params: z.object({
    id: z.string(),
  }),
  body: z.object({
    title: z.string().optional(),
    type: z.enum(["weekly", "monthly", "yearly"]).optional(),
    period: z.string().optional(),
    startDate: z.string().optional(),
    endDate: z.string().optional(),
    dateRange: z
      .object({
        startDate: z.string().optional(),
        endDate: z.string().optional(),
      })
      .optional(),
    project: z.string().optional(),
    projectId: z.string().nullable().optional(),
    projectName: z.string().optional(),
    workCategory: z.string().optional(),
    summary: z.string().optional(),
    tasks: z
      .array(
        z.object({
          id: z.string().optional(),
          title: z.string(),
          project: z.string().optional().default(""),
          status: z.enum(["completed", "in_progress", "todo", "blocked"]).default("completed"),
          hours: z.number().optional().default(0),
          priority: z.enum(["low", "medium", "high", "urgent"]).default("medium"),
        })
      )
      .optional(),
    achievements: z.array(z.string()).optional(),
    challenges: z.string().optional(),
    challengesStatus: z.enum(["resolved", "in_progress", "blocked"]).optional(),
    skills: z.array(z.string()).optional(),
    nextGoals: z.array(z.string()).optional(),
    attachments: z.array(z.any()).optional(),
    dailyActivities: z.array(z.any()).optional(),
    projectBreakdowns: z.array(z.any()).optional(),
    timelineMilestones: z.array(z.any()).optional(),
    yearlyAchievements: z.array(z.string()).optional(),
    status: z.enum(["draft", "submitted", "approved", "changes_requested"]).optional(),
    submittedOn: z.string().optional(),
  }),
});

export const reviewWorkReportSchema = z.object({
  params: z.object({
    id: z.string(),
  }),
  body: z.object({
    action: z.enum(["approve", "request_changes"]),
    comment: z.string().optional().default(""),
  }),
});
// Monitoring validation schemas

const validDateString = z.string().refine(
  (value) => !Number.isNaN(Date.parse(value)),
  "Invalid date",
);

export const startMonitoringSessionSchema = z.object({
  body: z.object({
    device_uuid: z.string().max(255).optional(),
  }),
});

export const stopMonitoringSessionSchema = z.object({
  body: z.object({
    session_id: z.string().min(1, "Session ID is required"),
  }),
});

export const heartbeatMonitoringSessionSchema = z.object({
  body: z.object({
    session_id: z.string().min(1, "Session ID is required"),
    active_app: z.string().max(255).optional(),
    active_domain: z.string().max(255).optional(),
    window_title: z.string().max(1000).optional(),
  }),
});

export const getMonitoringScreenshotsSchema = z.object({
  query: z.object({
    startDate: validDateString.optional(),
    endDate: validDateString.optional(),
    userId: z.string().min(1).optional(),
    limit: z.string().regex(/^[1-9]\d{0,4}$/, "Invalid limit").optional(),
  }),
});

export const deleteMonitoringScreenshotSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Screenshot ID is required"),
  }),
});

export const uploadMonitoringScreenshotSchema = z.object({
  body: z.object({
    status: z.enum(["active", "inactive", "idle"]).optional(),
    captured_at: validDateString.optional(),
  }),
});
// Leave validation schemas

const leaveDateSchema = z.string().min(1, "Date is required").refine(
  (value) => !Number.isNaN(Date.parse(value)),
  "Invalid date",
);

export const getLeavesSchema = z.object({
  query: z.object({
    memberId: z.string().min(1).optional(),
  }),
});

export const createLeaveSchema = z.object({
  body: z.object({
    memberId: z.string().min(1, "Member ID is required"),
    managerId: z.string().min(1, "Manager ID cannot be empty").optional().nullable(),
    type: z.string().trim().min(1, "Leave type is required").max(100),
    startDate: leaveDateSchema,
    endDate: leaveDateSchema,
    reason: z.string().max(2000).optional(),
    attachmentUrl: z.string().max(2048).optional(),
    attachmentName: z.string().max(255).optional(),
  }).refine(
    (data) => Date.parse(data.endDate) >= Date.parse(data.startDate),
    {
      message: "End date must be on or after start date",
      path: ["endDate"],
    },
  ),
});

export const updateLeaveStatusSchema = z.object({
  params: z.object({
    id: z.string().min(1, "Leave ID is required"),
  }),
  body: z.object({
    status: z.preprocess(
      (value) => {
        if (typeof value !== "string") return value;
        const normalized = value.trim().toUpperCase();
        if (normalized === "ACCEPT") return "APPROVED";
        if (normalized === "REJECT") return "REJECTED";
        return normalized;
      },
      z.enum(["APPROVED", "REJECTED"]),
    ),
    rejectionReason: z.string().trim().max(2000).optional(),
  }),
});
// Leave validation schemas

