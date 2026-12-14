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
    values.push(`%${query.q}%`);
    conditions.push(`(p.code_piece ILIKE $${values.length} OR p.designation ILIKE $${values.length})`);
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
        v.version_interne::int AS version_interne, v.statut, v.plan_reference,
        v.date_application::text AS date_application, v.date_effet::text AS date_effet,
        v.raison_changement, v.updated_at::text AS updated_at
     FROM public.piece_technique_versions v
     JOIN public.pieces_techniques p ON p.id = v.piece_technique_id
     WHERE v.piece_technique_id = $1::uuid
       AND p.deleted_at IS NULL
     ORDER BY v.version_interne DESC NULLS LAST, v.updated_at DESC, v.id DESC`,
    [pieceId],
  );
  return { items: result.rows };
}

const storedBatches = z.array(z.object({
  pieces: z.number().int().positive().safe(), copies: z.number().int().min(1).max(250),
  lane: z.enum(["FREE", "DELIVERY", "ASSEMBLY"]).nullable(),
  affaire_id: z.number().int().positive().optional(),
})).nonempty();

type SavedLabelPlan = {
  batches: z.infer<typeof storedBatches>;
  unit: string | null;
  quantity: number;
  affairs: Array<{ affaire_id: number; reference: string }>;
};

export type ReceiptStockReference = {
  receipt_labels?: SavedLabelPlan;
  lot_id: string;
  lot_code: string;
  client_code: string | null;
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
    lot_id: string; lot_code: string; treatment_code?: string | null;
    unit: string | null; label_batches: unknown;
    printable: boolean; quantity: number;
  }>(
    `SELECT receipt.lot_id::text AS lot_id, lot.lot_code,
            (SELECT parent.lot_code FROM public.stock_lot_genealogy_edges edge
              JOIN public.lots parent ON parent.id=edge.parent_lot_id
              JOIN public.reception_fournisseur_lignes line ON line.lot_id=parent.id
              JOIN public.reception_processing_events ev ON ev.receipt_line_id=line.id
                AND ev.event_type='SUBCONTRACT_FINISHED_STOCK' AND ev.details->>'productionReceiptId'=receipt.id::text
              WHERE edge.child_lot_id=receipt.lot_id AND edge.operation_type='TRANSFORM'
              ORDER BY ev.created_at DESC LIMIT 1) AS treatment_code,
       receipt.result_payload->'label_batches' AS label_batches,
       receipt.request_payload->>'unite' AS unit, receipt.qty_ok::float8 AS quantity,
       (receipt.quality_status='LIBERE' AND lot.lot_status='LIBERE'
         AND movement.status='POSTED' AND movement.movement_type='IN'
         AND receipt.qty_ok>0
         AND NOT EXISTS (SELECT 1 FROM public.stock_movements reversal
                         WHERE reversal.reversal_of_id=movement.id AND reversal.status='POSTED')
         AND receipt.qty_ok <= (SELECT SUM(b.qty_total) FROM public.stock_batches b
                               WHERE b.lot_id=receipt.lot_id)) AS printable
     FROM public.of_receipts receipt
     JOIN public.stock_movements movement ON movement.id=receipt.stock_movement_id
     JOIN public.lots lot ON lot.id = receipt.lot_id
     WHERE receipt.stock_movement_id = $1::uuid
       AND receipt.of_id = $2::bigint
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
    lot_id: linked.lot_id,
    lot_code: linked.lot_code,
    client_code: row.client_code,
    article_reference: row.article_reference,
    piece_indice: row.piece_indice,
    article_designation: row.article_designation,
    of_references: row.of_references,
    mp_references: row.mp_references,
    tr_references: linked.treatment_code
      ? Array.from(new Set([linked.treatment_code, ...row.tr_references.filter(code=>code.trim() && code!=="—")]))
      : row.tr_references,
  };
}
