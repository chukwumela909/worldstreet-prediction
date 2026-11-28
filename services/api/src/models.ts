import mongoose, { Schema, type InferSchemaType, type Model } from "mongoose";

/** One suspend, reinstate, withdrawal lock or unlock, or stake level change on an account, by whom and why (accounts.ts). */
const accountActionSchema = new Schema(
  {
    action: {
      type: String,
      enum: ["suspend", "reinstate", "lock_withdrawals", "unlock_withdrawals", "stake_level"],
      required: true,
    },
    reason: { type: String, default: "" },
    by: { type: String, required: true },
    at: { type: Date, required: true },
  },
  { _id: false },
);

/**
 * Local platform profile, keyed by the central Clerk userId (`authUserId`).
 * Identity lives in Clerk and money lives in the central wallet — this row
 * only carries prediction-platform data (username, display bits, and later
 * positions/trade bookkeeping).
 */
const userSchema = new Schema(
  {
    authUserId: { type: String, required: true, unique: true, index: true },
    email: { type: String, required: true, lowercase: true, index: true },
    username: { type: String, required: true, unique: true },
    displayName: { type: String, required: true },
    avatar: { type: String, default: "" },
    /**
     * Set while the desk has the account suspended: no new bets and no
     * money in or out until it's lifted (accounts.ts). The reason is the
     * customer's to read — the site and the email show it.
     */
    suspendedAt: { type: Date, default: null },
    suspendedBy: { type: String, default: "" },
    suspendedReason: { type: String, default: "" },
    /**
     * Set while the desk has locked the account's withdrawals: it can
     * still bet and add money, but nothing goes out until it's unlocked
     * (accounts.ts). The note is the desk's own; the customer only sees
     * that their account is being checked.
     */
    withdrawalsLockedAt: { type: Date, default: null },
    withdrawalsLockedBy: { type: String, default: "" },
    withdrawalsLockNote: { type: String, default: "" },
    /**
     * How much of the book's stake limits this customer gets (accounts.ts):
     * "normal" all of them; "reduced" and "restricted" a share of them, set
     * in Settings. The abuse scan lowers it on its own (stakeLevelBy
     * "system:abuse"); the desk sets it either way from the customer's
     * panel. The reason is the desk's own, never shown to the customer.
     */
    stakeLevel: { type: String, enum: ["normal", "reduced", "restricted"], default: "normal" },
    stakeLevelReason: { type: String, default: "" },
    stakeLevelBy: { type: String, default: "" },
    stakeLevelAt: { type: Date, default: null },
    /** Every suspend, reinstate, lock and unlock, and stake level change, oldest first. */
    accountActions: { type: [accountActionSchema], default: [] },
    /**
     * Set when the customer unsubscribed from announcements (the link in
     * every one, announcements.ts). Notices about their own money still go.
     */
    announcementsOptOutAt: { type: Date, default: null },
  },
  { timestamps: true },
);

export type IUser = InferSchemaType<typeof userSchema> & {
  _id: mongoose.Types.ObjectId;
};

export const User: Model<IUser> =
  (mongoose.models.User as Model<IUser>) ??
  mongoose.model<IUser>("User", userSchema);

/**
 * One row per recurring alert condition, so a market that stays stuck
 * doesn't mail somebody every time the settlement poller comes around.
 * `key` identifies the condition (not the occurrence) — e.g. one row per
 * overdue event — and the unique index is what makes the send/suppress
 * decision safe across concurrent instances.
 */
const alertStateSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    subject: { type: String, default: "" },
    lastSentAt: { type: Date, required: true },
    /** Occurrences swallowed since the last send; reported in the next one. */
    suppressedCount: { type: Number, default: 0 },
  },
  { timestamps: true },
);

export type IAlertState = InferSchemaType<typeof alertStateSchema> & {
  _id: mongoose.Types.ObjectId;
};

export const AlertState: Model<IAlertState> =
  (mongoose.models.AlertState as Model<IAlertState>) ??
  mongoose.model<IAlertState>("AlertState", alertStateSchema);

/**
 * Every alert the API raises, kept for the desk's Alerts tab (alerts.ts):
 * one row per condition — the throttle key, e.g. one per market at its
 * loss limit — counting each time it fires, whether or not that time was
 * emailed. "Settled" by an admin once dealt with; a condition that fires
 * again opens it back up, so a settled alert can't hide a live problem.
 */
export const ALERT_KINDS = ["risk", "abuse", "fault", "settlement", "withdrawal", "test", "other"] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

const alertRecordSchema = new Schema(
  {
    key: { type: String, required: true, unique: true },
    kind: { type: String, enum: ALERT_KINDS, required: true, index: true },
    subject: { type: String, required: true },
    /** The latest firing's details, as emailed. */
    detail: { type: Schema.Types.Mixed, default: {} },
    /** The market it's about, when there's one — what the desk's fix acts on. */
    eventId: { type: String, default: "" },
    marketId: { type: String, default: "" },
    /** The accounts it's about (Abuse watch) — while open, their withdrawals wait for approval. */
    authUserIds: { type: [String], default: [], index: true },
    count: { type: Number, default: 0 },
    firstAt: { type: Date, required: true },
    lastAt: { type: Date, required: true, index: true },
    status: { type: String, enum: ["open", "resolved"], default: "open", index: true },
    /** The last time it was settled — kept when it comes back, so the desk sees it returned. */
    resolvedBy: { type: String, default: "" },
    resolvedAt: { type: Date },
    note: { type: String, default: "" },
    /** Firing on Grafana IRM — so settling it here resolves it there. */
    paged: { type: Boolean, default: false },
  },
  { timestamps: true },
);

export type IAlertRecord = InferSchemaType<typeof alertRecordSchema> & {
  _id: mongoose.Types.ObjectId;
};

export const AlertRecord: Model<IAlertRecord> =
  (mongoose.models.AlertRecord as Model<IAlertRecord>) ??
  mongoose.model<IAlertRecord>("AlertRecord", alertRecordSchema);

/* ------------------------------------------------------------------ */
/* Support requests                                                    */
/* ------------------------------------------------------------------ */

export const SUPPORT_CATEGORIES = ["money", "bets", "account", "other"] as const;
export type SupportCategory = (typeof SUPPORT_CATEGORIES)[number];

/**
 * How soon the desk aims to answer, by what it's about — money first.
 * A request's `dueAt` is set from this whenever it starts waiting on us;
 * the customer's "we've got it" email quotes the same figure.
 */
export const SUPPORT_REPLY_HOURS: Record<SupportCategory, number> = {
  money: 1,
  bets: 4,
  account: 24,
  other: 24,
};

/**
 * open     — waiting on us (new, or the customer wrote again)
 * answered — we replied, waiting on the customer
 * closed   — done; the customer writing again reopens it
 */
export const SUPPORT_STATUSES = ["open", "answered", "closed"] as const;
export type SupportStatus = (typeof SUPPORT_STATUSES)[number];

const supportMessageSchema = new Schema(
  {
    from: { type: String, enum: ["customer", "support"], required: true },
    body: { type: String, required: true },
    /** Who on the desk wrote a support message; empty for the customer's. */
    by: { type: String, default: "" },
    at: { type: Date, required: true },
  },
  { _id: false },
);

/**
 * A customer's question and the thread that answers it (routes/support.ts).
 * `ref` is the short number both sides quote ("WS-7K2M9Q"); the email and
 * username are copied at creation so the desk can read a ticket without a
 * join.
 */
const supportTicketSchema = new Schema(
  {
    ref: { type: String, required: true, unique: true },
    authUserId: { type: String, required: true, index: true },
    email: { type: String, default: "" },
    username: { type: String, default: "" },
    category: { type: String, enum: SUPPORT_CATEGORIES, required: true },
    subject: { type: String, required: true },
    status: { type: String, enum: SUPPORT_STATUSES, default: "open", index: true },
    messages: { type: [supportMessageSchema], default: [] },
    /** Last message either way — both inboxes sort on it. */
    lastMessageAt: { type: Date, required: true, index: true },
    /**
     * Who on the desk has it (their admin label), so two people never
     * answer the same customer. Taken with a click, or by replying first.
     */
    assignee: { type: String, default: "", index: true },
    /**
     * When it should be answered by: set as it starts waiting on us
     * (opened, or the customer writing again after an answer), from
     * SUPPORT_REPLY_HOURS. The waiting inbox sorts on it, soonest first.
     */
    dueAt: { type: Date, default: null, index: true },
  },
  { timestamps: true },
);

export type ISupportTicket = InferSchemaType<typeof supportTicketSchema> & {
  _id: mongoose.Types.ObjectId;
};

export const SupportTicket: Model<ISupportTicket> =
  (mongoose.models.SupportTicket as Model<ISupportTicket>) ??
  mongoose.model<ISupportTicket>("SupportTicket", supportTicketSchema);

/**
 * A saved reply the whole desk shares — the answer to a question that
 * keeps coming. `{name}` and `{ref}` in the body are filled in with the
 * customer's name and the request number when it's used.
 */
const supportReplySchema = new Schema(
  {
    title: { type: String, required: true },
    body: { type: String, required: true },
    updatedBy: { type: String, default: "" },
  },
  { timestamps: true },
);

export type ISupportReply = InferSchemaType<typeof supportReplySchema> & {
  _id: mongoose.Types.ObjectId;
};

export const SupportReply: Model<ISupportReply> =
  (mongoose.models.SupportReply as Model<ISupportReply>) ??
  mongoose.model<ISupportReply>("SupportReply", supportReplySchema);
