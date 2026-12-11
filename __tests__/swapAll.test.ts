/**
 * Swapping ecash recovered from another seed to the wallet's own: what could not be swapped must
 * be reported (the user is told which seed phrase to keep), and no failure may lose proofs.
 * Real stores and database; the mint calls, the queue and the resolver's work are stubbed.
 *
 * @jest-environment node
 */
jest.mock('../src/services/logService', () => ({
  log: {debug: jest.fn(), error: jest.fn(), info: jest.fn(), trace: jest.fn(), warn: jest.fn()},
}))
jest.mock('../src/i18n', () => ({translate: (key: string) => key}))
jest.mock('../src/services/nostrService', () => ({NostrClient: {getFirstTagValue: jest.fn()}}))
jest.mock('../src/services/wallet/queueHelper', () => ({createQueueAwaitable: jest.fn()}))
jest.mock('../src/services/wallet/operations/interruptedOperations', () => ({
  InterruptedOperationService: {resolveInterruptedOperationsTask: jest.fn()},
}))

const mockWalletStore = {
  getWallet: jest.fn(async (_url: string) => ({getFeesForProofs: () => ({toNumber: (): number => 1})})),
  receive: jest.fn(),
}
let mockTxs: any[] = []
const mockTransactionsStore = {
  findById: (id: number) => mockTxs.find(t => t.id === id),
  addTransaction: jest.fn(),
}
let mockRoot: any
jest.mock('../src/models', () => ({
  get rootStoreInstance() { return mockRoot },
}))

import {applySnapshot, types} from 'mobx-state-tree'
import {MintsStoreModel} from '../src/models/MintsStore'
import {ProofsStoreModel} from '../src/models/ProofsStore'
import {TransactionModel} from '../src/models/Transaction'
import {Database} from '../src/services/db'
import {MintError} from '../src/utils/AppError'

mockRoot = types
  .model('RootStore', {
    mintsStore: types.optional(MintsStoreModel, {}),
    proofsStore: types.optional(ProofsStoreModel, {}),
    txs: types.array(TransactionModel),
  })
  .volatile(() => ({transactionsStore: mockTransactionsStore, walletStore: mockWalletStore}))
  .actions(self => ({addTx(t: any) { self.txs.push(t); return self.txs[self.txs.length - 1] }}))
  .create({})
const {SwapAllOperationService} = require('../src/services/wallet/operations/swapAllOperations')

const A = 'https://a.test', B = 'https://b.test'
const state = (s: string) => mockRoot.proofsStore.getBySecret(s)?.state
const counters = {keysetId: 'ka', start: 0, count: 1, next: 1}

/** Swap succeeds: one output of the input amount less a fee of 1. */
const swapOk = async (_url: string, _unit: string, token: any, txId: number) => ({
  proofs: [{id: token.proofs[0].id, amount: token.proofs.reduce((s: number, p: any) => s + Number(p.amount), 0) - 1, secret: `new${txId}`, C: 'C'}],
  swapFeePaid: 1,
})

beforeEach(() => {
  jest.clearAllMocks()
  Database.getInstance().executeBatch([
    ['DELETE FROM proofs'], ['DELETE FROM reservations'], ['DELETE FROM mint_counters'], ['DELETE FROM transactions'],
  ])
  mockTxs = []
  mockRoot.proofsStore.interruptedReservations.clear()
  const p = (secret: string, amount: number, mintUrl: string, id: string) =>
    ({id, amount, secret, C: 'C', unit: 'sat', tId: 1, mintUrl, state: 'UNSPENT'})
  const proofs = [p('a1', 64, A, 'ka'), p('a2', 32, A, 'ka'), p('b1', 8, B, 'kb')]
  const mint = (id: string, mintUrl: string, k: string) => ({
    id, mintUrl, units: ['sat'], keysets: [{id: k, unit: 'sat', active: true}],
    proofsCounters: [{keyset: k, unit: 'sat'}],
  })
  applySnapshot(mockRoot, {
    mintsStore: {mints: [mint('mint1111', A, 'ka'), mint('mint2222', B, 'kb')]},
    proofsStore: {proofs: Object.fromEntries(proofs.map(x => [x.secret, x]))},
    txs: [],
  } as any)
  Database.addOrUpdateProofs([...mockRoot.proofsStore.proofs.values()], 'UNSPENT')
  mockTransactionsStore.addTransaction.mockImplementation(async (t: any) => {
    const row = await Database.addTransactionAsync(t)
    const tx = mockRoot.addTx({...t, id: row.id, createdAt: new Date()})
    mockTxs.push(tx)
    return tx
  })
  mockWalletStore.receive.mockReset().mockImplementation(swapOk as any)
})

test('swaps every mint, the balance drops only by the fees', async () => {
  const {remaining} = await SwapAllOperationService.swapAllTask()

  expect(remaining).toEqual([])
  expect([state('a1'), state('a2'), state('b1')]).toEqual(['SPENT', 'SPENT', 'SPENT'])
  expect(mockRoot.proofsStore.getUnitBalance('sat').unitBalance).toBe(95 + 7)
  expect(mockTxs.map(t => [t.status, t.amount, t.fee])).toEqual([['COMPLETED', 0, 1], ['COMPLETED', 0, 1]])
  expect(Database.getOpenReservations()).toEqual([])
})

test('a mint that fails is reported, stays spendable, and only it is retried', async () => {
  mockWalletStore.receive.mockImplementation((async (url: string, ...rest: any[]) => {
    if (url === A) throw new MintError('rejected', {code: 11000})
    return (swapOk as any)(url, ...rest)
  }) as any)
  const {remaining} = await SwapAllOperationService.swapAllTask()

  expect(remaining.sort()).toEqual(['a1', 'a2'])
  expect([state('a1'), state('a2'), state('b1')]).toEqual(['UNSPENT', 'UNSPENT', 'SPENT'])
  expect(Database.getOpenReservations()).toEqual([])

  mockWalletStore.receive.mockReset().mockImplementation(swapOk as any)
  expect((await SwapAllOperationService.swapAllTask(remaining)).remaining).toEqual([])
  expect(mockWalletStore.receive).toHaveBeenCalledTimes(1)
})

test('no answer from the mint: proofs are held with their counter range, never called swapped', async () => {
  mockWalletStore.receive.mockImplementation((async (url: string, _u: any, _t: any, _id: any, opts: any) => {
    if (url === B) throw new MintError('rejected', {code: 11000})
    opts.onCountersReserved(counters)
    throw new MintError('Network request failed')
  }) as any)
  const {remaining} = await SwapAllOperationService.swapAllTask()

  expect(remaining.sort()).toEqual(['a1', 'a2', 'b1'])
  expect([state('a1'), state('a2')]).toEqual(['PENDING', 'PENDING'])
  expect(mockRoot.proofsStore.interruptedReservations.size).toBe(1)
  expect(Database.getOpenReservations()).toMatchObject([{operationType: 'swap-all', counters}])
  // A restart must hold it too, not roll it back
  mockRoot.proofsStore.interruptedReservations.clear()
  expect(mockRoot.proofsStore.recoverOrphanReservations()).toEqual({recoveredCount: 0, heldCount: 1})
})

test('ecash not worth its fee is left alone and reported', async () => {
  mockWalletStore.getWallet.mockImplementation(async (url: string) =>
    ({getFeesForProofs: () => ({toNumber: () => (url === B ? 8 : 1)})}))
  const {remaining} = await SwapAllOperationService.swapAllTask()
  expect(remaining).toEqual(['b1'])
  expect(state('b1')).toBe('UNSPENT')
  expect(mockTxs).toHaveLength(1)
})
