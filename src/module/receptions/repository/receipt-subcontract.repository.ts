import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { consumableCommand } from "../../production/repository/consumable-command.repository";
import type { AuditContext } from "./receptions.repository";
import { processingEvent } from "./receipt-processing.repository";
import { assertTreatmentReceiptDocuments } from "./receipt-subcontract-documents";
import { subcontractReturnOrderLineSql } from "./treatment-receipt-access";
import { returnAlreadyRegistered } from "../../subcontract/subcontract-return-receipt";
import { pinnedCrpSubcontractSql } from "../../subcontract/subcontract-issue-scope";
import { assertSubcontractReturnVerified } from "../../subcontract/subcontract-return-proof.repository";
type Queryable = Pick<PoolClient, "query">;
// Same stable ordering as the operator controls and the return transfer.
const issueSequence = `(SELECT count(*)::int FROM public.subcontract_work_package_ledger prior
  WHERE prior.package_id=i.package_id AND prior.event_type='ISSUE'
    AND (prior.created_at,prior.id)<=(i.created_at,i.id)) AS issue_sequence`;

export async function readReceiptSubcontract(tx: Queryable, lineId: string) {
  const context = (
    await tx.query<{
      tracked_return: boolean | null;
      lot_id: string | null;
      line_id: string | null;
      supplier_material: boolean;
      crp_material: boolean;
      has_dispatch: boolean;
      order_id: string | null;
      order_code: string | null;
      canonical_of_id: number | null;
      canonical_phase: number | null;
      supplier_accepted: boolean;
    }>(
      `SELECT ${subcontractReturnOrderLineSql("cl")} AS tracked_return,l.lot_id::text,cl.id::text AS line_id,co.id::text AS order_id,co.code AS order_code,
       ${pinnedCrpSubcontractSql("cl.id","op.id")} AS crp_material,
       origin.of_id::int AS canonical_of_id,op.phase::int AS canonical_phase,
       EXISTS(SELECT 1 FROM public.subcontract_work_packages p
         JOIN public.subcontract_work_package_ledger e ON e.package_id=p.id AND e.event_type='ISSUE'
         WHERE p.supplier_order_line_id=cl.id) AS has_dispatch,
       EXISTS(SELECT 1 FROM public.subcontract_purchase_origins origin WHERE origin.line_id=cl.id
         AND origin.preparation_snapshot->>'materialProvider'='SUPPLIER') AS supplier_material,
       EXISTS(SELECT 1 FROM public.subcontract_supplier_receipt_proofs proof WHERE proof.receipt_line_id=l.id) AS supplier_accepted
       FROM public.reception_fournisseur_lignes l LEFT JOIN public.commande_fournisseur_ligne cl ON cl.id=l.commande_fournisseur_ligne_id
       LEFT JOIN public.commande_fournisseur co ON co.id=cl.commande_id
       LEFT JOIN public.subcontract_purchase_origins origin ON origin.line_id=cl.id
       LEFT JOIN public.of_operations op ON op.id=origin.operation_id AND op.of_id=origin.of_id
       WHERE l.id=$1::uuid`,
      [lineId],
    )
  ).rows[0];
  if (!context?.tracked_return) return null;
  const order = context.order_id ? { orderId: context.order_id } : {};
  if (context.supplier_material) return {...order,required:true,linked:context.supplier_accepted,
    supplierMaterial:true as const,crpMaterial:undefined,links:[],options:[],returns:[]};
  const links = (
    await tx.query(
      `SELECT b.id::text,b.package_id::text,b.return_event_id::text,b.issue_event_id::text,b.quantity::float8,
    i.lot_id::text AS source_lot_id,i.wip_predecessor_id::text,
    COALESCE(lot.lot_code,'Encours '||of_doc.numero||' · phase '||prev.phase::text) AS source_lot_code,
    p.of_operation_id::text,o.of_id,of_doc.numero AS of_number,o.phase::int AS phase,${issueSequence}
    FROM public.reception_subcontract_origins b JOIN public.subcontract_work_package_ledger i ON i.id=b.issue_event_id
      AND i.package_id=b.package_id AND i.event_type='ISSUE'
    LEFT JOIN public.lots lot ON lot.id=i.lot_id
    LEFT JOIN public.of_operations prev ON prev.id=i.wip_predecessor_id
    JOIN public.subcontract_work_packages p ON p.id=b.package_id
    JOIN public.of_operations o ON o.id=p.of_operation_id JOIN public.ordres_fabrication of_doc ON of_doc.id=o.of_id WHERE b.receipt_line_id=$1::uuid ORDER BY i.created_at,i.id`,
      [lineId],
    )
  ).rows;
  const options = (
    await tx.query(
      `SELECT p.id::text AS package_id,p.of_operation_id::text,o.of_id,of_doc.numero AS of_number,o.phase::int AS phase,p.unit,
    i.id::text AS issue_event_id,i.lot_id::text,i.wip_predecessor_id::text,
    COALESCE(lot.lot_code,'Encours '||of_doc.numero||' · phase '||prev.phase::text) AS lot_code,${issueSequence},
    (i.qty-COALESCE((SELECT sum(b.quantity) FROM public.reception_subcontract_origins b WHERE b.issue_event_id=i.id),0))::float8 AS available,
    (SELECT COALESCE(sum(e.qty) FILTER(WHERE e.event_type='ISSUE'),0)-COALESCE(sum(e.qty) FILTER(WHERE e.event_type='RETURN'),0) FROM public.subcontract_work_package_ledger e WHERE e.package_id=p.id)::float8 AS outstanding
    FROM public.subcontract_work_packages p JOIN public.of_operations o ON o.id=p.of_operation_id
    JOIN public.ordres_fabrication of_doc ON of_doc.id=o.of_id
    JOIN public.subcontract_work_package_ledger i ON i.package_id=p.id AND i.event_type='ISSUE'
    LEFT JOIN public.lots lot ON lot.id=i.lot_id
    LEFT JOIN public.of_operations prev ON prev.id=i.wip_predecessor_id AND prev.of_id=o.of_id
    WHERE p.supplier_order_line_id=$1::uuid AND p.status='SENT' ORDER BY i.created_at,i.id`,
      [context.line_id],
    )
  ).rows;
  const returns = (
    await tx.query<{
      id: string;
      lot_code: string;
      available: number;
      package_id: string;
      unit: string;
      lot_id: string;
      return_sequence: number;
      of_number: string;
      phase: number;
    }>(
      `SELECT e.id::text,e.lot_id::text,lot.lot_code,e.package_id::text,e.unit,
    (row_number() OVER (ORDER BY e.created_at,e.id))::int AS return_sequence,of_doc.numero AS of_number,o.phase::int AS phase,
    (e.qty-COALESCE((SELECT sum(b.quantity) FROM public.reception_subcontract_origins b WHERE b.return_event_id=e.id),0))::float8 AS available
    FROM public.subcontract_work_package_ledger e JOIN public.subcontract_work_packages p ON p.id=e.package_id JOIN public.lots lot ON lot.id=e.lot_id
    JOIN public.of_operations o ON o.id=p.of_operation_id JOIN public.ordres_fabrication of_doc ON of_doc.id=o.of_id
    WHERE p.supplier_order_line_id=$1::uuid AND e.event_type='RETURN' ORDER BY e.created_at,e.id`,
      [context.line_id],
    )
  ).rows.filter((event) => event.available > 0 && event.lot_id === context.lot_id);
  return { ...order, required: true, linked: links.length > 0, links, options, returns, supplierMaterial:undefined,
    ...(context.crp_material ? {crpMaterial:true as const} : {}),
    ...(!context.has_dispatch && !links.length ? { missingDispatch: {
      orderCode: context.order_code, ofId: context.canonical_of_id, phase: context.canonical_phase,
    } } : {}) };
}
export async function assertReceiptSubcontractLinked(
  tx: Queryable,
  lineId: string,
) {
  const context = await readReceiptSubcontract(tx, lineId);
  if (context?.supplierMaterial) throw new HttpError(409,"SUBCONTRACT_SUPPLIER_CONTROL_REQUIRED",
    "Vérifiez le lot et les trois justificatifs depuis le retour fournisseur.");
  if (context && !context.linked)
    throw new HttpError(
      409,
      "SUBCONTRACT_RECEIPT_ORIGINS_REQUIRED",
      "Rattachez ce retour au dossier de sous-traitance et aux départs de pièces concernés.",
    );
  if (context) await assertSubcontractReturnVerified(tx, lineId);
}
type SubcontractBinding = {
    idempotencyKey: string;
    expectedVersion: number;
    returnEventId?: string;
    origins: Array<{ issueEventId: string; quantity: number }>;
};

export async function bindReceiptSubcontract(
  receptionId: string,
  lineId: string,
  body: SubcontractBinding,
  audit: AuditContext,
) {
  const payload = { ...body, receptionId, lineId };
  return consumableCommand(
    {},
    "RECEIPT_SUBCONTRACT_RETURN",
    payload,
    audit,
    tx => bindReceiptSubcontractTx(tx, receptionId, lineId, body, audit),
  );
}

export async function bindReceiptSubcontractTx(tx: PoolClient, receptionId: string, lineId: string, body: SubcontractBinding, audit: AuditContext) {
      await tx.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE");
      const line = (
        await tx.query<{
          lot_id: string;
          qty: number;
          unit: string;
          version: number;
          status: string;
          is_treatment: boolean;
        }>(
          `SELECT l.lot_id::text,l.qty_received::float8 AS qty,l.unite AS unit,l.processing_version AS version,r.status,
          EXISTS(SELECT 1 FROM public.articles_traitement a WHERE a.article_id=l.article_id) AS is_treatment
          FROM public.reception_fournisseur_lignes l JOIN public.receptions_fournisseurs r ON r.id=l.reception_id WHERE l.id=$1::uuid AND r.id=$2::uuid FOR UPDATE OF l,r`,
          [lineId, receptionId],
        )
      ).rows[0];
      if (
        !line ||
        line.status !== "OPEN" ||
        line.version !== body.expectedVersion
      )
        throw new HttpError(
          409,
          "RECEIPT_PROCESSING_CHANGED",
          "Relisez la réception ouverte avant de confirmer.",
        );
      if (line.is_treatment) await assertTreatmentReceiptDocuments(tx, receptionId, lineId);
      if (!line.lot_id)
        throw new HttpError(
          409,
          "RECEIPT_LOT_REQUIRED",
          "Identifiez le lot reçu.",
        );
      // Lock packages before recomputing custody so two receivers cannot allocate
      // the same dispatched quantity, including through the old return route.
      await tx.query(
        `SELECT p.id FROM public.subcontract_work_packages p JOIN public.reception_fournisseur_lignes r ON r.commande_fournisseur_ligne_id=p.supplier_order_line_id WHERE r.id=$1::uuid ORDER BY p.id FOR UPDATE OF p`,
        [lineId],
      );
      const context = await readReceiptSubcontract(tx, lineId);
      if (!context || context.linked)
        throw new HttpError(
          409,
          "SUBCONTRACT_RECEIPT_ALREADY_LINKED",
          "Ce retour est déjà rattaché ou ne concerne pas une sous-traitance.",
        );
      if (
        Math.abs(body.origins.reduce((s, o) => s + o.quantity, 0) - line.qty) >
        0.000001
      )
        throw new HttpError(
          422,
          "SUBCONTRACT_RETURN_TOTAL",
          "Les origines doivent couvrir exactement la quantité reçue.",
        );
      const grouped = new Map<string, number>();
      const byIssue = new Set<string>();
      for (const origin of body.origins) {
        const item = context.options.find(
          (o) => o.issue_event_id === origin.issueEventId,
        );
        if (
          !item || byIssue.has(origin.issueEventId) ||
          item.unit?.trim().toUpperCase() !== line.unit?.trim().toUpperCase() ||
          !Number.isFinite(origin.quantity) || origin.quantity <= 0 ||
          (item.wip_predecessor_id && !Number.isSafeInteger(origin.quantity)) ||
          origin.quantity > item.available + 0.000001
        )
          throw new HttpError(
            409,
            "SUBCONTRACT_RETURN_ORIGIN_INVALID",
            "La provenance des pièces, la quantité ou l’unité ne correspond pas au dossier.",
          );
        byIssue.add(origin.issueEventId);
        grouped.set(
          item.package_id,
          (grouped.get(item.package_id) ?? 0) + origin.quantity,
        );
      }
      for (const [packageId, qty] of grouped) {
        // A prior physical return must be reconciled, even when the remaining
        // dispatch is large enough to accept the same pieces a second time.
        if (!body.returnEventId && context.returns.some((event) => event.package_id === packageId))
          throw returnAlreadyRegistered();
        const existing = body.returnEventId
          ? context.returns.find(
              (event) =>
                event.id === body.returnEventId &&
                event.package_id === packageId,
            )
          : null;
        if (
          body.returnEventId &&
          (!existing ||
            existing.lot_id !== line.lot_id ||
            qty > existing.available + 0.000001 ||
            existing.unit.trim().toUpperCase() !==
              line.unit.trim().toUpperCase())
        )
          throw new HttpError(
            409,
            "SUBCONTRACT_RETURN_EVIDENCE_INVALID",
            "Le retour déjà enregistré ne couvre pas cette réception dans le même dossier et la même unité.",
          );
        if (
          !existing &&
          qty >
            context.options.find((o) => o.package_id === packageId)!
              .outstanding +
              0.000001
        )
          throw new HttpError(
            409,
            "SUBCONTRACT_OVER_RETURN",
            "Retour supérieur au solde expédié.",
          );
        const event =
          existing ??
          (
            await tx.query(
              `INSERT INTO public.subcontract_work_package_ledger(package_id,event_type,lot_id,qty,unit,idempotency_key,created_by) VALUES($1::uuid,'RETURN',$2::uuid,$3,$4,$5,$6) RETURNING id::text`,
              [
                packageId,
                line.lot_id,
                qty,
                line.unit,
                `${body.idempotencyKey}:${packageId}`,
                audit.user_id,
              ],
            )
          ).rows[0];
        for (const origin of body.origins) {
          const item = context.options.find(
            (o) => o.issue_event_id === origin.issueEventId,
          )!;
          if (item.package_id !== packageId) continue;
          await tx.query(
            `INSERT INTO public.reception_subcontract_origins(receipt_line_id,package_id,return_event_id,issue_event_id,quantity,created_by) VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5,$6)`,
            [
              lineId,
              packageId,
              event.id,
              origin.issueEventId,
              origin.quantity,
              audit.user_id,
            ],
          );
          // A WIP dispatch already has an immutable issue → receipt binding.
          // Only an actual outbound lot can be a stock genealogy parent.
          if (item.lot_id) await tx.query(
            `INSERT INTO public.stock_lot_genealogy_edges(parent_lot_id,child_lot_id,operation_type,qty_contributed,unit_code,correlation_id,created_by) VALUES($1::uuid,$2::uuid,'TRANSFORM',$3,$4,$5::uuid,$6)`,
            [
              item.lot_id,
              line.lot_id,
              origin.quantity,
              line.unit,
              randomUUID(),
              audit.user_id,
            ],
          );
        }
      }
      await processingEvent(tx, lineId, audit, "SUBCONTRACT_RETURN_LINKED", {
        origins: body.origins,
      });
      return readReceiptSubcontract(tx, lineId);
}
