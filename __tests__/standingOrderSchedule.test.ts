import {
    dueAt,
    isDueTime,
    isWithinPaymentWindow,
    lastDueAt,
    latestDueAtOrBefore,
    nextDueAfter,
} from '../src/services/standingOrders/schedule'
import type {StandingOrderSchedule} from '../src/services/standingOrders/types'

const iso = (d: Date | null) => d?.toISOString() ?? null
const at = (s: string) => new Date(s)

describe('standing order schedule', () => {
    const monthly: StandingOrderSchedule = {interval: 'month', startAt: '2027-01-31T09:00:00.000Z'}

    test('monthly clamps to the last day without drifting', () => {
        expect([0, 1, 2, 3, 13].map(k => iso(dueAt(monthly, k)))).toEqual([
            '2027-01-31T09:00:00.000Z',
            '2027-02-28T09:00:00.000Z',
            '2027-03-31T09:00:00.000Z',
            '2027-04-30T09:00:00.000Z',
            '2028-02-29T09:00:00.000Z', // leap year
        ])
    })

    test('fixed intervals count from startAt', () => {
        const s: StandingOrderSchedule = {interval: 'week', startAt: '2027-01-01T14:39:00.000Z'}
        expect(iso(dueAt(s, 2))).toBe('2027-01-15T14:39:00.000Z')
        expect(iso(nextDueAfter(s, at('2027-01-01T14:39:00.000Z')))).toBe('2027-01-08T14:39:00.000Z')
        expect(iso(latestDueAtOrBefore(s, at('2027-01-01T14:38:00.000Z')))).toBeNull()
    })

    test('isDueTime only accepts real due times', () => {
        expect(isDueTime(monthly, at('2027-02-28T09:00:00.000Z'))).toBe(true)
        expect(isDueTime(monthly, at('2027-02-28T09:00:01.000Z'))).toBe(false)
        expect(isDueTime(monthly, at('2027-01-30T09:00:00.000Z'))).toBe(false)
    })

    test('latest and next around a clamped month', () => {
        const now = at('2027-03-15T00:00:00.000Z')
        expect(iso(latestDueAtOrBefore(monthly, now))).toBe('2027-02-28T09:00:00.000Z')
        expect(iso(nextDueAfter(monthly, now))).toBe('2027-03-31T09:00:00.000Z')
    })

    test('the earlier of runs and endAt ends the order', () => {
        expect(iso(lastDueAt({...monthly, runs: 3}))).toBe('2027-03-31T09:00:00.000Z')
        expect(iso(lastDueAt({...monthly, runs: 3, endAt: '2027-03-30T00:00:00.000Z'}))).toBe('2027-02-28T09:00:00.000Z')
        expect(lastDueAt(monthly)).toBeNull()

        const ended = {...monthly, runs: 2}
        expect(nextDueAfter(ended, at('2027-02-01T00:00:00.000Z'))).not.toBeNull()
        expect(nextDueAfter(ended, at('2027-03-01T00:00:00.000Z'))).toBeNull()
        expect(isDueTime(ended, at('2027-03-31T09:00:00.000Z'))).toBe(false)
        expect(iso(latestDueAtOrBefore(ended, at('2028-01-01T00:00:00.000Z')))).toBe('2027-02-28T09:00:00.000Z')
    })

    test('an endAt exactly on a due time includes that run', () => {
        const s = {...monthly, endAt: '2027-02-28T09:00:00.000Z'}
        expect(iso(lastDueAt(s))).toBe('2027-02-28T09:00:00.000Z')
        expect(isDueTime(s, at('2027-02-28T09:00:00.000Z'))).toBe(true)
        expect(iso(nextDueAfter(s, at('2027-02-01T00:00:00.000Z')))).toBe('2027-02-28T09:00:00.000Z')
        expect(nextDueAfter(s, at('2027-02-28T09:00:00.000Z'))).toBeNull()
    })

    test('payment window: one interval plus grace, small clock skew', () => {
        const daily: StandingOrderSchedule = {interval: 'day', startAt: '2027-01-01T09:00:00.000Z'}
        const due = at('2027-01-02T09:00:00.000Z')

        expect(isWithinPaymentWindow(daily, due, at('2027-01-02T08:56:00.000Z'))).toBe(true)  // phone 4 min behind
        expect(isWithinPaymentWindow(daily, due, at('2027-01-02T08:54:00.000Z'))).toBe(false) // too early
        expect(isWithinPaymentWindow(daily, due, at('2027-01-03T09:59:00.000Z'))).toBe(true)  // next due + 59 min
        expect(isWithinPaymentWindow(daily, due, at('2027-01-03T10:01:00.000Z'))).toBe(false) // past grace
        expect(isWithinPaymentWindow(daily, at('2027-01-02T09:00:01.000Z'), at('2027-01-02T10:00:00.000Z'))).toBe(false)

        const hourly: StandingOrderSchedule = {interval: 'hour', startAt: '2027-01-01T00:00:00.000Z'}
        const h = at('2027-01-01T05:00:00.000Z')
        expect(isWithinPaymentWindow(hourly, h, at('2027-01-01T06:14:00.000Z'))).toBe(true)
        expect(isWithinPaymentWindow(hourly, h, at('2027-01-01T06:16:00.000Z'))).toBe(false)
        // a day-old backlog after reconnect: at most the latest two qualify
        const now = at('2027-01-02T00:10:00.000Z')
        const payable = Array.from({length: 25}, (_, k) => dueAt(hourly, k)).filter(d => isWithinPaymentWindow(hourly, d, now))
        expect(payable.map(iso)).toEqual(['2027-01-01T23:00:00.000Z', '2027-01-02T00:00:00.000Z'])
    })
})
