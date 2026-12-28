import type { ComponentType } from 'react'
import { loadCatalogPart, type PartName } from './catalog'
import { CatalogPart } from './I18nProvider'
import { initialLocale } from './locale'

/**
 * A loader for a component whose texts are a catalog part, for `lazy` and `preloadable`. The code and the texts are
 * fetched side by side, so neither waits for the other. The component it returns stays behind `CatalogPart`: a language
 * chosen later gets its own texts, and texts that could not be fetched are said where the component would be.
 */
export function withTexts<M, K extends keyof M>(load: () => Promise<M>, name: K, part: PartName = 'pages') {
  return async (): Promise<Pick<M, K>> => {
    // A failure of the texts is the gate's to report: the component still loads.
    const [module] = await Promise.all([load(), loadCatalogPart(initialLocale(), part).catch(() => undefined)])
    const Component = module[name] as ComponentType<object>
    function WithTexts(props: object) {
      return <CatalogPart name={part}><Component {...props} /></CatalogPart>
    }
    return { [name]: WithTexts } as Pick<M, K>
  }
}
