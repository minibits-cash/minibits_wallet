import {v2 as nip44} from 'nostr-tools/nip44'
import {hexToBytes} from '@noble/hashes/utils.js'
import type {NostrKeyPair} from '../keyChain'
import AppError, {Err} from '../../utils/AppError'
import {StandingOrder} from './types'

// The order backup kept on the server, readable only with the wallet seed's NIP-06 key
// (NIP-44, sender and recipient both that key), so it survives any move of the profile key.
//
// The plaintext is padded to a fixed size: every backup is the same length, so the
// payee's length does not leak.

const BACKUP_VERSION = 1
const PADDED_BYTES = 1000
const INTERVALS = ['hour', 'day', 'week', 'month']

/** Sender and recipient are both the seed key. */
const conversationKey = (seedKey: NostrKeyPair) =>
    nip44.utils.getConversationKey(hexToBytes(seedKey.privateKey), seedKey.publicKey)

/** What a backup restores; the rest of a local order is rebuilt on restore. */
export type StandingOrderBackupData = Pick<
    StandingOrder,
    'orderRef' | 'updatedAt' | 'payee' | 'amount' | 'unit' | 'interval' | 'startAt' | 'endAt' | 'runs' | 'memo' | 'paidCount'
>

export const encryptBackup = (order: StandingOrder, seedKey: NostrKeyPair): string => {
    const data: StandingOrderBackupData & {v: number} = {
        v: BACKUP_VERSION,
        orderRef: order.orderRef,
        updatedAt: order.updatedAt,
        payee: order.payee,
        amount: order.amount,
        unit: order.unit,
        interval: order.interval,
        startAt: order.startAt,
        endAt: order.endAt ?? null,
        runs: order.runs ?? null,
        memo: order.memo ?? null,
        paidCount: order.paidCount,
    }
    const json = JSON.stringify(data)
    const size = Buffer.byteLength(json, 'utf8')
    if (size > PADDED_BYTES) {
        throw new AppError(Err.VALIDATION_ERROR, 'Standing order too large to back up', {orderRef: order.orderRef, size})
    }
    // trailing spaces: still valid JSON
    return nip44.encrypt(json + ' '.repeat(PADDED_BYTES - size), conversationKey(seedKey))
}

/** The backup's order, or undefined when it does not open with this seed or is not one of ours. */
export const decryptBackup = (
    encrypted: string,
    orderRef: string,
    seedKey: NostrKeyPair,
): StandingOrderBackupData | undefined => {
    try {
        const d = JSON.parse(nip44.decrypt(encrypted, conversationKey(seedKey)))
        const isValid =
            d.v === BACKUP_VERSION &&
            d.orderRef === orderRef && // never adopt a backup the server moved to another order
            typeof d.payee === 'string' && d.payee.length > 0 &&
            Number.isInteger(d.amount) && d.amount > 0 &&
            d.unit === 'sat' &&
            INTERVALS.includes(d.interval) &&
            !isNaN(Date.parse(d.startAt)) &&
            Number.isInteger(d.paidCount) && d.paidCount >= 0
        if (!isValid) return undefined

        const {v, ...data} = d
        return data
    } catch {
        return undefined
    }
}
