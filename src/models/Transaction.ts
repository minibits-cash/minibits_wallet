import { flow, Instance, isAlive, SnapshotIn, SnapshotOut, types } from 'mobx-state-tree'
import { log } from '../services/logService'
import { MintUnit } from '../services/wallet/currency'
// Direct import, not the '../services' barrel — see the note in Mint.ts.
import { Database } from '../services/db'
import { withSetPropAction } from './helpers/withSetPropAction'


export type TransactionData = {
    status: TransactionStatus
    [index: string]: any
}

export enum TransactionType {
    SEND = 'SEND',
    RECEIVE = 'RECEIVE',
    RECEIVE_OFFLINE = 'RECEIVE_OFFLINE',
    RECEIVE_NOSTR = 'RECEIVE_NOSTR', // not used
    RECEIVE_BY_PAYMENT_REQUEST = 'RECEIVE_BY_PAYMENT_REQUEST',
    /** Mint over Lightning (bolt11). */
    TOPUP = 'TOPUP',
    /** Melt over Lightning (bolt11). */
    TRANSFER = 'TRANSFER',
    /**
     * Mint from a Bitcoin onchain deposit (NUT-30).
     *
     * Separate from TOPUP because the underlying quote behaves differently: it is a
     * reusable address rather than a one-shot invoice, so several of these can point
     * at the SAME quote (one per mint operation) via `quote`. The amount is a hint
     * until the deposit confirms — senders may under- or overpay — and settles to
     * whatever was actually minted. See onchainQuotesRepo.
     */
    TOPUP_ONCHAIN = 'TOPUP_ONCHAIN',
    /**
     * Ecash restored from a wallet backup.
     *
     * Not a payment: nothing moved at the mint, the proofs were already signed and
     * simply arrived on this device. It exists so the history still explains the
     * balance — without it, importing a backup raises the balance out of nowhere
     * and every later total is unaccountable. One per (mint, unit) actually
     * imported, always COMPLETED: proofs that are already in hand cannot fail, and
     * a failed import writes no transaction at all rather than an ERROR one.
     */
    RECEIVE_IMPORT = 'RECEIVE_IMPORT',
    /**
     * Melt to a Bitcoin onchain address (NUT-30).
     *
     * Always asynchronous: the mint validates, returns PENDING, and broadcasts in
     * the background, so this sits in PENDING until the transaction confirms.
     * `outpoint` holds the resulting txid:vout once broadcast.
     */
    TRANSFER_ONCHAIN = 'TRANSFER_ONCHAIN',
}

/**
 * Transaction types that ADD to the balance.
 *
 * Direction is a property of the type, not of the payment rail: ecash arriving in
 * a token (RECEIVE), over a Lightning address (also RECEIVE — the mint melts for
 * the payer and the wallet receives the ecash), by payment request, or minted from
 * a bolt11/onchain deposit all move money the same way.
 *
 * Single source of truth for the incoming/outgoing split, shared by the history
 * search filters and the NIP-47 `type` field over NWC.
 */
export const INCOMING_TRANSACTION_TYPES: TransactionType[] = [
    TransactionType.RECEIVE,
    TransactionType.RECEIVE_OFFLINE,
    TransactionType.RECEIVE_NOSTR,
    TransactionType.RECEIVE_BY_PAYMENT_REQUEST,
    TransactionType.RECEIVE_IMPORT,
    TransactionType.TOPUP,
    TransactionType.TOPUP_ONCHAIN,
]

/** Transaction types that SUBTRACT from the balance. See INCOMING_TRANSACTION_TYPES. */
export const OUTGOING_TRANSACTION_TYPES: TransactionType[] = [
    TransactionType.SEND,
    TransactionType.TRANSFER,
    TransactionType.TRANSFER_ONCHAIN,
]

export type TransactionDirection = 'incoming' | 'outgoing'

export const getTransactionDirection = function (type: TransactionType): TransactionDirection {
    return INCOMING_TRANSACTION_TYPES.includes(type) ? 'incoming' : 'outgoing'
}

export enum TransactionStatus {
    DRAFT = 'DRAFT',
    PREPARED = 'PREPARED',
    PREPARED_OFFLINE = 'PREPARED_OFFLINE', // offline receive, safer to have if separate from prepared
    /**
     * Mint call in flight, can't safely interrupt. Used by lifecycle-aware
     * operations to mark the brief window between proof reservation and
     * commit. On crash recovery, EXECUTING transactions need explicit
     * reconciliation (the mint may or may not have processed the call).
     */
    EXECUTING = 'EXECUTING',
    PENDING = 'PENDING',
    /**
     * Transient rollback state — proofs are being reclaimed (via reclaim swap
     * for PENDING ops, or via reservation rollback for PREPARED ops). On
     * crash recovery during ROLLING_BACK, manual intervention may be needed.
     */
    ROLLING_BACK = 'ROLLING_BACK',
    REVERTED = 'REVERTED',
    RECOVERED = 'RECOVERED',
    COMPLETED = 'COMPLETED',
    ERROR = 'ERROR',
    BLOCKED = 'BLOCKED',
    EXPIRED = 'EXPIRED',
}

export const TransactionModel = types
    .model('Transaction', {
        id: types.identifierNumber,
        type: types.frozen<TransactionType>(),
        amount: types.integer,
        fee: types.optional(types.integer, 0),
        unit: types.frozen<MintUnit>(),        
        data: types.string,
        keysetId:types.maybe(types.maybeNull(types.string)),
        sentFrom: types.maybe(types.maybeNull(types.string)),
        sentTo: types.maybe(types.maybeNull(types.string)),
        profile: types.maybe(types.maybeNull(types.string)),
        paymentId: types.maybe(types.maybeNull(types.string)),
        quote: types.maybe(types.maybeNull(types.string)),
        memo: types.maybe(types.maybeNull(types.string)),
        /**
         * The url this payment happened at — a HISTORICAL fact, frozen once written.
         * Display this; never dial it. A mint may since have moved, and rewriting it
         * would misreport where the money actually went.
         */
        mint: types.string,
        /**
         * Stable id (Mint.id) of the mint — the identity, and the only reference to
         * resolve when acting: reaching the mint, or asking whether its mint is still
         * in the wallet. Survives a mint-url edit, which is why `mint` no longer has
         * to.
         *
         * Null for a transaction of a mint that has been removed, and for pre-v34
         * rows the v38 backfill could not match.
         */
        mintId: types.maybe(types.maybeNull(types.string)),
        paymentRequest: types.maybe(types.maybeNull(types.string)),
        zapRequest: types.maybe(types.maybeNull(types.string)),
        inputToken: types.maybe(types.maybeNull(types.string)),
        outputToken: types.maybe(types.maybeNull(types.string)),
        proof: types.maybe(types.maybeNull(types.string)),
        balanceAfter: types.maybe(types.maybeNull(types.integer)),
        noteToSelf: types.maybe(types.maybeNull(types.string)),
        tags: types.maybe(types.maybeNull(types.array(types.string))),
        status: types.frozen<TransactionStatus>(),
        expiresAt: types.maybe(types.maybeNull(types.Date)),
        createdAt: types.optional(types.Date, new Date()),
        /**
         * `txid:vout` of the onchain payment (TRANSFER_ONCHAIN), once the mint has
         * broadcast it. Null until then — the mint returns PENDING first and
         * broadcasts in the background. Lets the user follow the payment on a block
         * explorer, which for an onchain send is the only way to see where it got to.
         */
        outpoint: types.maybe(types.maybeNull(types.string)),
        /** Pubkey of the NWC connection that started this payment; its limits count it. */
        nwcPubkey: types.maybe(types.maybeNull(types.string)),
    })
    .views(self => ({}))
    .actions(withSetPropAction)
    .actions(self => ({
        pruneInputToken(inputToken: string) {
            self.inputToken = inputToken.slice(0, 40)
            log.trace('[pruneInputToken]', 'Transaction inputToken pruned in store', { id: self.id })
        },
        pruneOutputToken(outputToken: string) {
            self.outputToken = outputToken.slice(0, 40)
            log.trace('[pruneOutputToken]', 'Transaction outputToken pruned in store', { id: self.id })
        },
        update(fields: Partial<Transaction>) {
            // log.trace('[update]', {fields})
            if (!isAlive(self)) {
                log.error('[update]', 'Transaction instance is not alive, aborting update')
                return
            }

            // Update multiple fields in database with a single query
            const updatedTransaction = Database.updateTransaction(self.id, fields)

            // Update the model to keep store in sync
            Object.keys(updatedTransaction).forEach(key => {
                ;(self as any)[key] = (updatedTransaction as any)[key]
            })

            log.trace('[update]', 'Transaction updated in state', { id: self.id, status: self.status})
        }
    }))

export interface Transaction extends Instance<typeof TransactionModel> {}
export interface TransactionSnapshotOut extends SnapshotOut<typeof TransactionModel> {}
export interface TransactionSnapshotIn extends SnapshotIn<typeof TransactionModel> {}