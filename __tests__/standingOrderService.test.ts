/**
 * StandingOrderService against a real database and a fake mockServer.
 *
 * Pins the two rules with branches: a new order whose start passed while it was being
 * saved starts again a little later (so the server never silently skips the first run),
 * and sync puts back on the server what the server lost (an order, or a pause).
 */
jest.mock('../src/services/logService', () => ({
  log: {debug: jest.fn(), error: jest.fn(), info: jest.fn(), trace: jest.fn(), warn: jest.fn()},
}))
// eventEmitter imports the services barrel, which reaches the screens
jest.mock('../src/services', () => ({
  log: {debug: jest.fn(), error: jest.fn(), info: jest.fn(), trace: jest.fn(), warn: jest.fn()},
}))
jest.mock('../src/services/standingOrders/standingOrderRunner', () => ({
  StandingOrderRunner: {skipDuePeriods: jest.fn(), retry: jest.fn(), resolveUnfinishedRuns: jest.fn(), catchUp: jest.fn()},
}))
let mockSeed = 'current seed'
jest.mock('../src/models', () => ({
  rootStoreInstance: {
    userSettingsStore: {
      isStandingOrderBackupOn: true,
      setIsStandingOrderBackupOn(isOn: boolean) { this.isStandingOrderBackupOn = isOn },
    },
    walletProfileStore: {device: 'token'},
    walletStore: {getCachedWalletKeys: async () => ({SEED: {mnemonic: mockSeed}})},
  },
}))
// one fixed key per mnemonic, as NIP-06 derivation gives
const mockKeys = new Map<string, {privateKey: string, publicKey: string}>()
jest.mock('../src/services/keyChain', () => ({
  KeyChain: {
    deriveNostrKeyPair: (mnemonic: string) => {
      if (!mockKeys.has(mnemonic)) {
        const {generateSecretKey, getPublicKey} = require('nostr-tools/pure')
        const {bytesToHex} = require('@noble/hashes/utils.js')
        const sk = generateSecretKey()
        mockKeys.set(mnemonic, {privateKey: bytesToHex(sk), publicKey: getPublicKey(sk)})
      }
      return mockKeys.get(mnemonic)
    },
  },
}))
const mockMmkv = new Map<string, any>()
jest.mock('../src/services/mmkvStorage', () => ({
  MMKVStorage: {load: (k: string) => mockMmkv.get(k), save: (k: string, v: any) => mockMmkv.set(k, v)},
}))
jest.mock('../src/services/notificationService', () => ({
  NotificationService: {
    areNotificationsEnabled: jest.fn(async () => true),
    addNwcQueueTask: jest.fn((_id: string, task: () => Promise<void>) => task()),
  },
}))
let mockOwnToken = 'token-a'
jest.mock('@react-native-firebase/messaging', () => () => ({getToken: jest.fn(async () => mockOwnToken)}))

const mockServer = new Map<string, any>()
const mockServerOrder = (orderRef: string, body: any, extra: any = {}) => ({
  orderRef, interval: body.interval, startAt: body.startAt, endAt: body.endAt ?? null,
  nextRunAt: body.startAt, lastAttemptAt: null, lastError: null, failedPeriods: 0,
  isActive: true, isPaused: false, isFinished: false, encryptedOrder: null, ...extra,
})

jest.mock('../src/services/minibitsService', () => ({
  MinibitsClient: {
    putStandingOrder: jest.fn(async (orderRef: string, s: any) => {
      const saved = mockServerOrder(orderRef, s, {isPaused: mockServer.get(orderRef)?.isPaused ?? false})
      mockServer.set(orderRef, saved)
      return saved
    }),
    putStandingOrderPaused: jest.fn(async (orderRef: string, isPaused: boolean) => {
      mockServer.set(orderRef, {...mockServer.get(orderRef), isPaused})
      return mockServer.get(orderRef)
    }),
    getStandingOrders: jest.fn(async () => [...mockServer.values()]),
    deleteStandingOrder: jest.fn(async (orderRef: string) => ({deleted: mockServer.delete(orderRef) ? 1 : 0})),
    getRegisteredDeviceToken: jest.fn(async () => 'token-a'),
    putStandingOrderBackup: jest.fn(async (orderRef: string, encryptedOrder: string | null) => {
      if (!mockServer.has(orderRef)) throw Object.assign(new Error('Not found'), {params: {status: 404}})
      mockServer.set(orderRef, {...mockServer.get(orderRef), encryptedOrder})
      return {orderRef, isBackedUp: !!encryptedOrder}
    }),
  },
}))

import {Database} from '../src/services/db'
import {MinibitsClient} from '../src/services/minibitsService'
import {StandingOrderService} from '../src/services/standingOrders/standingOrderService'
import {StandingOrderRunner} from '../src/services/standingOrders/standingOrderRunner'
import {StandingOrderStatus as Status} from '../src/services/standingOrders/types'
import {decryptBackup, encryptBackup} from '../src/services/standingOrders/standingOrderBackup'
import {KeyChain} from '../src/services/keyChain'
import {rootStoreInstance} from '../src/models'

const draft = (startAt: string) => ({payee: 'Alice@GetAlby.com ', amount: 5000, interval: 'day' as const, startAt})
const inMinutes = (m: number) => new Date(Date.now() + m * 60_000).toISOString()

beforeEach(() => {
  mockServer.clear()
  mockMmkv.clear()
  mockSeed = 'current seed'
  rootStoreInstance.userSettingsStore.setIsStandingOrderBackupOn(true)
  jest.clearAllMocks()
  Database.getInstance().executeBatch([['DELETE FROM standing_orders'], ['DELETE FROM standing_order_runs']])
})

describe('StandingOrderService', () => {
  test('create saves the order on the server and locally', async () => {
    const view = await StandingOrderService.create(draft(inMinutes(2)))

    expect(view).toMatchObject({payee: 'alice@getalby.com', status: Status.ACTIVE, paidCount: 0, backupDirty: true})
    expect(view.serverState?.isActive).toBe(true)
    expect(mockServer.has(view.orderRef)).toBe(true)
    expect(MinibitsClient.putStandingOrder).toHaveBeenCalledTimes(1)
  })

  test('a start that passed while saving is moved a little later', async () => {
    // the server answers with the next period, as it does for a start in the past
    ;(MinibitsClient.putStandingOrder as jest.Mock).mockImplementationOnce(async (orderRef: string, s: any) => {
      const saved = mockServerOrder(orderRef, s, {nextRunAt: new Date(Date.now() + 86_400_000).toISOString()})
      mockServer.set(orderRef, saved)
      return saved
    })

    const view = await StandingOrderService.create(draft(inMinutes(-1)))

    expect(MinibitsClient.putStandingOrder).toHaveBeenCalledTimes(2)
    const startIn = new Date(view.startAt).getTime() - Date.now()
    expect(startIn).toBeGreaterThan(4 * 60_000)
    expect(startIn).toBeLessThanOrEqual(5 * 60_000)
  })

  test('the payee of an order cannot change', async () => {
    const {orderRef} = await StandingOrderService.create(draft(inMinutes(2)))

    await expect(StandingOrderService.update(orderRef, {...draft(inMinutes(2)), payee: 'bob@minibits.cash'})).rejects.toThrow('cannot be changed')
    await expect(StandingOrderService.update(orderRef, {...draft(inMinutes(2)), amount: 21})).resolves.toMatchObject({amount: 21})
  })

  test('sync puts back an order and a pause the server lost', async () => {
    const lost = await StandingOrderService.create(draft(inMinutes(2)))
    const paused = await StandingOrderService.create(draft(inMinutes(2)))
    await StandingOrderService.pause(paused.orderRef)

    mockServer.delete(lost.orderRef)
    mockServer.set(paused.orderRef, {...mockServer.get(paused.orderRef), isPaused: false}) // the pause call had failed

    await StandingOrderService.sync()

    expect(mockServer.has(lost.orderRef)).toBe(true)
    expect(mockServer.get(paused.orderRef).isPaused).toBe(true)
  })

  test('a server that no longer knows the profile stops the local orders', async () => {
    const {orderRef} = await StandingOrderService.create(draft(inMinutes(2)))
    ;(MinibitsClient.getStandingOrders as jest.Mock).mockRejectedValueOnce(Object.assign(new Error('gone'), {params: {status: 404}}))

    await StandingOrderService.sync()

    expect(StandingOrderService.get(orderRef)?.status).toBe(Status.STOPPED)
  })

  test('delete removes the order from the server, then locally', async () => {
    const {orderRef} = await StandingOrderService.create(draft(inMinutes(2)))
    await StandingOrderService.remove(orderRef)

    expect(mockServer.has(orderRef)).toBe(false)
    expect(StandingOrderService.get(orderRef)).toBeUndefined()
  })

  test('catches up only on the phone the server pushes to', async () => {
    // catchUp gets the check and calls it only when a period is due
    const canPay = async () => {
      await StandingOrderService.onAppOpen()
      return jest.mocked(StandingOrderRunner.catchUp).mock.lastCall![0]()
    }

    mockOwnToken = 'token-a'
    expect(await canPay()).toBe(true)

    // the profile moved to another phone, or this phone's new token is not on the server yet
    mockOwnToken = 'token-b'
    expect(await canPay()).toBe(false)

    jest.mocked(MinibitsClient.getRegisteredDeviceToken).mockRejectedValueOnce(new Error('offline'))
    mockOwnToken = 'token-a'
    expect(await canPay()).toBe(false)
  })

  test('after a recovery restores orders with a readable backup, paused, and deletes the rest', async () => {
    const local = await StandingOrderService.create(draft(inMinutes(60)))
    const recoveredKey = KeyChain.deriveNostrKeyPair('recovered seed')
    const backup = {
      orderRef: 'restored', payee: 'bob@getalby.com', amount: 2100, unit: 'sat', memo: 'Gym', interval: 'month',
      startAt: '2026-01-05T09:00:00.000Z', endAt: null, runs: null, paidCount: 11, status: Status.ACTIVE,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    } as any
    mockServer.set('restored', mockServerOrder('restored', backup, {encryptedOrder: encryptBackup(backup, recoveredKey)}))
    mockServer.set('noBackup', mockServerOrder('noBackup', backup))
    mockServer.set('otherSeed', mockServerOrder('otherSeed', backup, {encryptedOrder: encryptBackup({...backup, orderRef: 'otherSeed'}, KeyChain.deriveNostrKeyPair('another seed'))}))

    // recoverAddress: the wallet keeps its current seed, the orders came backed up to the recovered one
    await StandingOrderService.afterProfileMoved('recovered seed')

    expect(Database.getStandingOrder('restored')).toMatchObject({
      status: Status.PAUSED, payee: 'bob@getalby.com', amount: 2100, paidCount: 11, backupDirty: false,
    })
    expect(mockServer.get('restored').isPaused).toBe(true)
    expect([...mockServer.keys()].sort()).toEqual([local.orderRef, 'restored'].sort())
    expect(StandingOrderService.getRestoredCount()).toBe(1)

    // every backup is now readable with the seed the wallet has
    const currentKey = KeyChain.deriveNostrKeyPair('current seed')
    expect(decryptBackup(mockServer.get('restored').encryptedOrder, 'restored', currentKey)?.paidCount).toBe(11)
    expect(decryptBackup(mockServer.get(local.orderRef).encryptedOrder, local.orderRef, currentKey)?.amount).toBe(5000)
  })

  test('the Privacy switch removes every backup, and puts them back', async () => {
    const {orderRef} = await StandingOrderService.create(draft(inMinutes(60)))

    await StandingOrderService.setBackupEnabled(false)
    expect(mockServer.get(orderRef).encryptedOrder).toBeNull()

    await StandingOrderService.setBackupEnabled(true)
    expect(decryptBackup(mockServer.get(orderRef).encryptedOrder, orderRef, KeyChain.deriveNostrKeyPair(mockSeed))).toBeDefined()
  })
})
