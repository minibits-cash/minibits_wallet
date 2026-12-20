/**
 * StandingOrderRunner against a real database, with the payee, the mint and the transfer faked.
 *
 * Pins the money rules: a period is paid at most once however often its push repeats, never
 * for an amount the user did not set up, never outside its payment window or while paused,
 * and a run a crash left open is settled from its transaction, not paid again.
 */
jest.mock('../src/services/logService', () => ({
  log: {debug: jest.fn(), error: jest.fn(), info: jest.fn(), trace: jest.fn(), warn: jest.fn()},
}))
jest.mock('../src/services', () => ({
  log: {debug: jest.fn(), error: jest.fn(), info: jest.fn(), trace: jest.fn(), warn: jest.fn()},
}))
jest.mock('../src/i18n', () => ({translate: (key: string) => key}))
jest.mock('../src/models/NwcStore', () => ({MIN_LIGHTNING_FEE: 2, LIGHTNING_FEE_PERCENT: 1}))
jest.mock('../src/models', () => {
  const balance = {mintUrl: 'https://mint.example', balances: {sat: 100_000}}
  return {
    rootStoreInstance: {
      proofsStore: {
        ensureProofsLoaded: jest.fn(async () => {}),
        getMintBalance: jest.fn(() => balance),
        getMintBalanceWithMaxBalance: jest.fn(() => balance),
      },
      walletStore: {createLightningMeltQuote: jest.fn(async () => ({quote: 'q'}))},
      userSettingsStore: {isStandingOrderBackupOn: true},
    },
  }
})
jest.mock('../src/services/notificationService', () => ({
  NotificationService: {createLocalNotification: jest.fn(async () => {})},
}))
jest.mock('../src/services/lnurlService', () => ({
  LnurlClient: {
    getLnurlAddressParams: jest.fn(async () => ({
      lnurlParams: {tag: 'payRequest', minSendable: 1000, maxSendable: 100_000_000, commentAllowed: 0},
    })),
    getInvoice: jest.fn(async () => 'lnbc1invoice'),
  },
}))
let mockInvoiceAmount = 5000
jest.mock('../src/services/lightning/lightningUtils', () => ({
  LightningUtils: {
    decodeInvoice: jest.fn(() => ({})),
    getInvoiceData: jest.fn(() => ({amount: mockInvoiceAmount, expiry: 600, timestamp: Math.floor(Date.now() / 1000)})),
  },
}))
jest.mock('../src/services/wallet/transferTask', () => ({
  transferTask: jest.fn(async () => ({transaction: {id: 42, status: 'COMPLETED'}})),
}))

import {Database} from '../src/services/db'
import {LnurlClient} from '../src/services/lnurlService'
import {transferTask} from '../src/services/wallet/transferTask'
import {StandingOrderRunner} from '../src/services/standingOrders/standingOrderRunner'
import {
  StandingOrder,
  StandingOrderRunStatus as Run,
  StandingOrderStatus as Status,
} from '../src/services/standingOrders/types'

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString()

const save = (startAt: string, extra: Partial<StandingOrder> = {}): StandingOrder => {
  const order: StandingOrder = {
    orderRef: 'o1', payee: 'alice@getalby.com', amount: 5000, unit: 'sat', memo: 'Rent',
    interval: 'day', startAt, endAt: null, runs: null, status: Status.ACTIVE, serverState: null,
    paidCount: 0, createdAt: startAt, updatedAt: startAt, ...extra,
  } as StandingOrder
  Database.upsertStandingOrder(order)
  return order
}

const runOf = (dueAt: string) => Database.getStandingOrderRuns('o1').find(r => r.dueAt === dueAt)

beforeEach(() => {
  jest.clearAllMocks()
  mockInvoiceAmount = 5000
  Database.getInstance().executeBatch([['DELETE FROM standing_orders'], ['DELETE FROM standing_order_runs']])
})

describe('StandingOrderRunner', () => {
  test('pays a due period once, however often its push comes', async () => {
    const {startAt} = save(minutesAgo(2))
    jest.spyOn(Database, 'getTransactionById').mockReturnValue({id: 42, status: 'COMPLETED'} as any)

    await StandingOrderRunner.runPeriod('o1', startAt)
    await StandingOrderRunner.runPeriod('o1', startAt)

    expect(transferTask).toHaveBeenCalledTimes(1)
    expect(runOf(startAt)).toMatchObject({status: Run.COMPLETED, transactionId: 42})
    expect(Database.getStandingOrder('o1')).toMatchObject({paidCount: 1, backupDirty: true})
  })

  test('never pays an invoice for another amount', async () => {
    const {startAt} = save(minutesAgo(2))
    mockInvoiceAmount = 6000

    await StandingOrderRunner.runPeriod('o1', startAt)

    expect(transferTask).not.toHaveBeenCalled()
    expect(runOf(startAt)!.status).toBe(Run.ERROR)
  })

  test('records a period past its payment window as missed, without paying', async () => {
    const {startAt} = save(minutesAgo(3 * 24 * 60))

    await StandingOrderRunner.runPeriod('o1', startAt)

    expect(LnurlClient.getLnurlAddressParams).not.toHaveBeenCalled()
    expect(runOf(startAt)!.status).toBe(Run.MISSED)
  })

  test('ignores a paused order and a time that is not a due time', async () => {
    const {startAt} = save(minutesAgo(2), {status: Status.PAUSED})
    await StandingOrderRunner.runPeriod('o1', startAt)

    save(minutesAgo(2))
    await StandingOrderRunner.runPeriod('o1', minutesAgo(1))

    expect(Database.getStandingOrderRuns('o1')).toHaveLength(0)
  })

  test('skipDuePeriods keeps catch-up from paying a period due before resume', async () => {
    const order = save(minutesAgo(2))

    StandingOrderRunner.skipDuePeriods(order)
    await StandingOrderRunner.catchUp(async () => true)

    expect(transferTask).not.toHaveBeenCalled()
    expect(runOf(order.startAt)!.status).toBe(Run.MISSED)
  })

  test('settles crashed runs: unsent fail, sent ones follow their transaction', async () => {
    save(minutesAgo(3 * 60))
    const sent = minutesAgo(2 * 60), unsent = minutesAgo(60)
    Database.claimStandingOrderRun('o1', sent)
    Database.updateStandingOrderRun('o1', sent, {status: Run.EXECUTING, transactionId: 7})
    Database.claimStandingOrderRun('o1', unsent)
    jest.spyOn(Database, 'getTransactionById').mockReturnValue({id: 7, status: 'COMPLETED'} as any)

    StandingOrderRunner.resolveUnfinishedRuns()

    expect(runOf(sent)!.status).toBe(Run.COMPLETED)
    expect(runOf(unsent)!.status).toBe(Run.ERROR)
    expect(transferTask).not.toHaveBeenCalled()
  })

  test('catch-up on a phone that is not the registered one records the period as missed', async () => {
    const {startAt} = save(minutesAgo(2))

    await StandingOrderRunner.catchUp(async () => false)

    expect(transferTask).not.toHaveBeenCalled()
    expect(runOf(startAt)!.status).toBe(Run.MISSED)
  })
})
