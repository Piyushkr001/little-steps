import { eq } from "drizzle-orm";
import { db, type DbClientOrTx } from "../../config/db";
import {
  type BookingPricingSnapshot,
  centerBookingPolicies,
  centers,
} from "../../config/schema";
import type { CareType } from "../../lib/admin/types";
import { AdminAuthError } from "./admin-auth.service";

/**
 * Parses a decimal monetary string (e.g. "125.50" or "18") into exact integer
 * minor units (cents/paise) to completely eliminate floating-point arithmetic drift.
 */
export function parseMoneyToMinorUnits(
  value: string | number | null | undefined,
  fieldName = "amount"
): bigint {
  if (value === null || value === undefined) {
    throw new AdminAuthError(
      "PRICING_RATE_MISSING",
      `Required monetary field '${fieldName}' is not configured.`,
      422
    );
  }

  const normalized = String(value).trim();
  const match = normalized.match(/^(\d+)(?:\.(\d{1,2}))?$/);
  if (!match) {
    throw new AdminAuthError(
      "INVALID_MONETARY_AMOUNT",
      `Monetary field '${fieldName}' must be a non-negative decimal with up to 2 decimal places.`,
      400
    );
  }

  const major = BigInt(match[1]!);
  const minorStr = (match[2] ?? "").padEnd(2, "0");
  const minor = BigInt(minorStr);
  return major * BigInt(100) + minor;
}

/**
 * Formats integer minor units back to a fixed 2-decimal string (e.g. 12550n -> "125.50").
 */
export function formatMinorUnitsToMoney(minorUnits: bigint): string {
  if (minorUnits < BigInt(0)) {
    throw new AdminAuthError(
      "INVALID_MONETARY_AMOUNT",
      "Calculated monetary amount cannot be negative.",
      500
    );
  }
  const major = minorUnits / BigInt(100);
  const minor = minorUnits % BigInt(100);
  return `${major.toString()}.${minor.toString().padStart(2, "0")}`;
}

export interface CalculateBookingQuoteInput {
  centerId: string;
  careType: CareType;
  startTime: Date;
  endTime: Date;
  childrenCount?: number;
}

/**
 * Calculates a decimal-safe itemized price quote strictly from a centre's
 * explicitly approved `center_booking_policies` configuration.
 * Never fabricates rates, currencies, or policies.
 */
export async function calculateBookingQuote(
  input: CalculateBookingQuoteInput,
  executor: DbClientOrTx = db
): Promise<BookingPricingSnapshot> {
  const childrenCount = input.childrenCount ?? 1;
  if (!Number.isInteger(childrenCount) || childrenCount < 1) {
    throw new AdminAuthError(
      "INVALID_CHILDREN_COUNT",
      "childrenCount must be a positive integer.",
      400
    );
  }

  const durationMs = input.endTime.getTime() - input.startTime.getTime();
  if (durationMs <= 0) {
    throw new AdminAuthError(
      "INVALID_TIME_INTERVAL",
      "Booking endTime must be strictly after startTime.",
      400
    );
  }

  const [centerRows, policyRows] = await Promise.all([
    executor
      .select()
      .from(centers)
      .where(eq(centers.id, input.centerId))
      .limit(1),
    executor
      .select()
      .from(centerBookingPolicies)
      .where(eq(centerBookingPolicies.centerId, input.centerId))
      .limit(1),
  ]);

  const center = centerRows[0];
  if (!center) {
    throw new AdminAuthError("CENTER_NOT_FOUND", "Daycare centre not found.", 404);
  }

  const policy = policyRows[0];
  if (!policy) {
    throw new AdminAuthError(
      "CENTER_PRICING_POLICY_NOT_CONFIGURED",
      `No approved booking pricing policy is configured for ${center.name}. Configure centre currency, rates, and cancellation rules before quoting or confirming bookings.`,
      422
    );
  }

  const currency = policy.currency?.trim().toUpperCase();
  if (!currency || !/^[A-Z]{3}$/.test(currency)) {
    throw new AdminAuthError(
      "CENTER_CURRENCY_NOT_CONFIGURED",
      `Centre ${center.name} is missing a valid ISO-4217 currency in its booking policy.`,
      422
    );
  }

  const actualMinutes = Math.ceil(durationMs / 60_000);
  const roundingIncrement = Math.max(1, policy.roundingIncrementMinutes);
  const minimumChargeMinor = parseMoneyToMinorUnits(
    policy.minimumCharge ?? "0.00",
    "minimumCharge"
  );

  let unitRateMinor: bigint;
  let billedUnits: number;
  let billableMinutes: number;
  let unitLabel: string;
  let subtotalMinor: bigint;

  if (input.careType === "HOURLY") {
    if (!policy.hourlyRate) {
      throw new AdminAuthError(
        "CARE_TYPE_RATE_NOT_CONFIGURED",
        `Hourly rate is not configured in the approved pricing policy for ${center.name}.`,
        422
      );
    }
    unitRateMinor = parseMoneyToMinorUnits(policy.hourlyRate, "hourlyRate");
    // Round billable minutes UP to configured rounding increment (e.g., 15 or 30 min)
    billableMinutes =
      Math.ceil(actualMinutes / roundingIncrement) * roundingIncrement;
    // Exact integer arithmetic: (unitRateMinor * billableMinutes + 59) / 60 (half-up via +30)
    const perChildMinor =
      (unitRateMinor * BigInt(billableMinutes) + BigInt(30)) / BigInt(60);
    subtotalMinor = perChildMinor * BigInt(childrenCount);
    billedUnits = Number((billableMinutes / 60).toFixed(2));
    unitLabel = "hour(s)";
  } else if (input.careType === "FULL_DAY") {
    if (!policy.fullDayRate) {
      throw new AdminAuthError(
        "CARE_TYPE_RATE_NOT_CONFIGURED",
        `Full-day rate is not configured in the approved pricing policy for ${center.name}.`,
        422
      );
    }
    unitRateMinor = parseMoneyToMinorUnits(policy.fullDayRate, "fullDayRate");
    billableMinutes = actualMinutes;
    billedUnits = Math.max(1, Math.ceil(actualMinutes / (24 * 60)));
    subtotalMinor =
      unitRateMinor * BigInt(billedUnits) * BigInt(childrenCount);
    unitLabel = "full-day session(s)";
  } else {
    // OVERNIGHT
    if (!policy.overnightRate) {
      throw new AdminAuthError(
        "CARE_TYPE_RATE_NOT_CONFIGURED",
        `Overnight care rate is not configured in the approved pricing policy for ${center.name}.`,
        422
      );
    }
    unitRateMinor = parseMoneyToMinorUnits(
      policy.overnightRate,
      "overnightRate"
    );
    billableMinutes = actualMinutes;
    // Count nights spanned: each up-to-24h overnight span is 1 night
    billedUnits = Math.max(1, Math.ceil(actualMinutes / (24 * 60)));
    subtotalMinor =
      unitRateMinor * BigInt(billedUnits) * BigInt(childrenCount);
    unitLabel = "overnight session(s)";
  }

  const minTotalMinor = minimumChargeMinor * BigInt(childrenCount);
  const minimumChargeApplied = subtotalMinor < minTotalMinor;
  const totalMinor = minimumChargeApplied ? minTotalMinor : subtotalMinor;

  const lineItems: BookingPricingSnapshot["lineItems"] = [
    {
      code: `${input.careType}_BASE`,
      label: `${input.careType.replace(/_/g, " ")} childcare (${billedUnits} ${unitLabel}${childrenCount > 1 ? ` × ${childrenCount} children` : ""})`,
      quantity: billedUnits * childrenCount,
      unitPrice: formatMinorUnitsToMoney(unitRateMinor),
      amount: formatMinorUnitsToMoney(subtotalMinor),
    },
  ];

  if (minimumChargeApplied) {
    const adjustmentMinor = totalMinor - subtotalMinor;
    lineItems.push({
      code: "MINIMUM_CHARGE_ADJUSTMENT",
      label: "Configured minimum booking charge adjustment",
      quantity: 1,
      unitPrice: formatMinorUnitsToMoney(adjustmentMinor),
      amount: formatMinorUnitsToMoney(adjustmentMinor),
    });
  }

  return {
    policyVersion: policy.policyVersion,
    currency,
    careType: input.careType,
    billableMinutes,
    billedUnits,
    unitLabel,
    unitRate: formatMinorUnitsToMoney(unitRateMinor),
    subtotal: formatMinorUnitsToMoney(subtotalMinor),
    minimumCharge: formatMinorUnitsToMoney(minTotalMinor),
    minimumChargeApplied,
    totalAmount: formatMinorUnitsToMoney(totalMinor),
    lineItems,
    quotedAt: new Date().toISOString(),
  };
}
