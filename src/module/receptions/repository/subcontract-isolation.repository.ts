import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { readSubcontractReceiptOrigin } from "./receipt-disposition-context.repository";
import { readReturnExits, remainingIsolation } from "./receipt-return-exits.repository";
import type { CreateNonConformityDispositionBodyDTO, PatchNonConformityBodyDTO } from "../../qualite/validators/qualite.validators";

type Tx = Pick<PoolClient, "query">;
type Scope = { id: string; lot_id: string | null; reception_ligne_id: string | null; status: string };
type Binding = Scope & {
  reference: string; of_id: number | null; of_operation_id: string | null; fournisseur_id: string | null;
  piece_technique_id: string | null; client_id: string | null; control_id: string | null;
};

// The isolated child lot is not the supplier's original lot, nor the lot
// produced by a customer concession. Locate it by its posted receipt, even
// when a different NC has been manually linked to the same lot.
async function postedIsolation(tx: Tx, lotId: string) {
  const { rows } = await tx.query<{ line_id: string; location_id: number; warehouse_id: string }>(
    `SELECT m.source_document_id AS line_id,ml.dst_emplacement_id::int AS location_id,ml.dst_magasin_id::text AS warehouse_id
       FROM public.stock_movement_lines ml JOIN public.stock_movements m ON m.id=ml.movement_id
       JOIN public.reception_processing_events q ON q.receipt_line_id=CASE
         WHEN m.source_document_id ~* '^[a-f0-9]{8}-([a-f0-9]{4}-){3}[a-f0-9]{12}$' THEN m.source_document_id::uuid END
         AND q.event_type='SUBCONTRACT_QUARANTINE_STOCK' AND q.details->>'lotId'=ml.lot_id::text
         AND q.details->>'movementId'=m.id::text AND q.details->>'nonConformityId' IS NOT NULL
      WHERE ml.lot_id=$1::uuid AND m.reason_code='SUBCONTRACT_QUARANTINE' AND m.movement_type='IN'
        AND m.source_document_type='RECEPTION_FOURNISSEUR' AND m.status='POSTED'
        AND NOT EXISTS(SELECT 1 FROM public.stock_movements rev WHERE rev.reversal_of_id=m.id AND rev.status='POSTED')
      LIMIT 2`, [lotId]);
  if (rows.length > 1) throw unmatched();
  return rows[0] ?? null;
}

function unmatched() {
  return new HttpError(409, "SUBCONTRACT_ISOLATION_ORIGIN",
    "Le lot ne correspond plus au retour isolé. Ouvrez la réception et vérifiez le départ et le lot d’origine.");
}

export async function assertNotIsolatedReturn(tx: Tx, lotId: string) {
  if (await postedIsolation(tx, lotId)) throw new HttpError(409, "SUBCONTRACT_ISOLATION_RELEASE",
    "Ce lot a été isolé au retour de sous-traitance. Ouvrez la non-conformité pour décider du rebut, du retour fournisseur ou d’une dérogation client.");
}

export async function readSupplierIsolation(tx: Tx, id: string, lineId: string | null, lotId: string | null) {
  if (!lineId || !lotId) return null;
  const origin = await readSubcontractReceiptOrigin(tx, id, lineId, lotId);
  if (!origin) return null;
  const exits = await readReturnExits(tx, lineId);
  const { remaining } = remainingIsolation(exits, origin.originId, origin.issueId, lotId, origin.isolatedQty);
  return { ...origin, remainingQty: remaining };
}

// Call after locking the NC. The same lock is held for an exit, its replay,
// a concession or the closing transition, including the legacy status API.
export async function assertSupplierNcTransition(tx: Tx, nc: Scope, status?: string) {
  if (!nc.reception_ligne_id || !nc.lot_id || (status !== "CLOSED" && status !== "CANCELLED")) return;
  const origin = await readSupplierIsolation(tx, nc.id, nc.reception_ligne_id, nc.lot_id);
  if (!origin) return;
  if (status === "CANCELLED") throw new HttpError(409, "SUBCONTRACT_ISOLATION_CANCEL",
    "Cette fiche justifie un isolement physique. Enregistrez la décision puis clôturez la fiche.");
  if (origin.remainingQty > 0) throw new HttpError(409, "SUBCONTRACT_ISOLATION_PENDING",
    "Il reste " + origin.remainingQty.toLocaleString("fr-FR") + " " + origin.unit + " en quarantaine. Ouvrez les dispositions pour traiter le solde avant la clôture.");
}

export async function assertSupplierNcPatch(tx: Tx, nc: Binding, patch: PatchNonConformityBodyDTO["patch"]) {
  if (!nc.reception_ligne_id || !nc.lot_id) return;
  const keys = ["reference", "of_id", "of_operation_id", "fournisseur_id", "lot_id", "reception_ligne_id",
    "piece_technique_id", "client_id", "control_id"] as const;
  if (keys.some(key => patch[key] !== undefined && patch[key] !== nc[key])
    && await readSubcontractReceiptOrigin(tx, nc.id, nc.reception_ligne_id, nc.lot_id)) {
    throw new HttpError(409, "SUBCONTRACT_ISOLATION_LINKED",
      "La réception fixe l’origine de ces pièces. Conservez les références de la fiche et modifiez le constat ou la décision.");
  }
  await assertSupplierNcTransition(tx, nc, patch.status);
}

export async function assertSupplierDisposition(tx: Tx, nc: Scope, decision: CreateNonConformityDispositionBodyDTO) {
  if (!nc.lot_id) return null;
  const posted = await postedIsolation(tx, nc.lot_id);
  if (!posted) return null;
  if (posted.line_id !== nc.reception_ligne_id) throw unmatched();
  const origin = await readSupplierIsolation(tx, nc.id, nc.reception_ligne_id, nc.lot_id);
  if (!origin) throw unmatched();
  if (nc.status === "CANCELLED" || nc.status === "CLOSED" || origin.remainingQty === 0)
    throw new HttpError(409, "SUBCONTRACT_ISOLATION_SETTLED", "Cet écart est déjà traité. Consultez les dispositions enregistrées.");
  const type = decision.disposition_type;
  if (type === "HOLD") throw new HttpError(409, "SUBCONTRACT_ISOLATION_HELD",
    "Ces pièces sont déjà en quarantaine. Choisissez la décision à prendre pour les pièces isolées.");
  if (type === "RELEASE" || type === "USE_AS_IS") throw new HttpError(409, "SUBCONTRACT_ISOLATION_RELEASE",
    "Pour utiliser ces pièces, rattachez une dérogation avec l’accord du client à la non-conformité.");
  const movement = type === "SCRAP" || type === "RETURN_SUPPLIER";
  if (movement || decision.qty != null) {
    if (decision.qty == null || !Number.isSafeInteger(decision.qty) || decision.qty <= 0 || decision.qty > origin.remainingQty)
      throw new HttpError(422, "SUBCONTRACT_ISOLATION_QUANTITY", "Saisissez un nombre entier de pièces, dans la limite du solde isolé.");
    if (decision.unite?.trim().toLowerCase() !== origin.unit.trim().toLowerCase())
      throw new HttpError(422, "SUBCONTRACT_ISOLATION_UNIT", "Conservez l’unité de la réception pour cette décision.");
  }
  if (!movement) return null;
  if ((decision.src_magasin_id != null && decision.src_magasin_id !== posted.warehouse_id)
    || (decision.src_emplacement_id != null && decision.src_emplacement_id !== posted.location_id)) throw unmatched();
  return { magasin_id: posted.warehouse_id, emplacement_id: posted.location_id };
}
