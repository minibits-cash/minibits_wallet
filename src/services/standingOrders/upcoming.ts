import type {StandingOrderInterval, StandingOrderView} from './types'

// Which runs the wallet screen announces ahead of time. Pure, so it is testable and the
// screen only decides how to show them.

const HOUR = 60 * 60 * 1000

/**
 * How long before its due time a run is announced. A lead as long as the interval would
 * announce the order all the time, so hourly orders are never announced and daily ones only
 * in their last hour.
 */
export const ANNOUNCE_LEAD_MS: Record<StandingOrderInterval, number> = {
    hour: 0,
    day: HOUR,
    week: 24 * HOUR,
    month: 24 * HOUR,
}

const ms = (iso: string) => new Date(iso).getTime()

/** Whether the order's next run is due within its lead. Orders that don't run have no nextRunAt. */
export const isAnnounced = (order: StandingOrderView, now: number): boolean => {
    const lead = ANNOUNCE_LEAD_MS[order.interval]
    if (!order.nextRunAt || !lead) return false
    const left = ms(order.nextRunAt) - now
    return left > 0 && left <= lead
}

/** The runs to announce, soonest first. */
export const getUpcomingRuns = (orders: StandingOrderView[], now = Date.now()): StandingOrderView[] =>
    orders.filter(o => isAnnounced(o, now)).sort((a, b) => ms(a.nextRunAt!) - ms(b.nextRunAt!))

/**
 * When the announced runs next change: a run enters its lead, or an announced run falls due
 * (then nextRunAt moves on to the next period). Null if nothing will change.
 */
export const nextUpcomingChangeAt = (orders: StandingOrderView[], now = Date.now()): number | null => {
    let next: number | null = null
    for (const o of orders) {
        const lead = ANNOUNCE_LEAD_MS[o.interval]
        if (!o.nextRunAt || !lead) continue
        const due = ms(o.nextRunAt)
        if (due <= now) continue
        const at = due - lead > now ? due - lead : due
        if (next === null || at < next) next = at
    }
    return next
}
