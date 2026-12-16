/** "Weekly report · 2026-12-09": the template's name and today's date, which the person can change. */
export function suggestedTitle(name: string, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${name} · ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}
