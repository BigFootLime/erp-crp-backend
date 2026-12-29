import type { PoolClient } from "pg";
import { canonicalizeStockUnitCode } from "../../../shared/stock-unit";
import { isPrecutUnitRule } from "../../production/domain/material-configuration-proposal";
import type { DebitRule } from "../../production/domain/of-material";

type Receipt = {
  quantity:number; unit:string; bar:boolean; rule:DebitRule;
  profile:Record<string,unknown>;
};

/** Evidence for one new receipt only. Never change an older lot's disposition.
 * Nominal dimensions are frozen from the material article, not from the
 * requested tolerances. An actual measurement always takes precedence. */
export async function customerMaterialAdmission(tx:PoolClient,lineId:string) {
  const match=await tx.query<Receipt>(`
    SELECT rl.qty_received::float8 AS quantity,rl.stock_unit AS unit,mp.barre_a_decouper AS bar,n.debit_rule AS rule,
      jsonb_strip_nulls(jsonb_build_object('grade',nu.code,'condition',et.code,
        'diametre_mm',mp.diametre_mm,'largeur_mm',mp.largeur_mm,'epaisseur_mm',mp.epaisseur_mm,
        'longueur_mm',CASE WHEN NOT mp.barre_a_decouper THEN COALESCE(mp.longueur_brut_mm,mp.longueur_mm) END)) AS profile
    FROM public.reception_fournisseur_lignes rl JOIN public.receptions_fournisseurs r ON r.id=rl.reception_id
    JOIN public.of_customer_material_calls call ON call.id=rl.customer_material_call_id AND call.client_id=r.client_proprietaire_id
    JOIN public.of_material_needs n ON n.id=call.need_id AND n.article_id=rl.article_id AND n.supply_mode='CUSTOMER'
    JOIN public.ordres_fabrication o ON o.id=n.of_id AND o.client_id=call.client_id
    JOIN public.articles a ON a.id=rl.article_id
    JOIN public.articles_matiere mp ON mp.article_id=a.id
    LEFT JOIN public.stock_nuances nu ON nu.id=mp.nuance_id
    LEFT JOIN public.stock_etats et ON et.id=mp.etat_id
    WHERE rl.id=$1 AND r.origin_type='CUSTOMER' AND r.status='OPEN' AND r.fournisseur_id IS NULL
      AND call.status IN ('SENT','ANNOUNCED') AND nullif(trim(call.sent_reference),'') IS NOT NULL
      AND n.superseded_at IS NULL AND n.specification_reviewed_at IS NOT NULL
      AND n.requirements=call.requirements AND call.requirements->>'ownerClientId'=call.client_id
      AND call.requirements->'certificates'='[]'::jsonb AND call.requirements->'manualChecks'='[]'::jsonb
      AND rl.commande_fournisseur_ligne_id IS NULL AND rl.stock_managed AND NOT rl.processing_reconciliation_required
      AND rl.processing_policy='STANDARD' AND rl.qty_received>0 AND rl.qty_received<=call.quantity
      AND rl.stock_conversion_coef=1 AND rl.stock_unit=a.unite AND n.unit=a.unite AND call.unit=a.unite
      AND a.is_active AND a.stock_managed AND a.article_category='matiere'
      AND (mp.client_proprietaire_id IS NULL OR mp.client_proprietaire_id=call.client_id)
      AND NOT EXISTS (SELECT FROM public.article_tool_links tools WHERE tools.article_id=a.id)
      AND NOT EXISTS (SELECT FROM public.article_subcontract_definition sub WHERE sub.article_id=a.id)
      AND NOT EXISTS (SELECT FROM public.articles_traitement tr WHERE tr.article_id=a.id)
      AND NOT EXISTS (SELECT 1 FROM public.quality_control_plan plan
        LEFT JOIN public.pieces_techniques part ON part.id=o.piece_technique_id
        WHERE plan.trigger_type='RECEPTION' AND plan.status='PUBLISHED' AND plan.archived_at IS NULL
          AND (plan.effective_from IS NULL OR plan.effective_from<=now()) AND (plan.effective_to IS NULL OR plan.effective_to>=now())
          AND (plan.article_id IS NULL OR plan.article_id IN (a.id,o.article_id))
          AND (plan.piece_technique_id IS NULL OR plan.piece_technique_id IN (a.piece_technique_id,part.id))
          AND (plan.famille_id IS NULL OR plan.famille_id=part.famille_id)
          AND (plan.piece_version_id IS NULL OR plan.piece_version_id=n.technical_version_id)
          AND plan.fournisseur_id IS NULL)
    FOR SHARE OF a,mp,n,call`,[lineId]);
  const row=match.rows[0];
  if (!row || row.rule?.stockUnit!==row.unit) return null;
  if (row.bar && row.unit.trim().toLowerCase()==="mm" && row.rule.form==="BAR") return row;
  if (row.bar===false && canonicalizeStockUnitCode(row.unit)==="u" && Number.isInteger(row.quantity) && isPrecutUnitRule(row.rule)) return row;
  return null;
}
