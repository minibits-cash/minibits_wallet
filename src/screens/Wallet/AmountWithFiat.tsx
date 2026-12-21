import {observer} from 'mobx-react-lite'
import React from 'react'
import {TextStyle, View, ViewStyle} from 'react-native'
import {useStores} from '../../models'
import type {ExchangeRate} from '../../models/WalletStore'
import {convertToFromSats, CurrencyCode, Currencies} from '../../services/wallet/currency'
import {spacing, useThemeColor} from '../../theme'
import {CurrencyAmount} from './CurrencyAmount'

/** A sat amount in the user's fiat currency (in its precision units, e.g. cents), or undefined without a rate. */
const toFiat = (sats: number, rate?: ExchangeRate, code?: CurrencyCode | null) => {
    if (!rate || !code || code === CurrencyCode.SAT || !Currencies[code]) return undefined
    return {amount: Math.round(convertToFromSats(sats, CurrencyCode.SAT, rate)), currencyCode: code}
}

/** The sat amount with its fiat value tight below, as the list and the review show it. */
export const AmountWithFiat = observer(function (props: {
    amount: number
    isDimmed?: boolean
    style?: ViewStyle
}) {
    const {amount, isDimmed, style} = props
    const {walletStore, userSettingsStore} = useStores()
    const textDim = useThemeColor('textDim')
    const fiat = toFiat(amount, walletStore.exchangeRate, userSettingsStore.exchangeCurrency)

    return (
        <View style={[$container, style]}>
            <CurrencyAmount
                amount={amount}
                currencyCode={CurrencyCode.SAT}
                size='medium'
                containerStyle={$sat}
                amountStyle={isDimmed ? {color: textDim} : undefined}
            />
            {fiat && (
                <CurrencyAmount
                    amount={fiat.amount}
                    currencyCode={fiat.currencyCode}
                    size='extraSmall'
                    containerStyle={$fiat}
                    symbolStyle={$fiatSymbol}
                    amountStyle={{color: textDim}}
                />
            )}
        </View>
    )
})

const $container: ViewStyle = {
    alignItems: 'flex-end',
}

// Pulled tight under the sat amount; CurrencyAmount pads every side by default.
const $sat: ViewStyle = {
    paddingBottom: 0,
}

const $fiat: ViewStyle = {
    paddingTop: 0,
    marginTop: -spacing.small,
}

const $fiatSymbol: TextStyle = {
    marginTop: spacing.extraSmall,
    fontSize: 8,
}
