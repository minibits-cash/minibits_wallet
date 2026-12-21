/**
 * The NWC relay listener: one subscription, covering all current connections, and a status
 * that is true only while requests can arrive.
 */
jest.mock('../src/services/logService', () => ({
  log: {debug: jest.fn(), error: jest.fn(), info: jest.fn(), trace: jest.fn(), warn: jest.fn()},
}))
const RELAY = 'wss://relay.test/'
const mockStatus = new Map<string, boolean>()
const mockSubs: {filter: any, handlers: any, close: jest.Mock}[] = []
jest.mock('../src/services', () => ({
  log: {debug: jest.fn(), error: jest.fn(), info: jest.fn(), trace: jest.fn(), warn: jest.fn()},
  Database: {}, KeyChain: {}, SyncQueue: {},
  NostrClient: {
    getMinibitsRelays: () => ['wss://relay.test/'],
    getNormalizedRelayUrl: (url: string) => url,
    getRelayPool: () => ({
      listConnectionStatus: () => mockStatus,
      subscribeMany: (_relays: string[], filter: any, handlers: any) => {
        const sub = {filter, handlers, close: jest.fn()}
        mockSubs.push(sub)
        return {close: sub.close}
      },
    }),
  },
}))
jest.mock('../src/services/notificationService', () => ({NotificationService: {}}))
jest.mock('../src/services/wallet/topupTask', () => ({topupTask: jest.fn()}))
jest.mock('../src/services/wallet/transferTask', () => ({transferTask: jest.fn()}))
jest.mock('../src/models/helpers/getRootStore', () => ({
  getRootStore: () => ({walletProfileStore: {pubkey: 'wallet'}, relaysStore: {}}),
}))

import {unprotect} from 'mobx-state-tree'
import {NwcStoreModel} from '../src/models/NwcStore'

const newStore = () => {
  const store = NwcStoreModel.create({nwcConnections: [connection(1)]})
  unprotect(store) // the tests edit the connections directly
  return store
}
const connection = (n: number) => ({name: `App ${n}`, connectionPubkey: `pk${n}`, connectionSecret: `s${n}`, periodLimit: 1})

beforeEach(() => {
  mockSubs.length = 0
  mockStatus.clear()
  mockStatus.set(RELAY, true)
})

test('listening again covers a new connection and replaces the previous subscription', () => {
  const store = newStore()
  store.listenForNwcEvents()
  store.nwcConnections.push(connection(2) as any)
  store.listenForNwcEvents()

  expect(mockSubs).toHaveLength(2)
  expect(mockSubs[1].filter.authors).toEqual(['pk1', 'pk2'])
  expect(mockSubs[0].close).toHaveBeenCalledTimes(1)

  // the replaced one reports its close late: the new one must survive it
  mockSubs[0].handlers.onclose()
  expect(mockSubs[1].close).not.toHaveBeenCalled()
  expect(store.isNwcListenerActive).toBe(true)
})

test('status follows the connection, not just the subscription', () => {
  const store = newStore()
  mockStatus.clear() // still connecting
  store.listenForNwcEvents()
  expect(store.isNwcListenerActive).toBe(false)

  mockStatus.set(RELAY, true)
  mockSubs[0].handlers.oneose()
  expect(store.isNwcListenerActive).toBe(true)

  mockStatus.set(RELAY, false) // connection lost, the pool keeps the subscription
  store.updateListenerStatus()
  expect(store.isNwcListenerActive).toBe(false)
})

test('not listening once closed, or without connections', () => {
  const store = newStore()
  store.listenForNwcEvents()
  mockSubs[0].handlers.onclose()
  expect(store.isNwcListenerActive).toBe(false)

  store.listenForNwcEvents()
  store.nwcConnections.clear()
  store.listenForNwcEvents()
  expect(mockSubs[1].close).toHaveBeenCalledTimes(1)
  expect(store.isNwcListenerActive).toBe(false)
})
