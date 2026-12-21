import React from 'react'
import {TextStyle, View, ViewStyle} from 'react-native'
import {verticalScale} from '@gocodingnow/rn-size-matters'
import {Card, SEGMENTED_PILL_COLOR, SEGMENTED_PILL_RADIUS, Text} from '../../components'
import {CurrencyCode, formatCurrency} from '../../services/wallet/currency'
import {spacing, typography, useThemeColor} from '../../theme'

// The amount band and summary card of a standing order or an NWC connection, shared by the
// detail screen and the review step, so a review looks like what it creates. Put the card in a view styled $summaryContent
// right under the band, so it overlaps the band like a transaction's detail does.

export const AmountBand = function (props: {
    amount: number
    isDimmed?: boolean
    status?: {label: string, color: string}
}) {
    const {amount, isDimmed, status} = props
    const headerBg = useThemeColor('header')
    const headerTitle = useThemeColor('headerTitle')
    const headerSubTitle = useThemeColor('headerSubTitle')

    return (
        <View style={[$headerContainer, {backgroundColor: headerBg}]}>
            <Text
                preset='heading'
                text={formatCurrency(amount, CurrencyCode.SAT)}
                style={[$amount, {color: isDimmed ? headerSubTitle : headerTitle}]}
            />
            {status && (
                <View style={$statusPill}>
                    <Text size='xxs' style={$statusText}>
                        <Text size='xxs' style={{color: status.color}} text='● ' />
                        {status.label}
                    </Text>
                </View>
            )}
        </View>
    )
}

export const SummaryCard = function (props: {children: React.ReactNode}) {
    return <Card style={[$card, $summaryCard]} ContentComponent={<>{props.children}</>} />
}

/** The scroll area under the band: pulled up so the first card overlaps it. */
export const $summaryContent: ViewStyle = {
    flex: 1,
    padding: spacing.extraSmall,
    marginTop: -spacing.extraLarge * 1.5,
}

export const $card: ViewStyle = {
    marginBottom: spacing.small,
}

const $summaryCard: ViewStyle = {
    padding: spacing.medium,
}

// Same band as TranDetailScreen.
const $headerContainer: ViewStyle = {
    alignItems: 'center',
    justifyContent: 'space-around',
    paddingBottom: spacing.huge,
    height: spacing.screenHeight * 0.15,
}

const $amount: TextStyle = {
    fontSize: verticalScale(48),
    lineHeight: verticalScale(48),
    fontFamily: typography.primary?.bold,
    fontWeight: 'bold',
}

const $statusPill: ViewStyle = {
    backgroundColor: SEGMENTED_PILL_COLOR,
    borderRadius: SEGMENTED_PILL_RADIUS,
    paddingHorizontal: spacing.small,
    paddingVertical: spacing.micro,
}

const $statusText: TextStyle = {
    color: 'white',
}
