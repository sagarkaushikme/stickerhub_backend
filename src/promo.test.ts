import { describe, expect, it } from "vitest";

import {
  INVALID_CODE_MESSAGE,
  allocatePayout,
  checkCodeRules,
  computeCommission,
  computeDiscount,
  computeTotal,
  isValidCodeFormat,
  maskOrderNumber,
  nextCommissionStatus,
  normalizeCode,
  normalizePhone,
  type PartnerRecord,
  type PromoCodeRecord,
} from "./promo.js";

const NOW = new Date("2026-11-30T12:00:00Z");

function code(overrides: Partial<PromoCodeRecord> = {}): PromoCodeRecord {
  return {
    id: "c1",
    partnerId: "p1",
    code: "RAHUL10",
    discountPercent: 10,
    commissionPercent: 15,
    maxDiscount: null,
    minOrder: null,
    startsAt: null,
    expiresAt: null,
    maxUses: null,
    maxUsesPerCustomer: null,
    usesCount: 0,
    active: true,
    ...overrides,
  };
}

const partner: PartnerRecord = { id: "p1", email: "Rahul@Example.com", phone: "+91 98765 43210", active: true };

describe("normalizeCode", () => {
  it("trims, removes spaces and uppercases", () => {
    expect(normalizeCode("  rahul 10 ")).toBe("RAHUL10");
    expect(normalizeCode(undefined)).toBe("");
  });

  it("validates the format", () => {
    expect(isValidCodeFormat("RAHUL10")).toBe(true);
    expect(isValidCodeFormat("AB")).toBe(false);
    expect(isValidCodeFormat("RAHUL-10")).toBe(false);
    expect(isValidCodeFormat("A".repeat(21))).toBe(false);
  });

  it("normalizes phone numbers to the last 10 digits", () => {
    expect(normalizePhone("+91 98765-43210")).toBe("9876543210");
    expect(normalizePhone("9876543210")).toBe("9876543210");
  });
});

describe("money math", () => {
  it("floors the discount", () => {
    expect(computeDiscount(89, code())).toBe(8);
    expect(computeDiscount(99, code({ discountPercent: 15 }))).toBe(14);
  });

  it("caps the discount at max_discount", () => {
    expect(computeDiscount(1000, code({ discountPercent: 20, maxDiscount: 50 }))).toBe(50);
  });

  it("always leaves at least ₹1 to pay", () => {
    expect(computeDiscount(10, code({ discountPercent: 100 }))).toBe(9);
    expect(computeTotal(10, 9, 0)).toBe(1);
    expect(computeTotal(5, 10, 0)).toBe(1);
  });

  it("adds shipping to the total", () => {
    expect(computeTotal(89, 8, 40)).toBe(121);
  });

  it("computes commission on the discounted amount", () => {
    expect(computeCommission(81, 15)).toBe(12);
    expect(computeCommission(0, 15)).toBe(0);
  });
});

describe("checkCodeRules", () => {
  const base = { subtotal: 200, now: NOW, partner };

  it("accepts a valid code", () => {
    expect(checkCodeRules(code(), base)).toEqual({ ok: true });
  });

  it("uses one generic message for missing, inactive, expired and future codes", () => {
    const cases = [
      checkCodeRules(null, base),
      checkCodeRules(code({ active: false }), base),
      checkCodeRules(code(), { ...base, partner: { ...partner, active: false } }),
      checkCodeRules(code({ expiresAt: new Date("2026-11-01") }), base),
      checkCodeRules(code({ startsAt: new Date("2026-12-25") }), base),
    ];
    for (const result of cases) {
      expect(result).toEqual({ ok: false, reason: "INVALID", message: INVALID_CODE_MESSAGE });
    }
  });

  it("tells the customer how much more to add for the minimum order", () => {
    const result = checkCodeRules(code({ minOrder: 299 }), base);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe("MIN_ORDER");
      expect(result.message).toContain("₹99");
    }
  });

  it("enforces the total usage limit", () => {
    const result = checkCodeRules(code({ maxUses: 5, usesCount: 5 }), base);
    expect(result.ok === false && result.reason).toBe("LIMIT_REACHED");
  });

  it("enforces the per-customer limit", () => {
    const c = code({ maxUsesPerCustomer: 1 });
    expect(checkCodeRules(c, { ...base, usesForCustomer: 0 }).ok).toBe(true);
    const result = checkCodeRules(c, { ...base, usesForCustomer: 1 });
    expect(result.ok === false && result.reason).toBe("CUSTOMER_LIMIT");
  });

  it("blocks the partner from using their own code (email or phone)", () => {
    const byEmail = checkCodeRules(code(), { ...base, customer: { email: " rahul@example.COM " } });
    const byPhone = checkCodeRules(code(), { ...base, customer: { phone: "9876543210" } });
    expect(byEmail.ok === false && byEmail.reason).toBe("SELF_REFERRAL");
    expect(byPhone.ok === false && byPhone.reason).toBe("SELF_REFERRAL");
    expect(checkCodeRules(code(), { ...base, customer: { email: "someone@else.com", phone: "9000000000" } }).ok).toBe(true);
  });
});

describe("nextCommissionStatus", () => {
  it("approves on delivery and cancels on cancellation", () => {
    expect(nextCommissionStatus("PENDING", "DELIVERED").next).toBe("APPROVED");
    expect(nextCommissionStatus("PENDING", "CANCELLED").next).toBe("CANCELLED");
    expect(nextCommissionStatus("APPROVED", "SHIPPED").next).toBe("PENDING");
    expect(nextCommissionStatus("PENDING", "SHIPPED").next).toBeNull();
  });

  it("never changes a paid commission, and warns on cancellation", () => {
    expect(nextCommissionStatus("PAID", "DELIVERED")).toEqual({ next: null });
    const cancelled = nextCommissionStatus("PAID", "CANCELLED");
    expect(cancelled.next).toBeNull();
    expect(cancelled.warning).toBeTruthy();
  });
});

describe("allocatePayout", () => {
  const approved = [
    { id: "a", amount: 12 },
    { id: "b", amount: 30 },
    { id: "c", amount: 8 },
  ];

  it("pays whole commissions oldest first", () => {
    expect(allocatePayout(approved, 42)).toEqual({ ok: true, ids: ["a", "b"] });
    expect(allocatePayout(approved, 50)).toEqual({ ok: true, ids: ["a", "b", "c"] });
  });

  it("rejects amounts that split a commission, with a hint", () => {
    const result = allocatePayout(approved, 20);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("₹12 or ₹42");
  });

  it("rejects more than the balance and non-positive amounts", () => {
    expect(allocatePayout(approved, 51).ok).toBe(false);
    expect(allocatePayout(approved, 0).ok).toBe(false);
    expect(allocatePayout(approved, 10.5).ok).toBe(false);
  });
});

describe("maskOrderNumber", () => {
  it("keeps only the last 4 characters", () => {
    expect(maskOrderNumber("PG-2026-234495")).toBe("••4495");
  });
});
