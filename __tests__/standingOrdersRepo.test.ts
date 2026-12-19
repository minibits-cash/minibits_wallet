/**
 * Standing orders (standing_orders, standing_order_runs), against the real repo and a
 * real database.
 *
 * The run primary key is the once-per-period claim, and COMPLETED is what counts a
 * payment on the order, so both are pinned here: a repeated push or a retry must not
 * pay a period twice, and must not count it twice either.
 */
jest.mock('../src/services/logService', () => ({
  log: {debug: jest.fn(), error: jest.fn(), info: jest.fn(), trace: jest.fn(), warn: jest.fn()},
}))

import {Database} from '../src/services/db'
import {
  StandingOrder,
  StandingOrderRunStatus as Run,
  StandingOrderStatus as Status,
} from '../src/services/standingOrders/types'

const order = (orderRef: string, extra: Partial<StandingOrder> = {}): StandingOrder => ({
  orderRef,
  payee: 'alice@getalby.com',
  amount: 5000,
  unit: 'sat',
  memo: 'Rent',
  interval: 'month',
  startAt: '2027-01-31T09:00:00.000Z',
  endAt: null,
  runs: 12,
  status: Status.ACTIVE,
  paidCount: 0,
  createdAt: '2027-01-01T00:00:00.000Z',
  updatedAt: '2027-01-01T00:00:00.000Z',
  ...extra,
})

const DUE = '2027-01-31T09:00:00.000Z'

beforeEach(() => {
  Database.getInstance().executeBatch([['DELETE FROM standing_orders'], ['DELETE FROM standing_order_runs']])
})

describe('standing orders', () => {
  test('an order round-trips, server state and backup flag included', () => {
    const serverState = {isActive: false, isPaused: false, isFinished: false, nextRunAt: null, lastError: 'gone', failedPeriods: 3}
    Database.upsertStandingOrder(order('o1', {serverState, backupDirty: true}))

    expect(Database.getStandingOrder('o1')).toEqual(order('o1', {serverState, backupDirty: true}))
    expect(Database.getStandingOrder('nope')).toBeUndefined()
  })

  test('a period can be claimed once', () => {
    Database.upsertStandingOrder(order('o1'))

    expect(Database.claimStandingOrderRun('o1', DUE)).toBe(true)
    // a repeated push, or a catch-up racing the push
    expect(Database.claimStandingOrderRun('o1', DUE)).toBe(false)
    expect(Database.claimStandingOrderRun('o1', DUE, Run.MISSED)).toBe(false)

    expect(Database.getStandingOrderRuns('o1')).toMatchObject([{dueAt: DUE, status: Run.DRAFT}])
  })

  test('COMPLETED counts the payment once, however often it is reported', () => {
    Database.upsertStandingOrder(order('o1'))
    Database.claimStandingOrderRun('o1', DUE)

    Database.updateStandingOrderRun('o1', DUE, {status: Run.EXECUTING, paymentRequest: 'lnbc1', transactionId: 7})
    expect(Database.getStandingOrder('o1')!.paidCount).toBe(0)

    Database.updateStandingOrderRun('o1', DUE, {status: Run.COMPLETED})
    Database.updateStandingOrderRun('o1', DUE, {status: Run.COMPLETED})

    expect(Database.getStandingOrder('o1')!.paidCount).toBe(1)
    // fields not given are kept
    expect(Database.getStandingOrderRuns('o1')[0]).toMatchObject({status: Run.COMPLETED, paymentRequest: 'lnbc1', transactionId: 7})
  })

  test('only a failed run can be claimed again, and only once', () => {
    Database.upsertStandingOrder(order('o1'))
    Database.claimStandingOrderRun('o1', DUE)
    expect(Database.reclaimFailedStandingOrderRun('o1', DUE)).toBe(false) // still DRAFT

    Database.updateStandingOrderRun('o1', DUE, {status: Run.ERROR, error: 'Insufficient balance'})
    expect(Database.reclaimFailedStandingOrderRun('o1', DUE)).toBe(true)
    expect(Database.reclaimFailedStandingOrderRun('o1', DUE)).toBe(false)

    expect(Database.getStandingOrderRuns('o1')[0]).toMatchObject({status: Run.DRAFT, error: null})
  })

  test('unfinished runs are found across orders; delete takes the runs along', () => {
    Database.upsertStandingOrder(order('o1'))
    Database.upsertStandingOrder(order('o2'))
    Database.claimStandingOrderRun('o1', DUE)
    Database.claimStandingOrderRun('o1', '2027-02-28T09:00:00.000Z', Run.MISSED)
    Database.claimStandingOrderRun('o2', DUE)
    Database.updateStandingOrderRun('o2', DUE, {status: Run.EXECUTING})

    expect(Database.getUnfinishedStandingOrderRuns().map(r => r.orderRef).sort()).toEqual(['o1', 'o2'])

    Database.deleteStandingOrder('o1')
    expect(Database.getStandingOrders().map(o => o.orderRef)).toEqual(['o2'])
    expect(Database.getStandingOrderRuns('o1')).toHaveLength(0)
  })
})
