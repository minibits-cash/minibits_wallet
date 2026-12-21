import React, {useCallback, useState} from 'react'
import {observer} from 'mobx-react-lite'
import {FlatList, TextStyle, View, ViewStyle} from 'react-native'
import notifee from '@notifee/react-native'
import {StaticScreenProps, useFocusEffect, useNavigation} from '@react-navigation/native'
import {Button, Card, Header, ListItem, Screen, Text} from '../components'
import {translate} from '../i18n'
import {useStores} from '../models'
import {NwcConnection} from '../models/NwcStore'
import {NotificationService} from '../services'
import {spacing, useThemeColor} from '../theme'
import {formatSats, periodTx, useNwcRefresh, useNwcStatus} from './Nwc/nwcUi'
import {AmountWithFiat} from './Wallet/AmountWithFiat'

type Props = StaticScreenProps<undefined>

export const NwcScreen = observer(function NwcScreen(_props: Props) {
    const navigation = useNavigation()
    const {nwcStore, walletProfileStore} = useStores()
    const [areNotificationsEnabled, setAreNotificationsEnabled] = useState(true)
    // Without a push token commands arrive only over the relays, while the app is open
    const isPushUnavailable = !walletProfileStore.device

    useNwcRefresh()

    useFocusEffect(useCallback(() => {
        NotificationService.areNotificationsEnabled().then(setAreNotificationsEnabled)
    }, []))

    const gotoNew = function () {
        // @ts-ignore
        navigation.navigate('NwcEdit')
    }

    const gotoDetail = function (connectionPubkey: string) {
        // @ts-ignore
        navigation.navigate('NwcDetail', {connectionPubkey})
    }

    const headerBg = useThemeColor('header')
    const headerTitle = useThemeColor('headerTitle')
    const textDim = useThemeColor('textDim')
    const warn = useThemeColor('warn')

    return (
        <Screen preset='fixed' contentContainerStyle={$screen}>
            <Header leftIcon='faArrowLeft' onLeftPress={() => navigation.goBack()} rightIcon='faPlus' onRightPress={gotoNew} />
            <View style={[$headerContainer, {backgroundColor: headerBg}]}>
                <Text preset='heading' tx='settingsScreen_nwcTitle' style={{color: headerTitle}} />
            </View>
            <View style={$contentContainer}>
                {(isPushUnavailable || !areNotificationsEnabled) && (
                    <Card
                        style={$card}
                        ContentComponent={
                            <>
                                {isPushUnavailable && (
                                    <ListItem
                                        tx='nwcScreen_pushNotificationWarning'
                                        TextProps={{size: 'xs'}}
                                        textStyle={{color: textDim}}
                                        leftIcon='faTriangleExclamation'
                                        leftIconColor={warn as string}
                                        RightComponent={!nwcStore.isNwcListenerActive && nwcStore.all.length > 0
                                            ? <Button preset='secondary' tx='nwcScreen_listen' onPress={() => nwcStore.listenForNwcEvents()} />
                                            : undefined}
                                        style={$item}
                                    />
                                )}
                                {!areNotificationsEnabled && (
                                    <ListItem
                                        tx='standingOrders_notificationsOff'
                                        leftIcon='faInfoCircle'
                                        leftIconColor={textDim as string}
                                        RightComponent={<Button preset='secondary' tx='standingOrders_turnOn' onPress={() => notifee.openNotificationSettings()} />}
                                        topSeparator={isPushUnavailable}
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
                        nwcStore.all.length > 0 ? (
                            <FlatList<NwcConnection>
                                data={nwcStore.all.slice()}
                                keyExtractor={c => c.connectionPubkey}
                                renderItem={({item, index}) => (
                                    <NwcListItem connection={item} isFirst={index === 0} onPress={() => gotoDetail(item.connectionPubkey)} />
                                )}
                            />
                        ) : (
                            <ListItem tx='nwcScreen_empty' subTx='nwcScreen_nwcDescription' leftIcon='faWallet' onPress={gotoNew} style={$item} />
                        )
                    }
                />
            </View>
        </Screen>
    )
})

const NwcListItem = observer(function (props: {connection: NwcConnection, isFirst: boolean, onPress: () => void}) {
    const {connection, isFirst, onPress} = props
    const textDim = useThemeColor('textDim')
    const status = useNwcStatus()
    const statusColor = useThemeColor(status.color)

    return (
        <ListItem
            text={connection.name}
            topSeparator={!isFirst}
            RightComponent={<AmountWithFiat amount={connection.periodLimit} style={$right} />}
            BottomComponent={
                // one Text, so status and period share a baseline
                <Text size='xs' style={{color: textDim}}>
                    <Text size='xs' style={{color: statusColor}} text={'● ' + translate(status.tx)} />
                    {' · ' + translate(periodTx[connection.limitPeriod])}
                    {'\n' + translate('nwcScreen_remainingLimit', {remaining: formatSats(connection.remainingLimit), currency: 'SAT'})}
                </Text>
            }
            style={$item}
            onPress={onPress}
        />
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

const $right: ViewStyle = {
    alignSelf: 'flex-start',
    marginLeft: spacing.small,
}
