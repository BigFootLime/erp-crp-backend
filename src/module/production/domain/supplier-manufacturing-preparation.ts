type Purchase = { id:string; type_achat:string; phase?:number|null; gamme_operation_id?:string|null; supplier_material?:boolean };
type Operation = { id:string; phase?:number|null; type_operation?:string|null };

/** Exclude a cut only when the technical route unambiguously buys the whole
 * component and has no competing machining, material or assembly branch. */
export function projectSupplierManufacturingPreparation<P extends Purchase,O extends Operation,T extends {purchases:P[];operations:O[];components:unknown[]}>(sources:T) {
  const suppliers = sources.purchases.filter(p=>p.supplier_material && ["SOUS_TRAITANCE","TRAITEMENT"].includes(p.type_achat));
  const supplierOpIds = new Set(suppliers.flatMap(purchase=>{
    if (purchase.gamme_operation_id) return [purchase.gamme_operation_id];
    const compatible = sources.operations.filter(op=>op.type_operation==="SOUS_TRAITANCE" &&
      (purchase.phase == null || purchase.phase === op.phase));
    return compatible.length===1 ? [compatible[0].id] : [];
  }));
  const drops = sources.purchases.filter(p=>p.type_achat==="MATIERE"
    && !!p.gamme_operation_id && supplierOpIds.has(p.gamme_operation_id)).map(p=>p.id);
  const route = [...sources.operations].sort((a,b)=>(a.phase??0)-(b.phase??0)||a.id.localeCompare(b.id));
  const [cut,supplier,...downstream] = route;
  const cutRepresentsSupplierInput = suppliers.length===1 && !sources.components.length && cut?.type_operation==="DECOUPE"
    && supplier?.type_operation==="SOUS_TRAITANCE" && supplierOpIds.has(supplier.id)
    && downstream.every(op=>["CONTROLE","EMBALLAGE"].includes(op.type_operation??""))
    && !sources.purchases.some(p=>p.type_achat!=="MATIERE" && p.gamme_operation_id===cut.id)
    && !sources.purchases.some(p=>p.type_achat==="MATIERE" && p.gamme_operation_id && p.gamme_operation_id!==cut.id
      && p.gamme_operation_id!==supplier.id);
  const cutIds = cutRepresentsSupplierInput ? [cut.id] : [];
  if (cutRepresentsSupplierInput) {
    drops.push(...sources.purchases.filter(p=>p.type_achat==="MATIERE" && (!p.gamme_operation_id || p.gamme_operation_id===cut.id)).map(p=>p.id));
  }
  if (!drops.length && !cutIds.length) return sources;
  return {...sources,purchases:sources.purchases.filter(p=>!drops.includes(p.id)),operations:sources.operations.filter(op=>!cutIds.includes(op.id)),
    supplier_manufacturing_exclusions:{purchases:drops,operations:cutIds}};
}
