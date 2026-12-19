/**
 * Which standing order runs the wallet screen announces, and when that set changes.
 */
import {getUpcomingRuns, nextUpcomingChangeAt} from '../src/services/standingOrders/upcoming'
import {StandingOrderInterval, StandingOrderStatus as Status, StandingOrderView} from '../src/services/standingOrders/types'

const HOUR = 60 * 60 * 1000
const NOW = new Date('2026-12-19T12:00:00.000Z').getTime()
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString()

const order = (orderRef: string, interval: StandingOrderInterval, nextRunAt: string | null, extra: Partial<StandingOrderView> = {}): StandingOrderView => ({
  orderRef, payee: 'alice@getalby.com', amount: 5000, unit: 'sat', memo: null,
  interval, startAt: '2026-01-01T09:00:00.000Z', endAt: null, runs: null,
  status: Status.ACTIVE, paidCount: 0, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  nextRunAt, lastRun: null,
  ...extra,
})

describe('upcoming standing order runs', () => {
  test('announces monthly and weekly runs due within 24 hours, soonest first', () => {
    const orders = [
      order('later', 'month', at(23 * HOUR)),
      order('sooner', 'week', at(2 * HOUR)),
      order('farAway', 'month', at(25 * HOUR)),
    ]
    expect(getUpcomingRuns(orders, NOW).map(o => o.orderRef)).toEqual(['sooner', 'later'])
  })

  test('announces a run due in exactly 24 hours', () => {
    expect(getUpcomingRuns([order('o', 'month', at(24 * HOUR))], NOW)).toHaveLength(1)
  })

  test('daily runs only in their last hour, hourly never', () => {
    const orders = [
      order('dayClose', 'day', at(30 * 60 * 1000)),
      order('dayFar', 'day', at(5 * HOUR)),
      order('hour', 'hour', at(10 * 60 * 1000)),
    ]
    expect(getUpcomingRuns(orders, NOW).map(o => o.orderRef)).toEqual(['dayClose'])
  })

  test('orders that do not run are never announced', () => {
    expect(getUpcomingRuns([order('paused', 'month', null, {status: Status.PAUSED})], NOW)).toEqual([])
  })

  test('next change is when a run enters its lead or an announced run falls due', () => {
    expect(nextUpcomingChangeAt([order('o', 'month', at(30 * HOUR))], NOW)).toBe(NOW + 6 * HOUR)
    expect(nextUpcomingChangeAt([order('o', 'month', at(3 * HOUR))], NOW)).toBe(NOW + 3 * HOUR)
    expect(nextUpcomingChangeAt([
      order('a', 'month', at(30 * HOUR)),
      order('b', 'day', at(2 * HOUR)),
    ], NOW)).toBe(NOW + HOUR)
  })

  test('nothing to wait for without running orders', () => {
    expect(nextUpcomingChangeAt([order('h', 'hour', at(HOUR)), order('p', 'month', null)], NOW)).toBeNull()
  })
})
