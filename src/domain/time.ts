import { TZDate } from '@date-fns/tz'
import { addDays, endOfDay, isWeekend } from 'date-fns'

/** Messages sent before this hour, client's local time, on a business day get a reply that day. */
export const SAME_DAY_CUTOFF_HOUR = 22

/**
 * When the reply to something received at `receivedAt` is due, per the Retainer page:
 * "Sent before 10pm your time on a business day, the reply lands that day."
 * Anything later, or on a weekend, is due by the end of the next business day.
 * Public holidays are not modelled.
 */
export function replyDueAt(receivedAt: Date, timeZone: string): Date {
  const local = new TZDate(receivedAt, timeZone)
  if (!isWeekend(local) && local.getHours() < SAME_DAY_CUTOFF_HOUR) {
    return new Date(endOfDay(local).getTime())
  }
  let next = addDays(local, 1)
  while (isWeekend(next)) next = addDays(next, 1)
  return new Date(endOfDay(next).getTime())
}

/** YYYY-MM for a month offset from a date (UTC). */
/** Today's date as YYYY-MM-DD in a time zone. */
export function dayIn(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
}

/** Whether text is a real calendar date written YYYY-MM-DD. */
export function isDay(text: string): boolean {
  const at = new Date(`${text}T00:00:00Z`)
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(at.getTime()) && at.toISOString().startsWith(text)
}

export function monthKey(date: Date): string {
  return date.toISOString().slice(0, 7)
}

export function parseMonth(month: string): { year: number; month: number } {
  const m = /^(\d{4})-(\d{2})$/.exec(month)
  if (!m) throw new Error(`Month must look like 2026-12, got "${month}"`)
  const mm = Number(m[2])
  if (mm < 1 || mm > 12) throw new Error(`Month must look like 2026-12, got "${month}"`)
  return { year: Number(m[1]), month: mm }
}

export function shiftMonth(month: string, by: number): string {
  const { year, month: mm } = parseMonth(month)
  // Plain UTC month math. date-fns addMonths works in the machine's local
  // zone, so west of UTC it could return the same month and loop forever.
  return monthKey(new Date(Date.UTC(year, mm - 1 + by, 1)))
}

/**
 * The charge date that opens `month`, for a subscription anchored on `anchor`
 * (the day of month it renews, clamped to short months). UTC.
 */
export function chargeDateFor(month: string, anchor: Date): Date {
  const { year, month: mm } = parseMonth(month)
  const daysInMonth = new Date(Date.UTC(year, mm, 0)).getUTCDate()
  const day = Math.min(anchor.getUTCDate(), daysInMonth)
  return new Date(
    Date.UTC(year, mm - 1, day, anchor.getUTCHours(), anchor.getUTCMinutes(), anchor.getUTCSeconds()),
  )
}

/** The billing month (by charge date) that `at` falls in. */
export function billingMonthAt(at: Date, anchor: Date): string {
  const sameMonth = monthKey(at)
  return at < chargeDateFor(sameMonth, anchor) ? shiftMonth(sameMonth, -1) : sameMonth
}
