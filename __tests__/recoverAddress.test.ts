/**
 * Address-only recovery is signed by the key of the typed seed phrase, and a profile not stored
 * under that key is refused once, leaving the local profile unchanged.
 */
const mockLog = {debug: jest.fn(), error: jest.fn(), info: jest.fn(), trace: jest.fn(), warn: jest.fn()}
jest.mock('../src/services/logService', () => ({get log() { return mockLog }}))
jest.mock('../src/models', () => ({
  rootStoreInstance: {authStore: {getValidAccessToken: async () => 'jwt'}},
}))
jest.mock('../src/models/AuthStore', () => ({
  proveKeyControl: jest.fn(async () => ({newPubkeyChallenge: 'c', newPubkeySignature: 's'})),
}))
jest.mock('../src/services', () => ({
  KeyChain: {hasWalletKeys: jest.fn(async () => false)},
  MinibitsClient: jest.requireActual('../src/services/minibitsService').MinibitsClient,
  NostrClient: {},
}))

import {types} from 'mobx-state-tree'
import {proveKeyControl} from '../src/models/AuthStore'
import {WalletProfileStoreModel} from '../src/models/WalletProfileStore'
import {Err} from '../src/utils/AppError'

const seedKeys = {publicKey: 'seedpub', privateKey: 'seedsk'}
const fetchMock = jest.fn()
const respond = (status: number, body: any) => fetchMock.mockResolvedValueOnce({status, json: async () => body})

let store: any

beforeEach(() => {
  jest.clearAllMocks()
  global.fetch = fetchMock as any
  jest.spyOn(global, 'setTimeout').mockReturnValue(0 as any) // fetchApi never clears its timeout timer
  store = types.model({walletProfileStore: WalletProfileStoreModel})
    .create({walletProfileStore: {pubkey: 'current', nip05: 'new@minibits.cash'}}).walletProfileStore
})
afterEach(() => jest.restoreAllMocks())

test('signs with the seed key and keeps the current pubkey', async () => {
  respond(200, {pubkey: 'current', nip05: 'old@minibits.cash', walletId: 'w', name: 'old', lud16: null, avatar: 'a'})
  await store.recoverAddress('hash', seedKeys)

  expect(proveKeyControl).toHaveBeenCalledWith(seedKeys)
  const [url, options] = fetchMock.mock.calls[0]
  expect(url).toMatch(/\/profile\/recoverAddress$/)
  expect(JSON.parse(options.body)).toEqual({
    seedHash: 'hash', seedPubkey: 'seedpub', seedPubkeyChallenge: 'c', seedPubkeySignature: 's',
  })
  expect(store).toMatchObject({pubkey: 'current', nip05: 'old@minibits.cash'})
})

test.each([
  ['recoverAddress', () => store.recoverAddress('hash', seedKeys)],
  ['recover', () => store.recover('hash', seedKeys)],
])('%s: key mismatch surfaces without a retry or a profile change', async (_name, call) => {
  respond(403, {error: {name: 'PROFILE_KEY_MISMATCH', message: 'mismatch'}})
  await expect(call()).rejects.toMatchObject({name: Err.PROFILE_KEY_MISMATCH, params: {status: 403}})
  expect(fetchMock).toHaveBeenCalledTimes(1)
  expect(store).toMatchObject({pubkey: 'current', nip05: 'new@minibits.cash'})
})
