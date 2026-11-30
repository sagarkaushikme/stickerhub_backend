import { z } from "zod";

import { CODE_PATTERN, normalizeCode } from "./promo.js";

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .nullable()
    .optional()
    .transform((v) => (v ? v : null));

export const PartnerSchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters").max(255),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .email("Invalid email")
    .nullable()
    .optional()
    .or(z.literal("").transform(() => null))
    .transform((v) => (v ? v : null)),
  phone: optionalText(20),
  upiId: optionalText(255),
  notes: optionalText(2000),
  active: z.boolean().optional().default(true),
});

const optionalInt = (min: number, max?: number) => {
  let s = z.number().int().min(min);
  if (max !== undefined) s = s.max(max);
  return s.nullable().optional().transform((v) => (v === undefined ? null : v));
};

const optionalDate = z
  .string()
  .datetime({ offset: true, message: "Invalid date" })
  .nullable()
  .optional()
  .or(z.literal("").transform(() => null))
  .transform((v) => (v ? new Date(v) : null));

export const PromoCodeSchema = z
  .object({
    code: z
      .string()
      .transform((v) => normalizeCode(v))
      .refine((v) => CODE_PATTERN.test(v), "Code must be 3–20 letters/numbers (no spaces or symbols)"),
    discountPercent: z.number().int().min(0, "Discount must be 0–90%").max(90, "Discount must be 0–90%"),
    commissionPercent: z.number().int().min(0, "Commission must be 0–90%").max(90, "Commission must be 0–90%"),
    maxDiscount: optionalInt(1),
    minOrder: optionalInt(1),
    startsAt: optionalDate,
    expiresAt: optionalDate,
    maxUses: optionalInt(1),
    maxUsesPerCustomer: optionalInt(1),
    active: z.boolean().optional().default(true),
  })
  .refine((v) => !(v.startsAt && v.expiresAt) || v.expiresAt > v.startsAt, {
    message: "Expiry must be after the start date",
    path: ["expiresAt"],
  });

export const PayoutSchema = z.object({
  amount: z.number().int("Amount must be whole rupees").positive("Amount must be more than 0"),
  method: z.string().trim().min(2).max(64).default("UPI"),
  reference: optionalText(255),
  note: optionalText(2000),
});

export const ApplyCodeSchema = z.object({
  code: z.string().max(64),
  items: z
    .array(z.object({ productId: z.string().max(64), quantity: z.number().int().positive().max(20) }))
    .min(1)
    .max(50),
  email: z.string().max(255).optional().nullable(),
  phone: z.string().max(20).optional().nullable(),
});

/** Turn the first zod issue into a readable message. */
export function firstIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "Invalid data";
  const field = issue.path.join(".");
  return field && !issue.message.toLowerCase().includes(field.toLowerCase())
    ? `${field}: ${issue.message}`
    : issue.message;
}
