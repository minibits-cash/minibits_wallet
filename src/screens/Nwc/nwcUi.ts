import {useCallback} from 'react'
import {useFocusEffect} from '@react-navigation/native'
import type {TxKeyPath} from '../../i18n'
import {useStores} from '../../models'
import type {NwcLimitPeriod} from '../../models/NwcLimits'
import type {StatusLabel} from '../StandingOrders/standingOrderUi'
import {CurrencyCode, formatCurrency} from '../../services/wallet/currency'

/** "12,345" */
export const formatSats = (amount: number) => formatCurrency(amount, CurrencyCode.SAT)

/**
 * Whether requests of the connections reach this wallet: woken by push at any time, or heard
 * on the relays while the app is open. Call from an observer.
 */
export const useNwcStatus = (): StatusLabel => {
    const {nwcStore, walletProfileStore} = useStores()
    if (walletProfileStore.device) return {tx: 'standingOrders_statusActive', color: 'info'}
    return nwcStore.isNwcListenerActive
        ? {tx: 'nwcScreen_statusListening', color: 'info'}
        : {tx: 'nwcScreen_statusNotListening', color: 'warn'}
}

/** "per day" */
export const periodTx: Record<NwcLimitPeriod, TxKeyPath> = {
    minute: 'nwcScreen_perMinute',
    hour: 'nwcScreen_perHour',
    day: 'nwcScreen_perDay',
    week: 'nwcScreen_perWeek',
    month: 'nwcScreen_perMonth',
}

const REFRESH_MS = 10 * 1000

/** Keep the shown spending and listener status current while the screen is open: periods can be as short as a minute. */
export const useNwcRefresh = (onRefresh?: () => void) => {
    const {nwcStore} = useStores()

    useFocusEffect(useCallback(() => {
        const refresh = () => {
            nwcStore.refreshSpending()
            nwcStore.updateListenerStatus()
            onRefresh?.()
        }
        refresh()
        const timer = setInterval(refresh, REFRESH_MS)
        return () => clearInterval(timer)
    }, [nwcStore, onRefresh]))
}
