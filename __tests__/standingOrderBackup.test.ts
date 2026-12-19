/**
 * Standing order backups: NIP-44 to the seed key, padded to one size, and only adopted
 * when they open with the right seed and belong to the order they were stored under.
 */
jest.mock('../src/services/logService', () => ({
  log: {debug: jest.fn(), error: jest.fn(), info: jest.fn(), trace: jest.fn(), warn: jest.fn()},
}))

import {generateSecretKey, getPublicKey} from 'nostr-tools/pure'
import {bytesToHex} from '@noble/hashes/utils.js'
import {decryptBackup, encryptBackup} from '../src/services/standingOrders/standingOrderBackup'
import {StandingOrder, StandingOrderStatus as Status} from '../src/services/standingOrders/types'

const newKey = () => {
  const sk = generateSecretKey()
  return {privateKey: bytesToHex(sk), publicKey: getPublicKey(sk)}
}

const order = (extra: Partial<StandingOrder> = {}): StandingOrder => ({
  orderRef: 'o1', payee: 'alice@getalby.com', amount: 5000, unit: 'sat', memo: 'Rent',
  interval: 'month', startAt: '2027-01-31T09:00:00.000Z', endAt: null, runs: 12,
  status: Status.ACTIVE, paidCount: 3, createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-18T00:00:00.000Z',
  ...extra,
})

describe('standing order backup', () => {
  test('round-trips with the seed key', () => {
    const key = newKey()
    expect(decryptBackup(encryptBackup(order(), key), 'o1', key)).toEqual({
      orderRef: 'o1', updatedAt: '2026-12-18T00:00:00.000Z', payee: 'alice@getalby.com', amount: 5000, unit: 'sat',
      interval: 'month', startAt: '2027-01-31T09:00:00.000Z', endAt: null, runs: 12, memo: 'Rent', paidCount: 3,
    })
  })

  test('every backup has the same size, whatever the payee and memo', () => {
    const key = newKey()
    const short = encryptBackup(order({payee: 'a@b.co', memo: null}), key)
    const long = encryptBackup(order({payee: 'a-much-longer-name@some.domain.example', memo: 'x'.repeat(100)}), key)
    expect(short.length).toBe(long.length)
    expect(long.length).toBeLessThanOrEqual(2048)
  })

  test('is not adopted with another seed or under another orderRef', () => {
    const key = newKey()
    const encrypted = encryptBackup(order(), key)
    expect(decryptBackup(encrypted, 'o1', newKey())).toBeUndefined()
    expect(decryptBackup(encrypted, 'o2', key)).toBeUndefined()
    expect(decryptBackup('garbage', 'o1', key)).toBeUndefined()
  })
})
