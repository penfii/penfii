import type { pdfScreenKo } from './pdfScreenMessages'

export const pdfScreenEn: Record<keyof typeof pdfScreenKo, string> = {
  'pdf.toolbar': 'PDF tools',
  'pdf.loading': 'Opening the PDF…',
  'pdf.loadingProgress': 'Opening the PDF… {percent}%',
  'pdf.loadingPage': 'Drawing page {page}…',
  'pdf.prev': 'Previous page',
  'pdf.next': 'Next page',
  'pdf.page': 'Page number',
  'pdf.pageOf': 'Page {page} of {total}',
  'pdf.zoomOut': 'Zoom out',
  'pdf.zoomIn': 'Zoom in',
  'pdf.zoom': 'Zoom {percent}%',
  'pdf.fitWidth': 'Fit width',
  'pdf.fitPage': 'Fit page',
  'pdf.pages': 'Pages',
  'pdf.page.label': 'Page {page}',
  'pdf.gone': 'This file can no longer be opened. Your access may have changed, or the file was removed.',
  'pdf.password': 'This PDF is protected by a password and cannot be shown here. Download the original to open it.',
  'pdf.failed': 'Could not show this PDF. Download the original to open it.',
  'pdf.retry': 'Try again',
}
