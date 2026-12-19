import type {IconTypes} from '../../../components'
import type {TxKeyPath} from '../../../i18n'

/** The dim line under a highlight's name. */
export type HighlightLabel =
    | {kind: 'text', tx: TxKeyPath}
    | {kind: 'dueIn', dueAt: string} // ticking "Due in 5 h"

/** One card in the wallet highlights band. Sources return these; the band orders and renders them. */
export type HighlightItem = {
    key: string
    name: string
    label: HighlightLabel
    labelColor?: string // dim by default
    labelIcon?: IconTypes // small, before the label, in its color
    amount: number // sats
    amountColor?: string
    onPress?: () => void
}
