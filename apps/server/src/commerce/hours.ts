/**
 * Opening-hours evaluation in IST (UTC+05:30), supporting overnight ranges
 * such as "18:00-02:00".
 *
 * The restaurant's explicit `is_open` flag is always authoritative:
 * if `is_open === false`, the restaurant is closed regardless of `open_hours`.
 */

const IST_OFFSET_MINUTES = 5 * 60 + 30;

function parseTimeToMinutes(hhmm: string): number {
  const [hours, minutes] = hhmm.split(":").map(Number);
  return hours * 60 + minutes;
}

export function isWithinOpenHours(openHours: string, now: Date): boolean {
  const parts = openHours.split("-");
  if (parts.length !== 2) return false;
  const start = parseTimeToMinutes(parts[0]);
  const end = parseTimeToMinutes(parts[1]);

  const utcMinutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  const istMinutes = (utcMinutes + IST_OFFSET_MINUTES) % (24 * 60);

  if (start === end) return true; // 24-hour range
  if (start < end) {
    return istMinutes >= start && istMinutes < end;
  }
  // Overnight range (e.g., 18:00-02:00)
  return istMinutes >= start || istMinutes < end;
}

/**
 * Returns whether a restaurant is open.
 * - `isOpen === false` always returns `false` (authoritative flag).
 * - When a clock `now` is provided, also checks `openHours` in IST.
 * - When `now` is omitted, relies on `isOpen` so time-zone differences don't
 *   create flaky automated results.
 */
export function isRestaurantOpenAt(
  restaurant: { isOpen: boolean; openHours: string },
  now?: Date,
): boolean {
  if (!restaurant.isOpen) return false;
  if (!now) return true;
  return isWithinOpenHours(restaurant.openHours, now);
}
