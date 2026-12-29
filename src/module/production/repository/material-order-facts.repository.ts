import { frozenPurchasesSql } from './frozen-purchases.sql';
import { readOrderRows } from './of-scoped-rows.repository';
import type { DossierDb } from './of-dossier.repository';
import type { MaterialRequirements, DebitRule } from '../domain/of-material';
import { effectivePreparationVersionSql } from './effective-preparation-version.sql';

type NeedRow={id:string;source_ref:string;designation:string;technical_version_id:string;technical_hash:string;operation_id:string|null;article_id:string|null;required_qty:number;unit:string|null;supply_mode:"PURCHASE"|"CUSTOMER";requirements:MaterialRequirements;specification_reviewed_at:string|null;debit_rule:DebitRule|null;allow_partial:boolean;supplier_id:string|null;destination_id:string|null;row_version:number;superseded_at:string|null};

export async function readMaterialOrderFactsTx(tx: DossierDb, ids: readonly number[]) {
  const of = await readOrderRows(tx, ids, id => `SELECT ${effectivePreparationVersionSql("o")}::text AS revision,o.technical_snapshot_sha256 AS hash,o.client_id,o.technical_preparation,
    o.technical_snapshot->'operations' AS frozen_operations,
    NOT (o.technical_snapshot_sha256 IS NOT NULL) AND EXISTS(
      SELECT 1 FROM public.pieces_techniques_achats purchase
      JOIN public.article_subcontract_definition outsourced ON outsourced.article_id=purchase.article_id
      JOIN public.articles article ON article.id=outsourced.article_id
      WHERE purchase.piece_technique_version_id=${effectivePreparationVersionSql("o")} AND purchase.type_achat IN ('SOUS_TRAITANCE','TRAITEMENT')
        AND outsourced.piece_technique_id=o.piece_technique_id AND outsourced.material_provider='SUPPLIER' AND article.code LIKE 'ST-%'
    ) AS supplier_draft,
    COALESCE(${frozenPurchasesSql("o")},
      (SELECT jsonb_agg(to_jsonb(p)) FROM public.pieces_techniques_achats p WHERE p.piece_technique_id=o.piece_technique_id AND p.piece_technique_version_id=${effectivePreparationVersionSql("o")}),'[]'::jsonb) AS purchases
    FROM public.ordres_fabrication o WHERE o.id=${id}`);
  const saved = await readOrderRows<NeedRow>(tx, ids, id => `SELECT * FROM public.of_material_needs WHERE of_id=${id} AND need_kind='MATIERE' ORDER BY created_at,id`);
  const destinations = await readOrderRows<{source_need_id:string;target_need_id:string}>(tx, ids, id => `SELECT source_need_id::text,target_need_id::text FROM public.v_of_material_need_destinations WHERE of_id=${id}`);
  const reconciliations = await readOrderRows<{id:string;previous_need_id:string;target_need_id:string|null;disposition:'CARRY'|'KEEP_SEPARATE';reason:string;created_at:string;actor:string;reviewed_snapshot:Record<string,unknown>}>(tx, ids, id => `SELECT r.*,r.created_at::text,u.username AS actor FROM public.of_material_revision_resolutions r JOIN public.users u ON u.id=r.created_by WHERE r.of_id=${id} ORDER BY r.created_at,r.id`);
  const debitAdjustments = await readOrderRows<{need_id:string;adjustment:number;good:number}>(tx, ids, id => `SELECT s.need_id::text,
    COALESCE(sum(s.yield_good),0)::float8 AS good,
    sum(COALESCE(s.actual_qty,abs(m.qty))-COALESCE(s.planned_qty,abs(m.qty)))::float8 AS adjustment
    FROM public.production_material_debit_sources s JOIN public.production_material_debits d ON d.id=s.debit_id
    JOIN public.stock_movements m ON m.id=s.stock_movement_id WHERE d.of_id=${id} GROUP BY s.need_id`);
  const reservations = await readOrderRows<{
    id: string; material_need_id: string | null; cut_source_ref: string | null; cut_version_id: string | null;
    article_id: string; qty_reserved: number; qty_consumed: number; status: string; row_version: number;
    lot_id: string | null; stock_batch_id: string | null; unexpired: boolean; replaceable: boolean;
    receipt_bound: boolean; lot_status: string | null; lot_code: string | null;
  }>(tx, ids, id => `SELECT r.id::text,r.material_need_id::text,to_jsonb(r)->>'cut_source_ref' AS cut_source_ref,to_jsonb(r)->>'cut_version_id' AS cut_version_id,r.article_id::text,r.qty_reserved::float8,r.qty_consumed::float8,r.status,r.row_version,r.lot_id::text,
    r.stock_batch_id::text,(r.expires_at IS NULL OR r.expires_at>now()) AS unexpired,
    (r.source_type='OF' AND r.of_id=${id} AND r.lot_id IS NOT NULL AND r.stock_batch_id IS NOT NULL AND COALESCE(r.qty_consumed,0)=0 AND COALESCE(r.qty_prepared,0)=0
      AND r.of_component_requirement_id IS NULL
      AND NOT EXISTS(SELECT 1 FROM public.of_customer_material_receipt_transfers t WHERE t.reservation_id=r.id)
      AND NOT EXISTS(SELECT 1 FROM public.production_consolidation_material_holds h WHERE h.producer_reservation_id=r.id)
      AND NOT EXISTS(SELECT 1 FROM public.production_consolidation_material_transfers t WHERE t.reservation_id=r.id)
    ) AS replaceable,
    EXISTS(SELECT 1 FROM public.of_material_receipt_transfers t WHERE t.reservation_id=r.id) AS receipt_bound,
    l.lot_status,l.lot_code FROM public.stock_reservations r LEFT JOIN public.lots l ON l.id=r.lot_id
    WHERE(r.of_id=${id} OR(r.source_type='OF' AND r.source_id=${id}::text)) AND(r.status IN ('ACTIVE','CONSUMED') OR r.qty_consumed>0)
      AND(r.status='CONSUMED' OR r.qty_consumed>0 OR r.expires_at IS NULL OR r.expires_at>now()) ORDER BY r.created_at,r.id`);
  // Receipt quantities are allocated in stable order, once per physical receipt.
  const promises = await readOrderRows<{
    id: string; line_id: string; material_need_id: string | null; besoin_ref: string | null; assigned: number;
    command_id: string; code: string; statut: string; ordered_at: string; lead_days: number | null;
    due: string | null; article_id: string; unite: string; updated_at: string; purchase_unit: string;
    coefficient: number; owner_client_id: string | null; destination_id: string | null; received: number; transferred: number;
  }>(tx, ids, id => `WITH allocations AS(
    SELECT b.*,(CASE WHEN b.besoin_type='OF_MATERIAL' THEN b.quantite_couverte ELSE b.quantite_couverte*COALESCE(pl.coef_conversion,1) END) AS stock_assigned,
      sum(CASE WHEN b.besoin_type='OF_MATERIAL' THEN b.quantite_couverte ELSE b.quantite_couverte*COALESCE(pl.coef_conversion,1) END) OVER(PARTITION BY b.ligne_id ORDER BY b.created_at,b.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS earlier
    FROM public.commande_fournisseur_ligne_besoin b JOIN public.commande_fournisseur_ligne pl ON pl.id=b.ligne_id WHERE NOT b.annule)
    SELECT b.id::text,b.ligne_id::text AS line_id,b.material_need_id::text,b.besoin_ref,b.stock_assigned::float8 AS assigned,c.id::text AS command_id,c.code,c.statut,
      c.created_at::text AS ordered_at,l.delai_jours AS lead_days,
      COALESCE(l.date_promesse,c.date_promesse)::text AS due,l.article_id::text,COALESCE(l.unite_stock,l.unite) AS unite,l.updated_at::text,
      l.unite AS purchase_unit,COALESCE(l.coef_conversion,1)::float8 AS coefficient,m.client_proprietaire_id AS owner_client_id,
      COALESCE(l.magasin_id,c.magasin_livraison_id)::text AS destination_id,
      LEAST(b.stock_assigned,GREATEST(0,COALESCE(r.received,0)-COALESCE(b.stock_receipt_offset,b.earlier,0)))::float8 AS received,
      COALESCE(t.transferred,0)::float8 AS transferred
    FROM allocations b JOIN public.commande_fournisseur_ligne l ON l.id=b.ligne_id JOIN public.commande_fournisseur c ON c.id=l.commande_id
    LEFT JOIN public.articles_matiere m ON m.article_id=l.article_id
    LEFT JOIN LATERAL(SELECT sum(rl.qty_received*COALESCE(rl.stock_conversion_coef,l.coef_conversion,1)) AS received FROM public.reception_fournisseur_lignes rl
      JOIN public.receptions_fournisseurs rh ON rh.id=rl.reception_id WHERE rl.commande_fournisseur_ligne_id=l.id AND rh.status<>'CANCELLED') r ON true
    LEFT JOIN LATERAL(SELECT sum(sr.qty_reserved) AS transferred FROM public.of_material_receipt_transfers t JOIN public.stock_reservations sr ON sr.id=t.reservation_id WHERE t.purchase_need_id=b.id) t ON true
    WHERE b.besoin_of_id=${id} AND c.statut<>'ANNULEE' AND l.statut_ligne<>'ANNULEE' ORDER BY b.created_at,b.id`);
  return (id: number) => ({
    of: of(id)[0],
    saved: saved(id),
    destinations: destinations(id),
    reconciliations: reconciliations(id),
    debitAdjustments: debitAdjustments(id),
    reservations: reservations(id),
    promises: promises(id),
  });
}
