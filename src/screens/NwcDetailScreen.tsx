import React, {useCallback, useState} from 'react'
import {observer} from 'mobx-react-lite'
import {Alert, ScrollView, TextStyle, View, ViewStyle} from 'react-native'
import {StaticScreenProps, useNavigation} from '@react-navigation/native'
import {BottomModal, Card, Icon, ListItem, Screen, Text} from '../components'
import {translate} from '../i18n'
import {useStores} from '../models'
import {Transaction, TransactionStatus} from '../models/Transaction'
import {Database} from '../services/db'
import {colors, spacing, useThemeColor} from '../theme'
import {formatDayTime} from '../utils/dateUtils'
import {MintHeader} from './Mints/MintHeader'
import {formatSats, periodTx, useNwcRefresh, useNwcStatus} from './Nwc/nwcUi'
import {AmountWithFiat} from './Wallet/AmountWithFiat'
import {$card, $summaryContent, AmountBand, SummaryCard} from './Wallet/AmountSummary'
import {TranItem} from './TranDetailScreen'
import {QRCodeBlock} from './Wallet/QRCode'

type Props = StaticScreenProps<{connectionPubkey: string}>

const MAX_PAYMENTS = 20

const paymentLabel = (status: TransactionStatus) => {
    switch (status) {
        case TransactionStatus.COMPLETED:
        case TransactionStatus.RECOVERED:
            return {tx: 'standingOrders_runCompleted', icon: 'faCheckCircle'} as const
        case TransactionStatus.ERROR:
        case TransactionStatus.REVERTED:
        case TransactionStatus.EXPIRED:
        case TransactionStatus.BLOCKED:
            return {tx: 'standingOrders_runError', icon: 'faTriangleExclamation'} as const
        default:
            return {tx: 'standingOrders_runExecuting', icon: 'faClock'} as const
    }
}

export const NwcDetailScreen = observer(function NwcDetailScreen({route}: Props) {
    const navigation = useNavigation()
    const {connectionPubkey} = route.params
    const {nwcStore, transactionsStore, walletProfileStore} = useStores()
    const connection = nwcStore.findByPubkey(connectionPubkey)

    const [payments, setPayments] = useState<Transaction[]>([])
    const [isMenuVisible, setIsMenuVisible] = useState(false)
    const [isShareVisible, setIsShareVisible] = useState(false)

    useNwcRefresh(useCallback(() => {
        setPayments(Database.getNwcPayments(connectionPubkey, MAX_PAYMENTS))
    }, [connectionPubkey]))

    const gotoEdit = () => {
        // @ts-ignore
        navigation.navigate('NwcEdit', {connectionPubkey})
    }

    const onRemove = () => Alert.alert(translate('nwcScreen_removeConfirm'), undefined, [
        {text: translate('commonCancel'), style: 'cancel'},
        {
            text: translate('standingOrders_delete'),
            style: 'destructive',
            onPress: () => {
                navigation.goBack()
                nwcStore.removeConnection(connection!)
                // An open subscription still includes the removed connection. With push there is
                // usually none, and none is needed.
                if (!walletProfileStore.device || nwcStore.nwcSubscription) nwcStore.listenForNwcEvents()
            },
        },
    ])

    const gotoTransaction = (id: number) => {
        if (!transactionsStore.findById(id)) return
        // @ts-ignore
        navigation.navigate('TransactionsNavigator', {screen: 'TranDetail', params: {id}})
    }

    /** Closes the menu first, so a confirm dialog or the next screen does not open under it. */
    const fromMenu = (action: () => void) => () => {
        setIsMenuVisible(false)
        action()
    }

    const textDim = useThemeColor('textDim')
    const errorColor = useThemeColor('error')
    const status = useNwcStatus()
    const statusColor = useThemeColor(status.color)

    if (!connection) {
        return (
            <Screen preset='fixed' contentContainerStyle={$screen}>
                <MintHeader unit='sat' hideBalance={true} />
            </Screen>
        )
    }

    const spentOf = (spent: number, limit: number) => translate('nwcScreen_spentOf', {spent: formatSats(spent), limit: formatSats(limit), currency: 'SAT'})

    return (
        <Screen preset='fixed' contentContainerStyle={$screen}>
            <MintHeader unit='sat' hideBalance={true} rightIcon='faEllipsisVertical' onRightPress={() => setIsMenuVisible(true)} />
            <AmountBand
                amount={connection.periodLimit}
                status={{label: translate(status.tx), color: statusColor as string}}
            />
            <ScrollView style={$summaryContent} contentContainerStyle={$scrollContent}>
                <SummaryCard>
                    <TranItem label='nwcScreen_name' value={connection.name} isFirst={true} />
                    <TranItem label='nwcScreen_period' value={translate(periodTx[connection.limitPeriod])} />
                    <TranItem label='nwcScreen_spentInPeriod' value={spentOf(connection.spentInPeriod, connection.periodLimit)} />
                    <TranItem
                        label='nwcScreen_spentTotal'
                        value={connection.totalLimit === undefined
                            ? `${formatSats(connection.spentTotal)} SAT`
                            : spentOf(connection.spentTotal, connection.totalLimit)}
                    />
                </SummaryCard>
                <Card
                    style={$card}
                    ContentComponent={<ListItem tx='nwcScreen_shareNwcConnection' leftIcon='faQrcode' onPress={() => setIsShareVisible(true)} />}
                />
                <Card
                    style={$card}
                    labelTx='standingOrders_history'
                    ContentComponent={
                        payments.length > 0 ? (
                            <>
                                {payments.map((p, i) => {
                                    const label = paymentLabel(p.status)
                                    const color = label.icon === 'faTriangleExclamation' ? errorColor
                                        : label.icon === 'faCheckCircle' ? colors.palette.success200
                                        : textDim
                                    return (
                                        <ListItem
                                            key={p.id}
                                            text={formatDayTime(p.createdAt)}
                                            subTx={label.tx}
                                            LeftComponent={<Icon icon={label.icon} size={spacing.medium} color={color} containerStyle={$paymentIcon} />}
                                            RightComponent={<AmountWithFiat amount={p.amount} />}
                                            topSeparator={i > 0}
                                            onPress={() => gotoTransaction(p.id)}
                                        />
                                    )
                                })}
                            </>
                        ) : (
                            <ListItem tx='standingOrders_noRuns' textStyle={{color: textDim}} />
                        )
                    }
                />
            </ScrollView>
            <BottomModal
                isVisible={isMenuVisible}
                style={{alignItems: 'stretch'}}
                ContentComponent={
                    <>
                        <ListItem tx='standingOrders_edit' leftIcon='faPencil' onPress={fromMenu(gotoEdit)} bottomSeparator />
                        <ListItem tx='nwcScreen_removeConnection' leftIcon='faTrashCan' onPress={fromMenu(onRemove)} />
                    </>
                }
                onBackButtonPress={() => setIsMenuVisible(false)}
                onBackdropPress={() => setIsMenuVisible(false)}
            />
            <BottomModal
                isVisible={isShareVisible}
                ContentComponent={
                    <>
                        <Text text={connection.name} preset='subheading' style={$shareTitle} />
                        <View style={$share}>
                            <QRCodeBlock qrCodeData={connection.connectionString} titleTx='nwcScreen_shareNwcConnection' type='NWC' />
                            <Text size='xxs' tx='nwcScreen_shareDescription' style={[$shareHint, {color: textDim}]} />
                        </View>
                    </>
                }
                onBackButtonPress={() => setIsShareVisible(false)}
                onBackdropPress={() => setIsShareVisible(false)}
            />
        </Screen>
    )
})

const $screen: ViewStyle = {
    flex: 1,
}

const $scrollContent: ViewStyle = {
    paddingBottom: spacing.huge,
}

const $paymentIcon: ViewStyle = {
    alignSelf: 'center',
    marginRight: spacing.small,
}

const $share: ViewStyle = {
    alignSelf: 'stretch',
}

const $shareTitle: TextStyle = {
    alignSelf: 'center',
    marginBottom: spacing.small,
}

const $shareHint: TextStyle = {
    marginTop: spacing.medium,
    alignSelf: 'center',
}
