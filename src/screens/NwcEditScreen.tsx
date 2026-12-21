import React, {useCallback, useEffect, useRef, useState} from 'react'
import {observer} from 'mobx-react-lite'
import {Alert, BackHandler, ScrollView, TextInput, TextInputInstance, TextStyle, View, ViewStyle} from 'react-native'
import notifee from '@notifee/react-native'
import {StackActions, StaticScreenProps, useFocusEffect, useNavigation} from '@react-navigation/native'
import {verticalScale} from '@gocodingnow/rn-size-matters'
import {AmountInput, Button, Card, ErrorModal, Header, InfoModal, Screen, Text} from '../components'
import {AmountEntryLayout, useAmountEntry} from '../components/AmountEntryLayout'
import {translate} from '../i18n'
import {useStores} from '../models'
import {NWC_LIMIT_PERIODS, NwcLimitPeriod} from '../models/NwcLimits'
import {spacing, useThemeColor} from '../theme'
import AppError from '../utils/AppError'
import {round, toNumber} from '../utils/number'
import {MintHeader} from './Mints/MintHeader'
import {formatSats, periodTx} from './Nwc/nwcUi'
import {$summaryContent, AmountBand, SummaryCard} from './Wallet/AmountSummary'
import {TranItem} from './TranDetailScreen'

type Props = StaticScreenProps<{connectionPubkey?: string} | undefined>

// Same steps as setting up a standing order, see StandingOrderEditScreen.
enum Step {NAME = 1, AMOUNT = 2, PERIOD = 3, REVIEW = 4}

const STEP_TITLE = {
    [Step.NAME]: 'nwcScreen_name',
    [Step.AMOUNT]: 'nwcScreen_stepLimit',
    [Step.PERIOD]: 'nwcScreen_stepPeriod',
    [Step.REVIEW]: 'standingOrders_stepReview',
} as const

const toSats = (value: string) => round(toNumber(value) || 0, 0)

export const NwcEditScreen = observer(function NwcEditScreen({route}: Props) {
    const navigation = useNavigation()
    const {nwcStore, walletProfileStore} = useStores()

    const editing = route.params?.connectionPubkey ? nwcStore.findByPubkey(route.params.connectionPubkey) : undefined
    // Only the limits can change: the name is what the user knows the app by.
    const firstStep = editing ? Step.AMOUNT : Step.NAME

    const [step, setStep] = useState<Step>(firstStep)
    const [name, setName] = useState(editing?.name ?? '')
    const [amount, setAmount] = useState(editing ? `${editing.periodLimit}` : '')
    const [limitPeriod, setLimitPeriod] = useState<NwcLimitPeriod>(editing?.limitPeriod ?? 'day')
    const [hasTotal, setHasTotal] = useState(editing?.totalLimit !== undefined)
    const [total, setTotal] = useState(editing?.totalLimit !== undefined ? `${editing.totalLimit}` : '')
    const [isSaving, setIsSaving] = useState(false)
    const [info, setInfo] = useState('')
    const [error, setError] = useState<AppError | undefined>()

    const amountInputRef = useRef<TextInputInstance>(null)
    const amountEntry = useAmountEntry()

    const periodLimit = toSats(amount)
    const totalLimit = hasTotal ? toSats(total) : undefined

    // Back goes one step back, and leaves the flow from its first step.
    const onBack = useCallback(() => {
        if (step > firstStep) {
            setStep(step - 1)
        } else {
            navigation.goBack()
        }
        return true
    }, [step, firstStep, navigation])

    useFocusEffect(useCallback(() => {
        const sub = BackHandler.addEventListener('hardwareBackPress', onBack)
        return () => sub.remove()
    }, [onBack]))

    useEffect(() => {
        // The iOS swipe would leave the whole flow; only allow it where back leaves anyway.
        navigation.setOptions({gestureEnabled: step === firstStep})
        if (step === Step.AMOUNT) setTimeout(() => amountInputRef.current?.focus(), 200)
    }, [step, firstStep, navigation])

    const onNameNext = () => {
        if (!name.trim()) return
        if (nwcStore.alreadyExists(name.trim())) {
            setInfo(translate('nwcScreen_connectionExists'))
            return
        }
        setStep(Step.AMOUNT)
    }

    const onAmountNext = () => {
        if (periodLimit <= 0) {
            setInfo(translate('nwcScreen_limitMustBePositive'))
            // "done" closed the keyboard and the step has nothing else: give it back
            setTimeout(() => amountInputRef.current?.focus(), 200)
            return
        }
        setStep(Step.PERIOD)
    }

    const onPeriodNext = () => {
        if (totalLimit !== undefined && totalLimit < periodLimit) {
            setInfo(translate('nwcScreen_totalTooLow', {min: formatSats(periodLimit), currency: 'SAT'}))
            return
        }
        setStep(Step.REVIEW)
    }

    const onConfirm = async () => {
        try {
            setIsSaving(true)
            const limits = {limitPeriod, periodLimit, totalLimit}

            if (editing) {
                editing.setLimits(limits)
                navigation.goBack()
                return
            }

            // Payments are reported as visible notifications: ask for that permission here, in context.
            await notifee.requestPermission().catch(() => {})

            const connectionPubkey: string = await nwcStore.addConnection(name.trim(), limits)

            // No push token: commands arrive over the relays; listen for the new connection too
            if (!walletProfileStore.device) nwcStore.listenForNwcEvents()

            navigation.dispatch(StackActions.replace('NwcDetail', {connectionPubkey}))
        } catch (e: any) {
            setError(e)
        } finally {
            setIsSaving(false)
        }
    }

    const onCancel = () => {
        Alert.alert(translate('nwcScreen_discard'), undefined, [
            {text: translate('commonCancel'), style: 'cancel'},
            {text: translate('standingOrders_discardConfirm'), style: 'destructive', onPress: () => navigation.goBack()},
        ])
    }

    const headerBg = useThemeColor('header')
    const textDim = useThemeColor('textDim')
    const inputBg = useThemeColor('background')
    const inputText = useThemeColor('text')
    const amountInputColor = useThemeColor('amountInput')

    const choice = (isSelected: boolean) => (isSelected ? 'default' : 'secondary')

    return (
        <Screen preset='fixed' contentContainerStyle={$screen} hideTabBar>
            {step === Step.REVIEW
                ? <MintHeader unit='sat' hideBalance={true} onBackPress={onBack} />
                : <Header leftIcon='faArrowLeft' onLeftPress={onBack} titleTx={STEP_TITLE[step]} />}

            {step === Step.NAME && (
                <View style={$contentContainer}>
                    <Card
                        style={$card}
                        ContentComponent={
                            <TextInput
                                value={name}
                                onChangeText={setName}
                                onSubmitEditing={onNameNext}
                                placeholder={translate('nwcScreen_appNamePlaceholder')}
                                placeholderTextColor={textDim}
                                autoCapitalize='sentences'
                                autoFocus={true}
                                maxLength={64}
                                style={[$input, {backgroundColor: inputBg, color: inputText}]}
                            />
                        }
                        FooterComponent={<Text size='xxs' style={{color: textDim, marginVertical: spacing.extraSmall}} tx='nwcScreen_nameConnectionHint' />}
                    />
                    <View style={$buttonContainer}>
                        <Button tx='standingOrders_continue' disabled={!name.trim()} onPress={onNameNext} />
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
                            <Text size='xs' tx='nwcScreen_limitLabel' style={[$amountLabel, {color: amountInputColor}]} />
                        </>
                    }
                >
                    {null}
                </AmountEntryLayout>
            )}

            {step === Step.PERIOD && (
                <View style={$contentContainer}>
                    <Card
                        style={$card}
                        ContentComponent={
                            <View>
                                <Text size='xs' tx='nwcScreen_period' style={[$label, {color: textDim}]} />
                                <View style={$choices}>
                                    {NWC_LIMIT_PERIODS.map(p => (
                                        <Button key={p} preset={choice(limitPeriod === p)} tx={periodTx[p]} onPress={() => setLimitPeriod(p)} style={$choice} />
                                    ))}
                                </View>
                                <Text size='xs' tx='nwcScreen_totalLimit' style={[$label, {color: textDim}]} />
                                <View style={$choices}>
                                    <Button preset={choice(!hasTotal)} tx='nwcScreen_noTotal' onPress={() => setHasTotal(false)} style={$choice} />
                                    <Button preset={choice(hasTotal)} tx='nwcScreen_upTo' onPress={() => setHasTotal(true)} style={$choice} />
                                    <TextInput
                                        value={total}
                                        onChangeText={setTotal}
                                        onFocus={() => setHasTotal(true)}
                                        keyboardType='number-pad'
                                        maxLength={9}
                                        selectTextOnFocus={true}
                                        style={[$totalInput, {backgroundColor: inputBg, color: inputText}]}
                                    />
                                    <Text text='SAT' style={$totalUnit} />
                                </View>
                            </View>
                        }
                    />
                    <View style={[$buttonContainer, $bottomButton]}>
                        <Button tx='standingOrders_continue' onPress={onPeriodNext} />
                    </View>
                </View>
            )}

            {step === Step.REVIEW && (
                <>
                    <AmountBand amount={periodLimit} />
                    <ScrollView style={$summaryContent} contentContainerStyle={{flexGrow: 1}}>
                        <SummaryCard>
                            <TranItem label='nwcScreen_name' value={name.trim()} isFirst={true} />
                            <TranItem label='nwcScreen_period' value={translate(periodTx[limitPeriod])} />
                            <TranItem
                                label='nwcScreen_totalLimit'
                                value={totalLimit === undefined ? translate('nwcScreen_noTotal') : `${formatSats(totalLimit)} SAT`}
                            />
                            <TranItem label='nwcScreen_fees' value={translate('nwcScreen_feesNotIncluded')} />
                        </SummaryCard>
                        <View style={[$buttonContainer, $bottomButton]}>
                            <Button tx='commonConfirm' disabled={isSaving} onPress={onConfirm} style={$confirm} />
                            <Button preset='tertiary' tx='commonCancel' onPress={editing ? () => navigation.goBack() : onCancel} />
                        </View>
                    </ScrollView>
                </>
            )}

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
}

const $input: TextStyle = {
    borderRadius: spacing.small,
    fontSize: verticalScale(16),
    padding: spacing.small,
    marginVertical: spacing.small,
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

const $totalInput: TextStyle = {
    width: verticalScale(110),
    borderRadius: spacing.small,
    fontSize: verticalScale(16),
    padding: spacing.small,
    textAlign: 'center',
    marginBottom: spacing.extraSmall,
}

const $totalUnit: TextStyle = {
    marginLeft: spacing.extraSmall,
    marginBottom: spacing.extraSmall,
}
