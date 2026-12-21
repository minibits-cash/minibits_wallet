import type {StandingOrderInterval, StandingOrderSchedule} from './types'

/** NWC limits count their periods here too, and also by the minute. */
export type ScheduleInterval = StandingOrderInterval | 'minute'
type Schedule = Omit<StandingOrderSchedule, 'interval'> & {interval: ScheduleInterval}

// Due times are startAt + k × interval, k = 0, 1, 2…, in UTC, always counted from startAt.
// A monthly order clamps to the month's last day without drifting: Jan 31 → Feb 28 → Mar 31.
// Must match the server's scheduler exactly.

const HOUR = 60 * 60 * 1000

const FIXED_MS: Record<Exclude<ScheduleInterval, 'month'>, number> = {
    minute: 60 * 1000,
    hour: HOUR,
    day: 24 * HOUR,
    week: 7 * 24 * HOUR,
}

// Payment window: a run is paid if dueAt ≤ now + SKEW and now ≤ next due + GRACE,
// i.e. a push may arrive up to one interval plus GRACE after its due time.
export const PAYMENT_SKEW_MS = 5 * 60 * 1000
export const paymentGraceMs = (interval: StandingOrderInterval) =>
    interval === 'hour' ? 15 * 60 * 1000 : HOUR

const ms = (iso: string) => new Date(iso).getTime()

const daysInMonth = (year: number, month: number) => new Date(Date.UTC(year, month + 1, 0)).getUTCDate()

/** Due time of run k (0-based). */
export const dueAt = (s: Schedule, k: number): Date => {
    const start = new Date(s.startAt)
    if (s.interval !== 'month') return new Date(start.getTime() + k * FIXED_MS[s.interval])

    const total = start.getUTCMonth() + k
    const year = start.getUTCFullYear() + Math.floor(total / 12)
    const month = ((total % 12) + 12) % 12
    const day = Math.min(start.getUTCDate(), daysInMonth(year, month))

    return new Date(Date.UTC(
        year, month, day,
        start.getUTCHours(), start.getUTCMinutes(), start.getUTCSeconds(), start.getUTCMilliseconds(),
    ))
}

/** Index of the latest due time at or before t, ignoring the end. -1 if t is before startAt. */
const indexAtOrBefore = (s: Schedule, t: number): number => {
    const start = ms(s.startAt)
    if (t < start) return -1
    if (s.interval !== 'month') return Math.floor((t - start) / FIXED_MS[s.interval])

    const a = new Date(start)
    const b = new Date(t)
    let k = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + b.getUTCMonth() - a.getUTCMonth()
    while (k > 0 && dueAt(s, k).getTime() > t) k--
    return k
}

/** Due time of the last run, or null if the order never ends. The earlier of endAt and runs applies. */
export const lastDueAt = (s: Schedule): Date | null => {
    let last: number | null = s.runs ? dueAt(s, s.runs - 1).getTime() : null

    if (s.endAt) {
        const k = indexAtOrBefore(s, ms(s.endAt))
        if (k < 0) return null // ends before it starts: server refuses this
        const byEnd = dueAt(s, k).getTime()
        last = last === null ? byEnd : Math.min(last, byEnd)
    }

    return last === null ? null : new Date(last)
}

const isPastEnd = (s: Schedule, t: number) => {
    const last = lastDueAt(s)
    return last !== null && t > last.getTime()
}

/** True if t is exactly one of the order's due times, within its end. */
export const isDueTime = (s: StandingOrderSchedule, t: Date): boolean => {
    const k = indexAtOrBefore(s, t.getTime())
    return k >= 0 && dueAt(s, k).getTime() === t.getTime() && !isPastEnd(s, t.getTime())
}

/** Latest due time at or before now, within the end. */
export const latestDueAtOrBefore = (s: Schedule, now: Date): Date | null => {
    const k = indexAtOrBefore(s, now.getTime())
    if (k < 0) return null
    const t = dueAt(s, k)
    if (!isPastEnd(s, t.getTime())) return t
    return lastDueAt(s) // now is after the end: the last run is the latest
}

/** First due time strictly after now, or null if the order has ended. */
export const nextDueAfter = (s: StandingOrderSchedule, now: Date): Date | null => {
    const t = dueAt(s, indexAtOrBefore(s, now.getTime()) + 1)
    return isPastEnd(s, t.getTime()) ? null : t
}

/** Whether a run due at dueAt may be paid now (see PAYMENT_SKEW_MS and paymentGraceMs). */
export const isWithinPaymentWindow = (s: StandingOrderSchedule, due: Date, now: Date): boolean => {
    if (!isDueTime(s, due)) return false
    if (due.getTime() > now.getTime() + PAYMENT_SKEW_MS) return false

    const k = indexAtOrBefore(s, due.getTime())
    const next = dueAt(s, k + 1).getTime()
    return now.getTime() <= next + paymentGraceMs(s.interval)
}

// First-payment helpers for the create flow.
export const FIRST_RUN_NOW_DELAY_MS = 2 * 60 * 1000
export const PICKED_DAY_HOUR = 9 // local time

/** [Now]: a little ahead, so the server's scheduler sends run 1 like every later one. */
export const startAtNow = (now = new Date()): string => new Date(now.getTime() + FIRST_RUN_NOW_DELAY_MS).toISOString()

/** [Pick day]: 09:00 local time on the picked day. */
export const startAtOnDay = (day: Date): string =>
    new Date(day.getFullYear(), day.getMonth(), day.getDate(), PICKED_DAY_HOUR).toISOString()
