import React, {useLayoutEffect, useState} from 'react'
import {observer} from 'mobx-react-lite'
import {FlatList, View, ViewStyle} from 'react-native'
import {spacing} from '../../../theme'
import {HIGHLIGHT_CARD_FULL_HEIGHT, HighlightCard} from './HighlightCard'
import type {HighlightItem} from './types'
import {useNwcHighlights} from './useNwcHighlights'
import {useStandingOrderHighlights} from './useStandingOrderHighlights'

// Previews the card in the simulator (NWC is unavailable there), only while there is no real card.
const DEV_PREVIEW: HighlightItem = {
    key: 'devPreview',
    name: 'Wisp',
    label: {kind: 'text', tx: 'walletScreen_spentToday'},
    amount: 100,
}

const BAND_BOTTOM_GAP = spacing.small

/**
 * The band between the transactions card and the Send / Receive buttons: horizontally
 * scrolling cards for what needs the user's eye. It takes all the leftover vertical space,
 * so the gaps above and below stay even.
 *
 * Order: standing order problems (need the user), upcoming standing order payments (about
 * to happen), then NWC spend (already did).
 * A new kind of highlight is one more source hook here.
 *
 * onVisibleChange tells the screen whether any card shows, so the transactions list can give
 * up a row. It runs before paint, so the list never visibly jumps.
 */
export const WalletHighlights = observer(function WalletHighlights(props: {
    onVisibleChange?: (isVisible: boolean) => void
}) {
    const {onVisibleChange} = props
    const standingOrders = useStandingOrderHighlights()
    const nwc = useNwcHighlights()

    const real = [...standingOrders, ...nwc]
    const items = real.length === 0 && __DEV__ ? [DEV_PREVIEW] : real
    const isVisible = items.length > 0

    useLayoutEffect(() => {
        onVisibleChange?.(isVisible)
    }, [isVisible])

    // When the measured band can't fit a full-height card, fall back to the compact card.
    const [bandHeight, setBandHeight] = useState(0)
    const isCompact = bandHeight > 0 && bandHeight - BAND_BOTTOM_GAP < HIGHLIGHT_CARD_FULL_HEIGHT

    return (
        <View
            style={$band}
            onLayout={e => {
                const h = e.nativeEvent.layout.height
                setBandHeight(prev => (Math.abs(prev - h) > 1 ? h : prev))
            }}
        >
            {isVisible && (
                <View style={$list}>
                    <FlatList
                        data={items}
                        horizontal={true}
                        showsHorizontalScrollIndicator={false}
                        keyExtractor={item => item.key}
                        renderItem={({item}) => <HighlightCard item={item} isCompact={isCompact} />}
                    />
                </View>
            )}
        </View>
    )
})

const $band: ViewStyle = {
    flex: 1,
    paddingBottom: BAND_BOTTOM_GAP,
}

const $list: ViewStyle = {
    flexShrink: 1,
    paddingHorizontal: spacing.extraSmall,
}
