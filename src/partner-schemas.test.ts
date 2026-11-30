import { describe, expect, it } from "vitest";

import { PartnerSchema, PayoutSchema, PromoCodeSchema } from "./partner-schemas.js";

describe("PromoCodeSchema", () => {
  const valid = { code: " rahul10 ", discountPercent: 10, commissionPercent: 15 };

  it("normalizes the code and fills optional limits with null", () => {
    const parsed = PromoCodeSchema.parse(valid);
    expect(parsed.code).toBe("RAHUL10");
    expect(parsed.maxUses).toBeNull();
    expect(parsed.expiresAt).toBeNull();
    expect(parsed.active).toBe(true);
  });

  it("rejects bad codes and percentages", () => {
    expect(PromoCodeSchema.safeParse({ ...valid, code: "AB" }).success).toBe(false);
    expect(PromoCodeSchema.safeParse({ ...valid, code: "RAHUL-10" }).success).toBe(false);
    expect(PromoCodeSchema.safeParse({ ...valid, discountPercent: 95 }).success).toBe(false);
    expect(PromoCodeSchema.safeParse({ ...valid, commissionPercent: -1 }).success).toBe(false);
    expect(PromoCodeSchema.safeParse({ ...valid, discountPercent: 10.5 }).success).toBe(false);
  });

  it("requires the expiry to be after the start", () => {
    const result = PromoCodeSchema.safeParse({
      ...valid,
      startsAt: "2026-12-10T00:00:00.000Z",
      expiresAt: "2026-12-01T00:00:00.000Z",
    });
    expect(result.success).toBe(false);
  });

  it("parses dates and accepts empty strings as no date", () => {
    const parsed = PromoCodeSchema.parse({ ...valid, startsAt: "", expiresAt: "2026-12-31T18:29:59.000Z" });
    expect(parsed.startsAt).toBeNull();
    expect(parsed.expiresAt).toBeInstanceOf(Date);
  });
});

describe("PartnerSchema", () => {
  it("lowercases email and turns empty optional fields into null", () => {
    const parsed = PartnerSchema.parse({ name: "Rahul", email: "Rahul@Example.com", phone: "", upiId: "" });
    expect(parsed.email).toBe("rahul@example.com");
    expect(parsed.phone).toBeNull();
    expect(parsed.upiId).toBeNull();
  });

  it("accepts an empty email and rejects an invalid one", () => {
    expect(PartnerSchema.parse({ name: "Rahul", email: "" }).email).toBeNull();
    expect(PartnerSchema.safeParse({ name: "Rahul", email: "not-an-email" }).success).toBe(false);
  });
});

describe("PayoutSchema", () => {
  it("only accepts positive whole rupees", () => {
    expect(PayoutSchema.safeParse({ amount: 120 }).success).toBe(true);
    expect(PayoutSchema.safeParse({ amount: 0 }).success).toBe(false);
    expect(PayoutSchema.safeParse({ amount: 12.5 }).success).toBe(false);
  });
});
