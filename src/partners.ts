import crypto from "crypto";
import type { Express, Request, RequestHandler, Response } from "express";
import type pg from "pg";

import { pool } from "./db.js";
import {
  ApplyCodeSchema,
  PartnerSchema,
  PayoutSchema,
  PromoCodeSchema,
  firstIssue,
} from "./partner-schemas.js";
import {
  INVALID_CODE_MESSAGE,
  PAID_STATUSES,
  allocatePayout,
  checkCodeRules,
  computeCommission,
  computeDiscount,
  computeTotal,
  isValidCodeFormat,
  mapCodeRow,
  mapPartnerRow,
  maskOrderNumber,
  nextCommissionStatus,
  normalizeCode,
  normalizeEmail,
  normalizePhone,
  type CommissionStatus,
  type CustomerIdentity,
  type PromoCodeRecord,
} from "./promo.js";

type Db = pg.Pool | pg.PoolClient;

const newId = (prefix: string) => `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString("hex")}`;
const newToken = () => crypto.randomBytes(24).toString("base64url");

// ---------------------------------------------------------------------------
// Checkout helpers (used by create-order and payment confirmation)
// ---------------------------------------------------------------------------

export type PromoEvaluation =
  | {
      ok: true;
      code: PromoCodeRecord;
      partnerId: string;
      discount: number;
    }
  | { ok: false; status: number; message: string };

/** Number of paid orders this customer already placed with the code. */
async function usesForCustomer(db: Db, code: string, customer?: CustomerIdentity): Promise<number> {
  const email = normalizeEmail(customer?.email);
  const phone = normalizePhone(customer?.phone);
  if (!email && phone.length !== 10) return 0;

  const res = await db.query(
    `SELECT COUNT(*)::int AS n FROM orders
      WHERE promo_code = $1
        AND status = ANY($2::varchar[])
        AND (
          ($3 <> '' AND LOWER(customer->>'email') = $3)
          OR ($4 <> '' AND RIGHT(REGEXP_REPLACE(COALESCE(customer->>'phone', ''), '\\D', '', 'g'), 10) = $4)
        );`,
    [code, [...PAID_STATUSES], email, phone.length === 10 ? phone : ""]
  );
  return res.rows[0]?.n ?? 0;
}

/**
 * Look up and validate a code for a cart subtotal. Always returns the generic
 * "Invalid or expired code" message when the code does not exist or is inactive.
 */
export async function evaluatePromo(
  db: Db,
  rawCode: string,
  subtotal: number,
  customer?: CustomerIdentity,
  now = new Date()
): Promise<PromoEvaluation> {
  const codeStr = normalizeCode(rawCode);
  if (!isValidCodeFormat(codeStr)) return { ok: false, status: 400, message: INVALID_CODE_MESSAGE };

  const res = await db.query(
    `SELECT c.*, p.id AS p_id, p.email AS p_email, p.phone AS p_phone, p.active AS p_active
       FROM promo_codes c JOIN partners p ON p.id = c.partner_id
      WHERE c.code = $1;`,
    [codeStr]
  );
  const row = res.rows[0];
  const code = row ? mapCodeRow(row) : null;
  const partner = row ? mapPartnerRow({ id: row.p_id, email: row.p_email, phone: row.p_phone, active: row.p_active }) : null;

  const uses = code ? await usesForCustomer(db, code.code, customer) : 0;
  const result = checkCodeRules(code, { subtotal, now, partner, customer, usesForCustomer: uses });
  if (!result.ok || !code || !partner) {
    return { ok: false, status: 400, message: result.ok ? INVALID_CODE_MESSAGE : result.message };
  }

  return { ok: true, code, partnerId: partner.id, discount: computeDiscount(subtotal, code) };
}

/**
 * Inside the payment-confirmation transaction: count the code use and create the
 * PENDING commission. Safe to call more than once (commission is unique per order).
 */
export async function recordPromoUseInTx(client: pg.PoolClient, order: any): Promise<void> {
  if (!order?.promo_code || !order?.partner_id) return;

  const codeRes = await client.query(`SELECT * FROM promo_codes WHERE code = $1 FOR UPDATE;`, [order.promo_code]);
  const codeRow = codeRes.rows[0];

  const inserted = await client.query(
    `INSERT INTO commissions (id, order_id, partner_id, code_id, order_amount, commission_amount, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'PENDING')
     ON CONFLICT (order_id) DO NOTHING
     RETURNING id;`,
    [
      newId("com"),
      order.id,
      order.partner_id,
      codeRow?.id ?? null,
      Math.max(0, Number(order.subtotal) - Number(order.discount_amount ?? 0)),
      computeCommission(Number(order.subtotal) - Number(order.discount_amount ?? 0), Number(order.commission_percent ?? 0)),
    ]
  );

  // Only count the use when this call created the commission (exactly once per order).
  if (inserted.rows.length > 0 && codeRow) {
    const upd = await client.query(
      `UPDATE promo_codes SET uses_count = uses_count + 1, updated_at = NOW() WHERE id = $1 RETURNING uses_count, max_uses;`,
      [codeRow.id]
    );
    const u = upd.rows[0];
    if (u?.max_uses !== null && u?.max_uses !== undefined && u.uses_count > u.max_uses) {
      console.warn(
        `⚠️ Code ${order.promo_code} went over its limit (${u.uses_count}/${u.max_uses}) on paid order ${order.order_number}. Order honoured.`
      );
    }
  }
}

/** Keep the order's commission in sync with an admin status change. */
export async function syncCommissionForOrder(
  client: pg.PoolClient,
  orderId: string,
  orderStatus: string
): Promise<string | undefined> {
  const res = await client.query(`SELECT id, status FROM commissions WHERE order_id = $1 FOR UPDATE;`, [orderId]);
  const row = res.rows[0];
  if (!row) return undefined;

  const { next, warning } = nextCommissionStatus(row.status as CommissionStatus, orderStatus);
  if (next) {
    await client.query(`UPDATE commissions SET status = $1, updated_at = NOW() WHERE id = $2;`, [next, row.id]);
  }
  return warning;
}

/** Recompute a cart subtotal from DB prices (same source as create-order). */
async function subtotalFor(items: { productId: string; quantity: number }[]): Promise<number | null> {
  const merged = new Map<string, number>();
  for (const i of items) merged.set(i.productId, (merged.get(i.productId) || 0) + i.quantity);
  const res = await pool.query(`SELECT id, price FROM products WHERE id = ANY($1::varchar[]);`, [[...merged.keys()]]);
  if (res.rows.length !== merged.size) return null;
  return res.rows.reduce((sum, p) => sum + Number(p.price) * (merged.get(p.id) || 0), 0);
}

// ---------------------------------------------------------------------------
// Serializers
// ---------------------------------------------------------------------------

function serializeCode(r: any) {
  return {
    id: r.id,
    partnerId: r.partner_id,
    code: r.code,
    discountPercent: r.discount_percent,
    commissionPercent: r.commission_percent,
    maxDiscount: r.max_discount,
    minOrder: r.min_order,
    startsAt: r.starts_at,
    expiresAt: r.expires_at,
    maxUses: r.max_uses,
    maxUsesPerCustomer: r.max_uses_per_customer,
    usesCount: r.uses_count,
    active: r.active,
    createdAt: r.created_at,
  };
}

function serializePartner(r: any) {
  return {
    id: r.id,
    name: r.name,
    email: r.email,
    phone: r.phone,
    upiId: r.upi_id,
    notes: r.notes,
    dashboardToken: r.dashboard_token,
    active: r.active,
    createdAt: r.created_at,
    stats: {
      orders: Number(r.orders ?? 0),
      sales: Number(r.sales ?? 0),
      pending: Number(r.pending ?? 0),
      approved: Number(r.approved ?? 0),
      paid: Number(r.paid ?? 0),
    },
  };
}

/** Totals per partner. Cancelled commissions are excluded from orders/sales. */
const STATS_SQL = `
  SELECT partner_id,
         COUNT(*) FILTER (WHERE status <> 'CANCELLED')::int AS orders,
         COALESCE(SUM(order_amount) FILTER (WHERE status <> 'CANCELLED'), 0)::int AS sales,
         COALESCE(SUM(commission_amount) FILTER (WHERE status = 'PENDING'), 0)::int AS pending,
         COALESCE(SUM(commission_amount) FILTER (WHERE status = 'APPROVED'), 0)::int AS approved,
         COALESCE(SUM(commission_amount) FILTER (WHERE status = 'PAID'), 0)::int AS paid
    FROM commissions GROUP BY partner_id`;

/**
 * Public dashboard payload. Built from an explicit allow-list so no customer data
 * (name, email, phone, address) can ever leak through it.
 */
export function buildDashboardPayload(
  partner: any,
  codes: any[],
  commissions: any[],
  shopUrl: string
) {
  const totals = { orders: 0, sales: 0, pending: 0, approved: 0, paid: 0 };
  for (const c of commissions) {
    if (c.status !== "CANCELLED") {
      totals.orders += 1;
      totals.sales += Number(c.order_amount);
    }
    if (c.status === "PENDING") totals.pending += Number(c.commission_amount);
    if (c.status === "APPROVED") totals.approved += Number(c.commission_amount);
    if (c.status === "PAID") totals.paid += Number(c.commission_amount);
  }

  const base = shopUrl.replace(/\/$/, "");
  return {
    name: String(partner.name),
    codes: codes.map((c) => ({
      code: String(c.code),
      discountPercent: Number(c.discount_percent),
      commissionPercent: Number(c.commission_percent),
      expiresAt: c.expires_at ?? null,
      shareUrl: `${base}/?ref=${encodeURIComponent(c.code)}`,
    })),
    totals,
    orders: commissions.slice(0, 100).map((c) => ({
      date: c.created_at,
      order: maskOrderNumber(c.order_number),
      code: c.promo_code ?? null,
      amount: Number(c.order_amount),
      commission: Number(c.commission_amount),
      status: String(c.status),
    })),
  };
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export function registerPartnerRoutes(
  app: Express,
  deps: { requireAdmin: RequestHandler; codeLimiter: RequestHandler; dashboardLimiter: RequestHandler; shopUrl: string }
) {
  const { requireAdmin, codeLimiter, dashboardLimiter, shopUrl } = deps;

  const fail = (res: Response, err: any, label: string) => {
    console.error(`${label}:`, err);
    return res.status(500).json({ success: false, message: "Something went wrong. Please try again." });
  };

  // ---- Public: preview a code at checkout ----
  app.post("/api/checkout/apply-code", codeLimiter, async (req: Request, res: Response) => {
    try {
      const parsed = ApplyCodeSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ success: false, message: INVALID_CODE_MESSAGE });

      const subtotal = await subtotalFor(parsed.data.items);
      if (subtotal === null) {
        return res.status(400).json({ success: false, message: "Some items in your bag are no longer available." });
      }

      const result = await evaluatePromo(pool, parsed.data.code, subtotal, {
        email: parsed.data.email,
        phone: parsed.data.phone,
      });
      if (!result.ok) return res.status(result.status).json({ success: false, message: result.message });

      return res.json({
        success: true,
        data: {
          code: result.code.code,
          discountPercent: result.code.discountPercent,
          discount: result.discount,
          subtotal,
          total: computeTotal(subtotal, result.discount, 0),
        },
      });
    } catch (err) {
      return fail(res, err, "Apply code error");
    }
  });

  // ---- Public: partner dashboard by secret token ----
  app.get("/api/partner/:token", dashboardLimiter, async (req: Request, res: Response) => {
    try {
      const token = String(req.params.token || "");
      const notFound = () => res.status(404).json({ success: false, message: "This partner link is not valid." });
      if (token.length < 20 || token.length > 64) return notFound();

      const pRes = await pool.query(`SELECT * FROM partners WHERE dashboard_token = $1 AND active = TRUE;`, [token]);
      const partner = pRes.rows[0];
      if (!partner) return notFound();

      const [codes, commissions] = await Promise.all([
        pool.query(`SELECT * FROM promo_codes WHERE partner_id = $1 AND active = TRUE ORDER BY created_at;`, [partner.id]),
        pool.query(
          `SELECT c.order_amount, c.commission_amount, c.status, c.created_at, o.order_number, o.promo_code
             FROM commissions c JOIN orders o ON o.id = c.order_id
            WHERE c.partner_id = $1
            ORDER BY c.created_at DESC;`,
          [partner.id]
        ),
      ]);

      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Robots-Tag", "noindex, nofollow");
      return res.json({ success: true, data: buildDashboardPayload(partner, codes.rows, commissions.rows, shopUrl) });
    } catch (err) {
      return fail(res, err, "Partner dashboard error");
    }
  });

  // ---- Admin: partners ----
  app.get("/api/admin/partners", requireAdmin, async (_req: Request, res: Response) => {
    try {
      const result = await pool.query(
        `SELECT p.*, s.orders, s.sales, s.pending, s.approved, s.paid,
                (SELECT COALESCE(json_agg(c.code ORDER BY c.created_at), '[]'::json) FROM promo_codes c WHERE c.partner_id = p.id) AS codes
           FROM partners p LEFT JOIN (${STATS_SQL}) s ON s.partner_id = p.id
          ORDER BY p.created_at DESC;`
      );
      return res.json({
        success: true,
        data: result.rows.map((r) => ({ ...serializePartner(r), codes: r.codes ?? [] })),
      });
    } catch (err) {
      return fail(res, err, "List partners error");
    }
  });

  app.post("/api/admin/partners", requireAdmin, async (req: Request, res: Response) => {
    try {
      const parsed = PartnerSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ success: false, message: firstIssue(parsed.error) });
      const p = parsed.data;
      const result = await pool.query(
        `INSERT INTO partners (id, name, email, phone, upi_id, notes, dashboard_token, active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *;`,
        [newId("ptr"), p.name, p.email, p.phone, p.upiId, p.notes, newToken(), p.active]
      );
      return res.status(201).json({ success: true, data: serializePartner(result.rows[0]) });
    } catch (err) {
      return fail(res, err, "Create partner error");
    }
  });

  app.put("/api/admin/partners/:id", requireAdmin, async (req: Request, res: Response) => {
    try {
      const parsed = PartnerSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ success: false, message: firstIssue(parsed.error) });
      const p = parsed.data;
      const result = await pool.query(
        `UPDATE partners SET name = $1, email = $2, phone = $3, upi_id = $4, notes = $5, active = $6, updated_at = NOW()
          WHERE id = $7 RETURNING *;`,
        [p.name, p.email, p.phone, p.upiId, p.notes, p.active, req.params.id]
      );
      if (result.rows.length === 0) return res.status(404).json({ success: false, message: "Partner not found" });
      return res.json({ success: true, data: serializePartner(result.rows[0]) });
    } catch (err) {
      return fail(res, err, "Update partner error");
    }
  });

  app.post("/api/admin/partners/:id/regenerate-link", requireAdmin, async (req: Request, res: Response) => {
    try {
      const result = await pool.query(
        `UPDATE partners SET dashboard_token = $1, updated_at = NOW() WHERE id = $2 RETURNING *;`,
        [newToken(), req.params.id]
      );
      if (result.rows.length === 0) return res.status(404).json({ success: false, message: "Partner not found" });
      return res.json({ success: true, data: serializePartner(result.rows[0]) });
    } catch (err) {
      return fail(res, err, "Regenerate link error");
    }
  });

  app.get("/api/admin/partners/:id", requireAdmin, async (req: Request, res: Response) => {
    try {
      const pRes = await pool.query(
        `SELECT p.*, s.orders, s.sales, s.pending, s.approved, s.paid
           FROM partners p LEFT JOIN (${STATS_SQL}) s ON s.partner_id = p.id
          WHERE p.id = $1;`,
        [req.params.id]
      );
      if (pRes.rows.length === 0) return res.status(404).json({ success: false, message: "Partner not found" });

      const [codes, commissions, payouts] = await Promise.all([
        pool.query(`SELECT * FROM promo_codes WHERE partner_id = $1 ORDER BY created_at DESC;`, [req.params.id]),
        pool.query(
          `SELECT c.*, o.order_number, o.status AS order_status, o.promo_code, o.discount_amount, o.total_amount
             FROM commissions c JOIN orders o ON o.id = c.order_id
            WHERE c.partner_id = $1 ORDER BY c.created_at DESC;`,
          [req.params.id]
        ),
        pool.query(`SELECT * FROM payouts WHERE partner_id = $1 ORDER BY paid_at DESC;`, [req.params.id]),
      ]);

      return res.json({
        success: true,
        data: {
          partner: serializePartner(pRes.rows[0]),
          codes: codes.rows.map(serializeCode),
          commissions: commissions.rows.map((c) => ({
            id: c.id,
            orderId: c.order_id,
            orderNumber: c.order_number,
            orderStatus: c.order_status,
            code: c.promo_code,
            orderAmount: c.order_amount,
            commissionAmount: c.commission_amount,
            status: c.status,
            payoutId: c.payout_id,
            createdAt: c.created_at,
          })),
          payouts: payouts.rows.map((p) => ({
            id: p.id,
            amount: p.amount,
            method: p.method,
            reference: p.reference,
            note: p.note,
            paidAt: p.paid_at,
          })),
        },
      });
    } catch (err) {
      return fail(res, err, "Partner detail error");
    }
  });

  // ---- Admin: codes ----
  app.post("/api/admin/partners/:id/codes", requireAdmin, async (req: Request, res: Response) => {
    try {
      const parsed = PromoCodeSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ success: false, message: firstIssue(parsed.error) });
      const c = parsed.data;

      const partner = await pool.query(`SELECT id FROM partners WHERE id = $1;`, [req.params.id]);
      if (partner.rows.length === 0) return res.status(404).json({ success: false, message: "Partner not found" });

      const result = await pool.query(
        `INSERT INTO promo_codes (id, partner_id, code, discount_percent, commission_percent, max_discount, min_order,
                                  starts_at, expires_at, max_uses, max_uses_per_customer, active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *;`,
        [
          newId("code"),
          req.params.id,
          c.code,
          c.discountPercent,
          c.commissionPercent,
          c.maxDiscount,
          c.minOrder,
          c.startsAt,
          c.expiresAt,
          c.maxUses,
          c.maxUsesPerCustomer,
          c.active,
        ]
      );
      return res.status(201).json({ success: true, data: serializeCode(result.rows[0]) });
    } catch (err: any) {
      if (err?.code === "23505") {
        return res.status(409).json({ success: false, message: "This code already exists. Choose a different code." });
      }
      return fail(res, err, "Create code error");
    }
  });

  app.put("/api/admin/codes/:id", requireAdmin, async (req: Request, res: Response) => {
    try {
      const parsed = PromoCodeSchema.safeParse(req.body);
      if (!parsed.success) return res.status(400).json({ success: false, message: firstIssue(parsed.error) });
      const c = parsed.data;

      const existing = await pool.query(`SELECT code FROM promo_codes WHERE id = $1;`, [req.params.id]);
      if (existing.rows.length === 0) return res.status(404).json({ success: false, message: "Code not found" });

      // Renaming a code that orders already reference would break usage limits and reports.
      if (existing.rows[0].code !== c.code) {
        const used = await pool.query(`SELECT 1 FROM orders WHERE promo_code = $1 LIMIT 1;`, [existing.rows[0].code]);
        if (used.rows.length > 0) {
          return res.status(409).json({
            success: false,
            message: "This code is already used in orders, so it can't be renamed. Create a new code instead.",
          });
        }
      }

      const result = await pool.query(
        `UPDATE promo_codes
            SET code = $1, discount_percent = $2, commission_percent = $3, max_discount = $4, min_order = $5,
                starts_at = $6, expires_at = $7, max_uses = $8, max_uses_per_customer = $9, active = $10, updated_at = NOW()
          WHERE id = $11 RETURNING *;`,
        [
          c.code,
          c.discountPercent,
          c.commissionPercent,
          c.maxDiscount,
          c.minOrder,
          c.startsAt,
          c.expiresAt,
          c.maxUses,
          c.maxUsesPerCustomer,
          c.active,
          req.params.id,
        ]
      );
      return res.json({ success: true, data: serializeCode(result.rows[0]) });
    } catch (err: any) {
      if (err?.code === "23505") {
        return res.status(409).json({ success: false, message: "This code already exists. Choose a different code." });
      }
      return fail(res, err, "Update code error");
    }
  });

  app.delete("/api/admin/codes/:id", requireAdmin, async (req: Request, res: Response) => {
    try {
      const existing = await pool.query(`SELECT code FROM promo_codes WHERE id = $1;`, [req.params.id]);
      if (existing.rows.length === 0) return res.status(404).json({ success: false, message: "Code not found" });

      const used = await pool.query(`SELECT 1 FROM orders WHERE promo_code = $1 LIMIT 1;`, [existing.rows[0].code]);
      if (used.rows.length > 0) {
        return res.status(409).json({
          success: false,
          message: "This code is already used in orders, so it can't be deleted. Turn it off (inactive) instead.",
        });
      }

      await pool.query(`DELETE FROM promo_codes WHERE id = $1;`, [req.params.id]);
      return res.json({ success: true, message: "Code deleted" });
    } catch (err) {
      return fail(res, err, "Delete code error");
    }
  });

  // ---- Admin: payouts ----
  app.post("/api/admin/partners/:id/payouts", requireAdmin, async (req: Request, res: Response) => {
    const parsed = PayoutSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ success: false, message: firstIssue(parsed.error) });
    const p = parsed.data;

    const client = await pool.connect();
    try {
      await client.query("BEGIN;");

      const partner = await client.query(`SELECT id FROM partners WHERE id = $1 FOR UPDATE;`, [req.params.id]);
      if (partner.rows.length === 0) {
        await client.query("ROLLBACK;");
        return res.status(404).json({ success: false, message: "Partner not found" });
      }

      const approved = await client.query(
        `SELECT id, commission_amount FROM commissions
          WHERE partner_id = $1 AND status = 'APPROVED'
          ORDER BY created_at ASC, id ASC FOR UPDATE;`,
        [req.params.id]
      );
      const allocation = allocatePayout(
        approved.rows.map((r) => ({ id: r.id, amount: Number(r.commission_amount) })),
        p.amount
      );
      if (!allocation.ok) {
        await client.query("ROLLBACK;");
        return res.status(400).json({ success: false, message: allocation.message });
      }

      const payoutId = newId("pay");
      await client.query(
        `INSERT INTO payouts (id, partner_id, amount, method, reference, note) VALUES ($1, $2, $3, $4, $5, $6);`,
        [payoutId, req.params.id, p.amount, p.method, p.reference, p.note]
      );
      await client.query(
        `UPDATE commissions SET status = 'PAID', payout_id = $1, updated_at = NOW() WHERE id = ANY($2::varchar[]);`,
        [payoutId, allocation.ids]
      );

      await client.query("COMMIT;");
      return res.status(201).json({
        success: true,
        message: `Payout of ₹${p.amount} recorded for ${allocation.ids.length} order(s).`,
        data: { id: payoutId, commissions: allocation.ids.length },
      });
    } catch (err) {
      await client.query("ROLLBACK;").catch(() => undefined);
      return fail(res, err, "Record payout error");
    } finally {
      client.release();
    }
  });
}
