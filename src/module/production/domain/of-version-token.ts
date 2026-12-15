// PostgreSQL text and the API's UTC wire representation carry up to six
// fractional digits. A JavaScript Date alone would silently drop the last three.
function instant(token: string): string | null {
  const match = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-]\d\d(?::?\d\d)?)$/.exec(token)
  if (!match) return null
  const [, date, time, fraction = "", zone] = match
  const local = Date.parse(date + "T" + time + "Z")
  if (!Number.isFinite(local) || new Date(local).toISOString().slice(0, 19) !== date + "T" + time) return null
  const offset = zone.length === 3 ? zone + ":00" : zone
  const utc = Date.parse(date + "T" + time + offset)
  return Number.isFinite(utc) ? String(utc) + "." + fraction.padEnd(6, "0") : null
}

export function sameOfVersion(stored: string, expected: string): boolean {
  const actual = instant(stored)
  return actual !== null && actual === instant(expected)
}
