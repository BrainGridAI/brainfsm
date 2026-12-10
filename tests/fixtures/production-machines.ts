import { context, defineMachine, payload } from "../../src/index.js";

// ============================================================================
// Group A: 7 BrainGrid domain machines (kernos generic tenant model)
// ============================================================================

export interface WorkspaceCtx {
  readonly workspaceId: string;
  readonly hasActivePreview: boolean;
}
export const correlateWorkspace = (ctx: WorkspaceCtx) => ({
  workspaceId: ctx.workspaceId,
});
export const workspaceMachine = defineMachine({
  name: "workspace",
  context: context<WorkspaceCtx>(),
  events: {
    PROVISION_STARTED: null,
    PROVISION_SUCCEEDED: null,
    PUBLISH_REQUESTED: null,
    DEPLOY_READY: null,
    PUBLISH_SUCCEEDED: null,
    PUBLISH_FAILED: null,
    ARCHIVE: null,
  },
  initial: "CREATING",
  terminal: ["ARCHIVED"],
  transitions: {
    CREATING: {
      PROVISION_STARTED: [{ to: "PROVISIONING", effects: ["ALLOCATE_STORAGE"] }],
    },
    PROVISIONING: {
      PROVISION_SUCCEEDED: [{ to: "READY", effects: ["EMIT_WORKSPACE_READY"] }],
    },
    READY: {
      PUBLISH_REQUESTED: [{ to: "PUBLISHING", effects: ["START_PUBLISH_ATTEMPT"] }],
    },
    PUBLISHING: {
      DEPLOY_READY: [{ to: "BUILDING", effects: ["TRIGGER_EDGE_BUILD"] }],
      PUBLISH_FAILED: [{ to: "READY", effects: ["RECORD_PUBLISH_FAILURE"] }],
    },
    BUILDING: {
      PUBLISH_SUCCEEDED: [{ to: "LIVE", effects: ["PROMOTE_PREVIEW_ALIAS"] }],
      PUBLISH_FAILED: [{ to: "READY", effects: ["RECORD_PUBLISH_FAILURE"] }],
    },
    LIVE: {
      PUBLISH_REQUESTED: [{ to: "PUBLISHING", effects: ["START_PUBLISH_ATTEMPT"] }],
    },
    ARCHIVED: {},
  },
  shared: [
    {
      from: ["CREATING", "PROVISIONING", "READY", "PUBLISHING", "BUILDING", "LIVE"],
      on: {
        ARCHIVE: [{ to: "ARCHIVED", effects: ["TEARDOWN_RESOURCES"] }],
      },
    },
  ],
  correlate: correlateWorkspace,
});

export interface PublishAttemptCtx {
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly retries: number;
}
export const correlatePublishAttempt = (ctx: PublishAttemptCtx) => ({
  attemptId: ctx.attemptId,
  workspaceId: ctx.workspaceId,
});
export const publishAttemptMachine = defineMachine({
  name: "publishAttempt",
  context: context<PublishAttemptCtx>(),
  events: {
    BUNDLE_UPLOADED: null,
    DEPLOY_TRIGGERED_OK: null,
    BUILD_FAILED: null,
    CANCEL: null,
  },
  initial: "QUEUED",
  terminal: ["READY", "FAILED", "CANCELLED"],
  transitions: {
    QUEUED: {
      BUNDLE_UPLOADED: [{ to: "DEPLOY_TRIGGERED", effects: ["DISPATCH_DEPLOY"] }],
    },
    DEPLOY_TRIGGERED: {
      DEPLOY_TRIGGERED_OK: [{ to: "READY", effects: ["NOTIFY_DEPLOY_READY"] }],
      BUILD_FAILED: [
        {
          to: "QUEUED",
          guard: ({ ctx }) => ctx.retries < 2,
          effects: ["SCHEDULE_RETRY"],
        },
        { to: "FAILED", effects: ["NOTIFY_DEPLOY_FAILED"] },
      ],
    },
    READY: {},
    FAILED: {},
    CANCELLED: {},
  },
  shared: [
    {
      from: ["QUEUED", "DEPLOY_TRIGGERED"],
      on: {
        CANCEL: [{ to: "CANCELLED" }],
      },
    },
  ],
  correlate: correlatePublishAttempt,
});

export interface AppPlanningSessionCtx {
  readonly sessionId: string;
  readonly turnCount: number;
}
export const correlateAppPlanningSession = (ctx: AppPlanningSessionCtx) => ({
  sessionId: ctx.sessionId,
});
export const appPlanningSessionMachine = defineMachine({
  name: "planningSessionApp",
  context: context<AppPlanningSessionCtx>(),
  events: {
    USER_MESSAGE: null,
    STREAM_CHUNK: null,
    TURN_FINISHED: null,
    CLOSE_SESSION: null,
  },
  initial: "IDLE",
  terminal: ["CLOSED"],
  transitions: {
    IDLE: {
      USER_MESSAGE: [{ to: "THINKING", effects: ["START_TURN"] }],
      CLOSE_SESSION: [{ to: "CLOSED" }],
    },
    THINKING: {
      STREAM_CHUNK: [{ to: "STREAMING" }],
      TURN_FINISHED: [{ to: "IDLE", effects: ["COMMIT_TURN"] }],
      CLOSE_SESSION: [{ to: "CLOSED" }],
    },
    STREAMING: {
      STREAM_CHUNK: [{ to: "STREAMING" }],
      TURN_FINISHED: [{ to: "IDLE", effects: ["COMMIT_TURN"] }],
      CLOSE_SESSION: [{ to: "CLOSED" }],
    },
    CLOSED: {},
  },
  correlate: correlateAppPlanningSession,
});

export interface OrganizationCtx {
  readonly orgSlug: string;
  readonly seatsPaid: boolean;
}
export const correlateOrganization = (ctx: OrganizationCtx) => ({
  orgSlug: ctx.orgSlug,
});
export const organizationMachine = defineMachine({
  name: "organization",
  context: context<OrganizationCtx>(),
  events: {
    ACTIVATE_SUBSCRIPTION: null,
    PAYMENT_PAST_DUE: null,
    INVOICE_PAID: null,
    SUSPEND: null,
    DEACTIVATE: null,
  },
  initial: "TRIALING",
  terminal: ["DEACTIVATED"],
  transitions: {
    TRIALING: {
      ACTIVATE_SUBSCRIPTION: [
        { to: "ACTIVE", guard: ({ ctx }) => ctx.seatsPaid, effects: ["SYNC_ENTITLEMENTS"] },
      ],
      SUSPEND: [{ to: "SUSPENDED" }],
    },
    ACTIVE: {
      PAYMENT_PAST_DUE: [{ to: "PAST_DUE", effects: ["SEND_DUNNING_NOTICE"] }],
      SUSPEND: [{ to: "SUSPENDED" }],
    },
    PAST_DUE: {
      INVOICE_PAID: [{ to: "ACTIVE", effects: ["SYNC_ENTITLEMENTS"] }],
      SUSPEND: [{ to: "SUSPENDED", effects: ["FREEZE_RUNNERS"] }],
    },
    SUSPENDED: {
      INVOICE_PAID: [{ to: "ACTIVE", effects: ["SYNC_ENTITLEMENTS"] }],
    },
    DEACTIVATED: {},
  },
  shared: [
    {
      from: ["TRIALING", "ACTIVE", "PAST_DUE", "SUSPENDED"],
      on: {
        DEACTIVATE: [{ to: "DEACTIVATED", effects: ["REVOKE_API_KEYS"] }],
      },
    },
  ],
  correlate: correlateOrganization,
});

export interface DomainOrderCtx {
  readonly orderId: string;
  readonly domainName: string;
}
export const correlateDomainOrder = (ctx: DomainOrderCtx) => ({
  orderId: ctx.orderId,
  domainName: ctx.domainName,
});
export const domainOrderMachine = defineMachine({
  name: "domainOrder",
  context: context<DomainOrderCtx>(),
  events: {
    PAY_SUCCESS: null,
    REGISTRAR_CONFIRMED: null,
    DNS_VERIFIED: null,
    ORDER_FAILED: payload<{ readonly code: string }>(),
  },
  initial: "PAYMENT_PENDING",
  terminal: ["ACTIVE_DOMAIN", "ORDER_CANCELLED"],
  transitions: {
    PAYMENT_PENDING: {
      PAY_SUCCESS: [{ to: "REGISTERING", effects: ["SUBMIT_REGISTRAR_ORDER"] }],
    },
    REGISTERING: {
      REGISTRAR_CONFIRMED: [{ to: "CONFIGURING_DNS", effects: ["WRITE_DNS_RECORDS"] }],
    },
    CONFIGURING_DNS: {
      DNS_VERIFIED: [{ to: "ACTIVE_DOMAIN", effects: ["ISSUE_TLS_CERT"] }],
    },
    ACTIVE_DOMAIN: {},
    ORDER_CANCELLED: {},
  },
  shared: [
    {
      from: ["PAYMENT_PENDING", "REGISTERING", "CONFIGURING_DNS"],
      on: {
        ORDER_FAILED: [{ to: "ORDER_CANCELLED", effects: ["REFUND_IF_CAPTURED"] }],
      },
    },
  ],
  correlate: correlateDomainOrder,
});

export interface SandboxCtx {
  readonly sandboxId: string;
  readonly warmPoolHit: boolean;
}
export const correlateSandbox = (ctx: SandboxCtx) => ({
  sandboxId: ctx.sandboxId,
});
export const sandboxMachine = defineMachine({
  name: "sandbox",
  context: context<SandboxCtx>(),
  events: {
    BOOT: null,
    HEALTHY: null,
    IDLE_TIMEOUT: null,
    WAKE: null,
    TERMINATE: null,
  },
  initial: "ALLOCATING",
  terminal: ["TERMINATED"],
  transitions: {
    ALLOCATING: {
      BOOT: [
        { to: "RUNNING", guard: ({ ctx }) => ctx.warmPoolHit, effects: ["ATTACH_VOLUME"] },
        { to: "BOOTING", effects: ["START_VM"] },
      ],
    },
    BOOTING: {
      HEALTHY: [{ to: "RUNNING", effects: ["ATTACH_VOLUME"] }],
    },
    RUNNING: {
      IDLE_TIMEOUT: [{ to: "HIBERNATED", effects: ["SNAPSHOT_MEMORY"] }],
    },
    HIBERNATED: {
      WAKE: [{ to: "BOOTING", effects: ["RESTORE_SNAPSHOT"] }],
    },
    TERMINATED: {},
  },
  shared: [
    {
      from: ["ALLOCATING", "BOOTING", "RUNNING", "HIBERNATED"],
      on: {
        TERMINATE: [{ to: "TERMINATED", effects: ["RELEASE_VM"] }],
      },
    },
  ],
  correlate: correlateSandbox,
});

export interface BuildSessionCtx {
  readonly buildSessionId: string;
  readonly checksGreen: boolean;
}
export const correlateBuildSession = (ctx: BuildSessionCtx) => ({
  buildSessionId: ctx.buildSessionId,
});
export const buildSessionMachine = defineMachine({
  name: "buildSession",
  context: context<BuildSessionCtx>(),
  events: {
    START_BUILD: null,
    CHECKS_RAN: null,
    ABORT_BUILD: null,
  },
  initial: "QUEUED",
  terminal: ["SUCCEEDED", "FAILED", "ABORTED"],
  transitions: {
    QUEUED: {
      START_BUILD: [{ to: "COMPILING", effects: ["SPAWN_WORKER"] }],
      ABORT_BUILD: [{ to: "ABORTED" }],
    },
    COMPILING: {
      CHECKS_RAN: [
        { to: "SUCCEEDED", guard: ({ ctx }) => ctx.checksGreen, effects: ["UPLOAD_ARTIFACTS"] },
        { to: "FAILED", effects: ["COLLECT_DIAGNOSTICS"] },
      ],
      ABORT_BUILD: [{ to: "ABORTED", effects: ["STOP_WORKER"] }],
    },
    SUCCEEDED: {},
    FAILED: {},
    ABORTED: {},
  },
  correlate: correlateBuildSession,
});

// ============================================================================
// Group B: 12 Plansmith domain machines (kernos generic tenant model)
// ============================================================================

export interface PlansmithSessionCtx {
  readonly planSessionId: string;
  readonly approved: boolean;
}
export const correlatePlansmithSession = (ctx: PlansmithSessionCtx) => ({
  planSessionId: ctx.planSessionId,
});
export const plansmithSessionMachine = defineMachine({
  name: "planningSession",
  context: context<PlansmithSessionCtx>(),
  events: {
    BEGIN_DISCOVERY: null,
    PROPOSE_SPEC: null,
    REQUEST_REVISION: null,
    APPROVE_SPEC: null,
    ARCHIVE_PLAN: null,
  },
  initial: "DRAFTING",
  terminal: ["APPROVED", "ARCHIVED"],
  transitions: {
    DRAFTING: {
      BEGIN_DISCOVERY: [{ to: "DISCOVERING", effects: ["INDEX_REPO_CONTEXT"] }],
    },
    DISCOVERING: {
      PROPOSE_SPEC: [{ to: "IN_REVIEW", effects: ["RENDER_PROTOTYPE"] }],
    },
    IN_REVIEW: {
      REQUEST_REVISION: [{ to: "DRAFTING" }],
      APPROVE_SPEC: [
        { to: "APPROVED", guard: ({ ctx }) => ctx.approved, effects: ["LOCK_SPEC_HASH"] },
      ],
    },
    APPROVED: {},
    ARCHIVED: {},
  },
  shared: [
    {
      from: ["DRAFTING", "DISCOVERING", "IN_REVIEW"],
      on: {
        ARCHIVE_PLAN: [{ to: "ARCHIVED" }],
      },
    },
  ],
  correlate: correlatePlansmithSession,
});

export interface ResearchRunCtx {
  readonly runId: string;
  readonly synthAttempts: number;
}
export const correlateResearchRun = (ctx: ResearchRunCtx) => ({
  runId: ctx.runId,
});
export function canRetrySynthesis(input: { readonly ctx: ResearchRunCtx }): boolean {
  return input.ctx.synthAttempts < 3;
}
export const researchRunMachine = defineMachine({
  name: "researchRun",
  context: context<ResearchRunCtx>(),
  events: {
    ENQUEUE: null,
    CLAIMED: null,
    PROVIDERS_STARTED: null,
    ALL_PROVIDERS_DONE: null,
    SYNTH_OK: null,
    SYNTH_FAILED: null,
    CANCEL: null,
  },
  initial: "DRAFT",
  terminal: ["COMPLETED", "FAILED", "CANCELLED"],
  transitions: {
    DRAFT: {
      ENQUEUE: [{ to: "QUEUED", effects: ["ENQUEUE_JOB"] }],
    },
    QUEUED: {
      CLAIMED: [{ to: "DISPATCHING", effects: ["START_PROVIDERS"] }],
    },
    DISPATCHING: {
      PROVIDERS_STARTED: [{ to: "RUNNING" }],
    },
    RUNNING: {
      ALL_PROVIDERS_DONE: [{ to: "SYNTHESIZING", effects: ["START_SYNTHESIS"] }],
    },
    SYNTHESIZING: {
      SYNTH_OK: [{ to: "COMPLETED", effects: ["PUBLISH_REPORT"] }],
      SYNTH_FAILED: [
        { to: "SYNTHESIZING", guard: canRetrySynthesis, effects: ["RETRY_SYNTHESIS"] },
        { to: "FAILED", effects: ["RECORD_SYNTH_FAILURE"] },
      ],
    },
    COMPLETED: {},
    FAILED: {},
    CANCELLED: {},
  },
  shared: [
    {
      from: ["DRAFT", "QUEUED", "DISPATCHING", "RUNNING", "SYNTHESIZING"],
      on: {
        CANCEL: [{ to: "CANCELLED", effects: ["ABORT_PROVIDERS"] }],
      },
    },
  ],
  correlate: correlateResearchRun,
});

export interface TrackerCheckoutCtx {
  readonly checkoutId: string;
  readonly treeSize: number;
}
export const correlateTrackerCheckout = (ctx: TrackerCheckoutCtx) => ({
  checkoutId: ctx.checkoutId,
});
export const trackerCheckoutMachine = defineMachine({
  name: "trackerCheckout",
  context: context<TrackerCheckoutCtx>(),
  events: {
    VALIDATE_TREE: null,
    SYNC_ISSUES: null,
    SYNC_OK: null,
    SYNC_FAILED: null,
  },
  initial: "PENDING",
  terminal: ["SYNCED", "SYNC_ERROR"],
  transitions: {
    PENDING: {
      VALIDATE_TREE: [
        { to: "VALIDATED", guard: ({ ctx }) => ctx.treeSize > 0 },
        { to: "SYNC_ERROR" },
      ],
    },
    VALIDATED: {
      SYNC_ISSUES: [{ to: "SYNCING", effects: ["PUSH_TRACKER_ISSUES"] }],
    },
    SYNCING: {
      SYNC_OK: [{ to: "SYNCED", effects: ["SAVE_ISSUE_LINKS"] }],
      SYNC_FAILED: [{ to: "SYNC_ERROR", effects: ["ALERT_SYNC_ERROR"] }],
    },
    SYNCED: {},
    SYNC_ERROR: {},
  },
  correlate: correlateTrackerCheckout,
});

export interface CheckInCtx {
  readonly checkInId: string;
}
export const correlateCheckIn = (ctx: CheckInCtx) => ({
  checkInId: ctx.checkInId,
});
export const checkInMachine = defineMachine({
  name: "checkIn",
  context: context<CheckInCtx>(),
  events: {
    SEND_PROMPT: null,
    SUBMIT_RESPONSE: null,
    EXPIRE: null,
  },
  initial: "SCHEDULED",
  terminal: ["SUBMITTED", "EXPIRED"],
  transitions: {
    SCHEDULED: {
      SEND_PROMPT: [{ to: "AWAITING_REPLY", effects: ["DISPATCH_CHECKIN_PING"] }],
      EXPIRE: [{ to: "EXPIRED" }],
    },
    AWAITING_REPLY: {
      SUBMIT_RESPONSE: [{ to: "SUBMITTED", effects: ["DIGEST_CHECKIN"] }],
      EXPIRE: [{ to: "EXPIRED" }],
    },
    SUBMITTED: {},
    EXPIRED: {},
  },
  correlate: correlateCheckIn,
});

export interface PrototypeEditCtx {
  readonly editId: string;
  readonly htmlValid: boolean;
}
export const correlatePrototypeEdit = (ctx: PrototypeEditCtx) => ({
  editId: ctx.editId,
});
export const prototypeEditMachine = defineMachine({
  name: "prototypeEdit",
  context: context<PrototypeEditCtx>(),
  events: {
    APPLY_PATCH: null,
    VERIFY_RENDER: null,
    DISCARD: null,
  },
  initial: "OPEN",
  terminal: ["APPLIED", "DISCARDED"],
  transitions: {
    OPEN: {
      APPLY_PATCH: [{ to: "RENDERING", effects: ["COMPILE_PREVIEW"] }],
      DISCARD: [{ to: "DISCARDED" }],
    },
    RENDERING: {
      VERIFY_RENDER: [
        { to: "APPLIED", guard: ({ ctx }) => ctx.htmlValid, effects: ["SAVE_PREVIEW_SNAPSHOT"] },
        { to: "OPEN", effects: ["REPORT_RENDER_ERROR"] },
      ],
      DISCARD: [{ to: "DISCARDED" }],
    },
    APPLIED: {},
    DISCARDED: {},
  },
  correlate: correlatePrototypeEdit,
});

export interface ThreadCtx {
  readonly threadId: string;
}
export const correlateThread = (ctx: ThreadCtx) => ({
  threadId: ctx.threadId,
});
export const threadMachine = defineMachine({
  name: "thread",
  context: context<ThreadCtx>(),
  events: {
    RESOLVE: null,
    REOPEN: null,
    LOCK_THREAD: null,
  },
  initial: "OPEN",
  terminal: ["LOCKED"],
  transitions: {
    OPEN: {
      RESOLVE: [{ to: "RESOLVED", effects: ["EMIT_THREAD_RESOLVED"] }],
      LOCK_THREAD: [{ to: "LOCKED" }],
    },
    RESOLVED: {
      REOPEN: [{ to: "OPEN" }],
      LOCK_THREAD: [{ to: "LOCKED" }],
    },
    LOCKED: {},
  },
  correlate: correlateThread,
});

export interface CommentCtx {
  readonly commentId: string;
}
export const correlateComment = (ctx: CommentCtx) => ({
  commentId: ctx.commentId,
});
export const commentMachine = defineMachine({
  name: "comment",
  context: context<CommentCtx>(),
  events: {
    PUBLISH_COMMENT: null,
    EDIT_COMMENT: null,
    DELETE_COMMENT: null,
  },
  initial: "DRAFT",
  terminal: ["DELETED"],
  transitions: {
    DRAFT: {
      PUBLISH_COMMENT: [{ to: "PUBLISHED", effects: ["FANOUT_MENTIONS"] }],
      DELETE_COMMENT: [{ to: "DELETED" }],
    },
    PUBLISHED: {
      EDIT_COMMENT: [{ to: "PUBLISHED", effects: ["INDEX_COMMENT_SEARCH"] }],
      DELETE_COMMENT: [{ to: "DELETED", effects: ["TOMBSTONE_COMMENT"] }],
    },
    DELETED: {},
  },
  correlate: correlateComment,
});

export interface SuggestionCtx {
  readonly suggestionId: string;
  readonly cleanPatch: boolean;
}
export const correlateSuggestion = (ctx: SuggestionCtx) => ({
  suggestionId: ctx.suggestionId,
});
export const suggestionMachine = defineMachine({
  name: "suggestion",
  context: context<SuggestionCtx>(),
  events: {
    ACCEPT: null,
    REJECT: null,
    SUPERSEDE: null,
  },
  initial: "PENDING",
  terminal: ["ACCEPTED", "REJECTED", "SUPERSEDED"],
  transitions: {
    PENDING: {
      ACCEPT: [
        { to: "ACCEPTED", guard: ({ ctx }) => ctx.cleanPatch, effects: ["COMMIT_SUGGESTION"] },
      ],
      REJECT: [{ to: "REJECTED" }],
      SUPERSEDE: [{ to: "SUPERSEDED" }],
    },
    ACCEPTED: {},
    REJECTED: {},
    SUPERSEDED: {},
  },
  correlate: correlateSuggestion,
});

export interface HandoffCtx {
  readonly handoffId: string;
}
export const correlateHandoff = (ctx: HandoffCtx) => ({
  handoffId: ctx.handoffId,
});
export const handoffMachine = defineMachine({
  name: "handoff",
  context: context<HandoffCtx>(),
  events: {
    PACKAGE_READY: null,
    CLAIM_HANDOFF: null,
    COMPLETE_HANDOFF: null,
    REVOKE_HANDOFF: null,
  },
  initial: "PREPARING",
  terminal: ["COMPLETED", "REVOKED"],
  transitions: {
    PREPARING: {
      PACKAGE_READY: [{ to: "AWAITING_AGENT", effects: ["PUBLISH_HANDOFF_LINK"] }],
    },
    AWAITING_AGENT: {
      CLAIM_HANDOFF: [{ to: "CLAIMED" }],
    },
    CLAIMED: {
      COMPLETE_HANDOFF: [{ to: "COMPLETED", effects: ["RECORD_HANDOFF_COMPLETION"] }],
    },
    COMPLETED: {},
    REVOKED: {},
  },
  shared: [
    {
      from: ["PREPARING", "AWAITING_AGENT", "CLAIMED"],
      on: {
        REVOKE_HANDOFF: [{ to: "REVOKED" }],
      },
    },
  ],
  correlate: correlateHandoff,
});

export interface ComposerCtx {
  readonly composerId: string;
  readonly hasText: boolean;
}
export const correlateComposer = (ctx: ComposerCtx) => ({
  composerId: ctx.composerId,
});
export const composerMachine = defineMachine({
  name: "composer",
  context: context<ComposerCtx>(),
  events: {
    TYPE_INPUT: null,
    SUBMIT: null,
    SUBMIT_OK: null,
    SUBMIT_ERROR: null,
    CLEAR: null,
  },
  initial: "EMPTY",
  terminal: [],
  transitions: {
    EMPTY: {
      TYPE_INPUT: [{ to: "DIRTY" }],
    },
    DIRTY: {
      TYPE_INPUT: [{ to: "DIRTY" }],
      SUBMIT: [{ to: "SUBMITTING", guard: ({ ctx }) => ctx.hasText, effects: ["POST_DRAFT"] }],
      CLEAR: [{ to: "EMPTY" }],
    },
    SUBMITTING: {
      SUBMIT_OK: [{ to: "EMPTY", effects: ["RESET_EDITOR"] }],
      SUBMIT_ERROR: [{ to: "DIRTY", effects: ["SHOW_RETRY_BANNER"] }],
    },
  },
  correlate: correlateComposer,
});

export interface CodeSnapshotCtx {
  readonly snapshotId: string;
}
export const correlateCodeSnapshot = (ctx: CodeSnapshotCtx) => ({
  snapshotId: ctx.snapshotId,
});
export const codeSnapshotMachine = defineMachine({
  name: "codeSnapshot",
  context: context<CodeSnapshotCtx>(),
  events: {
    UPLOAD_DONE: null,
    SCAN_CLEAN: null,
    SCAN_FLAGGED: null,
    EXPIRE_SNAPSHOT: null,
  },
  initial: "CAPTURING",
  terminal: ["AVAILABLE", "QUARANTINED", "EXPIRED"],
  transitions: {
    CAPTURING: {
      UPLOAD_DONE: [{ to: "SCANNING", effects: ["RUN_SECRET_SCAN"] }],
      EXPIRE_SNAPSHOT: [{ to: "EXPIRED" }],
    },
    SCANNING: {
      SCAN_CLEAN: [{ to: "AVAILABLE" }],
      SCAN_FLAGGED: [{ to: "QUARANTINED", effects: ["NOTIFY_SECURITY"] }],
    },
    AVAILABLE: {},
    QUARANTINED: {},
    EXPIRED: {},
  },
  correlate: correlateCodeSnapshot,
});

export interface NotificationDeliveryCtx {
  readonly deliveryId: string;
  readonly attempts: number;
}
export const correlateNotificationDelivery = (ctx: NotificationDeliveryCtx) => ({
  deliveryId: ctx.deliveryId,
});
export const notificationDeliveryMachine = defineMachine({
  name: "notificationDelivery",
  context: context<NotificationDeliveryCtx>(),
  events: {
    DISPATCH_SEND: null,
    PROVIDER_ACK: null,
    PROVIDER_BOUNCE: null,
  },
  initial: "PENDING",
  terminal: ["DELIVERED", "DROPPED"],
  transitions: {
    PENDING: {
      DISPATCH_SEND: [{ to: "SENDING", effects: ["CALL_CHANNEL_WEBHOOK"] }],
    },
    SENDING: {
      PROVIDER_ACK: [{ to: "DELIVERED" }],
      PROVIDER_BOUNCE: [
        {
          to: "PENDING",
          guard: ({ ctx }) => ctx.attempts < 3,
          effects: ["BACKOFF_DELIVERY"],
        },
        { to: "DROPPED", effects: ["MARK_DEAD_LETTER"] },
      ],
    },
    DELIVERED: {},
    DROPPED: {},
  },
  correlate: correlateNotificationDelivery,
});

// ============================================================================
// Group C: 1 Radial domain machine (kernos generic tenant model)
// ============================================================================

export interface IssueStatusCtx {
  readonly issueIdentifier: string;
  readonly prMerged: boolean;
}
export const correlateIssueStatus = (ctx: IssueStatusCtx) => ({
  issueIdentifier: ctx.issueIdentifier,
});
export const issueStatusMachine = defineMachine({
  name: "issueStatus",
  context: context<IssueStatusCtx>(),
  events: {
    TRIAGE_ACCEPT: null,
    START_WORK: null,
    OPEN_PR: null,
    REQUEST_CHANGES: null,
    COMPLETE_ISSUE: null,
    CANCEL_ISSUE: null,
  },
  initial: "TRIAGE",
  terminal: ["DONE", "CANCELED"],
  transitions: {
    TRIAGE: {
      TRIAGE_ACCEPT: [{ to: "BACKLOG" }],
    },
    BACKLOG: {
      START_WORK: [{ to: "IN_PROGRESS", effects: ["ASSIGN_ACTIVE_CYCLE"] }],
    },
    IN_PROGRESS: {
      OPEN_PR: [{ to: "IN_REVIEW", effects: ["LINK_PULL_REQUEST"] }],
    },
    IN_REVIEW: {
      REQUEST_CHANGES: [{ to: "IN_PROGRESS" }],
      COMPLETE_ISSUE: [
        { to: "DONE", guard: ({ ctx }) => ctx.prMerged, effects: ["CLOSE_LINKED_BRANCH"] },
      ],
    },
    DONE: {},
    CANCELED: {},
  },
  shared: [
    {
      from: ["TRIAGE", "BACKLOG", "IN_PROGRESS", "IN_REVIEW"],
      on: {
        CANCEL_ISSUE: [{ to: "CANCELED" }],
      },
    },
  ],
  correlate: correlateIssueStatus,
});

export const ALL_PRODUCTION_MACHINES = Object.freeze([
  workspaceMachine,
  publishAttemptMachine,
  appPlanningSessionMachine,
  organizationMachine,
  domainOrderMachine,
  sandboxMachine,
  buildSessionMachine,
  plansmithSessionMachine,
  researchRunMachine,
  trackerCheckoutMachine,
  checkInMachine,
  prototypeEditMachine,
  threadMachine,
  commentMachine,
  suggestionMachine,
  handoffMachine,
  composerMachine,
  codeSnapshotMachine,
  notificationDeliveryMachine,
  issueStatusMachine,
] as const);
