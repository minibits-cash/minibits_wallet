import {startOfDay} from 'date-fns/startOfDay'
import {Database} from '../services/db'
import {latestDueAtOrBefore, ScheduleInterval} from '../services/standingOrders/schedule'

// NWC spending limits. Spending is always summed from the transactions a connection
// started, never kept as a counter: a crash cannot lose a payment, a payment in flight
// counts, and a failed one stops counting by itself.
//
// Limits cover invoice amounts. Fees come on top, capped per payment by maxNwcFee.

export const NWC_LIMIT_PERIODS = ['minute', 'hour', 'day', 'week', 'month'] as const satisfies readonly ScheduleInterval[]
export type NwcLimitPeriod = typeof NWC_LIMIT_PERIODS[number]

export type NwcLimits = {
    limitPeriod: NwcLimitPeriod
    periodLimit: number // sats per period
    totalLimit?: number // sats over the connection's lifetime
}

type LimitedConnection = NwcLimits & {connectionPubkey: string, limitStartAt: Date}

/** Periods are counted from local midnight, so a day is a calendar day and a minute a clock minute. */
export const newLimitStartAt = () => startOfDay(new Date())

/**
 * Start of the period `now` is in. By the wallet's clock only: the client picks its
 * request's created_at. Undefined if the clock went back before the first period.
 */
const periodStartAt = (c: LimitedConnection, now: Date): Date | undefined =>
    latestDueAtOrBefore({interval: c.limitPeriod, startAt: c.limitStartAt.toISOString()}, now) ?? undefined

export const getNwcSpending = (c: LimitedConnection, now = new Date()) => ({
    // no period start: count everything rather than nothing
    period: Database.getNwcSpentAmount(c.connectionPubkey, periodStartAt(c, now)),
    today: Database.getNwcSpentAmount(c.connectionPubkey, startOfDay(now)),
    total: Database.getNwcSpentAmount(c.connectionPubkey),
})

/** Why a payment of `amount` would break a limit, or undefined if it may go ahead. */
export const getLimitError = (c: LimitedConnection, amount: number, now = new Date()): string | undefined => {
    const spent = getNwcSpending(c, now)

    if (c.totalLimit !== undefined && spent.total + amount > c.totalLimit) {
        return `Your remaining total limit of ${Math.max(0, c.totalLimit - spent.total)} SAT would be exceeded with this payment.`
    }
    if (spent.period + amount > c.periodLimit) {
        return `Your remaining limit of ${Math.max(0, c.periodLimit - spent.period)} SAT per ${c.limitPeriod} would be exceeded with this payment.`
    }
    return undefined
}

/**
 * Highest lightning fee reserve a mint may quote for an NWC payment, which nobody reviews.
 * 3 % of the amount in whole sats; 2 sats, a common minimum reserve, always pass.
 */
export const maxNwcFee = (amount: number) => Math.max(2, Math.floor(amount * 3 / 100))

/** NIP-47: a request received after its `expiration` tag should be ignored. */
export const isNwcRequestExpired = (event: {tags: string[][]}, now = new Date()): boolean => {
    const expiration = Number(event.tags.find(t => t[0] === 'expiration')?.[1])
    return expiration > 0 && now.getTime() / 1000 > expiration
}

/** Connections saved before limits had a period carry only a daily limit. */
export const migrateNwcConnection = (snapshot: any) => {
    if (!snapshot || snapshot.dailyLimit === undefined || snapshot.periodLimit !== undefined) return snapshot
    return {...snapshot, limitPeriod: 'day', periodLimit: snapshot.dailyLimit, limitStartAt: newLimitStartAt().getTime()}
}
