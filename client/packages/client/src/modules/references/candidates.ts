import type { ReferenceCandidate } from '@penfii/contracts'

/**
 * SI-17: one rule for linking an object in every editor (Docs, ticket descriptions and comments, chat). `@` offers what
 * the writer may read now (the server's list); a RESTRICTED Doc among them is offered too, marked so the writer knows that
 * most readers will see only "Restricted". The link written is `[doc](penfii:doc/<id>)`, never the title, and each reader's
 * view replaces a link they may not see, so nobody who may not see the Doc learns its title from it.
 */
export function withRestrictedMark(item: Pick<ReferenceCandidate, 'restricted'>, sublabel: string | undefined, mark: string): string | undefined {
  if (!item.restricted) return sublabel
  return sublabel ? `${mark} · ${sublabel}` : mark
}
