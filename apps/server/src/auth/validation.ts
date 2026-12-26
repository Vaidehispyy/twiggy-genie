import { z } from "zod";
import { rupeesToPaise } from "../db/catalogue.js";
import {
  DIET_VALUES,
  SUPPORTED_CITIES,
  normalizeAllergens,
  normalizeCity,
} from "../domain/constants.js";

const citySchema = z
  .string()
  .trim()
  .min(1, "city is required")
  .transform((value, ctx) => {
    const canonical = normalizeCity(value);
    if (!canonical) {
      ctx.addIssue({
        code: "custom",
        message: `city must be one of: ${SUPPORTED_CITIES.join(", ")}`,
      });
      return z.NEVER;
    }
    return canonical;
  });

const dietSchema = z.enum(DIET_VALUES, {
  error: `diet must be one of: ${DIET_VALUES.join(", ")}`,
});

const allergensSchema = z
  .array(z.string().trim().min(1, "allergen entries must be non-empty strings"))
  .transform(normalizeAllergens);

const budgetRupeesToPaiseSchema = z
  .number({ error: "budget must be a positive number in rupees" })
  .finite("budget must be finite")
  .positive("budget must be greater than 0")
  .transform((rupees, ctx) => {
    try {
      return rupeesToPaise(rupees);
    } catch (err) {
      ctx.addIssue({
        code: "custom",
        message: err instanceof Error ? err.message : "invalid budget",
      });
      return z.NEVER;
    }
  });

const optionalTrimmedString = (field: string) =>
  z
    .string({ error: `${field} must be a string` })
    .trim()
    .transform((value) => (value.length > 0 ? value : null));

export const signupSchema = z.object({
  email: z.string().trim().email("valid email is required").transform((v) => v.toLowerCase()),
  password: z.string().min(8, "password must be at least 8 characters").max(128),
  name: optionalTrimmedString("name").nullable().optional(),
  address: optionalTrimmedString("address").nullable().optional(),
  city: citySchema,
  diet: dietSchema,
  allergens: allergensSchema.default([]),
  budget: budgetRupeesToPaiseSchema.nullable().optional(),
});

export const loginSchema = z.object({
  email: z.string().trim().email("valid email is required").transform((v) => v.toLowerCase()),
  password: z.string().min(1, "password is required"),
});

export const updateProfileSchema = z
  .object({
    name: optionalTrimmedString("name").nullable().optional(),
    address: optionalTrimmedString("address").nullable().optional(),
    city: citySchema.optional(),
    diet: dietSchema.optional(),
    allergens: allergensSchema.optional(),
    budget: budgetRupeesToPaiseSchema.nullable().optional(),
  })
  .refine((data) => Object.keys(data).length > 0, {
    message: "Provide at least one profile field to update",
  });

/** Organizer eval contract: {"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500} */
export const evalTokenSchema = z.object({
  diet: dietSchema,
  allergens: allergensSchema,
  city: citySchema,
  budget: budgetRupeesToPaiseSchema.nullable().optional(),
});

export function formatZodError(error: z.ZodError) {
  return {
    error: "Validation failed",
    details: error.issues.map((issue) => ({
      field: issue.path.join(".") || "body",
      message: issue.message,
    })),
  };
}
