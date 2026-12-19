import React from 'react'
import {TextStyle, View, ViewStyle} from 'react-native'
import {verticalScale} from '@gocodingnow/rn-size-matters'
import {Card, Icon, Text} from '../../../components'
import {CurrencyCode} from '../../../services/wallet/currency'
import {spacing, useThemeColor} from '../../../theme'
import {CurrencyAmount} from '../CurrencyAmount'
import {DueInText} from './DueInText'
import type {HighlightItem} from './types'

/**
 * Approx. natural height of a full card (heading + label + gap + amount + padding).
 * Below this available height the band switches to the compact card.
 */
export const HIGHLIGHT_CARD_FULL_HEIGHT = verticalScale(84)

/**
 * A slim card: name, a dim label line and an amount. Compact collapses the gap between
 * label and amount so the card fits a squeezed band instead of overflowing up into the
 * transactions card's shadow.
 */
export function HighlightCard(props: {item: HighlightItem, isCompact: boolean}) {
    const {item, isCompact} = props
    const textDim = useThemeColor('textDim')
    const labelColor = item.labelColor ?? textDim
    const labelStyle: TextStyle = {color: labelColor, overflow: 'hidden', flexShrink: 1}

    return (
        <Card
            HeadingComponent={<Text text={item.name} size='xs' numberOfLines={1} ellipsizeMode='tail' />}
            ContentComponent={
                <>
                    <View style={$labelRow}>
                        {item.labelIcon && (
                            <Icon icon={item.labelIcon} size={LABEL_ICON_SIZE} color={labelColor} containerStyle={$labelIcon} />
                        )}
                        {item.label.kind === 'dueIn' ? (
                            <DueInText dueAt={item.label.dueAt} size='xxs' preset='formHelper' numberOfLines={1} style={labelStyle} />
                        ) : (
                            <Text tx={item.label.tx} size='xxs' preset='formHelper' numberOfLines={1} style={labelStyle} />
                        )}
                    </View>
                    <CurrencyAmount
                        amount={item.amount}
                        currencyCode={CurrencyCode.SAT}
                        containerStyle={{marginLeft: -spacing.tiny, marginTop: isCompact ? spacing.tiny : spacing.small}}
                        amountStyle={item.amountColor ? {color: item.amountColor} : undefined}
                        size='medium'
                    />
                </>
            }
            onPress={item.onPress}
            style={$card}
        />
    )
}

const LABEL_ICON_SIZE = 10

const $labelRow: ViewStyle = {
    flexDirection: 'row',
    alignItems: 'center',
}

// Icon pads every side by default.
const $labelIcon: ViewStyle = {
    padding: 0,
    marginRight: spacing.tiny,
}

// Tight vertical padding and a low minHeight floor, so the card can shrink when the band
// is squeezed on shorter/wider screens.
const $card: ViewStyle = {
    width: spacing.screenWidth * 0.28,
    marginRight: spacing.small,
    minHeight: verticalScale(48),
    paddingTop: spacing.extraSmall,
}
