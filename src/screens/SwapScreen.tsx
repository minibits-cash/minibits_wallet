/**
 * Swap funds between two wallet mints (optionally across units).
 *
 * A swap is a lightning round-trip the wallet runs against itself: the destination mint
 * issues a mint quote (invoice), the source mint melts ecash to pay it. History records it
 * as the two transactions it really is — a Transfer at the source and a Topup at the
 * destination — so no core wallet logic changes; this screen only orchestrates them.
 *
 * Flow: two chained bottom modals pick the paying mint ("Send funds from"), then the
 * receiving mint + its unit ("Send funds to"). The screen itself is the same card from
 * edit to result — route (source → target, tap a mint to change it) above the amount —
 * so the review is just the edit view locked, plus a details card. Built on the plain
 * background (like NfcPayScreen) rather than the coloured amount band.
 *
 * Amount semantics: the amount is what the target RECEIVES, in the target unit — its mint
 * quote amount, so it is exact for every unit pair with no rate guessing. Cost at the
 * source (melt amount + lightning fee reserve + input fees) is known once prepared. Only
 * Max works backwards from the source balance, by probing quotes (see swapTask).
 *
 * Once prepared, the amount and both mints are locked: Prepare opens a topup and a
 * transfer (source proofs reserved), so changing anything means cancelling both and
 * preparing again. Leaving the screen with an open swap cancels it.
 *
 * Orchestration and the failure matrix live in services/wallet/swapTask.
 */
import {observer} from 'mobx-react-lite'
import {formatDistance} from 'date-fns/formatDistance'
import React, {useEffect, useMemo, useRef, useState} from 'react'
import {ParamListBase, StackActions, StaticScreenProps, useNavigation} from '@react-navigation/native'
import {NativeStackNavigationProp} from '@react-navigation/native-stack'
import {Pressable, TextInputInstance, View, ViewStyle, TextStyle} from 'react-native'
import {moderateScale} from '@gocodingnow/rn-size-matters'
import {colors, spacing, useThemeColor} from '../theme'
import {
    AmountInput,
    Button,
    Card,
    BottomModal,
    Header,
    Icon,
    Loading,
    MintIcon,
    InfoModal,
    ListItem,
    Screen,
    SEGMENTED_PILL_RADIUS,
    Text,
} from '../components'
import {useStores} from '../models'
import {Mint, MintBalance} from '../models/Mint'
import {MintUnit, formatCurrency, getCurrency} from '../services/wallet/currency'
import {translate} from '../i18n'
import {round, toNumber} from '../utils/number'
import {MintBalanceSelector} from './Mints/MintBalanceSelector'
import {CurrencySign} from './Wallet/CurrencySign'
import {getMintColor} from './WalletScreen'
import {TranItem} from './TranDetailScreen'
import {ResultModalInfo} from './Wallet/ResultModalInfo'
import {SvgXml} from 'react-native-svg'
import {useHardwareBack} from '../utils/useHardwareBack'
import FastImage from 'react-native-fast-image'
import {asNonEmptyString} from './Mints/mintInfoSummary'
import {PreparedSwap, cancelSwap, executeSwap, maxSwapAmount, prepareSwap} from '../services/wallet/swapTask'

type Props = StaticScreenProps<{
    /** Unit selected on WalletScreen — the unit the source pays in, and the default target unit. */
    unit: MintUnit
}>

/**
 * SWAPPING covers Topup.execute + Transfer.execute. Mirroring TransferScreen, an async
 * melt (mint answered PENDING) shows IN_PROGRESS at once, and the same modal then updates
 * to the outcome: COMPLETED (melt paid, ecash minted at the target), PENDING (did not
 * settle while waiting — resolved later by the existing pending sweeps), or ERROR (melt
 * failed cleanly; source proofs restored, topup cancelled).
 */
type SwapPhase = 'EDIT' | 'QUOTING' | 'QUOTED' | 'SWAPPING' | 'IN_PROGRESS' | 'COMPLETED' | 'PENDING' | 'ERROR'

const canMelt = (mint: Mint, unit: MintUnit) => mint.supportsMelt!('bolt11', unit)
const canReceive = (mint: Mint, unit: MintUnit) => mint.supportsMint!('bolt11', unit)

export const SwapScreen = observer(function SwapScreen({route}: Props) {
    const navigation = useNavigation()
    const {proofsStore, mintsStore} = useStores()
    const sourceUnit = route.params.unit
    const amountInputRef = useRef<TextInputInstance>(null)

    // ─── Mint lists ─────────────────────────────────────────────────────────

    // Lowest balance first — the default is the mint the user most likely wants to empty.
    const sourceBalances = useMemo(
        () =>
            proofsStore
                .getMintBalancesWithUnit(sourceUnit)
                .filter(b => (b.balances[sourceUnit] || 0) > 0)
                .reverse(),
        [proofsStore.balances],
    )
    const allBalances = proofsStore.balances.mintBalances

    // Lowest balance that can actually pay; a disabled row must never come preselected.
    const [source, setSource] = useState<MintBalance | undefined>(() => sourceBalances.find(canPay))
    const [dest, setDest] = useState<MintBalance | undefined>(() => defaultDest(source))
    const [destUnit, setDestUnit] = useState<MintUnit | undefined>(() =>
        dest ? defaultDestUnit(dest, source) : undefined,
    )

    function mintOf(b?: MintBalance) {
        return b ? mintsStore.findByUrl(b.mintUrl) : undefined
    }

    function canPay(b: MintBalance) {
        const mint = mintOf(b)
        return mint ? canMelt(mint, sourceUnit) : false
    }

    /**
     * Units the mint can receive (bolt11 mint) in from `src`. On the source mint itself
     * only the OTHER units count — same mint + same unit is a no-op.
     */
    function receivableUnits(mintUrl: string, src?: MintBalance): MintUnit[] {
        const mint = mintsStore.findByUrl(mintUrl)
        if (!mint) return []
        return mint.units.filter(
            u => canReceive(mint, u) && !(src?.mintUrl === mintUrl && u === sourceUnit),
        )
    }

    /**
     * Mint with max balance in the source unit that can RECEIVE in it, other than the
     * source — a same-unit swap. Only if there is none, any mint that can receive in some
     * unit (possibly the source mint itself in another unit).
     */
    function defaultDest(src?: MintBalance): MintBalance | undefined {
        return (
            proofsStore
                .getMintBalancesWithUnit(sourceUnit)
                .find(b => b.mintUrl !== src?.mintUrl && receivableUnits(b.mintUrl, src).includes(sourceUnit)) ??
            allBalances.find(b => receivableUnits(b.mintUrl, src).length > 0)
        )
    }

    function defaultDestUnit(b: MintBalance, src?: MintBalance): MintUnit | undefined {
        const units = receivableUnits(b.mintUrl, src)
        return units.includes(sourceUnit) ? sourceUnit : units[0]
    }

    // ─── Swap state ─────────────────────────────────────────────────────────

    // Which mint picker modal is open. On load the source picker opens, its Confirm chains
    // into the target picker, whose Confirm reveals the amount. Afterwards either can be
    // reopened from the route by tapping its mint.
    const [picker, setPicker] = useState<'SOURCE' | 'DEST' | undefined>()
    // Not opened on mount: iOS can't present a native modal while the screen's push
    // animation runs (it silently never shows), so wait for the transition to end.
    useEffect(
        () =>
            (navigation as NativeStackNavigationProp<ParamListBase>).addListener('transitionEnd', e => {
                if (!e.data.closing && source && dest && !isSetupDone) setPicker('SOURCE')
            }),
        [navigation],
    )
    // react-native-modal can't animate one modal out and another in at once: the next
    // step is opened (or the amount focused) from the closing modal's onModalHide.
    const afterPickerHide = useRef<'DEST' | 'SOURCE' | 'FOCUS' | undefined>(undefined)
    // Until the first target Confirm, the pickers are a setup wizard: cancel steps back.
    const [isSetupDone, setIsSetupDone] = useState(false)
    const [phase, setPhase] = useState<SwapPhase>('EDIT')
    const [amount, setAmount] = useState<string>('0')
    const [quote, setQuote] = useState<PreparedSwap | undefined>()
    const [isMaxLoading, setIsMaxLoading] = useState(false)
    // The prepared swap while it is still cancellable (QUOTED), for the unmount cleanup.
    const openSwap = useRef<PreparedSwap | undefined>(undefined)
    // Only drives the 1s re-render and the expiry check; the label formats expiresAt itself.
    const [, setSecondsLeft] = useState(0)
    const [info, setInfo] = useState('')
    const [finalFee, setFinalFee] = useState<number | undefined>()
    const [resultMessage, setResultMessage] = useState('')
    const [isResultModalVisible, setIsResultModalVisible] = useState(false)

    const isEditable = phase === 'EDIT'
    const isSameUnit = destUnit === sourceUnit
    const sourceMint = mintOf(source)
    const destMint = mintOf(dest)
    const sourceBalance = source?.balances[sourceUnit] || 0

    useEffect(() => {
        if (phase !== 'QUOTED' || !quote) return
        const tick = () => {
            const left = Math.max(0, Math.round((quote.expiresAt.getTime() - Date.now()) / 1000))
            setSecondsLeft(left)
            if (left === 0) {
                onCancelQuote()
                setInfo(translate('swapScreen_quoteExpired'))
            }
        }
        tick()
        const timer = setInterval(tick, 1000)
        return () => clearInterval(timer)
    }, [phase, quote])

    // Leaving with a prepared swap must not keep the source proofs reserved.
    useEffect(
        () => () => {
            if (openSwap.current) cancelSwap(openSwap.current)
        },
        [],
    )

    // The amount is denominated in the target unit; "10" sat is not "10" USD.
    useEffect(() => {
        setAmount('0')
    }, [destUnit])

    // ─── Handlers ───────────────────────────────────────────────────────────

    const onSourceSelect = (b: MintBalance) => {
        setSource(b)
        // Same mint is fine in another unit; re-pick only if it became a same-unit no-op.
        if (dest && !receivableUnits(dest.mintUrl, b).includes(destUnit!)) {
            const next = receivableUnits(dest.mintUrl, b).length > 0 ? dest : defaultDest(b)
            setDest(next)
            setDestUnit(next ? defaultDestUnit(next, b) : undefined)
        }
    }

    const onDestSelect = (b: MintBalance) => {
        setDest(b)
        setDestUnit(defaultDestUnit(b, source))
    }

    const closePickerThen = (next?: 'DEST' | 'SOURCE' | 'FOCUS') => {
        afterPickerHide.current = next
        setPicker(undefined)
    }

    const onPickerHide = () => {
        const next = afterPickerHide.current
        afterPickerHide.current = undefined
        if (next === 'FOCUS') amountInputRef.current?.focus()
        else if (next) setPicker(next)
    }

    const onSourceConfirm = () => closePickerThen(isSetupDone ? undefined : 'DEST')
    const onSourceCancel = () => (isSetupDone ? closePickerThen() : gotoWallet())

    const onDestConfirm = () => {
        setIsSetupDone(true)
        closePickerThen('FOCUS')
    }
    const onDestCancel = () => closePickerThen(isSetupDone ? undefined : 'SOURCE')

    const amountInUnits = () => {
        const {precision} = getCurrency(destUnit ?? sourceUnit)
        return round(toNumber(amount) * precision, 0)
    }

    // Probes both mints for the rate and fees (several requests), hence the spinner.
    const onMax = async () => {
        if (!source || !dest || !destUnit) return
        setIsMaxLoading(true)
        try {
            const max = await maxSwapAmount({
                sourceMintUrl: source.mintUrl,
                sourceUnit,
                destMintUrl: dest.mintUrl,
                destUnit,
            })
            const {precision, mantissa} = getCurrency(destUnit)
            setAmount((max / precision).toFixed(mantissa))
        } catch (e: any) {
            setInfo(e.message)
        } finally {
            setIsMaxLoading(false)
        }
    }

    const onGetQuote = async () => {
        const value = amountInUnits()
        if (!source || !dest || !destUnit) return
        if (!value || value <= 0) {
            setInfo(translate('payCommon_amountZeroOrNegative'))
            return
        }
        setPhase('QUOTING')
        try {
            // Throws (with nothing left open) when the source can't cover amount + fees.
            const q = await prepareSwap({
                sourceMintUrl: source.mintUrl,
                sourceUnit,
                destMintUrl: dest.mintUrl,
                destUnit,
                amount: value,
                memoTo: translate('swapScreen_memoTo', {mint: destMint?.shortname}),
                memoFrom: translate('swapScreen_memoFrom', {mint: sourceMint?.shortname}),
            })
            openSwap.current = q
            setQuote(q)
            setPhase('QUOTED')
        } catch (e: any) {
            setInfo(e.message)
            setPhase('EDIT')
        }
    }

    const onCancelQuote = () => {
        if (openSwap.current) cancelSwap(openSwap.current)
        openSwap.current = undefined
        setQuote(undefined)
        setPhase('EDIT')
    }

    const onSwap = async () => {
        if (!quote) return
        // Past this point the swap is no longer cancellable.
        openSwap.current = undefined
        setPhase('SWAPPING')
        let outcome: Awaited<ReturnType<typeof executeSwap>>
        try {
            // As TransferScreen: an async melt shows "in progress" at once; the same
            // modal then updates to the final outcome.
            outcome = await executeSwap(quote, () => {
                setResultMessage(translate('swapScreen_pendingMessage', {from: sourceMint?.shortname, to: destMint?.shortname}))
                setPhase('IN_PROGRESS')
                setIsResultModalVisible(true)
            })
        } catch (e: any) {
            // Only Topup.execute can throw here, before any ecash moved.
            outcome = {status: 'ERROR', message: e.message}
        }
        const mints = {from: sourceMint?.shortname, to: destMint?.shortname}
        if (outcome.status === 'COMPLETED') {
            // Settled fee: the unused lightning fee reserve came back as change.
            setFinalFee(outcome.feePaid)
            setResultMessage(translate('swapScreen_doneHint', mints))
        } else if (outcome.status === 'PENDING') {
            setResultMessage(translate('swapScreen_pendingMessage', mints))
        } else {
            setResultMessage(outcome.message ?? translate('swapScreen_failedMessage', mints))
        }
        setPhase(outcome.status)
        setIsResultModalVisible(true)
    }

    const isResult = phase === 'IN_PROGRESS' || phase === 'COMPLETED' || phase === 'PENDING' || phase === 'ERROR'
    const toggleResultModal = () => setIsResultModalVisible(v => !v)

    const gotoWallet = () => navigation.dispatch(StackActions.popToTop())

    // Back steps out of the review to the editable swap (cancelling the quote) instead of
    // leaving; it is ignored mid-swap, and goes to the wallet once there is a result.
    const onBack =
        phase === 'QUOTED' ? onCancelQuote
        : phase === 'SWAPPING' ? () => {}
        : isResult ? gotoWallet
        : undefined
    useHardwareBack(onBack)

    // The iOS swipe-back would skip onBack and leave an open quote behind.
    useEffect(() => {
        navigation.setOptions({gestureEnabled: phase === 'EDIT' || phase === 'QUOTING' || isResult})
    }, [phase])

    // ─── Render ─────────────────────────────────────────────────────────────

    const iconColor = useThemeColor('textDim')
    const screenBg = useThemeColor('background')
    const separatorColor = useThemeColor('separator')
    const pillBg = useThemeColor('buttonSecondary')
    const pillActiveBg = useThemeColor('header')
    const pillText = useThemeColor('text')

    const fmt = (value: number, unit: MintUnit) =>
        `${formatCurrency(value, getCurrency(unit).code)} ${getCurrency(unit).code}`

    const hasNoSource = sourceBalances.length === 0
    const hasNoDest = !hasNoSource && !dest
    const destUnits = dest ? mintOf(dest)?.units ?? [] : []
    const receivable = dest ? receivableUnits(dest.mintUrl, source) : []
    // From Prepare to the result the screen keeps the same review layout, as other
    // transaction screens keep their amount and details through progress and result.
    const isReview = !!quote && (phase === 'QUOTED' || phase === 'SWAPPING' || isResult)

    // Target unit choice, shown in the target picker under the mint list. Pills match
    // MintHeader's unit pill in size and shape; the header's translucent white is
    // invisible on a card, so active takes the header colour instead.
    const unitPills = destUnits.length > 1 ? (
                        <View style={[$pills, {borderTopColor: separatorColor}]}>
                            {destUnits.map(u => {
                                const isActive = u === destUnit
                                const isDisabled = !receivable.includes(u)
                                return (
                                    <Pressable
                                        key={u}
                                        disabled={isDisabled}
                                        onPress={() => setDestUnit(u)}
                                        style={isDisabled ? {opacity: 0.4} : undefined}
                                    >
                                        <CurrencySign
                                            mintUnit={u}
                                            textStyle={{color: isActive ? 'white' : pillText}}
                                            containerStyle={{...$unitPill, backgroundColor: isActive ? pillActiveBg : pillBg}}
                                        />
                                    </Pressable>
                                )
                            })}
                        </View>
    ) : undefined

    // Own buttons rather than MintBalanceSelector's: its flex:1 button container has no
    // height inside a content-sized modal, so the buttons drew over the mint list.
    const pickerButtons = (onConfirm: () => void, onCancel: () => void) => (
        <View style={[$buttonContainer, {marginTop: spacing.medium}]}>
            <Button tx="commonConfirm" onPress={onConfirm} style={{marginRight: spacing.medium}} />
            <Button preset="secondary" tx="commonCancel" onPress={onCancel} />
        </View>
    )

    // Stays on screen (locked) through review, so the user always sees what they asked for.
    const amountBlock = (
                <View style={$amountBlock}>
                    <AmountInput
                        ref={amountInputRef}
                        value={amount}
                        onChangeText={setAmount}
                        selectTextOnFocus={true}
                        unit={destUnit ?? sourceUnit}
                        editable={isEditable}
                        isOnBackground
                    />
                    <View style={$captionRow}>
                        <Text size="xs" tx="swapScreen_amountToReceive" style={{color: iconColor}} />
                        {isEditable && !!destUnit && sourceBalance > 0 && (
                            <Pressable onPress={onMax} disabled={isMaxLoading} style={[$maxPill, {backgroundColor: pillBg}]} hitSlop={spacing.small}>
                                <Text size="xxs" tx="swapScreen_max" style={[$maxText, {color: pillText}]} />
                            </Pressable>
                        )}
                    </View>
                </View>
    )


    return (
        <Screen preset="fixed" contentContainerStyle={$screen} hideTabBar>
            {/* On the screen background, as NfcPayScreen; a plain title instead of a unit
                pill — the source unit shows on the amount and the route. */}
            <Header
                titleTx="walletScreen_swapFunds"
                leftIcon="faArrowLeft"
                onLeftPress={onBack ?? (() => navigation.goBack())}
                backgroundColor={screenBg as string}
                titleStyle={{color: pillText as string}}
                leftIconColor={pillText as string}
                statusBarStyle={screenBg === colors.light.background ? 'dark-content' : 'light-content'}
            />
            <View style={$content}>
                {hasNoSource || hasNoDest ? (
                    <Card
                        style={$card}
                        ContentComponent={
                            <ListItem
                                tx={hasNoSource ? 'swapScreen_noSourceTitle' : 'swapScreen_noDestTitle'}
                                subText={
                                    hasNoSource
                                        ? translate('swapScreen_noSourceDesc', {unit: getCurrency(sourceUnit).code})
                                        : translate('swapScreen_noDestDesc')
                                }
                                LeftComponent={
                                    <Icon containerStyle={$iconContainer} icon="faTriangleExclamation" size={spacing.medium} color={colors.palette.accent300} />
                                }
                                style={$item}
                            />
                        }
                    />
                ) : (
                    <>
                        {/* The route (left to right: which mint pays, which receives) above the
                            amount, as one card split by a separator. While editable, tapping a
                            mint reopens its picker. */}
                        <Card
                            style={$card}
                            ContentComponent={
                                <>
                                    <View style={[$route, {borderBottomColor: separatorColor}]}>
                                        <RouteMint
                                            mint={sourceMint}
                                            unit={sourceUnit}
                                            onPress={isEditable ? () => setPicker('SOURCE') : undefined}
                                        />
                                        <Icon icon="faArrowRight" size={spacing.medium} color={iconColor} />
                                        <RouteMint
                                            mint={destMint}
                                            unit={destUnit ?? sourceUnit}
                                            onPress={isEditable ? () => setPicker('DEST') : undefined}
                                        />
                                    </View>
                                    {amountBlock}
                                </>
                            }
                        />
                        {isReview && quote && (
                        <Card
                            style={$detailsCard}
                            ContentComponent={
                                <>
                                    {/* Lightning fee reserve + mint input fees: both are paid by the source
                                        and only an upper bound until the melt settles — then the real fee. */}
                                    {phase === 'COMPLETED' && finalFee !== undefined ? (
                                        <TranItem label="transactionCommon_feePaid" value={finalFee} unit={sourceUnit} isCurrency isFirst />
                                    ) : (
                                        <TranItem
                                            label="swapScreen_feeReserve"
                                            value={quote.feeReserve + quote.inputFee}
                                            unit={sourceUnit}
                                            isCurrency
                                            isFirst
                                        />
                                    )}
                                    {!isSameUnit && (
                                        <TranItem
                                            label="swapScreen_rate"
                                            value={`1 ${getCurrency(destUnit!).code} ≈ ${fmt(round(quote.meltAmount / quote.amountToReceive * getCurrency(destUnit!).precision, 2), sourceUnit)}`}
                                        />
                                    )}
                                    {phase === 'QUOTED' && (
                                        <TranItem
                                            label="swapScreen_quoteExpiresIn"
                                            // Same wording as TransactionListItem ("in 10 minutes"); the 1s ticker keeps it current.
                                            value={formatDistance(quote.expiresAt, new Date(), {addSuffix: true})}
                                        />
                                    )}
                                </>
                            }
                        />
                        )}
                    </>
                )}

                <View style={$bottomContainer}>
                    <View style={$buttonContainer}>
                        {(phase === 'EDIT' || phase === 'QUOTING') && !!source && !!dest && (
                            <Button
                                tx="swapScreen_getQuote"
                                onPress={onGetQuote}
                                disabled={phase === 'QUOTING'}
                                style={{marginRight: spacing.medium}}
                            />
                        )}
                        {phase === 'QUOTED' && (
                            <>
                                <Button
                                    tx="swapScreen_swapNow"
                                    LeftAccessory={() => <Icon icon="faArrowRightArrowLeft" color="white" size={spacing.medium} />}
                                    onPress={onSwap}
                                    style={{marginRight: spacing.medium}}
                                />
                                <Button
                                    preset="secondary"
                                    tx="commonCancel"
                                    // Abandons the swap; the header back is the way to edit it instead.
                                    onPress={() => {
                                        onCancelQuote()
                                        gotoWallet()
                                    }}
                                />
                            </>
                        )}
                        {(phase === 'EDIT' || phase === 'QUOTING' || isResult) && (
                            <Button preset="secondary" tx={isResult ? 'commonClose' : 'commonCancel'} onPress={gotoWallet} />
                        )}
                    </View>
                </View>
            </View>
            <BottomModal
                isVisible={picker === 'SOURCE'}
                onModalHide={onPickerHide}
                onBackButtonPress={onSourceCancel}
                onBackdropPress={onSourceCancel}
                ContentComponent={
                    <MintBalanceSelector
                        mintBalances={sourceBalances}
                        selectedMintBalance={source}
                        unit={sourceUnit}
                        title={translate('swapScreen_sendFrom')}
                        collapsible={false}
                        requiredCapability={mint => canMelt(mint, sourceUnit)}
                        unsupportedReason={translate('swapScreen_noLightningPayout')}
                        onMintBalanceSelect={onSourceSelect}
                        style={$selector}
                    />
                }
                FooterComponent={pickerButtons(onSourceConfirm, onSourceCancel)}
            />
            <BottomModal
                isVisible={picker === 'DEST'}
                onModalHide={onPickerHide}
                onBackButtonPress={onDestCancel}
                onBackdropPress={onDestCancel}
                ContentComponent={
                    <MintBalanceSelector
                        // The source mint stays listed only if it offers another unit to swap into.
                        mintBalances={allBalances.filter(b => b.mintUrl !== source?.mintUrl || receivableUnits(b.mintUrl, source).length > 0)}
                        selectedMintBalance={dest}
                        unit={destUnit ?? sourceUnit}
                        title={translate('swapScreen_sendTo')}
                        collapsible={false}
                        rowUnit={b =>
                            b.mintUrl === dest?.mintUrl && destUnit
                                ? destUnit
                                : defaultDestUnit(b, source) ?? (Object.keys(b.balances)[0] as MintUnit)
                        }
                        requiredCapability={mint => receivableUnits(mint.mintUrl, source).length > 0}
                        unsupportedReason={translate('swapScreen_noLightningReceive')}
                        onMintBalanceSelect={onDestSelect}
                        BottomComponent={unitPills}
                        style={$selector}
                    />
                }
                FooterComponent={pickerButtons(onDestConfirm, onDestCancel)}
            />
            {/* Result, as TransferScreen: completed / in progress / failed. */}
            <BottomModal
                isVisible={isResultModalVisible}
                ContentComponent={
                    <>
                        {phase === 'COMPLETED' && (
                            <ResultModalInfo
                                icon="faCheckCircle"
                                iconColor={colors.palette.success200}
                                title={translate('payCommon_completed')}
                                message={resultMessage}
                            />
                        )}
                        {phase === 'IN_PROGRESS' && (
                            <ResultModalInfo
                                icon="faClock"
                                iconColor={colors.palette.iconBlue200}
                                title={translate('payCommon_isInProgress')}
                                message={resultMessage}
                            />
                        )}
                        {/* Did not settle while waiting: left to the background checks. */}
                        {phase === 'PENDING' && (
                            <ResultModalInfo
                                icon="faTriangleExclamation"
                                iconColor={colors.palette.iconYellow300}
                                title={translate('payCommon_isPending')}
                                message={resultMessage}
                            />
                        )}
                        {phase === 'ERROR' && (
                            <ResultModalInfo
                                icon="faTriangleExclamation"
                                iconColor={colors.palette.angry500}
                                title={translate('payCommon_failed')}
                                message={resultMessage}
                            />
                        )}
                        <View style={$buttonContainer}>
                            <Button
                                preset="secondary"
                                tx="commonClose"
                                // Done or settling in the background: back to the wallet. Failed: stay,
                                // the review still shows what was attempted.
                                onPress={phase === 'ERROR' ? toggleResultModal : gotoWallet}
                            />
                        </View>
                    </>
                }
                onBackButtonPress={toggleResultModal}
                onBackdropPress={toggleResultModal}
            />
            {(phase === 'SWAPPING' || phase === 'QUOTING' || isMaxLoading) && <Loading />}
            {!!info && <InfoModal message={info} />}
        </Screen>
    )
})

const RouteMint = observer(function (props: {mint?: Mint; unit: MintUnit; onPress?: () => void}) {
    const iconUrl = asNonEmptyString(props.mint?.mintInfo?.icon_url)
    return (
        <Pressable style={$routeMint} onPress={props.onPress} disabled={!props.onPress} hitSlop={spacing.small}>
            {/* The mint's own icon from its info (NUT-06); every info field is optional, so
                fall back to the unit-coloured tile used in WalletScreen's mint list. */}
            {iconUrl ? (
                <FastImage source={{uri: iconUrl}} style={$mintIconImage} resizeMode={FastImage.resizeMode.contain} />
            ) : (
                <View style={[$mintIconTile, {backgroundColor: getMintColor(props.unit)}]}>
                    <SvgXml width={spacing.medium} height={spacing.medium} xml={MintIcon} fill="white" />
                </View>
            )}
            <Text size="xs" text={props.mint?.shortname} numberOfLines={1} ellipsizeMode="tail" style={$routeName} />
        </Pressable>
    )
})

const $screen: ViewStyle = {flex: 1}

const $content: ViewStyle = {flex: 1, padding: spacing.extraSmall, paddingTop: spacing.small}

const $amountBlock: ViewStyle = {alignItems: 'center'}

const $route: ViewStyle = {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
    paddingTop: spacing.extraSmall,
    marginBottom: spacing.small,
    paddingBottom: spacing.small,
}

// Equal halves either side of the arrow, so long mint names truncate instead of shifting it.
const $routeMint: ViewStyle = {flex: 1, alignItems: 'center'}

// Same tile as WalletScreen's mint list.
const $mintIconTile: ViewStyle = {
    borderRadius: spacing.small,
    padding: spacing.extraSmall,
    marginBottom: spacing.extraSmall,
}

// Same footprint as the fallback tile (icon + padding on both sides).
const $mintIconImage = {
    width: spacing.medium + spacing.extraSmall * 2,
    height: spacing.medium + spacing.extraSmall * 2,
    borderRadius: spacing.small,
    marginBottom: spacing.extraSmall,
}

const $routeName: TextStyle = {maxWidth: '90%'}

const $captionRow: ViewStyle = {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
}

// Sized to the caption line it sits on, so it adds no height to the amount card.
const $maxPill: ViewStyle = {
    marginLeft: spacing.small,
    paddingHorizontal: spacing.small,
    borderRadius: SEGMENTED_PILL_RADIUS,
}

const $maxText: TextStyle = {lineHeight: spacing.medium}

const $card: ViewStyle = {marginBottom: spacing.small}

// Same padding as the TranItem cards on the other transaction screens.
const $detailsCard: ViewStyle = {...$card, padding: spacing.medium}

const $selector: ViewStyle = {flex: 0}

const $pills: ViewStyle = {
    flexDirection: 'row',
    justifyContent: 'center',
    flexWrap: 'wrap',
    gap: spacing.extraSmall,
    borderTopWidth: 1,
    paddingVertical: spacing.small,
}

// Same metrics as MintHeader's unit pill.
const $unitPill: ViewStyle = {
    borderRadius: SEGMENTED_PILL_RADIUS,
    paddingVertical: spacing.extraSmall,
    width: moderateScale(80),
}

const $iconContainer: ViewStyle = {padding: spacing.extraSmall, alignSelf: 'center', marginRight: spacing.medium}

const $item: ViewStyle = {paddingHorizontal: spacing.small, paddingLeft: 0}

const $hint: TextStyle = {marginTop: spacing.small, textAlign: 'center'}

const $buttonContainer: ViewStyle = {flexDirection: 'row', alignSelf: 'center'}

const $bottomContainer: ViewStyle = {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    justifyContent: 'flex-end',
    marginBottom: spacing.medium,
    alignSelf: 'stretch',
}
