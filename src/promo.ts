/**
 * Pure partner/promo-code logic. No database access here, so every rule can be
 * unit-tested. All money values are whole rupees (integers).
 */

/** Order statuses that count as a real, paid order. */
export const PAID_STATUSES = ["PAYMENT_CONFIRMED", "PROCESSING", "SHIPPED", "DELIVERED"] as const;

/** Razorpay does not accept orders below ₹1. */
export const MIN_ORDER_TOTAL = 1;

export const CODE_PATTERN = /^[A-Z0-9]{3,20}$/;

export type PromoCodeRecord = {
  id: string;
  partnerId: string;
  code: string;
  discountPercent: number;
  commissionPercent: number;
  maxDiscount: number | null;
  minOrder: number | null;
  startsAt: Date | null;
  expiresAt: Date | null;
  maxUses: number | null;
  maxUsesPerCustomer: number | null;
  usesCount: number;
  active: boolean;
};

export type PartnerRecord = {
  id: string;
  email: string | null;
  phone: string | null;
  active: boolean;
};

export type CustomerIdentity = {
  email?: string | null;
  phone?: string | null;
};

export type RuleResult =
  | { ok: true }
  | { ok: false; reason: RuleFailure; message: string };

export type RuleFailure =
  | "INVALID"
  | "MIN_ORDER"
  | "LIMIT_REACHED"
  | "CUSTOMER_LIMIT"
  | "SELF_REFERRAL";

/** Generic message so a failed code never reveals whether it exists. */
export const INVALID_CODE_MESSAGE = "Invalid or expired code";

/** Trim, remove inner spaces and uppercase a code. */
export function normalizeCode(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/g, "").toUpperCase();
}

export function isValidCodeFormat(code: string): boolean {
  return CODE_PATTERN.test(code);
}

export function normalizeEmail(email: unknown): string {
  return typeof email === "string" ? email.trim().toLowerCase() : "";
}

/** Keep the last 10 digits, so "+91 98765-43210" and "9876543210" match. */
export function normalizePhone(phone: unknown): string {
  if (typeof phone !== "string") return "";
  const digits = phone.replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function toInt(value: number): number {
  return Number.isFinite(value) ? Math.floor(value) : 0;
}

/** Discount in rupees for a subtotal: percent, floored, capped, never above subtotal. */
export function computeDiscount(
  subtotal: number,
  code: Pick<PromoCodeRecord, "discountPercent" | "maxDiscount">
): number {
  const base = Math.max(0, toInt(subtotal));
  const pct = Math.min(100, Math.max(0, toInt(code.discountPercent)));
  let discount = Math.floor((base * pct) / 100);
  if (code.maxDiscount !== null && code.maxDiscount !== undefined && code.maxDiscount >= 0) {
    discount = Math.min(discount, toInt(code.maxDiscount));
  }
  // Leave at least the ₹1 Razorpay minimum for the goods.
  return Math.max(0, Math.min(discount, base - MIN_ORDER_TOTAL));
}

/** Final amount charged: subtotal − discount + shipping, never below ₹1. */
export function computeTotal(subtotal: number, discount: number, shippingFee: number): number {
  const total = toInt(subtotal) - toInt(discount) + toInt(shippingFee);
  return Math.max(MIN_ORDER_TOTAL, total);
}

/** Commission on the goods value after discount (shipping excluded). */
export function computeCommission(netAmount: number, commissionPercent: number): number {
  const net = Math.max(0, toInt(netAmount));
  const pct = Math.min(100, Math.max(0, toInt(commissionPercent)));
  return Math.floor((net * pct) / 100);
}

function isSelfReferral(partner: PartnerRecord, customer: CustomerIdentity): boolean {
  const pEmail = normalizeEmail(partner.email);
  const pPhone = normalizePhone(partner.phone);
  const cEmail = normalizeEmail(customer.email);
  const cPhone = normalizePhone(customer.phone);
  return Boolean((pEmail && cEmail && pEmail === cEmail) || (pPhone.length === 10 && pPhone === cPhone));
}

/**
 * Validate a code for a cart. `usesForCustomer` is the number of paid orders this
 * customer already placed with the code (pass 0 when the customer is unknown yet).
 */
export function checkCodeRules(
  code: PromoCodeRecord | null,
  ctx: {
    subtotal: number;
    now: Date;
    partner: PartnerRecord | null;
    customer?: CustomerIdentity;
    usesForCustomer?: number;
  }
): RuleResult {
  const invalid: RuleResult = { ok: false, reason: "INVALID", message: INVALID_CODE_MESSAGE };

  if (!code || !ctx.partner) return invalid;
  if (!code.active || !ctx.partner.active) return invalid;
  if (code.startsAt && ctx.now.getTime() < code.startsAt.getTime()) return invalid;
  if (code.expiresAt && ctx.now.getTime() > code.expiresAt.getTime()) return invalid;

  if (code.maxUses !== null && code.usesCount >= code.maxUses) {
    return { ok: false, reason: "LIMIT_REACHED", message: "This code has reached its usage limit" };
  }

  if (code.minOrder !== null && ctx.subtotal < code.minOrder) {
    const more = code.minOrder - ctx.subtotal;
    return {
      ok: false,
      reason: "MIN_ORDER",
      message: `Add ₹${more.toLocaleString("en-IN")} more to use this code (minimum order ₹${code.minOrder.toLocaleString("en-IN")})`,
    };
  }

  if (ctx.customer && isSelfReferral(ctx.partner, ctx.customer)) {
    return { ok: false, reason: "SELF_REFERRAL", message: "This code can't be used on your own account" };
  }

  if (code.maxUsesPerCustomer !== null && (ctx.usesForCustomer ?? 0) >= code.maxUsesPerCustomer) {
    return { ok: false, reason: "CUSTOMER_LIMIT", message: "You have already used this code" };
  }

  return { ok: true };
}

/** Map a promo_codes DB row (snake_case) to a PromoCodeRecord. */
export function mapCodeRow(r: any): PromoCodeRecord {
  const date = (v: any) => (v ? new Date(v) : null);
  const num = (v: any) => (v === null || v === undefined ? null : Number(v));
  return {
    id: r.id,
    partnerId: r.partner_id,
    code: r.code,
    discountPercent: Number(r.discount_percent),
    commissionPercent: Number(r.commission_percent),
    maxDiscount: num(r.max_discount),
    minOrder: num(r.min_order),
    startsAt: date(r.starts_at),
    expiresAt: date(r.expires_at),
    maxUses: num(r.max_uses),
    maxUsesPerCustomer: num(r.max_uses_per_customer),
    usesCount: Number(r.uses_count ?? 0),
    active: Boolean(r.active),
  };
}

export function mapPartnerRow(r: any): PartnerRecord {
  return { id: r.id, email: r.email ?? null, phone: r.phone ?? null, active: Boolean(r.active) };
}

// ---------------------------------------------------------------------------
// Commission lifecycle
// ---------------------------------------------------------------------------

export type CommissionStatus = "PENDING" | "APPROVED" | "CANCELLED" | "PAID";

/**
 * What a commission should become when the admin moves an order to `orderStatus`.
 * Returns the new status (or null for "no change") plus an optional warning.
 */
export function nextCommissionStatus(
  current: CommissionStatus,
  orderStatus: string
): { next: CommissionStatus | null; warning?: string } {
  if (current === "PAID") {
    if (orderStatus === "CANCELLED" || orderStatus === "PAYMENT_FAILED") {
      return {
        next: null,
        warning: "Commission for this order was already paid to the partner. Adjust it in the next payout if needed.",
      };
    }
    return { next: null };
  }

  if (orderStatus === "DELIVERED") return { next: current === "APPROVED" ? null : "APPROVED" };
  if (orderStatus === "CANCELLED" || orderStatus === "PAYMENT_FAILED") {
    return { next: current === "CANCELLED" ? null : "CANCELLED" };
  }
  // Any other paid status (confirmed/processing/shipped): back to pending.
  if ((PAID_STATUSES as readonly string[]).includes(orderStatus)) {
    return { next: current === "PENDING" ? null : "PENDING" };
  }
  // PENDING_PAYMENT: the order is not paid, so the commission is not earned.
  return { next: current === "CANCELLED" ? null : "CANCELLED" };
}

/**
 * Choose which APPROVED commissions (oldest first) a payout of `amount` covers.
 * The amount must exactly equal the sum of whole commissions, so nothing is ever
 * half-paid. Returns the selected ids, or an error message.
 */
export function allocatePayout(
  approved: { id: string; amount: number }[],
  amount: number
): { ok: true; ids: string[] } | { ok: false; message: string } {
  const balance = approved.reduce((s, c) => s + c.amount, 0);
  if (!Number.isInteger(amount) || amount <= 0) {
    return { ok: false, message: "Payout amount must be a positive whole number of rupees." };
  }
  if (amount > balance) {
    return { ok: false, message: `Payout is more than the approved balance (₹${balance}).` };
  }

  const ids: string[] = [];
  let covered = 0;
  for (const c of approved) {
    if (covered + c.amount > amount) break;
    covered += c.amount;
    ids.push(c.id);
  }

  if (covered !== amount) {
    // Suggest the nearest amounts that match whole commissions.
    let running = 0;
    const options: number[] = [];
    for (const c of approved) {
      running += c.amount;
      options.push(running);
    }
    const below = options.filter((o) => o < amount).pop();
    const above = options.find((o) => o > amount);
    const hint = [below, above].filter((v) => v !== undefined).map((v) => `₹${v}`).join(" or ");
    return {
      ok: false,
      message: `Payout must match whole commissions (oldest first). Try ${hint || `₹${balance}`}.`,
    };
  }

  return { ok: true, ids };
}

/** Last 4 characters of an order number, for the PII-free partner dashboard. */
export function maskOrderNumber(orderNumber: string): string {
  const s = String(orderNumber ?? "");
  return s.length <= 4 ? s : `••${s.slice(-4)}`;
}
