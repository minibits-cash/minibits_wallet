import {MeltQuoteBolt11Response} from '@cashu/cashu-ts'
import {addSeconds} from 'date-fns/addSeconds'
import {MINIBITS_MINT_URL} from '@env'
import {rootStoreInstance} from '../../models'
import type {MintBalance} from '../../models/Mint'
import {TransactionStatus} from '../../models/Transaction'
import {LIGHTNING_FEE_PERCENT, MIN_LIGHTNING_FEE} from '../../models/NwcStore'
import {translate} from '../../i18n'
import AppError, {Err} from '../../utils/AppError'
import EventEmitter from '../../utils/eventEmitter'
import {formatDayTime} from '../../utils/dateUtils'
import {Database} from '../db'
import {LightningUtils} from '../lightning/lightningUtils'
import {LnurlClient, LNURLPayParams} from '../lnurlService'
import {log} from '../logService'
import {transferTask} from '../wallet/transferTask'
import {isDueTime, isWithinPaymentWindow, latestDueAtOrBefore, PAYMENT_SKEW_MS} from './schedule'
import {
    StandingOrder,
    StandingOrderRun,
    StandingOrderRunStatus as Run,
    StandingOrderStatus as Status,
} from './types'

// Pays standing order runs. A run is the payment of one period (orderRef, dueAt); its row
// is claimed before anything else happens, so a period is attempted at most once however
// often its push repeats, and its status says how far the payment got if the app dies:
//
//   DRAFT     claimed, nothing sent anywhere yet
//   PREPARED  invoice fetched, amount checked, saved as paymentRequest
//   EXECUTING set BEFORE the transfer starts; the transfer transaction lives here
//   COMPLETED / ERROR / MISSED
//
// Callers serialize runs on the NWC queue, so two payments never select proofs at once.

/** How long a background wake waits for an in-flight payment to settle before leaving it to the next app open. */
const ASYNC_MELT_WAIT_MS = 25 * 1000

const now = () => new Date()

/** A failed payment as the user reads it in the history and the notification. */
const runError = (message: string) => new AppError(Err.VALIDATION_ERROR, message, {caller: 'standingOrderRunner'})

const nameOf = (order: StandingOrder) => order.memo || order.payee

const getRun = (orderRef: string, dueAt: string): StandingOrderRun | undefined =>
    Database.getStandingOrderRuns(orderRef).find(r => r.dueAt === dueAt)

const emitRun = (orderRef: string) => EventEmitter.emit('ev_standingOrderRun', {orderRef})

const notify = async (order: StandingOrder, body: string) => {
    try {
        const {NotificationService} = await import('../notificationService')
        await NotificationService.createLocalNotification(translate('standingOrders_detailTitle'), body)
    } catch (e: any) {
        log.warn('[standingOrderRunner] Notification failed', {message: e.message})
    }
}

/**
 * The mint to pay from: the Minibits mint if it holds enough, otherwise the mint with
 * the highest balance, the same choice NWC makes.
 */
const selectMintBalance = (total: number): MintBalance | undefined => {
    const {proofsStore} = rootStoreInstance
    const minibits = proofsStore.getMintBalance(MINIBITS_MINT_URL)
    if (minibits && (minibits.balances.sat ?? 0) >= total) return minibits
    const highest = proofsStore.getMintBalanceWithMaxBalance('sat')
    return highest && (highest.balances.sat ?? 0) >= total ? highest : undefined
}

const feeReserveFor = (amount: number) => Math.max(MIN_LIGHTNING_FEE, (amount * LIGHTNING_FEE_PERCENT) / 100)

/**
 * Whether a mint holds enough to pay this amount with its fee reserve, as runPeriod checks
 * it. Reads the proofs store, so an observer re-renders when balances change.
 */
const canPay = (amount: number): boolean => !!selectMintBalance(amount + feeReserveFor(amount))

/** Wait for the in-flight payment of transactionId to settle, or give up after the wait. */
const waitForMelt = (transactionId: number) =>
    new Promise<void>(resolve => {
        const done = () => {
            clearTimeout(timer)
            EventEmitter.off('ev_asyncMeltResult', onResult)
            resolve()
        }
        const onResult = (r: {transactionId: number}) => r?.transactionId === transactionId && done()
        const timer = setTimeout(done, ASYNC_MELT_WAIT_MS)
        EventEmitter.on('ev_asyncMeltResult', onResult)
    })

/** The run's state as its transfer transaction tells it; undefined while still in flight. */
const outcomeOf = (status: TransactionStatus): Run.COMPLETED | Run.ERROR | undefined => {
    switch (status) {
        case TransactionStatus.COMPLETED:
        case TransactionStatus.RECOVERED:
            return Run.COMPLETED
        case TransactionStatus.ERROR:
        case TransactionStatus.REVERTED:
        case TransactionStatus.EXPIRED:
        case TransactionStatus.BLOCKED:
            return Run.ERROR
        default:
            return undefined
    }
}

/** Pay one claimed period. Every failure ends the run as ERROR; nothing here throws. */
const pay = async (order: StandingOrder, dueAt: string) => {
    const {orderRef} = order
    let invoice: string | undefined

    try {
        // 1. An invoice from the payee, for exactly the order's amount.
        const {lnurlParams: params} = await LnurlClient.getLnurlAddressParams(order.payee)
        if (params.tag !== 'payRequest') throw runError(translate('standingOrders_errorPayment'))
        const lnurlParams = params as LNURLPayParams
        const amountMsat = order.amount * 1000
        if (amountMsat < lnurlParams.minSendable || amountMsat > lnurlParams.maxSendable) {
            throw runError(translate('standingOrders_errorAmountRange'))
        }
        const commentAllowed: number = lnurlParams.commentAllowed ?? 0
        const comment = order.memo && commentAllowed >= order.memo.length ? order.memo : undefined
        invoice = await LnurlClient.getInvoice(lnurlParams, amountMsat, comment)

        const {amount, expiry, timestamp} = LightningUtils.getInvoiceData(LightningUtils.decodeInvoice(invoice))
        if (amount !== order.amount) {
            // never pay what the payee asks: only what the user set up
            throw runError(translate('standingOrders_errorInvoiceAmount', {amount}))
        }
        Database.updateStandingOrderRun(orderRef, dueAt, {status: Run.PREPARED, paymentRequest: invoice})

        // 2. A mint that can pay it.
        await rootStoreInstance.proofsStore.ensureProofsLoaded()
        const mintBalance = selectMintBalance(order.amount + feeReserveFor(order.amount))
        if (!mintBalance) throw runError(translate('standingOrders_errorBalance'))

        const meltQuote: MeltQuoteBolt11Response = await rootStoreInstance.walletStore.createLightningMeltQuote(
            mintBalance.mintUrl,
            'sat',
            invoice,
        )

        // 3. Pay. EXECUTING first: from here a crash may have paid, so the run is resolved
        // from the transaction, never retried blindly.
        Database.updateStandingOrderRun(orderRef, dueAt, {status: Run.EXECUTING})
        emitRun(orderRef)

        const result = await transferTask(
            mintBalance,
            order.amount,
            'sat',
            meltQuote,
            order.memo || order.payee,
            addSeconds(new Date((timestamp as number) * 1000), expiry as number),
            invoice,
        )

        const transactionId = result.transaction?.id
        if (!transactionId) throw runError(result.message || translate('standingOrders_errorPayment'))

        Database.updateStandingOrderRun(orderRef, dueAt, {status: Run.EXECUTING, transactionId})

        if (result.transaction!.status === TransactionStatus.PENDING) {
            await waitForMelt(transactionId)
        }
        resolveRun(orderRef, dueAt, result.error ? result.message : undefined)
    } catch (e: any) {
        if (getRun(orderRef, dueAt)?.status === Run.EXECUTING) {
            // the transfer may have gone out: let its transaction decide
            resolveRun(orderRef, dueAt, e.message)
            return
        }
        log.warn('[standingOrderRunner.pay] Payment failed', {orderRef, dueAt, message: e.message})
        Database.updateStandingOrderRun(orderRef, dueAt, {status: Run.ERROR, error: e.message})
        emitRun(orderRef)
        await notify(order, translate('standingOrders_notifyFailed', {name: nameOf(order), amount: order.amount, error: e.message}))
    }
}

/**
 * Settle an EXECUTING run from its transfer transaction. Still in flight → left as is.
 * No transaction found (the app died inside the transfer) → ERROR once the invoice expired,
 * since an expired invoice can no longer be paid.
 */
const resolveRun = (orderRef: string, dueAt: string, failure?: string) => {
    const run = getRun(orderRef, dueAt)
    // settled already, e.g. by the melt listener while the payment was waiting for it
    if (run?.status !== Run.EXECUTING) return

    let transactionId = run.transactionId ?? undefined
    let status: TransactionStatus

    try {
        const tx = transactionId
            ? Database.getTransactionById(transactionId)
            : Database.getLastTransactionBy({paymentRequest: run.paymentRequest!})
        transactionId = tx.id
        status = tx.status
    } catch {
        // no transaction: the app died before the transfer saved one. An expired invoice
        // can no longer be paid, so only then is the run over.
        const {expiry, timestamp} = LightningUtils.getInvoiceData(LightningUtils.decodeInvoice(run.paymentRequest!))
        if (Date.now() > ((timestamp as number) + (expiry as number)) * 1000) {
            Database.updateStandingOrderRun(orderRef, dueAt, {status: Run.ERROR, error: failure || translate('standingOrders_errorInterrupted')})
            emitRun(orderRef)
        }
        return
    }

    const outcome = outcomeOf(status)
    if (!outcome) return

    const error = outcome === Run.ERROR ? failure || translate('standingOrders_errorPayment') : null
    Database.updateStandingOrderRun(orderRef, dueAt, {status: outcome, transactionId, error})
    emitRun(orderRef)
    // paidCount moved: the backup is uploaded on the next app open (a background wake has no session)
    if (outcome === Run.COMPLETED && rootStoreInstance.userSettingsStore.isStandingOrderBackupOn) {
        Database.setStandingOrderBackupDirty(orderRef, true)
    }

    const order = Database.getStandingOrder(orderRef)
    if (!order) return
    void notify(order, outcome === Run.COMPLETED
        ? translate('standingOrders_notifyPaid', {name: nameOf(order), amount: order.amount})
        : translate('standingOrders_notifyFailed', {name: nameOf(order), amount: order.amount, error}))
}

/** Whether a push or catch-up may run this period at all. */
const isRunnable = (order: StandingOrder | undefined, due: Date): order is StandingOrder =>
    !!order &&
    order.status === Status.ACTIVE &&
    isDueTime(order, due) &&
    due.getTime() <= Date.now() + PAYMENT_SKEW_MS

/**
 * One period of one order, from a push or from catch-up. Ignores what is not ours to pay
 * (unknown, paused, not a due time, in the future); records a period past its payment
 * window as missed and never pays it.
 */
const runPeriod = async (orderRef: string, dueAt: string) => {
    const order = Database.getStandingOrder(orderRef)
    const due = new Date(dueAt)

    if (!isRunnable(order, due)) {
        log.info('[standingOrderRunner] Ignored run', {orderRef, dueAt})
        return
    }
    // the key is the canonical due time, whatever string the push carried
    const key = due.toISOString()

    if (!isWithinPaymentWindow(order, due, now())) {
        if (Database.claimStandingOrderRun(orderRef, key, Run.MISSED)) {
            emitRun(orderRef)
            await notify(order, translate('standingOrders_notifyMissed', {name: nameOf(order), date: formatDayTime(due)}))
        }
        return
    }

    if (!Database.claimStandingOrderRun(orderRef, key)) {
        log.info('[standingOrderRunner] Period already claimed', {orderRef, dueAt: key})
        return
    }

    emitRun(orderRef)
    await pay(order, key)
}

/** Pay the latest failed period again, while it is inside its payment window. */
const retry = async (orderRef: string) => {
    const order = Database.getStandingOrder(orderRef)
    const failed = Database.getStandingOrderRuns(orderRef, 1)[0]
    if (!order || failed?.status !== Run.ERROR) return
    if (!isWithinPaymentWindow(order, new Date(failed.dueAt), now())) return
    if (!Database.reclaimFailedStandingOrderRun(orderRef, failed.dueAt)) return

    emitRun(orderRef)
    await pay(order, failed.dueAt)
}

/**
 * Runs left unfinished by a crash or a payment still in flight. DRAFT and PREPARED never
 * reached the transfer, so they failed; EXECUTING is settled from its transaction.
 * Call it only from the payment queue: a DRAFT run there may be one being paid right now.
 */
const resolveUnfinishedRuns = (executingOnly = false) => {
    for (const run of Database.getUnfinishedStandingOrderRuns()) {
        try {
            if (run.status === Run.EXECUTING) {
                resolveRun(run.orderRef, run.dueAt)
            } else if (!executingOnly) {
                Database.updateStandingOrderRun(run.orderRef, run.dueAt, {status: Run.ERROR, error: translate('standingOrders_errorInterrupted')})
                emitRun(run.orderRef)
            }
        } catch (e: any) {
            log.warn('[standingOrderRunner.resolveUnfinishedRuns]', {orderRef: run.orderRef, dueAt: run.dueAt, message: e.message})
        }
    }
}

/**
 * Catch-up on app open: for each running order, the latest due period that is still in
 * its payment window and has no run yet is paid now (its push was lost or late). Older
 * periods are left alone; a push arriving for one later records it as missed.
 *
 * canPay false (this phone is not the one the server pushes to, or that could not be
 * checked): the period is recorded as missed instead, since another phone may pay it.
 */
// canPay is asked only once something is due, so a start with nothing due makes no profile call
const catchUp = async (isRegisteredDevice: () => Promise<boolean>) => {
    let canPay: boolean | undefined
    for (const order of Database.getStandingOrders()) {
        if (order.status !== Status.ACTIVE || order.serverState?.isActive === false) continue
        const latest = latestDueAtOrBefore(order, now())
        if (!latest || !isWithinPaymentWindow(order, latest, now())) continue

        canPay ??= await isRegisteredDevice()
        if (canPay) {
            await runPeriod(order.orderRef, latest.toISOString())
        } else if (Database.claimStandingOrderRun(order.orderRef, latest.toISOString(), Run.MISSED)) {
            log.info('[standingOrderRunner.catchUp] Not the registered device, period missed', {orderRef: order.orderRef})
            emitRun(order.orderRef)
        }
    }
}

/**
 * Mark every period still inside its payment window as missed, so neither catch-up nor a
 * late push pays it. Used when an order starts running again (resume) or its schedule
 * changes (edit): periods due before that moment are never paid automatically.
 */
const skipDuePeriods = (order: StandingOrder) => {
    const latest = latestDueAtOrBefore(order, now())
    if (latest && isWithinPaymentWindow(order, latest, now())) {
        Database.claimStandingOrderRun(order.orderRef, latest.toISOString(), Run.MISSED)
    }
}

// A payment settled after its wake gave up waiting: settle its run too. EXECUTING only,
// since this fires outside the payment queue.
EventEmitter.on('ev_asyncMeltResult', () => resolveUnfinishedRuns(true))

export const StandingOrderRunner = {
    canPay,
    runPeriod,
    retry,
    resolveUnfinishedRuns,
    catchUp,
    skipDuePeriods,
}
