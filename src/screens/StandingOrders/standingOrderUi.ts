import {format} from 'date-fns'
import {translate, TxKeyPath} from '../../i18n'
import {getDateLocale} from '../../utils/dateUtils'
import {isWithinPaymentWindow} from '../../services/standingOrders/schedule'
import {StandingOrderInterval, StandingOrderRunStatus, StandingOrderStatus, StandingOrderView} from '../../services/standingOrders/types'
import type {ExchangeRate} from '../../models/WalletStore'
import {convertToFromSats, CurrencyCode, Currencies} from '../../services/wallet/currency'

export type StatusLabel = {tx: TxKeyPath, color: 'info' | 'textDim' | 'warn' | 'error'}

/** The one label the list and detail screens show for an order. */
export const getStatusLabel = (order: StandingOrderView): StatusLabel => {
    switch (order.status) {
        case StandingOrderStatus.PAUSED:
            return {tx: 'standingOrders_statusPaused', color: 'textDim'}
        case StandingOrderStatus.FINISHED:
            return {tx: 'standingOrders_statusFinished', color: 'textDim'}
        case StandingOrderStatus.STOPPED:
            return {tx: 'standingOrders_statusError', color: 'error'}
    }
    if (order.serverState?.isActive === false || order.lastRun?.status === StandingOrderRunStatus.ERROR) {
        return {tx: 'standingOrders_statusError', color: 'error'}
    }
    return {tx: 'standingOrders_statusActive', color: 'info'}
}

export const intervalTx: Record<StandingOrderInterval, TxKeyPath> = {
    hour: 'standingOrders_intervalHour',
    day: 'standingOrders_intervalDay',
    week: 'standingOrders_intervalWeek',
    month: 'standingOrders_intervalMonth',
}

/** A sat amount in the user's fiat currency (in its precision units, e.g. cents), or undefined without a rate. */
export const toFiat = (sats: number, rate?: ExchangeRate, code?: CurrencyCode | null) => {
    if (!rate || !code || code === CurrencyCode.SAT || !Currencies[code]) return undefined
    return {amount: Math.round(convertToFromSats(sats, CurrencyCode.SAT, rate)), currencyCode: code}
}

export type Problem = {
    message: string
    // none when the user can only pay it manually (a failed run past its payment window)
    action?: 'reactivate' | 'retry' | 'delete'
}

/** The server's push delivery errors; any other code is shown as an internal error. */
const DELIVERY_ERROR_TX: Record<string, TxKeyPath> = {
    'NO_DEVICE': 'standingOrders_deliveryNoDevice',
    'messaging/registration-token-not-registered': 'standingOrders_deliveryTokenExpired',
    'messaging/invalid-registration-token': 'standingOrders_deliveryTokenInvalid',
}

/** What the detail screen's problem card says and offers, if anything is wrong. */
export const getProblem = (order: StandingOrderView, now = new Date()): Problem | undefined => {
    switch (order.status) {
        case StandingOrderStatus.STOPPED:
            return {message: translate('standingOrders_problemMovedDevice'), action: 'delete'}
        case StandingOrderStatus.ACTIVE:
            break
        default:
            return undefined
    }
    if (order.serverState?.isActive === false) {
        return {message: translate('standingOrders_problemServerStopped'), action: 'reactivate'}
    }
    const last = order.lastRun
    if (last?.status === StandingOrderRunStatus.ERROR) {
        const canRetry = isWithinPaymentWindow(order, new Date(last.dueAt), now)
        return {
            message: translate('standingOrders_problemRunFailed', {error: last.error ?? ''}),
            action: canRetry ? 'retry' : undefined,
        }
    }
    // the server could not deliver a push message; after repeated failures it stops the order
    if (order.serverState?.lastError) {
        const reason = translate(DELIVERY_ERROR_TX[order.serverState.lastError] ?? 'standingOrders_deliveryInternal')
        return {message: translate('standingOrders_problemDelivery', {error: reason})}
    }
    return undefined
}

/** "Every month on day 31 at 09:00", from the first due time. */
export const describeSchedule = (interval: StandingOrderInterval, startAt: string) => {
    const start = new Date(startAt)
    const locale = getDateLocale()
    const time = format(start, 'HH:mm', {locale})
    switch (interval) {
        case 'hour': return translate('standingOrders_scheduleHour')
        case 'day': return translate('standingOrders_scheduleDay', {time})
        case 'week': return translate('standingOrders_scheduleWeek', {weekday: format(start, 'EEEE', {locale}), time})
        case 'month': return translate('standingOrders_scheduleMonth', {day: format(start, 'd'), time})
    }
}
