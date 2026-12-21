import {
    Instance,
    SnapshotOut,
    types,
    flow,
    destroy,
    isStateTreeNode,
    detach,  
} from 'mobx-state-tree'
import { NWCWalletResponse, NWCWalletInfo, NWCWalletRequest } from 'nostr-tools/kinds'
import {withSetPropAction} from './helpers/withSetPropAction'
import {log} from '../services/logService'
import { getRootStore } from './helpers/getRootStore'
import {
    Database,
    HANDLE_NWC_REQUEST_TASK,
    KeyChain,
    NostrClient,
    NostrEvent,
    NostrKeyPair,
    NostrUnsignedEvent,
    SyncQueue,
    TransactionTaskResult,
    WalletTaskResult
} from '../services'
import AppError, { Err } from '../utils/AppError'
import { LightningUtils } from '../services/lightning/lightningUtils'
import EventEmitter from '../utils/eventEmitter'
import { addSeconds } from 'date-fns/addSeconds'
import { Transaction, TransactionStatus } from './Transaction'
import { getLimitError, getNwcSpending, isNwcRequestExpired, maxNwcFee, migrateNwcConnection, newLimitStartAt, NWC_LIMIT_PERIODS, NwcLimits } from './NwcLimits'
import { getVerifiedZapRequest, toNwcTransaction, toNwcTransactionQuery } from './NwcTransaction'
import { MeltQuoteBolt11Response } from '@cashu/cashu-ts'
import { WalletStore } from './WalletStore'
import { ProofsStore } from './ProofsStore'
import { NotificationService } from '../services/notificationService'
import { roundUp } from '../utils/number'
import { MINIBITS_MINT_URL } from '@env'
import { MintBalance } from './Mint'
import { transferTask } from '../services/wallet/transferTask'
import { topupTask } from '../services/wallet/topupTask'
import { WalletProfileStore } from './WalletProfileStore'
import { Platform } from 'react-native'
import { TransactionsStore } from './TransactionsStore'
import { SubCloser } from 'nostr-tools/abstract-pool'

type NwcError = {
    result_type: string,
    error: {
      code: string,
      message: string
    }
}

export type NwcRequest = {
    method: string,
    params: any
}

type NwcResponse = {
    result_type: string,
    result: any
}

// Internal-only outcome: an NWC command resolved to "no reply" — an async melt
// still pending when the background (NWC listener / foreground service) tore
// down. NIP-47 has no pending wire response, so this is NEVER sent; it just
// tells the dispatcher to skip replying for this command (the payment finalizes
// later; zaps confirm via the NIP-57 receipt).
type NwcPending = {
    result_type: string,
    pending: true
}

const isNwcPending = (
    r: NwcResponse | NwcError | NwcPending,
): r is NwcPending => (r as NwcPending).pending === true

export const nwcPngUrl = 'https://1044827509-files.gitbook.io/~/files/v0/b/gitbook-x-prod.appspot.com/o/spaces%2F0JQfRPMJ4uO7z9wmnAOK%2Fuploads%2FVO76qdgzHHzWSDsHQXdu%2FGroup%201000001143%20(1).png?alt=media&token=0fdb70b7-bb19-4bed-a752-a0560585c2f4&width=512&dpr=1&quality=100&sign=57c41699&sv=1'

const getConnectionRelays = function () {
    const minibitsRelays = NostrClient.getMinibitsRelays()
    // const publicRelays = NostrClient.getDefaultRelays() 
    // return [...minibitsRelays, ...publicRelays]
    return minibitsRelays
}

export const LISTEN_FOR_NWC_EVENTS = 'listenForNwcEvents'

/**
 * NWC methods whose failures are worth a local notification, with the prefix each
 * one gets. Only the money-moving commands: everything else a client sends is
 * either a probe or a query it can safely retry.
 */
const NOTIFIED_ERROR_METHODS: {[method: string]: string} = {
    pay_invoice: 'Pay invoice error: ',
    multi_pay_invoice: 'Multi pay invoice error: ',
    make_invoice: 'Create invoice error: ',
}

export const MIN_LIGHTNING_FEE = 2 // sats
export const LIGHTNING_FEE_PERCENT = 1
const MAX_MULTI_PAY_INVOICES = 5

// Safety cap so an in-flight NWC pay_invoice can never hang the SyncQueue forever
// if the listener-closing signal is missed. Normally the wait ends earlier — the
// async melt settles (ev_asyncMeltResult) or the NWC listener / foreground
// service tears down (ev_nwcListenerClosing). Kept just above the 30s listener
// hard cap so it only ever acts as a backstop.
const NWC_ASYNC_MELT_SAFETY_MS = 35 * 1000

/**
 * Wait for the async melt of `transactionId` to settle, OR until the NWC listener
 * / foreground service is torn down — whichever comes first. This binds the wait
 * to the background lifetime instead of a separate timeout: the common fast case
 * resolves on settlement (→ preimage reply); on teardown it resolves undefined
 * (payment still in flight, finalized later; zaps confirm via the NIP-57 receipt).
 */
const waitForAsyncMeltResult = (
    transactionId: number,
): Promise<{transactionId: number; status: TransactionStatus; message: string} | undefined> =>
    new Promise((resolve) => {
        const cleanup = () => {
            clearTimeout(timer)
            EventEmitter.off('ev_asyncMeltResult', onResult)
            EventEmitter.off('ev_nwcListenerClosing', onClosing)
        }
        const onResult = (result: {transactionId: number; status: TransactionStatus; message: string}) => {
            if (result?.transactionId === transactionId) {
                cleanup()
                resolve(result)
            }
        }
        const onClosing = () => {
            cleanup()
            resolve(undefined)
        }
        const timer = setTimeout(() => {
            cleanup()
            resolve(undefined)
        }, NWC_ASYNC_MELT_SAFETY_MS)
        EventEmitter.on('ev_asyncMeltResult', onResult)
        EventEmitter.on('ev_nwcListenerClosing', onClosing)
    })

const getSupportedMethods = function () {
    return [
        'pay_invoice', 
        'get_balance', 
        'get_info', 
        'list_transactions',
        'make_invoice',
        'lookup_invoice'
    ]
}

export const NwcConnectionModel = types.model('NwcConnection', {
    name: types.string,
    connectionPubkey: types.string,
    connectionSecret: types.identifier,
    limitPeriod: types.optional(types.enumeration([...NWC_LIMIT_PERIODS]), 'day'),
    periodLimit: types.optional(types.number, 0),
    totalLimit: types.maybe(types.number),
    limitStartAt: types.optional(types.Date, newLimitStartAt), // periods are counted from here
    lastMeltQuoteId: types.maybe(types.string),    
})
.preProcessSnapshot(migrateNwcConnection)
// For display only, see refreshSpending. Limits are checked against the database.
.volatile(() => ({
    spentInPeriod: 0,
    spentToday: 0,
    spentTotal: 0,
}))
.actions(withSetPropAction)
.actions(self => ({
    getWalletStore (): WalletStore {  
        const rootStore = getRootStore(self)
        const {walletStore} = rootStore
        return walletStore
    },
    getWalletProfileStore (): WalletProfileStore {  
        const rootStore = getRootStore(self)
        const {walletProfileStore} = rootStore
        return walletProfileStore
    },
    getProofsStore (): ProofsStore {  
        const rootStore = getRootStore(self)
        const {proofsStore} = rootStore
        return proofsStore
    },
    getTransactionsStore (): TransactionsStore {  
        const rootStore = getRootStore(self)
        const {transactionsStore} = rootStore
        return transactionsStore
    },
    refreshSpending() {
        const {period, today, total} = getNwcSpending(self)
        self.spentInPeriod = period
        self.spentToday = today
        self.spentTotal = total
    },
    setLastMeltQuoteId(quoteId: string | undefined) {
        self.lastMeltQuoteId = quoteId
    },
}))
.actions(self => ({
    setLimits({limitPeriod, periodLimit, totalLimit}: NwcLimits) {
        // a new period starts its own count; changed amounts keep the running one
        if (limitPeriod !== self.limitPeriod) self.limitStartAt = newLimitStartAt()
        self.limitPeriod = limitPeriod
        self.periodLimit = periodLimit
        self.totalLimit = totalLimit
        self.refreshSpending()
    },
}))
.views(self => ({
    get remainingLimit(): number {
        const inPeriod = self.periodLimit - self.spentInPeriod
        const inTotal = self.totalLimit === undefined ? inPeriod : self.totalLimit - self.spentTotal
        return Math.max(0, Math.min(inPeriod, inTotal))
    },
    get walletPubkey(): string {
        const walletProfileStore = self.getWalletProfileStore()
        return walletProfileStore.pubkey
    },
    get connectionRelays(): string[] {
        return getConnectionRelays()
    },
    get supportedMethods() {
        return getSupportedMethods()
    }
}))
.views(self => ({
    get connectionString(): string {
        const walletProfileStore = self.getWalletProfileStore()
        return `nostr+walletconnect://${self.walletPubkey}?relay=${self.connectionRelays.join('&relay=')}&secret=${self.connectionSecret}&lud16=${walletProfileStore.lud16}`
    },
}))

.actions(self => ({  
    sendResponse: flow(function* sendResponse(nwcResponse: NwcResponse | NwcError, requestEvent: NostrEvent) {
        log.trace('[Nwc.sendResponse] start', {nwcResponse, connection: self.name})

        // eventInFlight.pubkey should = connectionPubkey
        log.trace('Encrypt response', {connectionPubkey: self.connectionPubkey, requestEventPubkey: requestEvent.pubkey})

        const walletStore = self.getWalletStore()
        const keys: NostrKeyPair = (yield walletStore.getCachedWalletKeys()).NOSTR

        // Reply in the request's scheme; an unsupported one gets the preferred one.
        const requested = NostrClient.getNwcEncryption(requestEvent)
        const encryption = NostrClient.NWC_ENCRYPTION_SCHEMES.includes(requested) ? requested : NostrClient.NWC_ENCRYPTION_SCHEMES[0]
        const content = JSON.stringify(nwcResponse)

        const encryptedContent = encryption === 'nip44_v2'
            ? NostrClient.encryptNip44(requestEvent.pubkey, content, keys)
            : yield NostrClient.encryptNip04(requestEvent.pubkey, content, keys)

        const tags = [["p", requestEvent.pubkey], ["e", requestEvent.id]]
        // Legacy replies stay byte-for-byte what NIP-04 clients have always received.
        if (encryption !== 'nip04') tags.push(["encryption", encryption])

        const responseEvent: NostrUnsignedEvent = {
            pubkey: self.walletPubkey,            
            kind: NWCWalletResponse,
            tags,
            content: encryptedContent,
            created_at: Math.floor(Date.now() / 1000)
        }
        
        // Notify errors — but only the ones the user can act on.
        //
        // A client is entitled to probe: it asks for methods this wallet does not
        // implement and gets NOT_IMPLEMENTED, which is the correct answer, not a
        // failure. Read-only queries are retried freely for the same reason. Buzzing
        // the phone for either trains the user to ignore NWC notifications, so only
        // the commands that were going to move money notify.
        const error = (nwcResponse as NwcError).error

        if(error && error.code !== 'NOT_IMPLEMENTED' && NOTIFIED_ERROR_METHODS[nwcResponse.result_type]) {
            yield NotificationService.createLocalNotification(
                Platform.OS === 'android' ? `<b>${self.name}</b> - Nostr Wallet Connect` : `${self.name} - Nostr Wallet Connect`,
                NOTIFIED_ERROR_METHODS[nwcResponse.result_type] + error.message,
                nwcPngUrl,
                `nwc-error-${self.connectionPubkey}`
            )            
        }    

        yield NostrClient.publish(
            responseEvent,
            self.connectionRelays,
            keys,
            false
        )    
    }),
    payInvoice: flow(function* payInvoice(nwcRequest: NwcRequest, encodedInvoice: string, requestEvent: NostrEvent, metadata?: any) {
        log.debug('[Nwc.payInvoice] start')       

        try {            
            const walletStore = self.getWalletStore()
            const proofsStore = self.getProofsStore()
        
            const invoice = LightningUtils.decodeInvoice(encodedInvoice)

            const {
                amount: amountToPay, 
                expiry, 
                description, 
                description_hash,
                timestamp
            } = LightningUtils.getInvoiceData(invoice)

            const invoiceExpiry = addSeconds(new Date(timestamp as number * 1000), expiry as number)
            
            // Calculated on device to avoid mintQuote call for minibits mint
            const feeReserve = Math.max(MIN_LIGHTNING_FEE, amountToPay * LIGHTNING_FEE_PERCENT / 100) 
            const totalAmountToPay = amountToPay + feeReserve 

            let mintBalance: MintBalance | undefined = undefined            
            const minibitsBalance = proofsStore.getMintBalance(MINIBITS_MINT_URL)

            if(minibitsBalance && minibitsBalance.balances.sat! >= totalAmountToPay) {
                mintBalance = minibitsBalance                
            } else {
                mintBalance = proofsStore.getMintBalanceWithMaxBalance('sat')
            }
            
            const availableBalanceSat = mintBalance?.balances.sat || 0

            if(!mintBalance || availableBalanceSat < totalAmountToPay) {
                const message = `Insufficient balance to pay this invoice.`
                return {
                    result_type: nwcRequest.method,
                    error: { code: 'INSUFFICIENT_BALANCE', message}
                } as NwcError
            }

            // Payments run one at a time on the SyncQueue, and this one counts from the
            // moment its draft is saved, so the next check sees it.
            const limitError = getLimitError(self, amountToPay)
            if(limitError) {
                return {
                    result_type: nwcRequest.method,
                    error: { code: 'QUOTA_EXCEEDED', message: limitError}
                } as NwcError
            }
            
            const meltQuote: MeltQuoteBolt11Response = yield walletStore.createLightningMeltQuote(
                mintBalance.mintUrl,
                'sat',
                encodedInvoice,
            )

            // The limits leave fees out, so a mint must not be able to quote any fee it likes.
            const quotedFee = meltQuote.fee_reserve.toNumber()
            if(quotedFee > maxNwcFee(amountToPay)) {
                return {
                    result_type: nwcRequest.method,
                    error: { code: 'QUOTA_EXCEEDED', message: `The mint asks for a fee of up to ${quotedFee} SAT, which is too high for this payment.`}
                } as NwcError
            }

            const result = yield transferTask(
                mintBalance,
                amountToPay,                    
                'sat',
                meltQuote,                  
                description || '',
                invoiceExpiry as Date,
                encodedInvoice,
                requestEvent,
                undefined
            )

            // A failed transfer returns no quote; its own error is reported below.
            if(result.meltQuote) {
                if(result.meltQuote.quote === self.lastMeltQuoteId) {
                    throw new AppError(Err.ALREADY_EXISTS_ERROR, 'Already processed', {quote: result.meltQuote.quote})
                }
                self.setLastMeltQuoteId(result.meltQuote.quote)
            }

            // Zap paid from a nostr client: keep its zap request so the zapped note
            // shows on the transaction, as it does for received zaps.
            const zapRequest = getVerifiedZapRequest(metadata, description_hash)
            if(zapRequest && result.transaction?.id) {
                self.getTransactionsStore().findById(result.transaction.id)?.update({zapRequest})
            }

            let txStatus: TransactionStatus | undefined = result.transaction?.status
            let completedAmount: number = result.transaction?.amount ?? 0
            let completedFee: number = result.transaction?.fee ?? 0
            let preimage: string | undefined = result.preimage

            // Async melt: the mint ACKed and the payment is in flight. Wait for
            // settlement only as long as the background (NWC listener / foreground
            // service) is alive. Fast common case → reply with preimage; if the
            // background tears down first → no reply (payment finalizes later; zaps
            // confirm via the NIP-57 receipt, non-zap clients retry + mint dedups).
            if(txStatus === TransactionStatus.PENDING) {
                const settled = yield waitForAsyncMeltResult(result.transaction.id)

                if(!settled) {
                    // Still in flight at teardown. It keeps counting towards the
                    // limits until it fails; resolve to a typed 'pending' outcome
                    // (no wire reply).
                    log.info('[Nwc.payInvoice] Async melt still pending at teardown, no NWC reply', {tId: result.transaction.id})
                    return { result_type: nwcRequest.method, pending: true } as NwcPending
                }

                if(settled.status !== TransactionStatus.COMPLETED) {
                    return {
                        result_type: nwcRequest.method,
                        error: { code: 'INTERNAL', message: settled.message || 'Lightning payment failed.'}
                    } as NwcError
                }

                // Settled within the window — read the finalized tx for the
                // preimage and actual amount/fee.
                const finalTx = Database.getTransactionById(result.transaction.id)
                completedAmount = finalTx?.amount ?? completedAmount
                completedFee = finalTx?.fee ?? completedFee
                preimage = finalTx?.proof ?? preimage
                txStatus = TransactionStatus.COMPLETED
            }

            let nwcResponse: NwcResponse | NwcError

            if(txStatus === TransactionStatus.COMPLETED) {
                nwcResponse = {
                    result_type: nwcRequest.method,
                    result: {
                      preimage: preimage || 'not-provided',
                      fees_paid: completedFee * 1000, // msats per NIP-47
                    }
                } as NwcResponse

                self.refreshSpending()

                yield NotificationService.createLocalNotification(
                    Platform.OS === 'android' ? `<b>${self.name}</b> - Nostr Wallet Connect` : `${self.name} - Nostr Wallet Connect`,
                    `Paid ${completedAmount} SAT${completedFee > 0 ? ', fee ' + completedFee + ' SAT' : ''}. Remaining limit is ${self.remainingLimit} SAT`,
                    nwcPngUrl,
                    // one notification per connection, or an app paying every minute floods the phone
                    `nwc-paid-${self.connectionPubkey}`
                )

            } else {
                nwcResponse = {
                    result_type: nwcRequest.method,
                    error: { code: 'INTERNAL', message: result.message}
                } as NwcError
            }

            return nwcResponse

        } catch (e: any) {            
            log.error(`[NwcConnection.handlePayInvoice] ${e.message}`)
            
            return {
                result_type: nwcRequest.method,
                error: { code: 'INTERNAL', message: e.message}
            } as NwcError
        }
    }),
}))
.actions(self => ({
    handleGetInfo (nwcRequest: NwcRequest): NwcResponse {        
        const nwcResponse: NwcResponse = {
            result_type: nwcRequest.method,
            result: {
                alias: 'Minibits',
                color: '#2372F5',
                pubkey: self.walletPubkey,
                network: 'mainnet',
                block_height: 1,
                block_hash: 'hash',
                methods: self.supportedMethods
            }
        }
        
        return nwcResponse   
    },
    handleListTransactions (nwcRequest: NwcRequest): NwcResponse {
        // Read straight from SQLite. transactionsStore.history is the wrong source
        // twice over: it holds only the last handful of rows, and on a lean
        // background NWC wake it has not been hydrated at all — which is how a
        // wallet full of transactions answered this with an empty list.
        const transactions = Database
            .getTransactionsForNwc(toNwcTransactionQuery(nwcRequest.params))
            .map(toNwcTransaction)

        log.trace('[Nwc.handleListTransactions]', {connection: self.name, returned: transactions.length})

        const nwcResponse: NwcResponse = {
            result_type: nwcRequest.method,
            result: {
                transactions
            }
        }
        
        return nwcResponse   
    },
    handleGetBalance(nwcRequest: NwcRequest) {
        // Read from SQLite so this works on a lean NWC wake (proof map not
        // hydrated). Mirrors proofsStore.getMintBalanceWithMaxBalance('sat').
        //
        // Reports the spendable balance, NOT min(balance, remaining daily limit).
        // The limit is a per-connection spending budget, not the user's money, and
        // clamping the balance to it made the wallet appear to lose funds as the
        // day's limit was used up and gain them back at midnight. The limit is
        // still enforced where it belongs — in payInvoice, which rejects a payment
        // over it with a message saying so.
        const balance = Database.getMintBalanceWithMaxBalance('sat')
        const resultBalanceMsat = balance && balance > 0 ? balance * 1000 : 0

        const nwcResponse: NwcResponse = {
            result_type: nwcRequest.method,
            result: {
                balance: resultBalanceMsat
            }
        }

        return nwcResponse 
    },
    handleMakeInvoice: flow(function* handleMakeInvoice(nwcRequest: NwcRequest, requestEvent: NostrEvent) {
        log.debug('[handleMakeInvoice]', {
            connection: self.name,
            amountMsat: nwcRequest.params.amount,                         
        })
                     
        const proofsStore = self.getProofsStore()
        const mintBalance = proofsStore.getMintBalanceWithMaxBalance('sat')
        const {amount: amontMsat, description} = nwcRequest.params

        if(!mintBalance) {
            const message = `Wallet has no mints`
            return {
                result_type: nwcRequest.method,
                error: { code: 'INTERNAL', message}
            } as NwcError
        }

        const result: TransactionTaskResult = yield topupTask(
            mintBalance,
            roundUp(amontMsat / 1000, 0),
            'sat',
            description,
            undefined,
            requestEvent                    
        )
        
        log.debug('Got topup task result', {
            connection: self.name,
            encodedInvoice: result.encodedInvoice,             
            caller: 'handleTopupTaskResult'
        })

        let nwcResponse: NwcResponse | NwcError

        if(result.transaction) {
            const {transaction} = result
            nwcResponse = {
                result_type: 'make_invoice',
                result: toNwcTransaction(transaction)
            } as NwcResponse

            yield NotificationService.createLocalNotification(
                Platform.OS === 'android' ? `<b>${self.name}</b> - Nostr Wallet Connect` : `${self.name} - Nostr Wallet Connect`,
                `Invoice for ${transaction.amount} SATS has been created.`,
                nwcPngUrl
            )

        } else {
            nwcResponse = {
                result_type: 'make_invoice',
                error: { code: 'INTERNAL', message: result.message}
            } as NwcError
        }

        return nwcResponse
    }),
    handleLookupInvoice(nwcRequest: NwcRequest) {
        let transaction: Transaction | undefined = undefined
        let transactionsStore = self.getTransactionsStore()

        if(nwcRequest.params.payment_hash) {
            transaction = transactionsStore.findLastBy({paymentId: nwcRequest.params.payment_hash})
        }

        if(nwcRequest.params.invoice) {
            transaction = transactionsStore.findLastBy({paymentRequest: nwcRequest.params.invoice})
        }

        if(!transaction) {
            return {
                result_type: nwcRequest.method,
                error: { code: 'INTERNAL', message: 'Could not find requested invoice'}
            } as NwcError
        }

        // Same mapper as list_transactions: the direction follows the transaction
        // type (this can be asked about an outgoing payment), settled_at is null
        // while the invoice is unpaid, and a transaction with no expiry does not
        // throw on a missing expiresAt.
        return {
            result_type: nwcRequest.method,
            result: toNwcTransaction(transaction)
        } as NwcResponse
    },
    handlePayInvoice: flow(function* handlePayInvoice(nwcRequest: NwcRequest, requestEvent: NostrEvent) {
        log.debug('[Nwc.handlePayInvoice] start') 
        
        const nwcResponse = yield self.payInvoice(nwcRequest, nwcRequest.params.invoice, requestEvent, nwcRequest.params.metadata)
        return nwcResponse as NwcResponse | NwcError | NwcPending
    }),
    handleMultiPayInvoice: flow(function* handleMultiPayInvoice(nwcRequest: NwcRequest, requestEvent: NostrEvent) {
        log.debug('[Nwc.handleMultiPayInvoice] start')       
        
        const encodedInvoices: string[] = nwcRequest.params.invoices

        if(encodedInvoices.length > MAX_MULTI_PAY_INVOICES) {
            const nwcResponse = {
                result_type: 'multi_pay_invoice',
                error: { code: 'INTERNAL', message: 'Can not process more than 5 payments at once.'}
            } as NwcError

            return [nwcResponse] as NwcError[]
        }

        const nwcResponses: (NwcResponse | NwcError | NwcPending)[] = []

        for (const invoice of encodedInvoices) {
            const nwcResponse = yield self.payInvoice(nwcRequest, invoice, requestEvent)
            // May be a typed 'pending' outcome (async melt unresolved at teardown);
            // the dispatcher skips sending those.
            nwcResponses.push(nwcResponse)
        }

        return nwcResponses
    })
}))
.actions(self => ({
    handleNwcRequestTask: flow(function* handleNwcRequestTask(requestEvent: NostrEvent, decryptedNwcRequest?: NwcRequest) {
        // Checked when its turn comes, not on arrival: a phone coming back online gets a
        // backlog. Nothing is sent back; the error only tells the queue how the task ended.
        if(isNwcRequestExpired(requestEvent)) {
            log.info('[Nwc.handleRequest] Request expired, ignoring', {id: requestEvent.id, connection: self.name})
            return {result_type: 'unknown', error: {code: 'OTHER', message: 'Request expired'}} as NwcError
        }

        let nwcRequest: NwcRequest
        if(!decryptedNwcRequest) {
            const encryption = NostrClient.getNwcEncryption(requestEvent)

            if (!NostrClient.NWC_ENCRYPTION_SCHEMES.includes(encryption)) {
                // Undecryptable, so the method is unknown. sendResponse answers in nip44.
                const nwcError: NwcError = {
                    result_type: 'unknown',
                    error: { code: 'UNSUPPORTED_ENCRYPTION', message: `Encryption ${encryption} is not supported.`}
                }
                log.warn('[Nwc.handleRequest] Unsupported encryption', {encryption})
                yield self.sendResponse(nwcError, requestEvent)
                return nwcError
            }

            const walletStore = self.getWalletStore()
            const keys: NostrKeyPair = (yield walletStore.getCachedWalletKeys()).NOSTR

            const decryptedContent = encryption === 'nip44_v2'
                ? NostrClient.decryptNip44(requestEvent.pubkey, requestEvent.content, keys)
                : yield NostrClient.decryptNip04(requestEvent.pubkey, requestEvent.content, keys)

            nwcRequest = JSON.parse(decryptedContent)
        } else {
            nwcRequest = decryptedNwcRequest
        }
        
        let nwcResponse: NwcResponse | NwcError | NwcPending | undefined = undefined
        let nwcResponses: (NwcResponse | NwcError | NwcPending)[] = []

        log.trace('[Nwc.handleRequest] request event', {requestEvent})
        log.trace('[Nwc.handleRequest] decrypted nwc command', {nwcRequest})

        // A lean background NWC wake skips bulk proof loading. Mutating commands
        // select/derive against the in-memory proof map, so load it on demand
        // here (no-op when already hydrated — warm session or full setup).
        if (['pay_invoice', 'multi_pay_invoice', 'make_invoice'].includes(nwcRequest.method)) {
            yield self.getProofsStore().ensureProofsLoaded()
        }

        switch (nwcRequest.method) {
            case 'get_info':                
                nwcResponse = self.handleGetInfo(nwcRequest)                
                break
            case 'list_transactions':                
                nwcResponse = self.handleListTransactions(nwcRequest)                
                break                 
            case 'get_balance':                
                nwcResponse = self.handleGetBalance(nwcRequest)                
                break 
            case 'make_invoice':                
                nwcResponse = yield self.handleMakeInvoice(nwcRequest, requestEvent)                
                break
            case 'lookup_invoice':                
                nwcResponse = self.handleLookupInvoice(nwcRequest)                
                break        
            case 'pay_invoice':                 
                nwcResponse = yield self.handlePayInvoice(nwcRequest, requestEvent)                
                break
            case 'multi_pay_invoice':                 
                const responses = yield self.handleMultiPayInvoice(nwcRequest, requestEvent)
                nwcResponses = [...responses]
                break
            default:
                const message = `NWC method ${nwcRequest.method} is unknown or not yet supported.`
                nwcResponse = {
                    result_type: nwcRequest.method,
                    error: { code: 'NOT_IMPLEMENTED', message}
                } as NwcError

                // Routine, not an anomaly: clients legitimately probe for optional
                // methods and NOT_IMPLEMENTED is the answer NIP-47 asks for. This
                // used to be log.error, which reported every probe to Sentry.
                log.debug('[Nwc.handleRequest]', message, {method: nwcRequest.method})
        }

        // support for multiple responses from one nwc request (multi_pay_invoice)
        if(nwcResponse) {
            nwcResponses.push(nwcResponse)
        }

        for (const response of nwcResponses) {
            // 'pending' outcomes have no NIP-47 wire response — skip them.
            if (isNwcPending(response)) continue
            yield self.sendResponse(response, requestEvent)
        }

        return nwcResponses[0]
    }),
}))



export const NwcStoreModel = types
    .model('NwcStore', {
        nwcConnections: types.array(NwcConnectionModel),
        nwcSubscription: types.maybe(types.frozen<SubCloser>()),
        retrieveEventsSince: types.optional(types.number,  Math.floor(Date.now() / 1000) - 5 * 1000), // room for killed app wakeup, if not set    
        publishedInfo: types.optional(types.string, ''), // last info event (encryption|methods) confirmed on relays
    })
    .volatile(() => ({
        isNwcListenerActive: false, // subscribed and connected, see updateListenerStatus
    }))
    .views(self => ({          
        findByName: (name: string) => {
            const c = self.nwcConnections.find(c => c.name === name)
            return c ? c : undefined
        },
        findByPubkey: (pubkey: string) => self.nwcConnections.find(c => c.connectionPubkey === pubkey),
        findBySecret: (secret: string) => {
            const c = self.nwcConnections.find(c => c.connectionSecret === secret)
            return c ? c : undefined
        },
        alreadyExists: (name: string) => {
            return self.nwcConnections.some(c => c.name === name)            
        },
        get walletPubkey(): string {
            const rootStore = getRootStore(self)
            const {walletProfileStore} = rootStore
            return walletProfileStore.pubkey
        },
        get all() {
            return self.nwcConnections
        },
        get supportedMethods() {
            return getSupportedMethods()
        },
        get connectionRelays() {
            return getConnectionRelays()
        }
    })) 
    .actions(self => ({
        /** Update what the connections spent, for display. */
        refreshSpending () {
            for (const c of self.nwcConnections) c.refreshSpending()
        },
        /** `isClosed`: the subscription closed by itself, there is nothing left to close. */
        resetSubscription (isClosed: boolean = false) {
            const sub = self.nwcSubscription
            if(!sub) return

            log.trace('[resetSubscription] Closing and removing existing nwcSubscription')
            // removed first: closing reports back through onclose, which must find it gone
            self.nwcSubscription = undefined
            self.isNwcListenerActive = false
            self.retrieveEventsSince = Math.floor(Date.now() / 1000)
            if(!isClosed) sub.close()
        },
        /**
         * A subscription alone does not mean requests arrive: the pool keeps it through a lost
         * connection and reconnects without telling, so the connection is asked as well.
         */
        updateListenerStatus () {
            const connected = Array.from(NostrClient.getRelayPool().listConnectionStatus())
                .filter(([, isConnected]) => isConnected)
                .map(([url]) => NostrClient.getNormalizedRelayUrl(url))
            self.isNwcListenerActive = !!self.nwcSubscription && getConnectionRelays().some(url => connected.includes(url))
        },
        setRetrieveEventsSince (since: number) {
            self.retrieveEventsSince = since
        },
        setPublishedInfo (info: string) {
            self.publishedInfo = info
        }
    }))
    .actions(self => ({
        /**
         * Publish the kind 13194 info event. Without its `encryption` tag clients
         * assume NIP-04 only, and every wallet before NIP-44 support published it
         * tagless, so this runs on foreground start and republishes once whenever
         * the advertised encryption or methods change. Fire and forget.
         */
        publishInfoEvent (force: boolean = false) {
            if (self.nwcConnections.length === 0) return

            const encryption = NostrClient.NWC_ENCRYPTION_SCHEMES.join(' ')
            const content = self.supportedMethods.join(' ')
            const info = `${encryption}|${content}`
            if (!force && info === self.publishedInfo) return

            const infoEvent: NostrUnsignedEvent = {
                kind: NWCWalletInfo,
                pubkey: self.walletPubkey,
                tags: [['encryption', encryption]],
                content,
                created_at: Math.floor(Date.now() / 1000)
            }

            ;(async () => {
                const keys: NostrKeyPair = (await getRootStore(self).walletStore.getCachedWalletKeys()).NOSTR
                // publish() swallows errors; only a read-back proves it landed.
                const published = await NostrClient.publish(infoEvent, getConnectionRelays(), keys, true)
                if (published) self.setPublishedInfo(info)
            })().catch(e => log.warn('[publishInfoEvent] Could not publish NWC info event', {message: e.message}))
        },
    }))
    .actions(self => ({
        addConnection: flow(function* addConnection(name: string, limits: NwcLimits) {
            if(self.findByName(name) !== undefined) {
                throw new AppError(Err.VALIDATION_ERROR, 'Connection with this name already exists')
            }

            const keyPair = KeyChain.generateNostrKeyPair()

            const newConnection = NwcConnectionModel.create({
                name,
                connectionSecret: keyPair.privateKey,
                connectionPubkey: keyPair.publicKey,
                ...limits,
            })

            self.nwcConnections.push(newConnection)

            // One info event per wallet pubkey, shared by all connections. Replaceable,
            // so republishing on every new connection is cheap and heals a lost one.
            self.publishInfoEvent(true)
            return keyPair.publicKey
        }),        
        removeConnection(connectionToRemove: NwcConnection) {
            let connInstance: NwcConnection | undefined            

            if (isStateTreeNode(connectionToRemove)) {
                connInstance = connectionToRemove
            } else {
                connInstance = self.findByName((connectionToRemove as NwcConnection).name)
            }

            if (connInstance) {
                detach(connInstance) // needed
                destroy(connInstance)
                log.debug('[remove]', 'Connection removed from NwcStore')
            }
        },
        /**
         * Process an NWC request event delivered IN the FCM push payload, without
         * waiting for the WebSocket listener to re-fetch it. Dedup-marks the event
         * synchronously (so the follow-up listener, started right after, skips it),
         * sets the listener window to start from this event, and dispatches it on
         * the SyncQueue — exactly the same handler the WS path uses.
         *
         * MUST be called BEFORE the follow-up listener is opened, so the dedup mark
         * is in place and the same event can never be processed twice (a double
         * pay_invoice would be a double payment).
         */
        receivePushedEvent (event: NostrEvent) {
            if (!event || !event.id) {
                log.warn('[receivePushedEvent] No event in push payload, skipping')
                return
            }

            const relaysStore = getRootStore(self).relaysStore
            if (relaysStore.eventAlreadyReceived(event.id)) {
                log.trace('[receivePushedEvent] Event already processed, skipping', {id: event.id})
                return
            }
            relaysStore.addReceivedEventId(event.id)

            // Follow-up listener should start from this event (it is now deduped).
            self.setRetrieveEventsSince(event.created_at)

            const targetConnection = self.nwcConnections.find(c =>
                c.connectionPubkey === event.pubkey
            )
            if (!targetConnection) {
                log.error('[receivePushedEvent] No NWC connection for pushed event', {pubkey: event.pubkey})
                return
            }

            const now = new Date().getTime()
            SyncQueue.addTask(
                `handleNwcRequestTask-${now}`,
                async () => await targetConnection.handleNwcRequestTask(event)
            )
        },
        /**
         * Listen on the relays for requests of all current connections. Call it again when the
         * connections change: the new subscription replaces the previous one.
         */
        listenForNwcEvents () {
            log.debug('[listenForNwcEvents] got request to start nwcListener', {
                walletPubkey: self.walletPubkey,
                isNwcListenerActive: self.isNwcListenerActive,
                relays: self.connectionRelays
            })

            if(self.nwcConnections.length === 0) {
                log.trace('[listenForNwcEvents] No NWC connections, skipping subscription...')
                self.resetSubscription()
                return
            }

            try {
                // 10s window to get the first event that came with push message
                const since = self.retrieveEventsSince 
                const connectionsPubkeys = self.nwcConnections.map(c => c.connectionPubkey)
                let eventsBatch: NostrEvent[] = []               
        
                const filter = {            
                    kinds: [NWCWalletRequest],
                    authors: connectionsPubkeys,
                    "#p": [self.walletPubkey],
                    since
                }    
                
                const pool = NostrClient.getRelayPool()
                const relaysStore = getRootStore(self).relaysStore 
                
                const sub = pool.subscribeMany(self.connectionRelays , filter, {
                    onevent(event) {
                        log.trace('[listenForNwcEvents]', `onEvent`)
                        if (event.kind != NWCWalletRequest) {
                            return
                        }

                        if(relaysStore.eventAlreadyReceived(event.id)) {
                            log.warn(
                                Err.ALREADY_EXISTS_ERROR,
                                '[listenForNwcEvents] Event has been processed in the past, skipping...',
                                {id: event.id, created_at: event.created_at}
                            )
                            return
                        }

                        eventsBatch.push(event)
                        relaysStore.addReceivedEventId(event.id)
                        
                        // find connection the nwc request is sent to
                        const targetConnection = self.nwcConnections.find(c => 
                            c.connectionPubkey === event.pubkey
                        )
    
                        if(!targetConnection) {
                            throw new AppError(Err.VALIDATION_ERROR, `Your wallet received a request from a service that is no longer connected.`)
                        }
                        
                        // dispatch to correct connection, process over sync queue
                        const now = new Date().getTime()
                        SyncQueue.addTask(       
                            `handleNwcRequestTask-${now}`,          
                            async () => await targetConnection.handleNwcRequestTask(event)               
                        )                        
                    },
                    oneose() {
                        log.trace('[listenForNwcEvents]', `onEose: Got ${eventsBatch.length} NWC events`)
                        eventsBatch = []

                        const connections = pool.listConnectionStatus()
                        log.trace('[listenForNwcEvents] onEose', {connections: Array.from(connections)})                        
                        self.updateListenerStatus()
  
                    },
                    onclose() {
                        log.debug('[listenForNwcEvents]', `onClose`)
                        // a replaced subscription closes after the new one is in place
                        if(self.nwcSubscription === sub) self.resetSubscription(true)
                    }
                })

                // The new one is open before the previous closes, so no request falls in between;
                // one that reaches both is dropped as already received.
                const previous = self.nwcSubscription
                self.nwcSubscription = sub
                previous?.close()
                self.updateListenerStatus()
                
            } catch (e: any) {
                log.error(e.name, e.message)
                return
            }
        },        
        handleNwcRequestTask: flow(function* handleNwcRequestTask(event: NostrEvent, decryptedNwcRequest?: NwcRequest) {        
            // find connection the nwc request is sent to
            const targetConnection = self.nwcConnections.find(c => 
                c.connectionPubkey === event.pubkey
            )

            if(!targetConnection) {
                const message = `Your wallet received a request from a service that is no longer connected.`
                log.error('[handleNwcRequestFromNotification]', message, {pubkey: event.pubkey})
                
                yield NotificationService.createLocalNotification(
                    Platform.OS === 'android' ? `<b>Connected services</b> error` : `Connected services error`,
                    message,
                    nwcPngUrl
                )
                 
                return {                
                    taskFunction: HANDLE_NWC_REQUEST_TASK,            
                    message,
                    error: new AppError(Err.WALLET_ERROR, message)
                } as WalletTaskResult
            }

            if(!event) {                
                const message = `Your wallet received a request from a connected service, but could not read it.`
                log.error('[handleNwcRequestFromNotification]', message)
                
                yield NotificationService.createLocalNotification(
                    Platform.OS === 'android' ? `<b>Connected services</b> error` : `Connected services error`,
                    message,
                    nwcPngUrl
                )
                 
                return {                
                    taskFunction: HANDLE_NWC_REQUEST_TASK,            
                    message,
                    error: new AppError(Err.WALLET_ERROR, message)
                } as WalletTaskResult
            }

            const nwcResponse: NwcResponse | NwcError = 
                yield targetConnection.handleNwcRequestTask(event, decryptedNwcRequest)

            return {                
                taskFunction: HANDLE_NWC_REQUEST_TASK,            
                message: (nwcResponse as NwcResponse).result || undefined ,
                error: (nwcResponse as NwcError).error ? new AppError(Err.WALLET_ERROR, (nwcResponse as NwcError).error.message) : undefined
            } as WalletTaskResult
        })
    }))
    .views(self => ({
        get all() {
            return self.nwcConnections
        }                
    }))
    .postProcessSnapshot((snapshot) => {
        return {
            nwcConnections: snapshot.nwcConnections,            
            nwcSubscription: undefined,
            retrieveEventsSince: snapshot.retrieveEventsSince           
        }          
      })



export interface NwcConnection extends Instance<typeof NwcConnectionModel> {}

export interface NwcStore
  extends Instance<typeof NwcStoreModel> {}
export interface NwcStoreSnapshot
  extends SnapshotOut<typeof NwcStoreModel> {}
