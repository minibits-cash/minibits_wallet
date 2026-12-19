import {observer} from 'mobx-react-lite'
import React from 'react'
import {ViewStyle} from 'react-native'
import {ListItem, Text} from '../../components'
import {translate} from '../../i18n'
import {StandingOrderStatus, StandingOrderView} from '../../services/standingOrders/types'
import {spacing, useThemeColor} from '../../theme'
import {formatDayTime} from '../../utils/dateUtils'
import {getStatusLabel, intervalTx} from './standingOrderUi'
import {StandingOrderAmount} from './StandingOrderAmount'

export const StandingOrderListItem = observer(function (props: {
    order: StandingOrderView
    isFirst: boolean
    onPress: () => void
}) {
    const {order, isFirst, onPress} = props
    const textDim = useThemeColor('textDim')
    const status = getStatusLabel(order)
    const isDimmed = order.status === StandingOrderStatus.FINISHED || order.status === StandingOrderStatus.PAUSED
    const statusColor = useThemeColor(status.color)

    return (
        <ListItem
            text={order.memo || order.payee}
            subText={order.memo ? order.payee : undefined}
            topSeparator={!isFirst}
            RightComponent={
                order.amount > 0 ? <StandingOrderAmount amount={order.amount} isDimmed={isDimmed} style={$right} /> : undefined
            }
            BottomComponent={
                // one Text, so status, interval and date share a baseline
                <Text size='xs' style={{color: textDim}}>
                    <Text size='xs' style={{color: statusColor}} text={'● ' + translate(status.tx)} />
                    {' · ' + translate(intervalTx[order.interval])}
                    {order.nextRunAt ? ' · ' + translate('standingOrders_next', {date: formatDayTime(new Date(order.nextRunAt))}) : ''}
                </Text>
            }
            style={$item}
            onPress={onPress}
        />
    )
})

const $item: ViewStyle = {
    paddingLeft: 0,
}

const $right: ViewStyle = {
    alignSelf: 'flex-start',
    marginLeft: spacing.small,
}
