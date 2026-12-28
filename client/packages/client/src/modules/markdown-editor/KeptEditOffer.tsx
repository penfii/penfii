import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Button, useConfirm } from '../../design/ui'
import { useI18n } from '../../i18n/I18nProvider'
import { dropKeptEdit, findKeptEdit, hasKeptEdit, parseKeptEdit, readKeptEdit, watchKeptOffer, type FoundKeptEdit, type KeptEdit } from '../../app/keptEdit'
import { discardOffered, takeDraft } from '../../app/tabDrafts'
import { writeClipboard } from '../../ui/clipboard'

/** What the box holds, for the label of the text where it can no longer be edited. */
export type KeptEditPart = 'message' | 'comment' | 'description' | 'title' | 'goal'
const YOURS = { message: 'mdEditor.kept.yourMessage', comment: 'mdEditor.kept.yourComment', description: 'mdEditor.kept.yourDescription', title: 'mdEditor.kept.yourTitle', goal: 'mdEditor.kept.yourGoal' } as const

/**
 * "저장하지 않은 수정이 있습니다" (C-5, M63, PFI-255): shown where an edit box would open, when an edit was never saved or
 * cancelled: this tab's (a reload, a closed panel), else the newest one a closed tab left. Continue takes it into this
 * tab and opens the box with that text and the revision it started from; Discard asks first and removes only what was
 * offered. Where the thing can be read but not changed, only what the person wrote is shown, to copy or discard.
 */
export function KeptEditOffer({ base, onContinue, part, readOnly = false, saved, onStanding }: {
  base: string | null
  onContinue: (edit: KeptEdit) => void
  part: KeptEditPart
  readOnly?: boolean
  /** What is stored now, for a field edited in place: an edit equal to it was saved and is not offered. */
  saved?: string
  /** Told while an offer is on screen, or is still being looked for, so that the host holds its field until it is answered. */
  onStanding?: (standing: boolean) => void
}) {
  const { t } = useI18n()
  const { confirm, dialog } = useConfirm()
  const own = readKeptEdit(base)
  const others = own === null && hasKeptEdit(base)
  const [found, setFound] = useState<(FoundKeptEdit & { base: string }) | null>(null)
  /** Counted up when the search has to run again. */
  const [turn, setTurn] = useState(0)
  /** The box whose other tabs have been searched, whatever came of it. */
  const [searched, setSearched] = useState<string | null>(null)
  const [elsewhere, setElsewhere] = useState(false)
  const [copied, setCopied] = useState(false)
  const holder = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    if (!base || !others) return undefined
    let live = true
    void findKeptEdit(base).catch(() => null).then((result) => {
      if (!live) return
      setFound(result && { ...result, base })
      setSearched(base)
    })
    return () => { live = false }
  }, [base, others, turn])

  /** Set when an Edit control asked for the offer: it takes the focus once it is drawn. */
  const wanted = useRef(false)
  useEffect(() => {
    if (!base) return undefined
    return watchKeptOffer(base, (result) => {
      wanted.current = true
      setFound({ ...result, base })
    })
  }, [base])
  useEffect(() => {
    const button = wanted.current ? holder.current?.querySelector('button') : null
    if (!button) return
    wanted.current = false
    button.focus()
  })

  const held = own ? { edit: own, tab: null, raw: null } : others && found?.base === base ? found : null
  const offered = held && held.edit.text.trim() !== saved?.trim() ? held : null
  const standing = base !== null && (offered !== null || (others && searched !== base))
  useLayoutEffect(() => {
    onStanding?.(standing)
    return () => onStanding?.(false)
  }, [standing, onStanding])

  const again = () => {
    setFound(null)
    setCopied(false)
    setTurn((count) => count + 1)
  }

  async function take() {
    if (!base || !offered) return
    setElsewhere(false)
    if (offered.tab === null) {
      onContinue(offered.edit)
      return
    }
    const taken = await takeDraft(base, offered.tab, {
      onTaken: (raw) => {
        const kept = parseKeptEdit(raw)
        if (kept) onContinue({ text: kept.text, initial: kept.initial, version: kept.version })
      },
    })
    if (!taken) {
      setElsewhere(true)
      again()
    }
  }

  async function discard() {
    if (!base || !offered) return
    if (!await confirm({ title: t('mdEditor.kept.discardTitle'), body: t('mdEditor.kept.discardBody'), confirmLabel: t('mdEditor.kept.discardConfirm'), dismissLabel: t('mdEditor.kept.discardCancel') })) return
    // The item keeps the keyboard when the offer goes.
    const item = holder.current?.closest<HTMLElement>('[tabindex]')
    setElsewhere(false)
    if (offered.tab === null) dropKeptEdit(base)
    else if (!await discardOffered(base, offered.tab, offered.raw)) setElsewhere(true)
    again()
    item?.focus()
  }

  async function copy(text: string) {
    const done = await writeClipboard(text)
    setCopied(done)
    // Refused: the text is selected, to be copied by hand.
    if (!done) field.current?.select()
  }

  return (
    <>
      {dialog}
      {elsewhere ? <p className="hint" role="status">{t('mdEditor.kept.elsewhere')}</p> : null}
      {base && offered ? (
        <div ref={holder} className={readOnly ? 'kept-edit kept-edit-readonly' : 'kept-edit'} role="group" aria-label={t('mdEditor.kept.title')} data-kept-edit={base}>
          <p>{t('mdEditor.kept.title')}</p>
          {readOnly ? (
            <>
              <p className="hint">{t('mdEditor.kept.readOnly')}</p>
              <label>
                <span>{t(YOURS[part])}</span>
                <textarea ref={field} readOnly rows={Math.min(8, Math.max(2, offered.edit.text.split('\n').length))} value={offered.edit.text} />
              </label>
            </>
          ) : null}
          <div className="kept-edit-actions">
            {readOnly ? (
              <Button type="button" variant="secondary" onClick={() => void copy(offered.edit.text)}><span aria-live="polite">{t(copied ? 'mdEditor.kept.copied' : 'mdEditor.kept.copy')}</span></Button>
            ) : (
              <Button type="button" variant="secondary" onClick={() => void take()}>{t('mdEditor.kept.continue')}</Button>
            )}
            <Button type="button" variant="ghost" onClick={() => void discard()}>{t('mdEditor.kept.discard')}</Button>
          </div>
        </div>
      ) : null}
    </>
  )
}
