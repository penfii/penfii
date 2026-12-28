import { lazy, Suspense, type ComponentProps } from 'react'
import { useI18n } from '../../i18n/I18nProvider'
import { withTexts } from '../../i18n/withTexts'

// The Docs tree (with the dialogs it opens) is the size of a screen of its own and is needed only where the Docs list is shown,
// not by every page that has a side list: it is its own chunk, loaded the first time a list shows Docs.
const load = withTexts(() => import('./DocTree'), 'DocTree')
const DocTree = lazy(async () => ({ default: (await load()).DocTree }))

/** Starts loading the chunk ahead of the first render that shows the tree, next to the tree's own read. */
export function preloadDocTree(): void {
  void load().catch(() => undefined)
}

export function LazyDocTree(props: ComponentProps<typeof import('./DocTree').DocTree>) {
  const { t } = useI18n()
  return (
    <Suspense fallback={<p className="hint" role="status">{t('loading')}</p>}>
      <DocTree {...props} />
    </Suspense>
  )
}
