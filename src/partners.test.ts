import { describe, expect, it, vi } from "vitest";

// partners.ts imports the DB pool; stub it so this test never touches a database.
vi.mock("./db.js", () => ({ pool: {} }));

const { buildDashboardPayload } = await import("./partners.js");

describe("buildDashboardPayload", () => {
  const partner = {
    id: "ptr_1",
    name: "Rahul",
    email: "rahul@example.com",
    phone: "9876543210",
    upi_id: "rahul@upi",
    notes: "private note",
    dashboard_token: "secret-token",
  };
  const codes = [{ code: "RAHUL10", discount_percent: 10, commission_percent: 15, expires_at: null }];
  // Rows as returned by the dashboard query, plus customer fields that must never leak.
  const commissions = [
    {
      order_amount: 81,
      commission_amount: 12,
      status: "PAID",
      created_at: "2026-11-20T10:00:00Z",
      order_number: "PG-2026-234495",
      promo_code: "RAHUL10",
      customer: { name: "Vibhu", email: "vibhu@example.com", phone: "8368742837" },
      shipping_address: { street: "House 2759", city: "Faridabad" },
    },
    { order_amount: 200, commission_amount: 30, status: "APPROVED", created_at: "2026-11-21", order_number: "PG-2026-111111" },
    { order_amount: 100, commission_amount: 15, status: "PENDING", created_at: "2026-11-22", order_number: "PG-2026-222222" },
    { order_amount: 90, commission_amount: 13, status: "CANCELLED", created_at: "2026-11-23", order_number: "PG-2026-333333" },
  ];

  const payload = buildDashboardPayload(partner, codes, commissions, "https://stickerhub.in/");

  it("contains no customer or private partner data", () => {
    const json = JSON.stringify(payload);
    for (const secret of [
      "Vibhu",
      "vibhu@example.com",
      "8368742837",
      "House 2759",
      "Faridabad",
      "rahul@example.com",
      "9876543210",
      "rahul@upi",
      "private note",
      "secret-token",
      "234495",
    ]) {
      expect(json).not.toContain(secret);
    }
  });

  it("masks order numbers and builds share links", () => {
    expect(payload.orders[0]?.order).toBe("••4495");
    expect(payload.codes[0]?.shareUrl).toBe("https://stickerhub.in/?ref=RAHUL10");
  });

  it("totals by status and excludes cancelled orders from sales", () => {
    expect(payload.totals).toEqual({ orders: 3, sales: 381, pending: 15, approved: 30, paid: 12 });
  });
});
