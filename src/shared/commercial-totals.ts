// Prix au dix-millième et quantités au millionième, comme dans PostgreSQL.
// Les opérations intermédiaires restent entières jusqu'au centime de chaque ligne.
type LineLike = {
  quantite: number
  prix_unitaire_ht: number
  remise_ligne?: number | null | undefined
  taux_tva?: number | null | undefined
}

const HUNDRED_PERCENT = 1_000_000n

function roundRatio(value: bigint, divisor: bigint) {
  return (value + divisor / 2n) / divisor
}

function scaled(value: number, precision: number) {
  if (!Number.isFinite(value) || value <= 0) return 0n
  const [digits, exponent] = String(value).split("e")
  const [whole, fraction = ""] = digits!.split(".")
  const shift = precision + Number(exponent ?? 0) - fraction.length
  const units = BigInt(whole! + fraction)
  return shift >= 0 ? units * 10n ** BigInt(shift) : roundRatio(units, 10n ** BigInt(-shift))
}

function percent(value?: number | null) {
  return scaled(Math.min(100, Number(value ?? 0)), 4)
}

function lineCents(line: LineLike) {
  const net = scaled(line.quantite, 6) * scaled(line.prix_unitaire_ht, 4) * (HUNDRED_PERCENT - percent(line.remise_ligne))
  const ht = roundRatio(net, 100_000_000n * HUNDRED_PERCENT)
  const ttc = roundRatio(ht * (HUNDRED_PERCENT + percent(line.taux_tva)), HUNDRED_PERCENT)
  return { ht, ttc }
}

function amounts(ht: bigint, ttc: bigint) {
  return { total_ht: Number(ht) / 100, total_tva: Number(ttc - ht) / 100, total_ttc: Number(ttc) / 100 }
}

export function computeLineTotals(line: LineLike) {
  const { ht, ttc } = lineCents(line)
  return amounts(ht, ttc)
}

export function computeDocumentTotals(lines: readonly LineLike[], remiseGlobale: number) {
  let ht = 0n
  let ttc = 0n
  for (const line of Array.isArray(lines) ? lines : []) {
    const cents = lineCents(line)
    ht += cents.ht
    ttc += cents.ttc
  }
  const discount = percent(remiseGlobale)
  const applyDiscount = (cents: bigint) => roundRatio(cents * (HUNDRED_PERCENT - discount), HUNDRED_PERCENT)
  const net = applyDiscount(ht)
  const vat = applyDiscount(ttc - ht)
  return {
    subtotal_ht: Number(ht) / 100,
    subtotal_ttc: Number(ttc) / 100,
    remise_pct: Number(discount) / 10_000,
    ...amounts(net, net + vat),
  }
}

export type LineTotals = ReturnType<typeof computeLineTotals>
export type DocumentTotals = ReturnType<typeof computeDocumentTotals>
