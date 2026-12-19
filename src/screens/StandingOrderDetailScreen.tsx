import React, {useCallback, useEffect, useState} from 'react'
import {observer} from 'mobx-react-lite'
import {Alert, ScrollView, TextStyle, View, ViewStyle} from 'react-native'
import {StaticScreenProps, useFocusEffect, useNavigation} from '@react-navigation/native'
import {BottomModal, Button, Card, ErrorModal, Icon, ListItem, Loading, Screen} from '../components'
import {translate, TxKeyPath} from '../i18n'
import {useStores} from '../models'
import {LnurlClient} from '../services/lnurlService'
import {lastDueAt} from '../services/standingOrders/schedule'
import {StandingOrderService} from '../services/standingOrders/standingOrderService'
import {
    StandingOrderRun,
    StandingOrderRunStatus as Run,
    StandingOrderStatus as Status,
    StandingOrderView,
} from '../services/standingOrders/types'
import {TransferOption} from './TransferScreen'
import {colors, spacing, useThemeColor} from '../theme'
import AppError from '../utils/AppError'
import EventEmitter from '../utils/eventEmitter'
import {formatDayTime} from '../utils/dateUtils'
import {MintHeader} from './Mints/MintHeader'
import {TranItem} from './TranDetailScreen'
import {describeSchedule, getProblem, getStatusLabel, Problem} from './StandingOrders/standingOrderUi'
import {$card, $summaryContent, StandingOrderAmountBand, StandingOrderCard} from './StandingOrders/StandingOrderSummary'

type Props = StaticScreenProps<{orderRef: string}>

const RUN_LABEL: Record<Run, {tx: TxKeyPath, icon: 'faCheckCircle' | 'faClock' | 'faTriangleExclamation' | 'faBan'}> = {
    [Run.DRAFT]: {tx: 'standingOrders_runExecuting', icon: 'faClock'},
    [Run.PREPARED]: {tx: 'standingOrders_runExecuting', icon: 'faClock'},
    [Run.EXECUTING]: {tx: 'standingOrders_runExecuting', icon: 'faClock'},
    [Run.COMPLETED]: {tx: 'standingOrders_runCompleted', icon: 'faCheckCircle'},
    [Run.ERROR]: {tx: 'standingOrders_runError', icon: 'faTriangleExclamation'},
    [Run.MISSED]: {tx: 'standingOrders_runMissed', icon: 'faBan'},
}

const PROBLEM_ACTION_TX: Record<NonNullable<Problem['action']>, TxKeyPath> = {
    reactivate: 'standingOrders_reactivate',
    retry: 'standingOrders_retry',
    delete: 'standingOrders_delete',
}

export const StandingOrderDetailScreen = observer(function StandingOrderDetailScreen({route}: Props) {
    const navigation = useNavigation()
    const {orderRef} = route.params
    const {transactionsStore} = useStores()

    const [order, setOrder] = useState<StandingOrderView | undefined>()
    const [runs, setRuns] = useState<StandingOrderRun[]>([])
    const [isLoading, setIsLoading] = useState(false)
    const [isMenuVisible, setIsMenuVisible] = useState(false)
    const [error, setError] = useState<AppError | undefined>()

    const reload = useCallback(() => {
        setOrder(StandingOrderService.get(orderRef))
        setRuns(StandingOrderService.getRuns(orderRef))
    }, [orderRef])

    useFocusEffect(reload)

    useEffect(() => {
        const onRun = (e: {orderRef: string}) => e.orderRef === orderRef && reload()
        EventEmitter.on('ev_standingOrderRun', onRun)
        return () => EventEmitter.off('ev_standingOrderRun', onRun)
    }, [orderRef])

    const run = async (action: () => Promise<unknown>) => {
        try {
            setIsLoading(true)
            await action()
            reload()
        } catch (e: any) {
            setError(e)
        } finally {
            setIsLoading(false)
        }
    }

    const confirm = (title: string, confirmTx: TxKeyPath, onConfirm: () => void) =>
        Alert.alert(title, undefined, [
            {text: translate('commonCancel'), style: 'cancel'},
            {text: translate(confirmTx), style: 'destructive', onPress: onConfirm},
        ])

    const onPause = () => confirm(translate('standingOrders_pauseConfirm'), 'standingOrders_pause', () => run(() => StandingOrderService.pause(orderRef)))
    const onResume = () => run(() => StandingOrderService.resume(orderRef))
    const onDelete = () => confirm(translate('standingOrders_deleteConfirm'), 'standingOrders_delete', () =>
        run(async () => {
            await StandingOrderService.remove(orderRef)
            navigation.goBack()
        }),
    )

    const gotoEdit = () => {
        // @ts-ignore
        navigation.navigate('StandingOrderEdit', {orderRef})
    }

    const onPayManually = () => run(async () => {
        // A manual payment marks no period as paid; the schedule is unchanged.
        const {lnurlParams} = await LnurlClient.getLnurlAddressParams(order!.payee)
        // @ts-ignore
        navigation.navigate('WalletNavigator', {
            screen: 'Transfer',
            params: {
                lnurlParams,
                paymentOption: TransferOption.LNURL_PAY,
                unit: 'sat',
                fixedAmount: order!.amount,
                comment: order!.memo ?? undefined,
            },
        })
    })

    const onProblemAction = (action: NonNullable<Problem['action']>) => {
        switch (action) {
            case 'reactivate': return run(() => StandingOrderService.reactivate(orderRef))
            case 'retry': return run(() => StandingOrderService.retry(orderRef))
            case 'delete': return onDelete()
        }
    }

    const gotoTransaction = (id: number) => {
        // the in-memory sample runs point at transactions that do not exist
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
    const status = order ? getStatusLabel(order) : undefined
    const statusColor = useThemeColor(status?.color ?? 'textDim')

    if (!order) {
        return (
            <Screen preset='fixed' contentContainerStyle={$screen}>
                <MintHeader unit='sat' hideBalance={true} />
            </Screen>
        )
    }


    const problem = getProblem(order)
    const isFinished = order.status === Status.FINISHED
    const canPause = order.status === Status.ACTIVE
    const canResume = order.status === Status.PAUSED
    const canEdit = canPause || canResume
    const canPayManually = !!order.payee && order.amount > 0
    const progress = order.runs
        ? translate('standingOrders_paidOfShort', {paid: order.paidCount, runs: order.runs})
        : String(order.paidCount)
    const isFirstRunPending = order.paidCount === 0 && runs.length === 0
    const lastPayment = order.runs ? lastDueAt(order) : null
    const ends = order.runs && lastPayment
        ? translate('standingOrders_endsAfter', {count: order.runs, date: formatDayTime(lastPayment)})
        : translate('standingOrders_never')

    return (
        <Screen preset='fixed' contentContainerStyle={$screen}>
            <MintHeader unit='sat' hideBalance={true} rightIcon='faEllipsisVertical' onRightPress={() => setIsMenuVisible(true)} />
            <StandingOrderAmountBand
                amount={order.amount}
                isDimmed={isFinished}
                status={{label: translate(status!.tx), color: statusColor as string}}
            />
            <ScrollView style={$summaryContent} contentContainerStyle={$scrollContent}>
                <StandingOrderCard>
                    {!!order.payee && <TranItem label='standingOrders_to' value={order.payee} isFirst={true} />}
                    {!!order.memo && <TranItem label='standingOrders_memo' value={order.memo} isFirst={!order.payee} />}
                    <TranItem label='standingOrders_repeats' value={describeSchedule(order.interval, order.startAt)} isFirst={!order.payee && !order.memo} />
                    <TranItem label='standingOrders_payments' value={progress} />
                    {order.nextRunAt && (
                        <TranItem
                            label={isFirstRunPending ? 'standingOrders_firstPayment' : 'standingOrders_nextPayment'}
                            value={formatDayTime(new Date(order.nextRunAt))}
                        />
                    )}
                    <TranItem label='standingOrders_ends' value={ends} />
                </StandingOrderCard>

                {problem && (
                    <Card
                        style={$card}
                        ContentComponent={
                            <ListItem
                                text={problem.message}
                                leftIcon='faTriangleExclamation'
                                leftIconColor={errorColor as string}
                                RightComponent={problem.action ? (
                                    <Button preset='secondary' tx={PROBLEM_ACTION_TX[problem.action]} onPress={() => onProblemAction(problem.action!)} />
                                ) : undefined}
                            />
                        }
                    />
                )}

                <Card
                    style={$card}
                    labelTx='standingOrders_history'
                    ContentComponent={
                        runs.length > 0 ? (
                            <>
                                {runs.map((r, i) => {
                                    const label = RUN_LABEL[r.status]
                                    const isError = r.status === Run.ERROR
                                    const isDim = r.status === Run.MISSED
                                    return (
                                        <ListItem
                                            key={r.dueAt}
                                            text={formatDayTime(new Date(r.dueAt))}
                                            subText={isError && r.error ? `${translate(label.tx)}: ${r.error}` : translate(label.tx)}
                                            LeftComponent={
                                                <Icon
                                                    icon={label.icon}
                                                    size={spacing.medium}
                                                    color={isError ? errorColor : r.status === Run.COMPLETED ? colors.palette.success200 : textDim}
                                                    containerStyle={$runIcon}
                                                />
                                            }
                                            RightComponent={r.transactionId ? <Icon icon='faChevronRight' size={spacing.small} color={textDim} /> : undefined}
                                            textStyle={isDim ? {color: textDim} : undefined}
                                            topSeparator={i > 0}
                                            onPress={r.transactionId ? () => gotoTransaction(r.transactionId!) : undefined}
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
                        {canPause && <ListItem tx='standingOrders_pause' leftIcon='faPause' onPress={fromMenu(onPause)} bottomSeparator />}
                        {canResume && <ListItem tx='standingOrders_resume' leftIcon='faPlay' onPress={fromMenu(onResume)} bottomSeparator />}
                        {canEdit && <ListItem tx='standingOrders_edit' leftIcon='faPencil' onPress={fromMenu(gotoEdit)} bottomSeparator />}
                        {canPayManually && <ListItem tx='standingOrders_payManually' leftIcon='faBolt' onPress={fromMenu(onPayManually)} bottomSeparator />}
                        <ListItem tx='standingOrders_deleteOrder' leftIcon='faTrashCan' onPress={fromMenu(onDelete)} />
                    </>
                }
                onBackButtonPress={() => setIsMenuVisible(false)}
                onBackdropPress={() => setIsMenuVisible(false)}
            />
            {isLoading && <Loading />}
            {error && <ErrorModal error={error} />}
        </Screen>
    )
})

const $screen: ViewStyle = {
    flex: 1,
}

const $scrollContent: ViewStyle = {
    paddingBottom: spacing.huge,
}

const $runIcon: ViewStyle = {
    alignSelf: 'center',
    marginRight: spacing.small,
}
