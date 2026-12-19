import React, {useCallback, useEffect, useState} from 'react'
import {observer} from 'mobx-react-lite'
import {FlatList, TextStyle, View, ViewStyle} from 'react-native'
import notifee from '@notifee/react-native'
import {StaticScreenProps, useFocusEffect, useNavigation} from '@react-navigation/native'
import {Button, Card, ErrorModal, Header, Icon, ListItem, Screen, Text} from '../components'
import {translate} from '../i18n'
import {PushStatus, StandingOrderService} from '../services/standingOrders/standingOrderService'
import {MAX_STANDING_ORDERS, StandingOrderView} from '../services/standingOrders/types'
import {spacing, useThemeColor} from '../theme'
import AppError, {Err} from '../utils/AppError'
import EventEmitter from '../utils/eventEmitter'
import {StandingOrderListItem} from './StandingOrders/StandingOrderListItem'

type Props = StaticScreenProps<undefined>

export const StandingOrdersScreen = observer(function StandingOrdersScreen({route}: Props) {
    const navigation = useNavigation()
    const [orders, setOrders] = useState<StandingOrderView[]>([])
    const [pushStatus, setPushStatus] = useState(PushStatus.AVAILABLE)
    const isPushUnavailable = pushStatus === PushStatus.UNAVAILABLE
    const [error, setError] = useState<AppError | undefined>()
    const [restoredCount, setRestoredCount] = useState(StandingOrderService.getRestoredCount())

    const reload = useCallback(() => setOrders(StandingOrderService.list()), [])

    useFocusEffect(useCallback(() => {
        reload()
        StandingOrderService.getPushStatus().then(setPushStatus)
    }, []))

    // the app syncs on open too; again here so the list shows fresh server state
    useEffect(() => {
        StandingOrderService.sync().then(reload)
    }, [])

    useEffect(() => {
        EventEmitter.on('ev_standingOrderRun', reload)
        return () => EventEmitter.off('ev_standingOrderRun', reload)
    }, [])

    const dismissRestored = function () {
        StandingOrderService.dismissRestored()
        setRestoredCount(0)
    }

    const gotoNew = function () {
        if (orders.length >= MAX_STANDING_ORDERS) {
            setError(new AppError(Err.VALIDATION_ERROR, translate('standingOrders_limitReached', {max: MAX_STANDING_ORDERS})))
            return
        }
        // @ts-ignore
        navigation.navigate('StandingOrderEdit')
    }

    const gotoDetail = function (orderRef: string) {
        // @ts-ignore
        navigation.navigate('StandingOrderDetail', {orderRef})
    }

    const headerBg = useThemeColor('header')
    const headerTitle = useThemeColor('headerTitle')
    const textDim = useThemeColor('textDim')
    const warn = useThemeColor('warn')

    return (
        <Screen preset='fixed' contentContainerStyle={$screen}>
            <Header
                leftIcon='faArrowLeft'
                onLeftPress={() => navigation.goBack()}
                rightIcon={isPushUnavailable ? undefined : 'faPlus'}
                onRightPress={isPushUnavailable ? undefined : gotoNew}
            />
            <View style={[$headerContainer, {backgroundColor: headerBg}]}>
                <Text preset='heading' tx='standingOrders_title' style={{color: headerTitle}} />
            </View>
            <View style={$contentContainer}>
                {(pushStatus !== PushStatus.AVAILABLE || restoredCount > 0) && (
                    <Card
                        style={$card}
                        ContentComponent={
                            <>
                                {isPushUnavailable && (
                                    <ListItem
                                        tx='standingOrders_pushUnavailable'
                                        leftIcon='faTriangleExclamation'
                                        leftIconColor={warn as string}
                                        style={$item}
                                    />
                                )}
                                {pushStatus === PushStatus.NOTIFICATIONS_OFF && (
                                    <ListItem
                                        tx='standingOrders_notificationsOff'
                                        leftIcon='faInfoCircle'
                                        leftIconColor={textDim as string}
                                        RightComponent={<Button preset='secondary' tx='standingOrders_turnOn' onPress={() => notifee.openNotificationSettings()} />}
                                        style={$item}
                                    />
                                )}
                                {restoredCount > 0 && (
                                    <ListItem
                                        text={translate('standingOrders_restored', {count: restoredCount})}
                                        leftIcon='faTriangleExclamation'
                                        leftIconColor={warn as string}
                                        RightComponent={<Icon icon='faXmark' size={spacing.medium} color={textDim} onPress={dismissRestored} containerStyle={$dismiss} />}
                                        topSeparator={pushStatus !== PushStatus.AVAILABLE}
                                        style={$item}
                                    />
                                )}
                            </>
                        }
                    />
                )}
                <Card
                    style={[$card, {flexShrink: 1}]}
                    ContentComponent={
                        orders.length > 0 ? (
                            <FlatList<StandingOrderView>
                                data={orders}
                                keyExtractor={o => o.orderRef}
                                renderItem={({item, index}) => (
                                    <StandingOrderListItem order={item} isFirst={index === 0} onPress={() => gotoDetail(item.orderRef)} />
                                )}
                            />
                        ) : (
                            <ListItem
                                tx='standingOrders_empty'
                                subTx='standingOrders_emptyDesc'
                                leftIcon='faRepeat'
                                onPress={isPushUnavailable ? undefined : gotoNew}
                                style={$item}
                            />
                        )
                    }
                />
            </View>
            {error && <ErrorModal error={error} />}
        </Screen>
    )
})

const $screen: ViewStyle = {
    flex: 1,
}

const $headerContainer: TextStyle = {
    alignItems: 'center',
    paddingBottom: spacing.extraSmall,
    height: spacing.screenHeight * 0.15,
}

const $contentContainer: ViewStyle = {
    flex: 1,
    padding: spacing.extraSmall,
    marginTop: -spacing.extraLarge * 1.5,
}

const $card: ViewStyle = {
    marginBottom: spacing.small,
}

const $item: ViewStyle = {
    paddingLeft: 0,
}

const $dismiss: ViewStyle = {
    alignSelf: 'center',
    padding: spacing.extraSmall,
}
