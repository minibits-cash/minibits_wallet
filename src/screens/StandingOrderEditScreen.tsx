import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react'
import {observer} from 'mobx-react-lite'
import {Alert, BackHandler, FlatList, Platform, ScrollView, ScrollViewInstance, TextInput, TextInputInstance, TextStyle, View, ViewStyle} from 'react-native'
import Clipboard from '@react-native-clipboard/clipboard'
import notifee from '@notifee/react-native'
import {StackActions, StaticScreenProps, useFocusEffect, useNavigation} from '@react-navigation/native'
import {format, isSameDay, startOfDay} from 'date-fns'
import {verticalScale} from '@gocodingnow/rn-size-matters'
import {SvgXml} from 'react-native-svg'
import {ScanIcon} from '../components/ScanIcon'
import {AmountInput, Button, Card, ErrorModal, Header, Icon, InfoModal, ListItem, Loading, Screen, Text} from '../components'
import {MemoInputCard} from '../components/MemoInputCard'
import {AmountEntryLayout, useAmountEntry} from '../components/AmountEntryLayout'
import {translate} from '../i18n'
import {useKeyboardTop} from '../utils/useKeyboardTop'
import {useStores} from '../models'
import {ContactKind, matchesContactQuery} from '../models/Contact'
import {LnurlClient, LNURLPayParams} from '../services/lnurlService'
import {LnurlUtils} from '../services/lnurl/lnurlUtils'
import {lastDueAt, startAtNow, startAtOnDay} from '../services/standingOrders/schedule'
import {StandingOrderService} from '../services/standingOrders/standingOrderService'
import {
    MAX_STANDING_ORDER_MEMO_LENGTH,
    MAX_STANDING_ORDER_RUNS,
    StandingOrderDraft,
    StandingOrderInterval,
} from '../services/standingOrders/types'
import {CurrencyCode} from '../services/wallet/currency'
import {spacing, useThemeColor} from '../theme'
import AppError, {Err} from '../utils/AppError'
import {formatDayTime, getDateLocale} from '../utils/dateUtils'
import {describeSchedule} from './StandingOrders/standingOrderUi'
import {$summaryContent, StandingOrderAmountBand, StandingOrderCard} from './StandingOrders/StandingOrderSummary'
import {MintHeader} from './Mints/MintHeader'
import {TranItem} from './TranDetailScreen'
import {round, roundDown, roundUp, toNumber} from '../utils/number'
import {ContactListItem} from './Contacts/ContactListItem'
import {CalendarModal, maxStartDay} from './StandingOrders/CalendarModal'

type Props = StaticScreenProps<{payee?: string, orderRef?: string, scanned?: string} | undefined>

enum Step {PAYEE = 1, AMOUNT = 2, SCHEDULE = 3, REVIEW = 4}

const STEP_TITLE = {
    [Step.PAYEE]: 'standingOrders_stepPayee',
    [Step.AMOUNT]: 'standingOrders_stepAmount',
    [Step.SCHEDULE]: 'standingOrders_stepSchedule',
    [Step.REVIEW]: 'standingOrders_stepReview',
} as const

const INTERVALS: {value: StandingOrderInterval, tx: 'standingOrders_hour' | 'standingOrders_day' | 'standingOrders_week' | 'standingOrders_month'}[] = [
    {value: 'hour', tx: 'standingOrders_hour'},
    {value: 'day', tx: 'standingOrders_day'},
    {value: 'week', tx: 'standingOrders_week'},
    {value: 'month', tx: 'standingOrders_month'},
]

type FirstPayment = 'now' | Date

export const StandingOrderEditScreen = observer(function StandingOrderEditScreen({route}: Props) {
    const navigation = useNavigation()
    const {contactsStore, proofsStore} = useStores()

    const editing = useMemo(() => route.params?.orderRef ? StandingOrderService.get(route.params.orderRef) : undefined, [])
    const isEdit = !!editing
    // Editing walks the same steps as creating; the payee cannot change, so it starts at the amount.
    const firstStep = isEdit ? Step.AMOUNT : Step.PAYEE

    const [step, setStep] = useState<Step>(firstStep)
    const [payee, setPayee] = useState(editing?.payee || route.params?.payee || '')
    const [lnurlParams, setLnurlParams] = useState<LNURLPayParams | undefined>()
    const [amount, setAmount] = useState(editing?.amount ? `${editing.amount}` : '')
    const [interval, setOrderInterval] = useState<StandingOrderInterval>(editing?.interval ?? 'month')
    const [firstPayment, setFirstPayment] = useState<FirstPayment>('now')
    const [isRunsLimited, setIsRunsLimited] = useState(!!editing?.runs)
    const [runs, setRuns] = useState(editing?.runs ? `${editing.runs}` : '12')
    const [memo, setMemo] = useState(editing?.memo ?? '')
    const [isCalendarVisible, setIsCalendarVisible] = useState(false)
    const [isLoading, setIsLoading] = useState(false)
    const [info, setInfo] = useState('')
    const [error, setError] = useState<AppError | undefined>()

    const amountInputRef = useRef<TextInputInstance>(null)
    const memoInputRef = useRef<TextInputInstance>(null)
    const reviewScrollRef = useRef<ScrollViewInstance>(null)

    // The memo sits below the review cards. Android draws edge-to-edge, so the window does not
    // shrink for the keyboard: pad the review by the keyboard's height there (iOS: Screen's
    // KeyboardAvoidingView already shrinks it), then scroll the memo and buttons above it.
    const [keyboardHeight, setKeyboardHeight] = useState(0)
    useKeyboardTop((top, _duration, isEstimate) => {
        if (!isEstimate) setKeyboardHeight(Math.max(0, spacing.screenHeight - top))
    })
    const amountEntry = useAmountEntry()

    // ─── Navigation between steps ────────────────────────────────────────────
    // Back goes one step back, and leaves the flow from its first step.

    const onBack = useCallback(() => {
        if (step > firstStep) {
            setStep(step - 1)
        } else {
            navigation.goBack()
        }
        return true
    }, [step])

    useFocusEffect(useCallback(() => {
        const sub = BackHandler.addEventListener('hardwareBackPress', onBack)
        return () => sub.remove()
    }, [onBack]))

    useEffect(() => {
        // The iOS swipe would leave the whole flow; only allow it where back leaves anyway.
        navigation.setOptions({gestureEnabled: step === firstStep})
        if (step === Step.AMOUNT) setTimeout(() => amountInputRef.current?.focus(), 200)
    }, [step])

    // ─── Step 1: payee ───────────────────────────────────────────────────────

    const query = payee.trim().toLowerCase()
    const contacts = contactsStore.sorted.filter(c => !!c.lud16 && matchesContactQuery(c, query))
    const isNewAddress = LnurlUtils.isLnurlAddress(query) && !contacts.some(c => c.lud16?.toLowerCase() === query)

    const resolvePayee = async (address: string) => {
        try {
            setIsLoading(true)
            const {lnurlParams} = await LnurlClient.getLnurlAddressParams(address.trim().toLowerCase())
            setPayee(address.trim().toLowerCase())
            setLnurlParams(lnurlParams as LNURLPayParams)
            setStep(Step.AMOUNT)
        } catch (e: any) {
            setError(e)
        } finally {
            setIsLoading(false)
        }
    }

    // A scanned or pasted QR value may carry a lightning: prefix
    const cleanAddress = (value: string) => value.trim().replace(/^lightning:/i, '')

    const onPaste = async () => setPayee(cleanAddress(await Clipboard.getString()))

    const gotoScan = () => {
        // @ts-ignore
        navigation.navigate('Scan', {unit: 'sat'})
    }

    useEffect(() => {
        if (route.params?.scanned) setPayee(cleanAddress(route.params.scanned))
    }, [route.params?.scanned])

    // ─── Step 2: amount ──────────────────────────────────────────────────────

    const amountSats = round(toNumber(amount) || 0, 0)
    const balanceSats = proofsStore.balances.unitBalances.find(b => b.unit === 'sat')?.unitBalance ?? 0

    // On the keyboard's "done": the step has nothing else, so a valid amount goes straight on.
    const onAmountNext = () => {
        const problem =
            amountSats <= 0 ? translate('payCommon_amountZeroOrNegative')
            : lnurlParams?.minSendable && amountSats < lnurlParams.minSendable / 1000
                ? translate('payCommon_minimumPay', {amount: roundUp(lnurlParams.minSendable / 1000, 0), currency: CurrencyCode.SAT})
            : lnurlParams?.maxSendable && amountSats > lnurlParams.maxSendable / 1000
                ? translate('payCommon_maximumPay', {amount: roundDown(lnurlParams.maxSendable / 1000, 0), currency: CurrencyCode.SAT})
            : undefined

        if (problem) {
            setInfo(problem)
            // "done" closed the keyboard and the step has nothing else: give it back
            setTimeout(() => amountInputRef.current?.focus(), 200)
            return
        }
        setStep(Step.SCHEDULE)
    }

    // ─── Step 3: schedule ────────────────────────────────────────────────────

    const runsCount = isRunsLimited ? round(toNumber(runs) || 0, 0) : null
    const startAt = editing?.startAt ?? (firstPayment === 'now' ? startAtNow() : startAtOnDay(firstPayment))
    const draftSchedule = {interval, startAt, runs: runsCount}
    const lastPayment = isRunsLimited && runsCount ? lastDueAt(draftSchedule) : null

    const onPickDay = (day: Date) => {
        setIsCalendarVisible(false)
        setFirstPayment(isSameDay(day, new Date()) ? 'now' : day)
    }

    const onScheduleNext = () => {
        if (isRunsLimited && (!runsCount || runsCount < 1 || runsCount > MAX_STANDING_ORDER_RUNS)) {
            setInfo(translate('standingOrders_runsInvalid', {max: MAX_STANDING_ORDER_RUNS}))
            return
        }
        setStep(Step.REVIEW)
    }

    // ─── Step 4: review ──────────────────────────────────────────────────────

    const onConfirm = async () => {
        try {
            setIsLoading(true)
            const draft: StandingOrderDraft = {
                payee,
                amount: amountSats,
                memo: memo.trim() || null,
                interval,
                // [Now] is counted from the moment of confirming, not from when the step was shown
                startAt: editing?.startAt ?? (firstPayment === 'now' ? startAtNow() : startAtOnDay(firstPayment)),
                runs: runsCount,
            }

            // Results arrive as visible notifications: ask for that permission here, in context.
            // A refusal is fine, orders run without it.
            await notifee.requestPermission().catch(() => {})

            if (!contactsStore.findByLud16(payee)) {
                contactsStore.addContact({kind: ContactKind.LIGHTNING, lud16: payee, name: payee.split('@')[0]})
            }

            if (editing) {
                await StandingOrderService.update(editing.orderRef, draft)
                navigation.goBack()
                return
            }

            await StandingOrderService.create(draft)

            if (navigation.getState()?.routeNames.includes('StandingOrders')) {
                navigation.dispatch(StackActions.popTo('StandingOrders'))
            } else {
                // set up from a contact: the list lives in the Settings tab
                navigation.goBack()
                // @ts-ignore
                navigation.navigate('SettingsNavigator', {screen: 'StandingOrders', initial: false})
            }
        } catch (e: any) {
            setError(e)
        } finally {
            setIsLoading(false)
        }
    }

    const onCancel = () => {
        Alert.alert(translate('standingOrders_discard'), undefined, [
            {text: translate('commonCancel'), style: 'cancel'},
            {text: translate('standingOrders_discardConfirm'), style: 'destructive', onPress: () => navigation.goBack()},
        ])
    }

    // ─── Render ──────────────────────────────────────────────────────────────

    const headerBg = useThemeColor('header')
    const textDim = useThemeColor('textDim')
    const inputBg = useThemeColor('background')
    const inputText = useThemeColor('text')
    const dividerColor = useThemeColor('card')
    const amountInputColor = useThemeColor('amountInput')

    const choice = (isSelected: boolean) => (isSelected ? 'default' : 'secondary')

    return (
        <Screen preset='fixed' contentContainerStyle={$screen} hideTabBar>
            {step === Step.REVIEW
                ? <MintHeader unit='sat' hideBalance={true} onBackPress={onBack} />
                : <Header leftIcon='faArrowLeft' onLeftPress={onBack} titleTx={STEP_TITLE[step]} />}

            {step === Step.PAYEE && (
                <View style={$contentContainer}>
                    <Card
                        style={$card}
                        heading='Search'
                        ContentComponent={
                            <View>
                            
                            <View style={$inputRow}>
                                <View style={[$inputWrap, {backgroundColor: inputBg}]}>
                                    <TextInput
                                        value={payee}
                                        onChangeText={setPayee}
                                        placeholder={translate('standingOrders_addressPlaceholder')}
                                        placeholderTextColor={textDim}
                                        autoCapitalize='none'
                                        autoCorrect={false}
                                        autoFocus={!payee}
                                        keyboardType='email-address'
                                        maxLength={200}
                                        style={[$input, {color: inputText}]}
                                    />
                                    {payee.length > 0 && (
                                        <Icon icon='faXmark' color={textDim} onPress={() => setPayee('')} containerStyle={$clearIcon} />
                                    )}
                                </View>
                                <Button
                                    preset='secondary'
                                    accessibilityLabel={translate('commonPaste')}
                                    LeftAccessory={() => <Icon icon='faPaste' color={textDim} size={spacing.medium} />}
                                    onPress={onPaste}
                                    style={[$pasteButton, $iconButton, {borderLeftWidth: 1, borderLeftColor: dividerColor}]}
                                />
                                <Button
                                    preset='secondary'
                                    accessibilityLabel={translate('commonScan')}
                                    LeftAccessory={() => <SvgXml xml={ScanIcon} width={spacing.medium} height={spacing.medium} fill={textDim} />}
                                    onPress={gotoScan}
                                    style={[$scanButton, $iconButton, {marginLeft: 1}]}
                                />
                            </View>
                            </View>
                        }
                        FooterComponent={<Text size='xxs' style={{color: textDim, marginVertical: spacing.extraSmall}} tx='standingOrders_payeeHint' />}
                    />
                    {(contacts.length > 0 || isNewAddress) && (
                        <Card
                            style={[$card, {flexShrink: 1}]}
                            ContentComponent={
                                <FlatList
                                    data={contacts}
                                    keyExtractor={c => c.id!}
                                    keyboardShouldPersistTaps='handled'
                                    ListHeaderComponent={isNewAddress ? (
                                        <ListItem
                                            text={translate('standingOrders_useAddress', {address: query})}
                                            leftIcon='faBolt'
                                            onPress={() => resolvePayee(query)}
                                            bottomSeparator={contacts.length > 0}
                                        />
                                    ) : undefined}
                                    renderItem={({item, index}) => (
                                        <ContactListItem contact={item} isFirst={index === 0} onPress={() => resolvePayee(item.lud16!)} />
                                    )}
                                />
                            }
                        />
                    )}
                    <View style={$buttonContainer}>
                        <Button tx='standingOrders_continue' disabled={!LnurlUtils.isLnurlAddress(query)} onPress={() => resolvePayee(query)} />
                    </View>
                </View>
            )}

            {step === Step.AMOUNT && (
                <AmountEntryLayout
                    entry={amountEntry}
                    headerBackgroundColor={headerBg}
                    AmountComponent={
                        <>
                            <AmountInput
                                ref={amountInputRef}
                                value={amount}
                                onChangeText={setAmount}
                                onSubmitEditing={onAmountNext}
                                selectTextOnFocus={true}
                                unit='sat'
                                style={{color: amountInputColor}}
                                {...amountEntry.inputProps}
                            />
                            <Text size='xs' tx='standingOrders_amountLabel' style={[$amountLabel, {color: amountInputColor}]} />
                            {amountSats > balanceSats && (
                                <Text size='xs' tx='standingOrders_lowBalance' style={[$amountLabel, {color: amountInputColor}]} />
                            )}
                        </>
                    }
                >
                    {null}
                </AmountEntryLayout>
            )}

            {step === Step.SCHEDULE && (
                <View style={$contentContainer}>
                    <Card
                        style={$card}
                        ContentComponent={
                            <View>
                                <Text size='xs' tx='standingOrders_every' style={[$label, {color: textDim}]} />
                                <View style={$choices}>
                                    {INTERVALS.map(i => (
                                        <Button key={i.value} preset={choice(interval === i.value)} tx={i.tx} onPress={() => setOrderInterval(i.value)} style={$choice} />
                                    ))}
                                </View>

                                {!editing && (
                                    <>
                                        <Text size='xs' tx='standingOrders_firstPayment' style={[$label, {color: textDim}]} />
                                        <View style={$choices}>
                                            <Button preset={choice(firstPayment === 'now')} tx='standingOrders_now' onPress={() => setFirstPayment('now')} style={$choice} />
                                            <Button
                                                preset={choice(firstPayment !== 'now')}
                                                text={firstPayment === 'now' ? translate('standingOrders_pickDay') : format(firstPayment, 'EEE d MMM', {locale: getDateLocale()})}
                                                LeftAccessory={() => <Icon icon='faCalendarDays' size={spacing.medium} containerStyle={$choiceIcon} />}
                                                onPress={() => setIsCalendarVisible(true)}
                                                style={$choice}
                                            />
                                        </View>
                                    </>
                                )}

                                <Text size='xs' tx='standingOrders_ends' style={[$label, {color: textDim}]} />
                                <View style={$choices}>
                                    <Button preset={choice(!isRunsLimited)} tx='standingOrders_never' onPress={() => setIsRunsLimited(false)} style={$choice} />
                                    <Button preset={choice(isRunsLimited)} tx='standingOrders_after' onPress={() => setIsRunsLimited(true)} style={$choice} />
                                    <TextInput
                                        value={runs}
                                        onChangeText={setRuns}
                                        onFocus={() => setIsRunsLimited(true)}
                                        keyboardType='number-pad'
                                        maxLength={5}
                                        selectTextOnFocus={true}
                                        style={[$runsInput, {backgroundColor: inputBg, color: inputText}]}
                                    />
                                    <Text tx='standingOrders_runs' style={$runsLabel} />
                                </View>
                                {lastPayment && (
                                    <Text size='xs' style={{color: textDim}} text={translate('standingOrders_lastPayment', {date: formatDayTime(lastPayment)})} />
                                )}
                            </View>
                        }
                    />
                    <View style={[$buttonContainer, $bottomButton]}>
                        <Button tx='standingOrders_continue' onPress={onScheduleNext} />
                    </View>
                    <CalendarModal
                        isVisible={isCalendarVisible}
                        selected={firstPayment === 'now' ? new Date() : firstPayment}
                        minDate={startOfDay(new Date())}
                        maxDate={maxStartDay()}
                        onSelect={onPickDay}
                        onClose={() => setIsCalendarVisible(false)}
                    />
                </View>
            )}

            {step === Step.REVIEW && (
                <>
                    <StandingOrderAmountBand amount={amountSats} />
                    <ScrollView
                        ref={reviewScrollRef}
                        style={$summaryContent}
                        contentContainerStyle={{flexGrow: 1, paddingBottom: Platform.OS === 'android' ? keyboardHeight : 0}}
                        keyboardShouldPersistTaps='handled'
                        onContentSizeChange={() => keyboardHeight > 0 && reviewScrollRef.current?.scrollToEnd({animated: true})}
                    >
                        <StandingOrderCard>
                            <TranItem label='standingOrders_to' value={payee} isFirst={true} />
                            <TranItem label='standingOrders_repeats' value={describeSchedule(interval, startAt)} />
                            <TranItem
                                label={editing ? 'standingOrders_nextPayment' : 'standingOrders_firstPayment'}
                                value={formatDayTime(new Date(editing?.nextRunAt ?? startAt))}
                            />
                            <TranItem
                                label='standingOrders_ends'
                                value={isRunsLimited && runsCount && lastPayment
                                    ? translate('standingOrders_endsAfter', {count: runsCount, date: formatDayTime(lastPayment)})
                                    : translate('standingOrders_never')}
                            />
                        </StandingOrderCard>
                        <MemoInputCard
                            ref={memoInputRef}
                            memo={memo}
                            setMemo={setMemo}
                            disabled={false}
                            maxLength={MAX_STANDING_ORDER_MEMO_LENGTH}
                            onMemoDone={() => memoInputRef.current?.blur()}
                        />
                        <View style={[$buttonContainer, $bottomButton]}>
                            <Button tx='commonConfirm' onPress={onConfirm} style={$confirm} />
                            <Button preset='tertiary' tx='commonCancel' onPress={isEdit ? () => navigation.goBack() : onCancel} />
                        </View>
                    </ScrollView>
                </>
            )}

            {isLoading && <Loading />}
            {info && <InfoModal message={info} />}
            {error && <ErrorModal error={error} />}
        </Screen>
    )
})

const $screen: ViewStyle = {
    flex: 1,
}

const $contentContainer: ViewStyle = {
    flex: 1,
    padding: spacing.extraSmall,
}

const $card: ViewStyle = {
    marginBottom: spacing.small,
    //paddingBottom: 0
}

// Same as the contact search: the field background sits on a wrapper View, so the
// attached buttons are not left a pixel short (Yoga rounds a TextInput differently).
const $inputRow: ViewStyle = {
    paddingVertical: spacing.small,
    flexDirection: 'row',
    alignItems: 'stretch',
}

const $inputWrap: ViewStyle = {
    flex: 1,
    justifyContent: 'center',
    borderTopLeftRadius: spacing.small,
    borderBottomLeftRadius: spacing.small,
}

// room for the clear icon laid over the input's right end
const $input: TextStyle = {
    flex: 0,
    fontSize: verticalScale(16),
    padding: spacing.small,
    paddingRight: spacing.extraLarge,
}

const $clearIcon: ViewStyle = {
    position: 'absolute',
    right: 0,
}

const $pasteButton: ViewStyle = {
    borderRadius: 0,
    alignSelf: 'stretch',
    justifyContent: 'center',
}

const $scanButton: ViewStyle = {
    borderRadius: 0,
    borderTopRightRadius: spacing.small,
    borderBottomRightRadius: spacing.small,
    alignSelf: 'stretch',
    justifyContent: 'center',
}

// Paste and Scan the same width, fitted to the input's height
const $iconButton: ViewStyle = {
    width: spacing.huge,
    paddingLeft: 0,
    paddingRight: 0,
    minHeight: 0,
    paddingVertical: 0,
}

const $buttonContainer: ViewStyle = {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: spacing.small,
}

// pushed to the bottom of the screen
const $bottomButton: ViewStyle = {
    marginTop: 'auto',
    marginBottom: spacing.medium,
}

const $confirm: ViewStyle = {
    marginRight: spacing.small,
}

const $amountLabel: TextStyle = {
    textAlign: 'center',
    //marginBottom: spacing.extraSmall,
}

const $label: TextStyle = {
    marginTop: spacing.small,
}

const $choices: ViewStyle = {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    marginVertical: spacing.extraSmall,
}

const $choice: ViewStyle = {
    marginRight: spacing.extraSmall,
    marginBottom: spacing.extraSmall,
    minHeight: verticalScale(40),
    paddingVertical: 0,
}

const $choiceIcon: ViewStyle = {
    marginRight: spacing.tiny,
}

const $runsInput: TextStyle = {
    width: verticalScale(64),
    borderRadius: spacing.small,
    fontSize: verticalScale(16),
    padding: spacing.small,
    textAlign: 'center',
    marginBottom: spacing.extraSmall,
}

const $runsLabel: TextStyle = {
    marginLeft: spacing.extraSmall,
    marginBottom: spacing.extraSmall,
}


