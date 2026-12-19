import React, {useEffect, useState} from 'react'
import {Text, TextProps} from '../../../components'
import {formatDueIn} from '../../StandingOrders/standingOrderUi'

const TICK_MS = 30 * 1000

/** "Due in 5 h", kept current by its own timer so the screen around it does not re-render. */
export function DueInText(props: Omit<TextProps, 'text' | 'tx'> & {dueAt: string}) {
    const {dueAt, ...rest} = props
    const [now, setNow] = useState(Date.now())

    useEffect(() => {
        setNow(Date.now())
        const id = setInterval(() => setNow(Date.now()), TICK_MS)
        return () => clearInterval(id)
    }, [dueAt])

    return <Text {...rest} text={formatDueIn(dueAt, now)} />
}
