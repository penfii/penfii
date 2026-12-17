/**
 * Whether a shell names the tab now (shell/documentTitle.ts). The language provider sets the bare app name when its
 * catalog arrives; its effect runs after the shell's (a parent's effects run after its children's), so without this it
 * would put "Penfii" over the Workspace's title on a first load or a change of language.
 */
let owners = 0

export function claimTitle(): () => void {
  owners += 1
  return () => { owners -= 1 }
}

export function titleClaimed(): boolean {
  return owners > 0
}
