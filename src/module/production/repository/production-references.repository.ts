import { receiptStillIntactSql } from "./receipt-print-safety";
import { z } from "zod";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { listConsolidatedInventorySVC } from "../../stock/services/stock.service";
import type { ProductionReferenceListQuery } from "../validators/production-references.validators";
import { CLIENT_CODE_ORDER_SQL, CLIENT_CODE_SQL } from "../../client/repository/client-code.sql";

export type ReferenceOption = { value: string; label: string };
export type ProductionPieceReference = { id: string; code_piece: string; designation: string };
export type ProductionPieceVersionReference = {
  id: string;
  indice: string;
  indice_externe_original: string | null;
  version_interne: number | null;
  statut: "BROUILLON" | "EN_VALIDATION" | "APPLICABLE" | "OBSOLETE";
  plan_reference: string | null;
  date_application: string | null;
  date_effet: string | null;
  raison_changement: string | null;
  updated_at: string;
};

export async function repoListProductionReferenceClients(query: ProductionReferenceListQuery): Promise<{ items: ReferenceOption[] }> {
  const values: unknown[] = [];
  const conditions = ["TRUE"];
  if (query.q) {
    values.push(`%${query.q}%`);
    conditions.push(`(c.company_name ILIKE $${values.length} OR ${CLIENT_CODE_SQL} ILIKE $${values.length})`);
  }
  values.push(query.limit);
  const result = await pool.query<{ value: string; label: string }>(
    `SELECT c.client_id::text AS value,
      CASE WHEN ${CLIENT_CODE_SQL} IS NULL THEN c.company_name
        ELSE c.company_name || ' (' || ${CLIENT_CODE_SQL} || ')' END AS label
     FROM public.clients c
     WHERE ${conditions.join(" AND ")}
     ORDER BY ${CLIENT_CODE_ORDER_SQL}
     LIMIT $${values.length}`,
    values,
  );
  return { items: result.rows };
}

export async function repoListProductionReferencePieces(query: ProductionReferenceListQuery): Promise<{ items: ProductionPieceReference[] }> {
  const values: unknown[] = [];
  const conditions = ["p.deleted_at IS NULL"];
  if (query.client_id) {
    values.push(query.client_id);
    conditions.push(`p.client_id = $${values.length}`);
  }
  if (query.q) {
    values.push(query.q);
    const term = "$" + values.length;
    const matches = [
      `strpos(lower(p.code_piece), lower(${term})) > 0`,
      `strpos(lower(p.designation), lower(${term})) > 0`,
    ];
    // Keep references as text, including leading zeroes. Never normalize a
    // separator-only search into a match on the entire catalogue.
    const compact = query.q.replace(/[-\s]+/g, "");
    if (compact) {
      values.push(compact);
      const key = "$" + values.length;
      matches.push(`strpos(lower(regexp_replace(p.code_piece, '[-[:space:]]+', '', 'g')), lower(${key})) > 0`);
      if (query.client_id) {
        matches.push(`EXISTS (
          SELECT 1 FROM public.articles a
          WHERE a.id = p.article_id AND a.is_active AND a.archived_at IS NULL
            AND (a.piece_technique_id IS NULL OR a.piece_technique_id = p.id)
            AND lower(regexp_replace(a.code, '[-[:space:]]+', '', 'g')) = lower(${key})
        )`);
      }
    }
    conditions.push(`(${matches.join(" OR ")})`);
  }
  values.push(query.limit);
  const result = await pool.query<ProductionPieceReference>(
    `SELECT p.id::text AS id, p.code_piece, p.designation
     FROM public.pieces_techniques p
     WHERE ${conditions.join(" AND ")}
     ORDER BY p.code_piece ASC, p.id ASC
     LIMIT $${values.length}`,
    values,
  );
  return { items: result.rows };
}

export async function repoListProductionReferencePieceVersions(pieceId: string): Promise<{ items: ProductionPieceVersionReference[] }> {
  const result = await pool.query<ProductionPieceVersionReference>(
    `SELECT v.id::text AS id, v.indice, v.indice_externe_original,
        v.version_interne::int AS version_interne, v.plan_version,v.sans_version,v.statut, v.plan_reference,
        v.date_application::text AS date_application, v.date_effet::text AS date_effet,
        v.raison_changement, v.updated_at::text AS updated_at
     FROM public.piece_technique_versions v
     JOIN public.pieces_techniques p ON p.id = v.piece_technique_id
     WHERE v.piece_technique_id = $1::uuid
       AND p.deleted_at IS NULL
     ORDER BY v.updated_at DESC, v.id DESC`,
    [pieceId],
  );
  return { items: result.rows };
}

const storedBatches = z.array(z.object({
  pieces: z.number().positive().finite(), copies: z.number().int().min(1).max(250),
  lane: z.enum(["FREE", "DELIVERY", "ASSEMBLY"]).nullable(),
  affaire_id: z.number().int().positive().optional(),
}).refine(row => Number.isSafeInteger(row.pieces) ||
  (row.copies === 1 && row.lane === null && !row.affaire_id))).nonempty();

type SavedLabelPlan = {
  batches: z.infer<typeof storedBatches>;
  unit: string | null;
  quantity: number;
  affairs: Array<{ affaire_id: number; reference: string }>;
};

export type ReceiptStockReference = {
  stock_date?: string;
  receipt_labels?: SavedLabelPlan;
  quality_status?: string | null;
  printable?: boolean;
  lot_id: string;
  lot_code: string;
  client_code: string | null;
  article_code?: string;
  article_reference: string | null;
  piece_indice: string | null;
  article_designation: string;
  of_references: string[];
  mp_references: string[];
  tr_references: string[];
};

export async function repoGetReceiptStockReference(params: { ofId: number; movementId: string }): Promise<ReceiptStockReference> {
  // Prove the production boundary before reading Stock: a caller cannot obtain
  // a general lot projection by supplying an unrelated movement identifier.
  const receipt = await pool.query<{
    stock_date?: string; lot_id: string; lot_code: string; treatment_code?: string | null;
    unit: string | null; label_batches: unknown;
    printable: boolean; quantity: number;
    frozen_reference?: string | null; frozen_index?: string | null;
    quality_status: string | null; of_number: string | null;
  }>(
    `SELECT source.*,
            COALESCE(NULLIF(trim(frozen.plan_reference), ''), item.code) AS frozen_reference,
            frozen.indice AS frozen_index
       FROM (
     SELECT receipt.lot_id::text AS lot_id, lot.lot_code, to_char(movement.posted_at AT TIME ZONE 'Europe/Paris','DD/MM/YYYY') AS stock_date,
            (SELECT parent.lot_code FROM public.stock_lot_genealogy_edges edge
              JOIN public.lots parent ON parent.id=edge.parent_lot_id
              JOIN public.reception_fournisseur_lignes line ON line.lot_id=parent.id
              JOIN public.reception_processing_events ev ON ev.receipt_line_id=line.id
                AND ev.event_type='SUBCONTRACT_FINISHED_STOCK' AND ev.details->>'productionReceiptId'=receipt.id::text
              WHERE edge.child_lot_id=receipt.lot_id AND edge.operation_type='TRANSFORM'
              ORDER BY ev.created_at DESC LIMIT 1) AS treatment_code,
       receipt.quality_status::text AS quality_status, fabrication.numero::text AS of_number,
       receipt.result_payload->'label_batches' AS label_batches,
       COALESCE(NULLIF(trim(receipt.request_payload->>'unite'),''),ml.unite) AS unit, receipt.qty_ok::float8 AS quantity,
       (receipt.quality_status IN ('LIBERE','QUARANTAINE','BLOQUE') AND lot.lot_status::text=receipt.quality_status::text
         AND movement.status='POSTED' AND movement.movement_type='IN'
         AND receipt.qty_ok>0 AND receipt.qty_ok=movement.qty
         AND NOT EXISTS (SELECT 1 FROM public.stock_movements reversal
                         WHERE reversal.reversal_of_id=movement.id AND reversal.status='POSTED')
         AND ${receiptStillIntactSql("movement")}) AS printable
     FROM public.of_receipts receipt
     JOIN public.ordres_fabrication fabrication ON fabrication.id=receipt.of_id
     JOIN public.stock_movements movement ON movement.id=receipt.stock_movement_id
     JOIN public.lots lot ON lot.id = receipt.lot_id
     JOIN public.stock_movement_lines ml ON ml.movement_id=movement.id AND ml.lot_id=lot.id
       AND ml.article_id=lot.article_id AND ml.qty=receipt.qty_ok
     WHERE receipt.stock_movement_id = $1::uuid
       AND receipt.of_id = $2::bigint
     UNION ALL
     -- An isolated treatment return is not an OF receipt. Its own posted
     -- movement must match this OF, the original dispatch and the isolated lot.
     SELECT lot.id::text, lot.lot_code, to_char(m.posted_at AT TIME ZONE 'Europe/Paris','DD/MM/YYYY'), treatment.lot_code,
            'QUARANTAINE'::text, fabrication.numero::text, q.details#>'{quarantineLabels,batches}',
            ml.unite, ml.qty::float8,
            (lot.lot_status='QUARANTAINE' AND ml.qty>0
             AND NOT EXISTS (SELECT 1 FROM public.stock_movements reversal
                             WHERE reversal.reversal_of_id=m.id AND reversal.status='POSTED')
             AND ${receiptStillIntactSql("m")})
       FROM public.stock_movements m
       JOIN public.stock_movement_lines ml ON ml.movement_id=m.id AND ml.qty=m.qty
       JOIN public.lots lot ON lot.id=ml.lot_id AND lot.article_id=ml.article_id
       JOIN public.reception_fournisseur_lignes source ON source.id::text=m.source_document_id
       JOIN public.lots treatment ON treatment.id=source.lot_id AND treatment.id<>lot.id
       JOIN public.reception_processing_events q ON q.receipt_line_id=source.id
         AND q.event_type='SUBCONTRACT_QUARANTINE_STOCK' AND q.details->>'destination'='QUARANTINE'
         AND q.details->>'movementId'=m.id::text AND q.details->>'lotId'=lot.id::text
         AND q.details->>'sourceLotId'=treatment.id::text AND q.details->'quantity'=to_jsonb(ml.qty)
       JOIN public.reception_subcontract_origins origin ON origin.receipt_line_id=source.id
         AND origin.id::text=q.details->>'originId' AND origin.issue_event_id::text=q.details->>'sourceIssueId'
       JOIN public.subcontract_work_packages p ON p.id=origin.package_id
         AND p.supplier_order_line_id=source.commande_fournisseur_ligne_id
       JOIN public.of_operations op ON op.id=p.of_operation_id
       JOIN public.ordres_fabrication fabrication ON fabrication.id=op.of_id
      WHERE m.id=$1::uuid AND op.of_id=$2::bigint AND m.status='POSTED' AND m.movement_type='IN'
        AND m.source_document_type='RECEPTION_FOURNISSEUR' AND m.reason_code='SUBCONTRACT_QUARANTINE'
     ) source
     JOIN public.lots label_lot ON label_lot.id=source.lot_id::uuid
     JOIN public.articles item ON item.id=label_lot.article_id
     JOIN public.ordres_fabrication label_of ON label_of.id=$2::bigint
     LEFT JOIN public.piece_technique_versions frozen
       ON frozen.id=COALESCE(label_lot.piece_technique_version_id,
         CASE WHEN item.piece_technique_id=label_of.piece_technique_id THEN label_of.piece_technique_version_id END)
       AND frozen.piece_technique_id=item.piece_technique_id
     WHERE (label_lot.piece_technique_version_id IS NULL OR frozen.id IS NOT NULL)
       AND (item.piece_technique_id IS DISTINCT FROM label_of.piece_technique_id
         OR label_of.piece_technique_version_id IS NULL OR label_of.piece_technique_version_id=frozen.id)
     LIMIT 1`,
    [params.movementId, params.ofId],
  );
  const linked = receipt.rows[0];
  if (!linked) throw new HttpError(404, "OF_RECEIPT_NOT_FOUND", "Réception introuvable pour cet OF.");

  // The stock read model remains the source of truth for article/customer and
  // traceability references. Match the immutable lot UUID afterwards; the lot
  // code is only the bounded search criterion accepted by that existing API.
  const inventory = await listConsolidatedInventorySVC({
    lot: linked.lot_code,
    page: 1,
    pageSize: 200,
    sortBy: "article_code",
    sortDir: "asc",
  });
  const row = inventory.items.find((item) => item.lot_id === linked.lot_id);
  if (!row) throw new HttpError(404, "OF_RECEIPT_STOCK_REFERENCE_NOT_FOUND", "Référence stock indisponible pour cette réception.");

  // Reopen the stored dispatch. A later modification of the PT, a stock
  // consolidation or a new receipt on the same lot cannot change its bags.
  let saved: SavedLabelPlan | undefined;
  const parsed = storedBatches.safeParse(linked.label_batches);
  if (linked.printable && parsed.success &&
      (linked.quality_status === "LIBERE" || parsed.data.every(batch => !batch.lane && !batch.affaire_id)) &&
      (parsed.data.every(batch => Number.isSafeInteger(batch.pieces)) ||
        ((linked.quality_status === "QUARANTAINE" || linked.quality_status === "BLOQUE") && parsed.data.length === 1)) &&
      parsed.data.reduce((n, batch) => n + batch.pieces * batch.copies, 0) === linked.quantity) {
    const ids = [...new Set(parsed.data.flatMap(batch => batch.affaire_id ? [batch.affaire_id] : []))];
    const affairs = ids.length ? (await pool.query<SavedLabelPlan["affairs"][number]>(
      `SELECT id::int AS affaire_id, reference FROM public.affaire
        WHERE id=ANY($1::bigint[]) AND reference IS NOT NULL ORDER BY id`, [ids],
    )).rows : [];
    if (affairs.length === ids.length)
      saved = { batches: parsed.data, unit: linked.unit, quantity: linked.quantity, affairs };
  }
  return {
    ...(saved ? { receipt_labels: saved } : {}),
    ...(linked.quality_status !== undefined ? { quality_status: linked.quality_status, printable: linked.printable === true } : {}),
    lot_id: linked.lot_id,
    lot_code: linked.lot_code,
    ...(linked.stock_date && {stock_date:linked.stock_date}),
    client_code: row.client_code,
    ...(row.article_code && {article_code:row.article_code}),
    article_reference: linked.frozen_reference === undefined ? row.article_reference : linked.frozen_reference,
    piece_indice: linked.frozen_index === undefined ? row.piece_indice : linked.frozen_index,
    article_designation: row.article_designation,
    of_references: linked.quality_status === "QUARANTAINE" && linked.of_number ? [linked.of_number] : row.of_references,
    mp_references: row.mp_references,
    tr_references: linked.treatment_code
      ? Array.from(new Set([linked.treatment_code, ...row.tr_references.filter(code => code.trim() && !/^[-—]$/.test(code.trim()))]))
      : row.tr_references,
  };
}
