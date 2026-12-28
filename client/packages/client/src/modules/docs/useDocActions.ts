import { useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { isApiError } from '@penfii/api-client'
import type { DocPage } from '@penfii/contracts'
import { api } from '../../api'
import { queryKeys } from '../../data/queryKeys'
import { notify } from '../../design/notices'
import { useI18n } from '../../i18n/I18nProvider'
import { TEMPLATE_NAME_MAX } from '../../ui/fieldLimits'
import { shortLength } from '../../ui/shortCount'

export type DocActions = ReturnType<typeof useDocActions>

/**
 * What is done with a page apart from its draft: freezing a Version, putting one back, the full-width setting and saving
 * it as a template. `setNotice` says the outcome in the page's banner.
 */
export function useDocActions(workspaceId: string, docId: string, page: DocPage | undefined, setNotice: (text: string | null) => void) {
  const queryClient = useQueryClient()
  const { t } = useI18n()
  const [templateOpen, setTemplateOpen] = useState(false)
  const [templateName, setTemplateName] = useState('')
  const [versioning, setVersioning] = useState(false)
  const [layoutBusy, setLayoutBusy] = useState(false)

  const savingTemplate = useRef(false)
  async function saveAsTemplate() {
    const name = templateName.trim()
    // Enter again while the first one is on its way would make a second template.
    if (!name || shortLength(templateName) > TEMPLATE_NAME_MAX || savingTemplate.current) return
    savingTemplate.current = true
    try {
      await api.createDocTemplate(workspaceId, name, docId)
      await queryClient.invalidateQueries({ queryKey: queryKeys.docTemplates(workspaceId) })
      setTemplateOpen(false)
    } catch {
      setNotice(t('docs.template.error'))
    } finally {
      savingTemplate.current = false
    }
  }

  /** Puts a Version back as a new revision, on the server (the same operation as the API and MCP). */
  async function restore(versionNo: number) {
    const base = queryClient.getQueryData<DocPage>(queryKeys.doc(docId))?.revisionNo ?? page!.revisionNo
    try {
      const restored = await api.restoreDocVersion(docId, versionNo, base)
      queryClient.setQueryData(queryKeys.doc(docId), restored)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.all.docTree(workspaceId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.docVersions(docId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.all.docReferences }),
      ])
      notify({ message: restored.keptVersionNo != null
        ? t('docs.history.restoredKept', { no: String(versionNo), kept: String(restored.keptVersionNo) })
        : t('docs.history.restored', { no: String(versionNo) }) })
    } catch (error) {
      if (isApiError(error) && error.status === 409) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.doc(docId) })
        notify({ message: t('docs.history.restoreConflict') })
      } else {
        notify({ message: t('docs.history.restoreError') })
      }
    }
  }

  /**
   * Full width is a setting of the page, saved the moment it is changed: no edit session and no Save button, and apart
   * from the draft, the revision and the Versions (a draft that is open stays as it is). The page follows the choice
   * at once; if the server refuses it, the page goes back to what is stored and says so.
   */
  async function changeLayout(next: boolean) {
    if (layoutBusy) return
    setLayoutBusy(true)
    const key = queryKeys.doc(docId)
    const setWide = (fullWidth: boolean) => queryClient.setQueryData<DocPage>(key, (old) => (old ? { ...old, fullWidth } : old))
    const before = queryClient.getQueryData<DocPage>(key)?.fullWidth === true
    setWide(next)
    try {
      const saved = await api.updateDoc(docId, { fullWidth: next })
      setWide(saved.fullWidth === true)
    } catch {
      // What is really stored, not a guess: ask, and fall back to the value from before when that fails too.
      const stored = await api.getDoc(docId).then((fresh) => fresh.fullWidth === true, () => before)
      setWide(stored)
      notify({ message: t('docs.layout.error') })
    } finally {
      setLayoutBusy(false)
    }
  }

  async function createVersion() {
    if (!page || versioning) return
    setNotice(null)
    setVersioning(true)
    try {
      const version = await api.createDocVersion(docId, page.revisionNo)
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.doc(docId) }),
        queryClient.invalidateQueries({ queryKey: queryKeys.docVersions(docId) }),
      ])
      setNotice(t('docs.version.created', { no: String(version.versionNo) }))
    } catch (error) {
      if (isApiError(error) && error.status === 422 && error.code === 'doc_version_unchanged') setNotice(t('docs.version.unchanged'))
      else if (isApiError(error) && error.status === 409) {
        setNotice(t('docs.version.conflict'))
        void queryClient.invalidateQueries({ queryKey: queryKeys.doc(docId) })
      } else setNotice(t('docs.version.error'))
    } finally {
      setVersioning(false)
    }
  }

  return { versioning, createVersion, layoutBusy, changeLayout, restore, templateOpen, setTemplateOpen, templateName, setTemplateName, saveAsTemplate }
}
