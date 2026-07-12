/**
 * get_current_datetime — the current date/time in an IANA timezone.
 *
 * Backend-independent platform tool. Runs ONLY inside a Temporal activity (the
 * executor), so reading the real clock with `new Date()` is fine here — it is
 * not the deterministic workflow. Implemented with the built-in Intl APIs, no
 * dependencies. An invalid timezone returns a STRUCTURED error result (the model
 * can react and retry with a valid one) rather than throwing.
 */
import { CONFIG } from '../../../config';
import type { ToolImpl } from '../../types';

/** Validate an IANA timezone by asking Intl to build a formatter for it. Node
 *  throws a RangeError for an unknown zone; a known one constructs cleanly. */
function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const getCurrentDatetime: ToolImpl = async (input) => {
  const requested = typeof input.timezone === 'string' && input.timezone.trim() ? input.timezone.trim() : '';
  const tz = requested || CONFIG.defaultTimezone;

  if (!isValidTimezone(tz)) {
    return JSON.stringify({
      error: `Unknown timezone "${tz}". Pass a valid IANA timezone such as "Asia/Riyadh", "UTC", or "America/New_York".`,
    });
  }

  const now = new Date();
  // en-CA gives ISO-style YYYY-MM-DD for the local date in the target zone.
  const localDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const localTime = new Intl.DateTimeFormat('en-GB', {
    timeZone: tz,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(now);
  const dayOfWeek = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' }).format(now);
  const humanReadable = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    dateStyle: 'full',
    timeStyle: 'long',
  }).format(now);

  return JSON.stringify(
    {
      timezone: tz,
      // The absolute instant, unambiguous (UTC). local_date/local_time are that
      // instant expressed in the requested zone.
      iso_utc: now.toISOString(),
      local_date: localDate,
      local_time: localTime,
      day_of_week: dayOfWeek,
      human_readable: humanReadable,
    },
    null,
    2,
  );
};
