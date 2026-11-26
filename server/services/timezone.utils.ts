import { AdminAuthError } from "./admin-auth.service";

export interface ZonedLocalDateTimeParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  dayOfWeek: number; // 0 (Sun) .. 6 (Sat)
  hour: number; // 0..23
  minute: number; // 0..59
  second: number; // 0..59
  dateKey: string; // YYYY-MM-DD
  minutesSinceMidnight: number; // 0..1439
}

export interface LocalDaySegment {
  dateKey: string;
  year: number;
  month: number;
  day: number;
  dayOfWeek: number; // 0..6
  segmentStartUtc: Date;
  segmentEndUtc: Date;
  localStartMinutes: number; // 0..1439
  localEndMinutes: number; // 1..1440 (1440 represents end of local calendar day)
  spansToMidnight: boolean;
}

const WEEKDAY_TO_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const DAY_INDEX_TO_LEGACY_KEY: readonly string[] = [
  "sun",
  "mon",
  "tue",
  "wed",
  "thu",
  "fri",
  "sat",
];

const DAY_INDEX_TO_LONG_KEY: readonly string[] = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];

export function getLegacyDayKeys(dayOfWeek: number): [string, string] {
  const idx = ((dayOfWeek % 7) + 7) % 7;
  return [DAY_INDEX_TO_LEGACY_KEY[idx]!, DAY_INDEX_TO_LONG_KEY[idx]!];
}

/**
 * Validates whether a string is a recognized IANA timezone identifier
 * (e.g. "America/New_York", "Asia/Kolkata", "UTC") using Intl.DateTimeFormat.
 * Rejects bare abbreviations like "EST" or "IST" unless they are valid canonical zones,
 * and rejects numeric offsets.
 */
export function isValidIanaTimeZone(timeZone: string | null | undefined): boolean {
  if (!timeZone || typeof timeZone !== "string") return false;
  const trimmed = timeZone.trim();
  if (trimmed.length < 3 || trimmed.length > 100) return false;
  if (/^[+-]\d/.test(trimmed)) return false;
  if (trimmed !== "UTC" && !trimmed.includes("/")) return false;

  try {
    const formatter = new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
    const resolved = formatter.resolvedOptions().timeZone;
    return Boolean(resolved);
  } catch {
    return false;
  }
}

export function assertValidCenterTimeZone(
  timeZone: string | null | undefined,
  centerName?: string
): string {
  if (!timeZone || !isValidIanaTimeZone(timeZone)) {
    throw new AdminAuthError(
      "CENTER_TIMEZONE_NOT_CONFIGURED",
      `Daycare centre${centerName ? ` (${centerName})` : ""} does not have a valid IANA timezone configured. Configure an explicit IANA timezone (e.g. "America/New_York" or "Asia/Kolkata") before evaluating schedules or confirming bookings.`,
      422
    );
  }
  return timeZone.trim();
}

export function parseHhmmToMinutes(hhmm: string): number {
  const match = hhmm.trim().match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!match) {
    throw new AdminAuthError(
      "INVALID_TIME_FORMAT",
      `Time "${hhmm}" must be formatted as HH:MM (00:00–23:59).`,
      400
    );
  }
  return Number(match[1]) * 60 + Number(match[2]);
}

export function formatMinutesToHhmm(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(1440, Math.floor(totalMinutes)));
  if (clamped === 1440) return "24:00";
  const hours = Math.floor(clamped / 60);
  const mins = clamped % 60;
  return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}`;
}

/**
 * Extracts local wall-clock calendar components of a UTC instant in an IANA timezone.
 * Never depends on the host server machine's local timezone.
 */
export function utcToZonedParts(
  utcDate: Date,
  timeZone: string
): ZonedLocalDateTimeParts {
  const tz = assertValidCenterTimeZone(timeZone);
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });

  const parts = formatter.formatToParts(utcDate);
  const map = new Map<string, string>();
  for (const part of parts) {
    map.set(part.type, part.value);
  }

  const year = Number(map.get("year"));
  const month = Number(map.get("month"));
  const day = Number(map.get("day"));
  const rawHour = Number(map.get("hour"));
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(map.get("minute"));
  const second = Number(map.get("second"));
  const weekdayStr = map.get("weekday") || "Sun";
  const dayOfWeek = WEEKDAY_TO_INDEX[weekdayStr] ?? 0;

  return {
    year,
    month,
    day,
    dayOfWeek,
    hour,
    minute,
    second,
    dateKey: `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`,
    minutesSinceMidnight: hour * 60 + minute,
  };
}

/**
 * Computes timezone offset in milliseconds (localWallAsUtc - actualUtc) at a UTC instant.
 */
export function getTimeZoneOffsetMs(utcDate: Date, timeZone: string): number {
  const parts = utcToZonedParts(utcDate, timeZone);
  const asUtcMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    0
  );
  const utcFloorSec = Math.floor(utcDate.getTime() / 1000) * 1000;
  return asUtcMs - utcFloorSec;
}

export interface LocalWallTimeResolution {
  utcDate: Date;
  ambiguous: boolean;
  alternativeUtcDates: Date[];
}

/**
 * Safely converts a local wall-clock date/time in an IANA timezone to a UTC Date.
 * - Rejects nonexistent spring-forward DST gap times with `INVALID_LOCAL_TIME_DST_GAP` (400).
 * - Detects ambiguous fall-back DST repeated times and supports explicit disambiguation
 *   (`"earlier" | "later" | "reject"`).
 */
export function localWallTimeToUtc(params: {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number; // 0..23
  minute: number; // 0..59
  second?: number;
  timeZone: string;
  onAmbiguous?: "earlier" | "later" | "reject";
}): LocalWallTimeResolution {
  const tz = assertValidCenterTimeZone(params.timeZone);
  const second = params.second ?? 0;

  // Validate calendar date does not silently overflow (e.g. Feb 30)
  const checkCal = new Date(
    Date.UTC(params.year, params.month - 1, params.day, 0, 0, 0)
  );
  if (
    checkCal.getUTCFullYear() !== params.year ||
    checkCal.getUTCMonth() + 1 !== params.month ||
    checkCal.getUTCDate() !== params.day
  ) {
    throw new AdminAuthError(
      "INVALID_CALENDAR_DATE",
      `Calendar date ${params.year}-${params.month}-${params.day} does not exist.`,
      400
    );
  }

  const targetWallMs = Date.UTC(
    params.year,
    params.month - 1,
    params.day,
    params.hour,
    params.minute,
    second,
    0
  );

  // Probe surrounding offsets (-4h, 0h, +4h) to capture both pre-DST and post-DST offsets
  const probeInstants = [
    new Date(targetWallMs - 14 * 3600_000),
    new Date(targetWallMs - 4 * 3600_000),
    new Date(targetWallMs),
    new Date(targetWallMs + 4 * 3600_000),
    new Date(targetWallMs + 14 * 3600_000),
  ];

  const uniqueOffsets = new Set<number>();
  for (const probe of probeInstants) {
    uniqueOffsets.add(getTimeZoneOffsetMs(probe, tz));
  }

  const matchingUtcMs: number[] = [];
  for (const offsetMs of uniqueOffsets) {
    const candidateMs = targetWallMs - offsetMs;
    const roundTrip = utcToZonedParts(new Date(candidateMs), tz);
    if (
      roundTrip.year === params.year &&
      roundTrip.month === params.month &&
      roundTrip.day === params.day &&
      roundTrip.hour === params.hour &&
      roundTrip.minute === params.minute &&
      roundTrip.second === second
    ) {
      if (!matchingUtcMs.includes(candidateMs)) {
        matchingUtcMs.push(candidateMs);
      }
    }
  }

  matchingUtcMs.sort((a, b) => a - b);

  if (matchingUtcMs.length === 0) {
    throw new AdminAuthError(
      "INVALID_LOCAL_TIME_DST_GAP",
      `Local time ${String(params.year).padStart(4, "0")}-${String(params.month).padStart(2, "0")}-${String(params.day).padStart(2, "0")} ${String(params.hour).padStart(2, "0")}:${String(params.minute).padStart(2, "0")} does not exist in timezone ${tz} due to a daylight-saving spring-forward transition.`,
      400
    );
  }

  const ambiguous = matchingUtcMs.length > 1;
  const strategy = params.onAmbiguous ?? "earlier";

  if (ambiguous && strategy === "reject") {
    throw new AdminAuthError(
      "AMBIGUOUS_LOCAL_TIME_DST_FALLBACK",
      `Local time ${String(params.year).padStart(4, "0")}-${String(params.month).padStart(2, "0")}-${String(params.day).padStart(2, "0")} ${String(params.hour).padStart(2, "0")}:${String(params.minute).padStart(2, "0")} occurs twice in timezone ${tz} due to a daylight-saving fall-back transition. Provide an explicit UTC instant or ISO offset.`,
      400
    );
  }

  const chosenMs =
    ambiguous && strategy === "later"
      ? matchingUtcMs[matchingUtcMs.length - 1]!
      : matchingUtcMs[0]!;

  return {
    utcDate: new Date(chosenMs),
    ambiguous,
    alternativeUtcDates: matchingUtcMs.map((ms) => new Date(ms)),
  };
}

/**
 * Adds `days` calendar days to a YYYY-MM-DD triple without timezone drift.
 */
export function addCalendarDays(
  year: number,
  month: number,
  day: number,
  deltaDays: number
): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays, 12, 0, 0));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

/**
 * Computes the UTC instant for the start of a local calendar day (00:00 local,
 * or earliest valid minute if midnight itself is a DST spring-forward gap like Brazil/Chile).
 */
export function getLocalMidnightUtc(
  year: number,
  month: number,
  day: number,
  timeZone: string
): Date {
  for (const candidateHour of [0, 1]) {
    try {
      return localWallTimeToUtc({
        year,
        month,
        day,
        hour: candidateHour,
        minute: 0,
        second: 0,
        timeZone,
        onAmbiguous: "earlier",
      }).utcDate;
    } catch (err) {
      if (
        err instanceof AdminAuthError &&
        err.code === "INVALID_LOCAL_TIME_DST_GAP"
      ) {
        continue;
      }
      throw err;
    }
  }
  // Fallback safety
  return new Date(Date.UTC(year, month - 1, day, 0, 0, 0));
}

/**
 * Decomposes a half-open UTC interval `[startUtc, endUtc)` into per-local-calendar-day
 * segments in the centre's IANA timezone. Accurately handles cross-midnight overnight
 * intervals, month/year boundaries, and DST 23-hour/25-hour days.
 */
export function decomposeIntervalAcrossLocalDays(
  startUtc: Date,
  endUtc: Date,
  timeZone: string
): LocalDaySegment[] {
  const tz = assertValidCenterTimeZone(timeZone);
  if (endUtc.getTime() <= startUtc.getTime()) {
    throw new AdminAuthError(
      "INVALID_TIME_INTERVAL",
      "Booking endTime must be strictly after startTime.",
      400
    );
  }

  const segments: LocalDaySegment[] = [];
  let cursorMs = startUtc.getTime();
  const endMs = endUtc.getTime();
  let safetyGuard = 0;

  while (cursorMs < endMs && safetyGuard < 400) {
    safetyGuard++;
    const cursorDate = new Date(cursorMs);
    const parts = utcToZonedParts(cursorDate, tz);
    const nextCal = addCalendarDays(parts.year, parts.month, parts.day, 1);
    const nextMidnightUtc = getLocalMidnightUtc(
      nextCal.year,
      nextCal.month,
      nextCal.day,
      tz
    );

    const nextBoundaryMs = Math.min(endMs, nextMidnightUtc.getTime());
    if (nextBoundaryMs <= cursorMs) {
      // Defensive guard against unexpected clock edge case
      break;
    }

    const spansToMidnight = nextBoundaryMs === nextMidnightUtc.getTime();
    let localEndMinutes: number;
    if (spansToMidnight) {
      localEndMinutes = 1440;
    } else {
      const endParts = utcToZonedParts(new Date(nextBoundaryMs), tz);
      localEndMinutes =
        endParts.dateKey !== parts.dateKey
          ? 1440
          : endParts.minutesSinceMidnight + (endParts.second > 0 ? 1 : 0);
    }

    segments.push({
      dateKey: parts.dateKey,
      year: parts.year,
      month: parts.month,
      day: parts.day,
      dayOfWeek: parts.dayOfWeek,
      segmentStartUtc: new Date(cursorMs),
      segmentEndUtc: new Date(nextBoundaryMs),
      localStartMinutes: parts.minutesSinceMidnight,
      localEndMinutes: Math.max(parts.minutesSinceMidnight + 1, Math.min(1440, localEndMinutes)),
      spansToMidnight,
    });

    cursorMs = nextBoundaryMs;
  }

  return segments;
}

/**
 * Half-open interval `[aStart, aEnd)` and `[bStart, bEnd)` overlap predicate.
 * Adjacent intervals `[10:00, 12:00)` and `[12:00, 14:00)` do NOT overlap.
 */
export function intervalsOverlap(
  aStart: Date,
  aEnd: Date,
  bStart: Date,
  bEnd: Date
): boolean {
  return aStart.getTime() < bEnd.getTime() && bStart.getTime() < aEnd.getTime();
}
