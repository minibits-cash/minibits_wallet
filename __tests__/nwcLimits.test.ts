/**
 * NWC spending limits, through the real store action and a real database, with the mint
 * and the transfer faked. This decides whether an app may take money unattended.
 */
jest.mock('../src/services/logService', () => ({
  log: {debug: jest.fn(), error: jest.fn(), info: jest.fn(), trace: jest.fn(), warn: jest.fn()},
}))
jest.mock('../src/services', () => ({
  log: {debug: jest.fn(), error: jest.fn(), info: jest.fn(), trace: jest.fn(), warn: jest.fn()},
  Database: jest.requireActual('../src/services/db').Database,
  NostrClient: {NWC_ENCRYPTION_SCHEMES: ['nip44_v2', 'nip04'], getMinibitsRelays: () => []},
  KeyChain: {}, SyncQueue: {},
}))
jest.mock('../src/services/notificationService', () => ({
  NotificationService: {createLocalNotification: jest.fn(async () => {})},
}))
jest.mock('../src/services/wallet/topupTask', () => ({topupTask: jest.fn()}))
jest.mock('../src/services/wallet/transferTask', () => ({transferTask: jest.fn()}))
jest.mock('../src/services/lightning/lightningUtils', () => ({
  LightningUtils: {
    decodeInvoice: (invoice: string) => invoice,
    getInvoiceData: (invoice: string) => ({amount: Number(invoice), expiry: 600, timestamp: Math.floor(Date.now() / 1000)}),
  },
}))
let mockFeeReserve = 2
const mockBalance = {mintUrl: 'https://mint.test', balances: {sat: 1_000_000}}
const mockEnsureProofsLoaded = jest.fn(async () => {})
jest.mock('../src/models/helpers/getRootStore', () => ({
  getRootStore: () => ({
    walletStore: {
      createLightningMeltQuote: async () => ({quote: `q${Math.random()}`, fee_reserve: {toNumber: () => mockFeeReserve}}),
    },
    proofsStore: {
      getMintBalance: () => mockBalance,
      getMintBalanceWithMaxBalance: () => mockBalance,
      ensureProofsLoaded: mockEnsureProofsLoaded,
    },
    walletProfileStore: {pubkey: 'wallet'},
    transactionsStore: {},
  }),
}))

import {getSnapshot} from 'mobx-state-tree'
import {getNwcSpending, isNwcRequestExpired, maxNwcFee, migrateNwcConnection} from '../src/models/NwcLimits'
import {NwcConnectionModel} from '../src/models/NwcStore'
import {TransactionStatus as Status, TransactionType} from '../src/models/Transaction'
import {Database} from '../src/services/db'
import {NotificationService} from '../src/services/notificationService'
import {transferTask} from '../src/services/wallet/transferTask'

const APP = 'app-pubkey'
const request = {id: 'e1', pubkey: APP, tags: []} as any

const connect = (limits: any = {}) =>
  NwcConnectionModel.create({
    name: 'App', connectionPubkey: APP, connectionSecret: 'secret',
    limitPeriod: 'day', periodLimit: 1000, limitStartAt: new Date(2026, 0, 1), ...limits,
  })

const addTx = async (amount: number, status: Status, nwcPubkey: string | undefined = APP, createdAt?: Date) => {
  const tx = await Database.addTransactionAsync({
    type: TransactionType.TRANSFER, amount, fee: 5, unit: 'sat', data: '[]', memo: '', mint: 'https://mint.test', status, nwcPubkey,
  } as any)
  if (createdAt) Database.getInstance().execute('UPDATE transactions SET createdAt = ? WHERE id = ?', [createdAt.toISOString(), tx.id])
  return tx
}

const pay = (c: any, amount: number): Promise<any> => c.payInvoice({method: 'pay_invoice', params: {}}, `${amount}`, request)

beforeEach(() => {
  Database.getInstance().execute('DELETE FROM transactions')
  mockFeeReserve = 2
  jest.clearAllMocks()
  ;(transferTask as jest.Mock).mockImplementation(async (_b, amount, _u, meltQuote) => ({
    transaction: await addTx(amount, Status.COMPLETED), meltQuote,
  }))
})

describe('paying within the limits', () => {
  test('a payment of exactly the limit goes through, fees on top; the next one does not', async () => {
    const c = connect()
    expect((await pay(c, 1000)).result).toBeDefined()
    expect((await pay(c, 1)).error.code).toBe('QUOTA_EXCEEDED')
    expect(transferTask).toHaveBeenCalledTimes(1)
    expect(c.remainingLimit).toBe(0)
  })

  test('the total limit outlives the period', async () => {
    const c = connect({totalLimit: 1500})
    await addTx(1000, Status.COMPLETED, APP, new Date(2026, 0, 5))
    expect((await pay(c, 501)).error.message).toContain('total')
    expect((await pay(c, 500)).result).toBeDefined()
  })

  test('a mint quoting an excessive fee is refused before paying', async () => {
    mockFeeReserve = 500
    expect((await pay(connect(), 100)).error.code).toBe('QUOTA_EXCEEDED')
    expect(transferTask).not.toHaveBeenCalled()
  })

  test('failed payments report their own error, also twice in a row, and are not counted', async () => {
    ;(transferTask as jest.Mock).mockImplementation(async (_b, amount) => ({
      transaction: await addTx(amount, Status.ERROR), message: 'No route', error: {},
    }))
    const c = connect()
    expect((await pay(c, 900)).error.message).toBe('No route')
    expect((await pay(c, 900)).error.message).toBe('No route')
    expect(getNwcSpending(c).period).toBe(0)
  })

  test('paid notifications of one connection replace each other', async () => {
    const c = connect()
    await pay(c, 10)
    await pay(c, 10)
    const ids = (NotificationService.createLocalNotification as jest.Mock).mock.calls.map(call => call[3])
    expect(ids).toEqual([`nwc-paid-${APP}`, `nwc-paid-${APP}`])
  })
})

describe('what counts as spent', () => {
  test('in flight counts, failed and foreign payments do not', async () => {
    for (const s of [Status.DRAFT, Status.EXECUTING, Status.PENDING, Status.RECOVERED, Status.COMPLETED]) await addTx(10, s)
    for (const s of [Status.ERROR, Status.REVERTED, Status.EXPIRED, Status.BLOCKED]) await addTx(1000, s)
    await addTx(1000, Status.COMPLETED, 'other-app')
    await Database.addTransactionAsync({type: TransactionType.TRANSFER, amount: 1000, unit: 'sat', data: '[]', mint: 'm', status: Status.COMPLETED} as any)
    expect(Database.getNwcSpentAmount(APP)).toBe(50)
  })

  test('a minute limit renews with the next minute', async () => {
    const c = connect({limitPeriod: 'minute'})
    await addTx(10, Status.COMPLETED, APP, new Date(2026, 5, 1, 12, 0, 59))
    expect(getNwcSpending(c, new Date(2026, 5, 1, 12, 0, 59, 500)).period).toBe(10)
    expect(getNwcSpending(c, new Date(2026, 5, 1, 12, 1, 0)).period).toBe(0)
  })

  test('a monthly charge on Jan 31 does not block the one on Feb 28', async () => {
    const c = connect({limitPeriod: 'month', limitStartAt: new Date('2026-01-31T00:00:00Z')})
    await addTx(1000, Status.COMPLETED, APP, new Date('2026-01-31T09:00:00Z'))
    expect(getNwcSpending(c, new Date('2026-02-27T09:00:00Z')).period).toBe(1000)
    expect(getNwcSpending(c, new Date('2026-02-28T09:00:00Z')).period).toBe(0)
  })

  test('a clock set back before the first period counts everything', async () => {
    const c = connect({limitStartAt: new Date(2026, 5, 1)})
    await addTx(10, Status.COMPLETED, APP, new Date(2026, 5, 2))
    expect(getNwcSpending(c, new Date(2026, 4, 1)).period).toBe(10)
  })
})

test('an expired request is ignored, one without the tag is not', async () => {
  const now = Math.floor(Date.now() / 1000)
  expect(isNwcRequestExpired({tags: []})).toBe(false)
  expect(isNwcRequestExpired({tags: [['expiration', `${now + 60}`]]})).toBe(false)
  const expired = {...request, tags: [['expiration', `${now - 60}`]]}
  await connect().handleNwcRequestTask(expired, {method: 'pay_invoice', params: {invoice: '10'}})
  expect(mockEnsureProofsLoaded).not.toHaveBeenCalled()
  expect(transferTask).not.toHaveBeenCalled()
})

test('a connection saved with a daily limit keeps it, and saves in the new shape', () => {
  const c = NwcConnectionModel.create({
    name: 'Old', connectionPubkey: APP, connectionSecret: 's',
    dailyLimit: 500, remainingDailyLimit: 100, currentDay: Date.now(),
  } as any)
  expect(c).toMatchObject({limitPeriod: 'day', periodLimit: 500, totalLimit: undefined})
  const saved: any = getSnapshot(c)
  expect(saved.dailyLimit).toBeUndefined()
  expect(migrateNwcConnection(saved)).toBe(saved)
})

test('fee cap: 3 % of the amount, 2 sats always pass', () => {
  expect([1, 66, 99, 100, 1000].map(maxNwcFee)).toEqual([2, 2, 2, 3, 30])
})
