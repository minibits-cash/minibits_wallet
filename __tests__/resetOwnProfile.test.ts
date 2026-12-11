/**
 * Reset of an own-keys wallet to its Minibits address: local keys and tokens may change only
 * after the server accepted the reset, and the user's own key must never sign a new kind-0.
 */
jest.mock('../src/services/logService', () => ({
  log: {debug: jest.fn(), error: jest.fn(), info: jest.fn(), trace: jest.fn(), warn: jest.fn()},
}))
jest.mock('../src/i18n', () => ({translate: (key: string) => key}))
jest.mock('../src/models/AuthStore', () => ({
  proveKeyControl: jest.fn(async () => ({newPubkeyChallenge: 'c', newPubkeySignature: 's'})),
}))
jest.mock('../src/services', () => ({
  KeyChain: {
    hasWalletKeys: jest.fn(async () => true),
    getWalletKeys: jest.fn(),
    saveWalletKeys: jest.fn(),
    deriveNostrKeyPair: jest.fn(() => ({publicKey: 'derived', privateKey: 'dsk'})),
  },
  MinibitsClient: {resetWalletProfile: jest.fn(), getWalletProfileBySeedHash: jest.fn()},
  NostrClient: {publish: jest.fn(async () => undefined)},
  log: {debug: jest.fn(), error: jest.fn(), info: jest.fn(), trace: jest.fn(), warn: jest.fn()},
}))

import {types} from 'mobx-state-tree'
import {KeyChain, MinibitsClient, NostrClient} from '../src/services'
import {WalletProfileStoreModel} from '../src/models/WalletProfileStore'
import {resetOwnProfile} from '../src/utils/resetOwnProfile'

const kc = KeyChain as any, api = MinibitsClient as any, nostr = NostrClient as any
const OWN = 'me@own.com', MINIBITS = 'wallet1@minibits.cash'

const TestRoot = types.model({
  walletProfileStore: types.optional(WalletProfileStoreModel, {}),
  relaysStore: types.optional(
    types.model({}).views(() => ({get allUrls() { return ['wss://r'] }})).actions(() => ({ensureRelays() {}})), {}),
})

const record = (pubkey: string, nip05: string) =>
  ({id: 1, pubkey, nip05, walletId: 'wallet1', name: 'wallet1', lud16: nip05, avatar: 'https://a/1.png', createdAt: ''})
const fail = (status?: number, name = 'NETWORK_ERROR') => Object.assign(new Error('srv'), {name, params: {status}})
const flush = () => new Promise(r => setImmediate(r))

let order: string[], stored: any, stores: any

beforeEach(() => {
  jest.clearAllMocks()
  order = []
  stored = {walletId: 'wallet1', SEED: {mnemonic: 'm', seedHash: 'h', seed: 's'}, NOSTR: {publicKey: 'own', privateKey: 'osk'}}
  api.resetWalletProfile.mockReset().mockImplementation(async () => { order.push('server'); return record('derived', MINIBITS) })
  api.getWalletProfileBySeedHash.mockReset()
  kc.getWalletKeys.mockImplementation(async () => stored)
  kc.saveWalletKeys.mockImplementation(async (k: any) => { order.push('save'); stored = k })
  const root = TestRoot.create({walletProfileStore: {pubkey: 'own', nip05: OWN, isOwnProfile: true}})
  stores = {
    walletProfileStore: root.walletProfileStore,
    walletStore: {getCachedWalletKeys: async () => stored, cleanCachedWalletKeys: jest.fn()},
    authStore: {
      clearTokens: jest.fn(async () => order.push('clear')),
      enrollDevice: jest.fn(async () => order.push('enroll')),
    },
  }
})

const expectUnchanged = () => {
  expect(stored.NOSTR.publicKey).toBe('own')
  expect(stores.authStore.clearTokens).not.toHaveBeenCalled()
  expect(stores.authStore.enrollDevice).not.toHaveBeenCalled()
}

test('asks the server first, then switches keys and publishes only under the derived key', async () => {
  // hold the reset between hydrate and save, where the old key could sign the new profile
  kc.saveWalletKeys.mockImplementation(async (k: any) => { await flush(); order.push('save'); stored = k })
  await resetOwnProfile(stores)
  await flush()
  expect(order).toEqual(['server', 'save', 'clear', 'enroll'])
  expect(stores.walletProfileStore).toMatchObject({isOwnProfile: false, nip05: MINIBITS, pubkey: 'derived'})
  expect(nostr.publish).toHaveBeenCalledTimes(1)
  expect(nostr.publish.mock.calls[0][2].publicKey).toBe('derived')
})

test.each([[429], [500], [undefined]])('failure %s leaves keys and tokens unchanged', async status => {
  api.resetWalletProfile.mockImplementation(async () => { throw fail(status) })
  await expect(resetOwnProfile(stores)).rejects.toThrow('srv')
  expectUnchanged()
  expect(stores.walletProfileStore.isOwnProfile).toBe(true)
})

test('401 is retried once with a fresh proof', async () => {
  api.resetWalletProfile.mockImplementationOnce(async () => { throw fail(401) })
  await resetOwnProfile(stores)
  expect(api.resetWalletProfile).toHaveBeenCalledTimes(2)
  expect(stored.NOSTR.publicKey).toBe('derived')
})

test('409 address taken', async () => {
  api.resetWalletProfile.mockImplementation(async () => { throw fail(409, 'ADDRESS_TAKEN') })
  await expect(resetOwnProfile(stores)).rejects.toThrow('resetOwnProfileAddressTaken')
  expectUnchanged()
  expect(stores.walletProfileStore.isOwnProfile).toBe(true)
})

test('409 already a Minibits profile under the current key clears isOwnProfile only', async () => {
  api.resetWalletProfile.mockImplementation(async () => { throw fail(409, 'ALREADY_MINIBITS_PROFILE') })
  api.getWalletProfileBySeedHash.mockResolvedValue(record('own', MINIBITS))
  await resetOwnProfile(stores)
  expectUnchanged()
  expect(stores.walletProfileStore.isOwnProfile).toBe(false)
})

test('404 after a reset whose response was lost completes the key switch', async () => {
  api.resetWalletProfile.mockImplementation(async () => { throw fail(404) })
  api.getWalletProfileBySeedHash.mockResolvedValue(record('derived', MINIBITS))
  await resetOwnProfile(stores)
  expect(stored.NOSTR.publicKey).toBe('derived')
  expect(stores.walletProfileStore.isOwnProfile).toBe(false)
})

test('404 with the route missing or a foreign profile changes nothing', async () => {
  api.resetWalletProfile.mockImplementation(async () => { throw fail(404) })
  for (const r of [record('own', OWN), record('stranger', MINIBITS)]) {
    api.getWalletProfileBySeedHash.mockResolvedValue(r)
    await expect(resetOwnProfile(stores)).rejects.toThrow('srv')
    expectUnchanged()
    expect(stores.walletProfileStore.isOwnProfile).toBe(true)
  }
})

test('own profile publishes no kind-0, hydrate takes isOwnProfile from the server', async () => {
  await stores.walletProfileStore.publishToRelays()
  expect(nostr.publish).not.toHaveBeenCalled()
  await stores.walletProfileStore.hydrate(record('own', MINIBITS))
  expect(stores.walletProfileStore.isOwnProfile).toBe(false)
  await stores.walletProfileStore.hydrate(record('own', OWN))
  expect(stores.walletProfileStore.isOwnProfile).toBe(true)
})
