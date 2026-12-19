import React, {useEffect, useState} from 'react'
import {Pressable, TextStyle, View, ViewStyle} from 'react-native'
import {
    addDays,
    addMonths,
    eachDayOfInterval,
    endOfMonth,
    endOfWeek,
    format,
    isAfter,
    isBefore,
    isSameDay,
    isSameMonth,
    startOfDay,
    startOfMonth,
    startOfWeek,
} from 'date-fns'
import {BottomModal, Icon, Text} from '../../components'
import {spacing, useThemeColor} from '../../theme'
import {getDateLocale} from '../../utils/dateUtils'

const WEEK = {weekStartsOn: 1 as const} // Monday first

/** A month calendar in a bottom sheet; tapping an enabled day picks it and closes. */
export function CalendarModal(props: {
    isVisible: boolean
    selected: Date
    minDate: Date
    maxDate: Date
    onSelect: (day: Date) => void
    onClose: () => void
}) {
    const {isVisible, selected, minDate, maxDate, onSelect, onClose} = props
    const [month, setMonth] = useState(startOfMonth(selected))

    useEffect(() => {
        if (isVisible) setMonth(startOfMonth(selected))
    }, [isVisible])

    const locale = getDateLocale()
    const days = eachDayOfInterval({start: startOfWeek(month, WEEK), end: endOfWeek(endOfMonth(month), WEEK)})
    const weekdays = days.slice(0, 7).map(d => format(d, 'EEEEE', {locale}))
    const isEnabled = (d: Date) => !isBefore(d, startOfDay(minDate)) && !isAfter(d, maxDate)

    const canPrev = isAfter(month, startOfMonth(minDate))
    const canNext = isBefore(month, startOfMonth(maxDate))

    const text = useThemeColor('text')
    const textDim = useThemeColor('textDim')
    const accent = useThemeColor('button')

    return (
        <BottomModal
            isVisible={isVisible}
            onBackdropPress={onClose}
            onBackButtonPress={onClose}
            style={$modal}
            ContentComponent={
                <View>
                    <View style={$titleRow}>
                        <Text preset='subheading' text={format(selected, 'EEE d MMM yyyy', {locale})} />
                        <View style={$arrows}>
                            <Icon
                                icon='faChevronLeft'
                                color={canPrev ? text : textDim}
                                onPress={() => canPrev && setMonth(addMonths(month, -1))}
                                containerStyle={$arrow}
                            />
                            <Icon
                                icon='faChevronRight'
                                color={canNext ? text : textDim}
                                onPress={() => canNext && setMonth(addMonths(month, 1))}
                                containerStyle={$arrow}
                            />
                        </View>
                    </View>
                    <Text style={[$month, {color: textDim}]} text={format(month, 'LLLL yyyy', {locale})} />
                    <View style={$row}>
                        {weekdays.map((w, i) => (
                            <Text key={i} size='xs' style={[$weekday, {color: textDim}]} text={w} />
                        ))}
                    </View>
                    {Array.from({length: days.length / 7}, (_, r) => (
                        <View key={r} style={$row}>
                            {days.slice(r * 7, r * 7 + 7).map(d => {
                                if (!isSameMonth(d, month)) return <View key={d.toISOString()} style={$cell} />
                                const enabled = isEnabled(d)
                                const isSelected = isSameDay(d, selected)
                                return (
                                    <Pressable
                                        key={d.toISOString()}
                                        disabled={!enabled}
                                        onPress={() => onSelect(d)}
                                        style={[$cell, isSelected && {backgroundColor: accent}]}
                                    >
                                        <Text
                                            style={{color: isSelected ? 'white' : enabled ? text : textDim}}
                                            text={format(d, 'd')}
                                        />
                                    </Pressable>
                                )
                            })}
                        </View>
                    ))}
                </View>
            }
        />
    )
}

/** Latest day the server accepts as a start: one year ahead. */
export const maxStartDay = (today = new Date()) => addDays(addMonths(startOfDay(today), 12), -1)

const $modal: ViewStyle = {
    alignItems: 'stretch',
}

const $titleRow: ViewStyle = {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
}

const $arrows: ViewStyle = {
    flexDirection: 'row',
}

const $arrow: ViewStyle = {
    padding: spacing.small,
}

const $month: TextStyle = {
    marginBottom: spacing.small,
}

const $row: ViewStyle = {
    flexDirection: 'row',
}

const $cell: ViewStyle = {
    flex: 1,
    aspectRatio: 1,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 100,
}

const $weekday: TextStyle = {
    flex: 1,
    textAlign: 'center',
}
