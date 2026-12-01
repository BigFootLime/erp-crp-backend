import type { PoolClient } from "pg";
import { z } from "zod";
import { HttpError } from "../../utils/httpError";
import { readBlob } from "../ged/services/ged-vault.service";
import { readSubcontractPlanTx, type FrozenSubcontractPlan } from "./subcontract-plan.repository";

type Db = Pick<PoolClient, "query">;
export type MaterialProvider = "CRP" | "SUPPLIER";
export type SubcontractServiceProof = {
  lineId: string;
  position: number;
  materialProvider: MaterialProvider;
  plan: FrozenSubcontractPlan;
};

const planSchema = z.object({
  documentId: z.string().guid(), versionId: z.string().guid(), pieceVersionId: z.string().guid(),
  filename: z.string().min(1), sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const serviceSchema = z.object({
  lineId: z.string().guid(), position: z.number().int().positive(),
  materialProvider: z.enum(["CRP", "SUPPLIER"]), plan: planSchema,
});

export function parseSubcontractServiceProof(value: unknown): SubcontractServiceProof[] {
  if (value === undefined) return [];
  const parsed = z.array(serviceSchema).safeParse(value);
  if (!parsed.success) throw new HttpError(409, "SUBCONTRACT_ORDER_EVIDENCE_INVALID",
    "Le dossier de sous-traitance du bon est incomplet. Régénérez le bon avant l’envoi.");
  return parsed.data;
}

export async function readSubcontractPurchaseEvidenceTx(tx: Db, orderId: string, strict: boolean): Promise<SubcontractServiceProof[]> {
  const { rows } = await tx.query<{
    lineId: string; position: number; materialProvider: MaterialProvider;
    pieceVersionId: string; planVersionId: string | null; pinnedPlan: unknown;
    ofPieceVersionId: string | null; operationId: string | null; canonical: boolean;
  }>(
    `SELECT l.id::text AS "lineId",l.position::int,
      COALESCE(origin.preparation_snapshot->>'materialProvider',d.material_provider) AS "materialProvider",
      d.piece_technique_version_id::text AS "pieceVersionId",d.plan_document_version_id::text AS "planVersionId",
      origin.preparation_snapshot->'plan' AS "pinnedPlan",
      origin.operation_id::text AS "operationId",ofx.piece_technique_version_id::text AS "ofPieceVersionId",(a.code LIKE 'ST-%') AS canonical
    FROM public.commande_fournisseur_ligne l JOIN public.articles a ON a.id=l.article_id
    JOIN public.article_subcontract_definition d ON d.article_id=a.id
    LEFT JOIN public.subcontract_purchase_origins origin ON origin.line_id=l.id
    LEFT JOIN public.ordres_fabrication ofx ON ofx.id=l.of_id
    WHERE l.commande_id=$1::uuid AND l.type='SOUS_TRAITANCE' AND l.statut_ligne='ACTIVE'
    ORDER BY l.position,l.id`, [orderId],
  );
  const proofs: SubcontractServiceProof[] = [];
  for (const row of rows) {
    if (!row.pinnedPlan && !row.planVersionId && !row.canonical) continue;
    if (row.canonical && (!row.ofPieceVersionId || !row.operationId)) {
      if (!strict) continue;
      throw new HttpError(409, "SUBCONTRACT_ORDER_OPERATION_REQUIRED",
        "Préparez cette prestation depuis l’OF pour figer l’indice, la phase et la provenance avant l’envoi.");
    }
    if (row.ofPieceVersionId && row.ofPieceVersionId !== row.pieceVersionId && !row.pinnedPlan) {
      if (!strict) continue;
      throw new HttpError(422, "SUBCONTRACT_ORDER_REVISION_MISMATCH",
        "L’indice de la prestation et l’indice figé de l’OF doivent correspondre.");
    }
    const pinned = planSchema.safeParse(row.pinnedPlan);
    const pieceVersionId = pinned.success ? pinned.data.pieceVersionId : row.pieceVersionId;
    const versionId = pinned.success ? pinned.data.versionId : row.planVersionId;
    if (!versionId) {
      if (!strict) continue;
      throw new HttpError(422, "SUBCONTRACT_PLAN_REQUIRED", "Joignez le plan PDF exact de la prestation avant la préparation du bon.");
    }
    const { storageKey: _storageKey, ...plan } = await readSubcontractPlanTx(tx, {
      pieceVersionId, versionId, ...(pinned.success ? { frozenSha256: pinned.data.sha256 } : {}),
    });
    proofs.push({ lineId: row.lineId, position: row.position, materialProvider: row.materialProvider, plan });
  }
  return proofs;
}

export async function readSubcontractAttachments(tx: Db, value: unknown) {
  const proofs = parseSubcontractServiceProof(value);
  const attachments = [];
  const processed = new Set<string>();
  for (const { plan } of proofs) {
    if (processed.has(plan.versionId)) continue;
    processed.add(plan.versionId);
    const stored = await readSubcontractPlanTx(tx, {
      pieceVersionId: plan.pieceVersionId, versionId: plan.versionId, frozenSha256: plan.sha256,
    });
    if (stored.documentId !== plan.documentId) throw new HttpError(409, "SUBCONTRACT_ORDER_PLAN_CHANGED",
      "Le plan figé ne correspond plus au bon. Vérifiez le dossier de sous-traitance.");
    const content = await readBlob(stored.storageKey, plan.sha256);
    attachments.push({ filename: plan.filename, content, contentType: "application/pdf" });
  }
  return attachments;
}
