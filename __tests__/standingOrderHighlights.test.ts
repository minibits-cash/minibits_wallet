/**
 * Wallet screen standing order cards: a problem until it is resolved or the user opens it,
 * otherwise the next run when due soon; one card per order, problems first.
 */
jest.mock('../src/i18n', () => ({translate: (key: string) => key}))
jest.mock('../src/utils/dateUtils', () => ({getDateLocale: () => undefined}))
jest.mock('../src/services/wallet/currency', () => ({convertToFromSats: jest.fn(), CurrencyCode: {SAT: 'SAT'}, Currencies: {}}))

import {pruneAcks, selectStandingOrderHighlights} from '../src/screens/Wallet/Highlights/standingOrderHighlights'
import {getProblem} from '../src/screens/StandingOrders/standingOrderUi'
import {
  StandingOrderInterval,
  StandingOrderRun,
  StandingOrderRunStatus as Run,
  StandingOrderStatus as Status,
  StandingOrderView,
} from '../src/services/standingOrders/types'

const HOUR = 60 * 60 * 1000
const NOW = new Date('2026-12-19T12:00:00.000Z').getTime()
const at = (offsetMs: number) => new Date(NOW + offsetMs).toISOString()

const failedRun = (extra: Partial<StandingOrderRun> = {}): StandingOrderRun => ({
  orderRef: 'o', dueAt: '2026-12-19T09:00:00.000Z', status: Run.ERROR, error: 'No balance',
  updatedAt: '2026-12-19T09:00:05.000Z', ...extra,
})

const order = (orderRef: string, interval: StandingOrderInterval, nextRunAt: string | null, extra: Partial<StandingOrderView> = {}): StandingOrderView => ({
  orderRef, payee: 'alice@getalby.com', amount: 5000, unit: 'sat', memo: null,
  interval, startAt: '2026-01-19T09:00:00.000Z', endAt: null, runs: null,
  status: Status.ACTIVE, paidCount: 0, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  nextRunAt, lastRun: null,
  ...extra,
})

const select = (orders: StandingOrderView[], acks = {}) =>
  selectStandingOrderHighlights(orders, acks, NOW).map(h => `${h.kind}:${h.order.orderRef}`)

describe('standing order highlights', () => {
  test('a failed run shows as a problem card, before upcoming runs', () => {
    expect(select([
      order('soon', 'month', at(2 * HOUR)),
      order('failed', 'month', at(30 * 24 * HOUR), {lastRun: failedRun()}),
    ])).toEqual(['problem:failed', 'upcoming:soon'])
  })

  test('a problem replaces the upcoming card of the same order', () => {
    expect(select([order('o', 'month', at(2 * HOUR), {lastRun: failedRun()})])).toEqual(['problem:o'])
  })

  test('an acknowledged problem hides; its upcoming run shows again', () => {
    const o = order('o', 'month', at(2 * HOUR), {lastRun: failedRun()})
    expect(select([o], {o: getProblem(o)!.key})).toEqual(['upcoming:o'])
  })

  test('a retry that fails again shows again', () => {
    const before = order('o', 'month', at(30 * 24 * HOUR), {lastRun: failedRun()})
    const after = order('o', 'month', at(30 * 24 * HOUR), {lastRun: failedRun({updatedAt: '2026-12-19T10:00:00.000Z'})})
    expect(select([after], {o: getProblem(before)!.key})).toEqual(['problem:o'])
  })

  test('a completed run resolves the problem', () => {
    const o = order('o', 'month', at(30 * 24 * HOUR), {lastRun: failedRun({status: Run.COMPLETED, error: null})})
    expect(select([o])).toEqual([])
  })

  test('an order the server stopped, or that moved device, is a problem', () => {
    const serverStopped = order('s', 'month', null, {serverState: {
      isActive: false, isPaused: false, isFinished: false, nextRunAt: null, lastError: 'NO_DEVICE', failedPeriods: 3,
    }})
    const moved = order('m', 'month', null, {status: Status.STOPPED})
    expect(select([serverStopped, moved])).toEqual(['problem:s', 'problem:m'])
  })

  test('paused and finished orders show nothing', () => {
    expect(select([
      order('p', 'month', null, {status: Status.PAUSED, lastRun: failedRun()}),
      order('f', 'month', null, {status: Status.FINISHED}),
    ])).toEqual([])
  })

  test('acknowledgements of resolved problems are forgotten', () => {
    const failed = order('a', 'month', null, {lastRun: failedRun()})
    const resolved = order('b', 'month', null)
    const key = getProblem(failed)!.key
    expect(pruneAcks([failed, resolved], {a: key, b: 'runFailed:old', gone: 'x'}, NOW)).toEqual({a: key})
  })
})
