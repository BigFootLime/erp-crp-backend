import { HttpError } from '../../../utils/httpError';
import { quantity, type DebitRule } from './of-material';

/** An observed yield belongs to one material need/source, never to a length ratio.
 * A single source is unambiguous for clients predating the explicit yield input. */
export function materialSourceYields(input: {
  rule: DebitRule;
  good: number;
  scrap: number;
  varianceReason?: string | null;
  requirePhysicalMinimum?: boolean;
  /** Quantities are in pieces for multi-material cuts with different yields. */
  piecesPerBlank?: number;
  sources: Array<{ id: string; quantity: number; groupKey?: string; yield?: { good: number; scrap: number };
    bars?:Array<{barId:string;quantity:number;yield?:{good:number;scrap:number}}> }>;
}):Array<{id:string;good:number;scrap:number}> {
  if(input.sources.some(s=>s.bars)){
    if(input.rule.form!=='BAR'||input.sources.some(s=>!s.bars?.length))
      throw new HttpError(422,'MATERIAL_BAR_YIELD_REQUIRED','Chaque réservation doit identifier ses barres coupées.');
    const flattened=input.sources.flatMap(source=>source.bars!.map(bar=>({id:`${source.id}:${bar.barId}`,groupKey:`bar:${bar.barId}`,
      quantity:bar.quantity,yield:bar.yield??(source.bars!.length===1?source.yield:undefined)})));
    const yields=materialSourceYields({...input,sources:flattened});
    return input.sources.map(source=>{
      if(quantity(source.bars!.reduce((sum,b)=>sum+b.quantity,0))!==quantity(source.quantity))
        throw new HttpError(422,'MATERIAL_BAR_YIELD_REQUIRED','Les longueurs par barre doivent correspondre au prélèvement.');
      const own=yields.filter(y=>source.bars!.some(b=>y.id===`${source.id}:${b.barId}`));
      const observed={id:source.id,good:own.reduce((sum,y)=>sum+y.good,0),scrap:own.reduce((sum,y)=>sum+y.scrap,0)};
      if(source.yield&&(source.yield.good!==observed.good||source.yield.scrap!==observed.scrap))
        throw new HttpError(422,'MATERIAL_SOURCE_YIELD_TOTAL_MISMATCH','Les bruts par barre doivent correspondre au total de la réservation.');
      return observed;
    });
  }
  const count = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 1e9;
  if (!count(input.good) || !count(input.scrap) || !input.sources.length ||
      new Set(input.sources.map(s => s.id)).size !== input.sources.length)
    throw new HttpError(422, 'MATERIAL_SOURCE_YIELD_INVALID', 'Vérifiez les quantités de bruts et leurs lots sources.');

  const yields = input.sources.map(source => {
    const observed = source.yield ?? (input.sources.length === 1 ? { good: input.good, scrap: input.scrap } : null);
    if (!observed)
      throw new HttpError(422, 'MATERIAL_SOURCE_YIELD_REQUIRED', 'Indiquez les bruts bons et rebutés obtenus sur chaque lot matière.');
    if (!count(observed.good) || !count(observed.scrap) || !Number.isFinite(source.quantity) || source.quantity <= 0)
      throw new HttpError(422, 'MATERIAL_SOURCE_YIELD_INVALID', 'Chaque quantité de bruts par lot doit être entière, positive ou nulle.');
    return { id: source.id, groupKey:source.groupKey??source.id, good: observed.good, scrap: observed.scrap, quantity: source.quantity };
  });
  if (yields.reduce((sum, s) => sum + s.good, 0) !== input.good ||
      yields.reduce((sum, s) => sum + s.scrap, 0) !== input.scrap)
    throw new HttpError(422, 'MATERIAL_SOURCE_YIELD_TOTAL_MISMATCH', 'Les bruts bons et rebutés de chaque besoin matière doivent correspondre aux totaux du débit.');

  // The repository supplies this identity from the locked stock batch, never
  // from a client field. Multiple holds on that source may fund a single blank.
  const groups=new Map<string,{good:number;scrap:number;quantity:number}>();
  for(const source of yields){
    const group=groups.get(source.groupKey)??{good:0,scrap:0,quantity:0};
    groups.set(source.groupKey,{good:group.good+source.good,scrap:group.scrap+source.scrap,quantity:quantity(group.quantity+source.quantity)});
  }
  const rate=input.piecesPerBlank??1;
  let incomplete=0;
  for (const source of groups.values()) {
    const pieces=source.good+source.scrap;
    // Never combine two half blanks cut from separate bars. At most one
    // incomplete group is allowed, and only on the last debit of the order.
    if (input.piecesPerBlank && pieces%rate && (++incomplete>1 || !( (input.good+input.scrap)%rate )))
      throw new HttpError(422,'MIXED_CUT_BAR_GROUP','Regroupez les pièces par brut entier sur chaque barre. Seule la dernière barre du solde peut porter le reliquat.');
    const expected = quantity(Math.ceil(pieces/rate) * (input.rule.unitsPerBlank + input.rule.kerfPerBlank));
    if(input.piecesPerBlank && quantity(source.quantity)<expected)
      throw new HttpError(422,'MIXED_CUT_LENGTH_REQUIRED','La longueur de chaque barre doit couvrir les bruts entiers nécessaires pour cette matière.');
    if (input.requirePhysicalMinimum && quantity(source.quantity) < expected)
      throw new HttpError(422, 'MATERIAL_BAR_SURPLUS_CAPACITY', 'La longueur coupée sur chaque barre doit couvrir tous ses bruts, surplus compris.');
    if (quantity(source.quantity) === expected) continue;
    if (input.rule.form === 'UNIT')
      throw new HttpError(422, 'MATERIAL_SOURCE_YIELD_CONVERSION_MISMATCH', 'Les bruts unitaires déclarés par lot ne correspondent pas aux unités prélevées.');
    if ((input.varianceReason?.trim().length ?? 0) < 10)
      throw new HttpError(422, 'MATERIAL_SOURCE_YIELD_VARIANCE_REQUIRED', 'Expliquez les écarts de rendement par lot par rapport à la règle de débit (10 caractères minimum).');
  }
  return yields.map(({ id, good, scrap }) => ({ id, good, scrap }));
}
