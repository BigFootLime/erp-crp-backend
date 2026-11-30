/** Both operation and part margins use revenue as denominator; unknown costs never get a profitable colour. */
export function profitability(revenue:number|null,cost:number|null){
 const profit=revenue===null||cost===null?null:Math.round((revenue-cost)*100)/100;
 const percent=profit===null||revenue===null||revenue<=0?null:Math.round(profit/revenue*10000)/100;
 const level=profit!==null&&profit<0?'LOSS':percent===null?'UNKNOWN':percent>=20?'STRONG':percent>=10?'GOOD':'TIGHT';
 return {revenue,cost,profit,percent,level};
}

const MAX_ECONOMIC_QUANTITY = 1_000_000;
const MAX_ECONOMIC_ESTIMATES = 4_096;

type LotEstimate = Pick<ReturnType<typeof profitability>, "cost" | "profit">;

/** Every skipped quantity has revenue below an already observed lower bound on its cost. */
export function findGammeEconomicQuantity(
  from: number,
  estimate: (quantity: number) => LotEstimate,
  revenueAt: (quantity: number) => number,
  costIsNonDecreasing: boolean,
): number | null {
  if (!Number.isFinite(from)) return null;
  let quantity = Math.max(1, Math.ceil(from));
  for (let attempts = 0; quantity <= MAX_ECONOMIC_QUANTITY && attempts < MAX_ECONOMIC_ESTIMATES; attempts++) {
    const { cost, profit } = estimate(quantity);
    if (cost === null || profit === null || !Number.isFinite(cost) || !Number.isFinite(profit)) return null;
    if (profit >= 0) return quantity;

    quantity++;
    if (!costIsNonDecreasing || quantity > MAX_ECONOMIC_QUANTITY) continue;
    const canCoverKnownCost = (candidate: number) => Math.round((revenueAt(candidate) - cost) * 100) >= 0;
    if (canCoverKnownCost(quantity)) continue;
    if (!canCoverKnownCost(MAX_ECONOMIC_QUANTITY)) return null;

    let upper = MAX_ECONOMIC_QUANTITY;
    while (quantity < upper) {
      const middle = Math.floor((quantity + upper) / 2);
      if (canCoverKnownCost(middle)) upper = middle;
      else quantity = middle + 1;
    }
  }
  return null;
}
