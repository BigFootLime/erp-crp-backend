import { assertSubcontractReturnReceipt } from "./subcontract-return-receipt";
import {canReviewLocalOutput,reviewableLocalOutput} from "./subcontract-local-output.repository";
import { assertReceiptProcessingClosed } from "../receptions/repository/receipt-processing-guard";
import { readIssueProposalTx } from "./subcontract-issue-proposal.repository";
import { resolveIssueOrigin } from "./subcontract-issue-proposal";
import { issueOfficialEvidenceSql } from "./subcontract-creation-options.sql";
import { subcontractOperationSql } from "./subcontract-operation.sql";
import { Router, type RequestHandler } from "express";
import pool from "../../config/database";
import { HttpError } from "../../utils/httpError";
import { requestHasGrantedAccountModuleAccess } from "../access-control/context/account-module-access.context";
import { roleHasCommandeFournisseurCapability } from "../commande-fournisseur/domain/commande-fournisseur-rbac";
import { roleHasOfCapability } from "../production/domain/of-rbac";
import { repoListSubcontractWorkPackagesForOf } from "./subcontract.repository";
import { getFlow, getCreationOptions, postTransfer } from './subcontract-flow.controller';
import { subcontractFlowInstalled } from './subcontract-flow.repository';
import { getProcurement,postProcurement,postDemands } from './subcontract-procurement.controller';
import { appendSubcontractAudit } from './subcontract-audit.repository';
import { ACTIVE_SUBCONTRACT_ORDER_STATES, isSubcontractPackageEligible } from "./subcontract-package-policy";
import { syncClosedSubcontractOperationTx } from "./subcontract-operation-completion.repository";
import { buildAuditContext } from "../production/controllers/production.controller";
import { bindSubcontractIssueAutocontrol, readSubcontractDepartureReview, hashPaperSubcontractAttestations, readPaperSubcontractIssueHash } from "./subcontract-autocontrol.repository";
import {
  createSubcontractWorkPackageSchema,
  finaliseSubcontractWorkPackageSchema,
  subcontractIssueSchema,
  subcontractLedgerSchema,
} from "./subcontract-input.validators";

const router = Router();
const activeOrderStates = ACTIVE_SUBCONTRACT_ORDER_STATES;
const id = (v: unknown) => typeof v === "string" && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(v) ? v.toLowerCase() : null;
const unit = (v: unknown) => String(v ?? "").trim().toUpperCase();
const positiveOfId = (v: unknown) => typeof v === "string" && /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : null;
function required(ok: unknown, message: string): asserts ok { if (!ok) throw new HttpError(422, "SUBCONTRACT_INPUT_INVALID", message); }
const access = (write: boolean): RequestHandler => (req, _res, next) => {
  const allowed = requestHasGrantedAccountModuleAccess(req) || (roleHasCommandeFournisseurCapability(req.user?.role, write ? "create" : "read") && roleHasOfCapability(req.user?.role, write ? "operate" : "read"));
  if (allowed) return next();
  next(new HttpError(403, "FORBIDDEN", "Votre rôle ne permet pas cette action de sous-traitance."));
};
async function lockRevision(c:any){if(await subcontractFlowInstalled(c))await c.query('SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE');}
async function audit(c: any, user: number | undefined, action: string, packageId: string, details: Record<string, unknown>) {
  await appendSubcontractAudit(c, user, action, packageId, details);
}
async function lockPackage(c: any, packageId: string, action: "CUSTODY" | "CLOSE" = "CUSTODY") {
  const r = await c.query(`SELECT p.*,l.type,l.statut_ligne,origin.material_origin_id,cf.statut order_status FROM public.subcontract_work_packages p JOIN public.commande_fournisseur_ligne l ON l.id=p.supplier_order_line_id JOIN public.commande_fournisseur cf ON cf.id=l.commande_id LEFT JOIN public.subcontract_purchase_origins origin ON origin.line_id=l.id WHERE p.id=$1::uuid FOR UPDATE OF p,l`, [packageId]);
  const row = r.rows[0];
  if (!isSubcontractPackageEligible(row, action)) throw new HttpError(409, "SUBCONTRACT_PACKAGE_NOT_ELIGIBLE", "Dossier sous-traitance non éligible.");
  return row;
}

// Strictly OF-scoped board projection.  No unfiltered route exists: a caller
// must name one canonical OF, and the same procurement + production guard
// protects it as the mutable custody actions.
router.get("/", access(false), async (req, res, next) => { try {
  const ofId = positiveOfId(req.query.of_id);
  if (ofId === null) throw new HttpError(422, "SUBCONTRACT_OF_FILTER_REQUIRED", "Le filtre of_id entier positif est obligatoire.");
  const workPackages = await repoListSubcontractWorkPackagesForOf(ofId);
  res.json({ of_id: ofId, work_packages: workPackages });
} catch (e) { next(e); } });

router.get('/ofs/:ofId/procurement',access(false),getProcurement);
router.post('/ofs/:ofId/procurement',access(false),postProcurement);
router.post('/ofs/:ofId/procurement/prepare-purchases',access(false),postDemands);
router.get('/creation-options',access(false),getCreationOptions);
router.get('/:id/flow',access(false),getFlow);
router.post('/:id/transfers',access(true),postTransfer);
router.get("/:id", access(false), async (req, res, next) => { try {
  const packageId = id(req.params.id); required(packageId, "Identifiant dossier invalide.");
  res.setHeader("Cache-Control", "no-store");
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const r = await tx.query(`SELECT p.*,COALESCE(json_agg(json_build_object(
      'id',e.id,'event_type',e.event_type,'lot_id',e.lot_id,'wip_predecessor_id',e.wip_predecessor_id,
      'qty',e.qty,'unit',e.unit,'created_at',e.created_at) ORDER BY e.created_at,e.id)
      FILTER (WHERE e.id IS NOT NULL),'[]'::json) ledger
      FROM public.subcontract_work_packages p LEFT JOIN public.subcontract_work_package_ledger e ON e.package_id=p.id
      WHERE p.id=$1::uuid GROUP BY p.id`, [packageId]);
    const row = r.rows[0];
    if (!row) throw new HttpError(404, "SUBCONTRACT_PACKAGE_NOT_FOUND", "Dossier sous-traitance introuvable.");
    if (row.status === "SENT" && id(row.of_operation_id)) {
      const proposal = await readIssueProposalTx(tx, row, false, await subcontractFlowInstalled(tx));
      Object.assign(row, await readSubcontractDepartureReview(tx, proposal));
      if (!row.ledger.length && proposal.blocker?.code==='OPERATION_NOT_READY' && canReviewLocalOutput(req.user?.role)) {
        const review=await reviewableLocalOutput(tx,packageId);
        if (review) row.local_output_review=review;
      }
    }
    await tx.query("COMMIT");
    res.json(row);
  } catch (error) { await tx.query("ROLLBACK"); throw error; }
  finally { tx.release(); }
} catch (e) { next(e); } });

router.post("/", access(true), async (req: any, res, next) => { try {
  const input = createSubcontractWorkPackageSchema.safeParse(req.body);
  if (!input.success) throw new HttpError(422, "SUBCONTRACT_INPUT_INVALID", "Vérifiez la ligne fournisseur, la phase, l’unité, le nombre de pièces, le mode de facturation et la preuve du dossier.");
  const { supplier_order_line_id: line, of_operation_id: operation, ged_evidence_document_id: evidence, unit: packageUnit, qty_planned: planned } = input.data;
  const { billing_mode: billing, expected_row_version: expected } = input.data;
  const c = await pool.connect(); try { await c.query("BEGIN"); await lockRevision(c);
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1)),pg_advisory_xact_lock(hashtext($2))", [line, operation]);
    // A retry never changes an existing confirmation. Only an explicit switch
    // before the first movement can raise the physical target of a one-unit PO.
    const prior = (await c.query("SELECT * FROM public.subcontract_work_packages WHERE supplier_order_line_id=$1::uuid FOR UPDATE", [line])).rows[0];
    if (prior) {
      if (prior.of_operation_id !== operation || unit(prior.unit) !== packageUnit ||
          (evidence && prior.ged_evidence_document_id !== evidence)) {
        throw new HttpError(409, "SUBCONTRACT_PACKAGE_ALREADY_EXISTS", "Cette ligne possède déjà un dossier avec d'autres paramètres. Ouvrez le dossier existant.");
      }
      if (Number(prior.qty_planned) === planned && (prior.billing_mode ?? "PER_PIECE") === billing) {
        await c.query("COMMIT");
        return res.status(200).json(prior);
      }
      if (billing !== "FLAT_FEE" || prior.billing_mode !== "PER_PIECE" || prior.status !== "SENT" ||
          Number(prior.qty_planned) !== 1)
        throw new HttpError(409, "SUBCONTRACT_PACKAGE_ALREADY_EXISTS", "Le mode et la quantité de ce dossier ne sont plus modifiables.");
      if (!expected || expected !== Number(prior.row_version))
        throw new HttpError(409, "SUBCONTRACT_PACKAGE_CHANGED", "Relisez ce dossier avant de confirmer le forfait.");
      const changed = (await c.query(`UPDATE public.subcontract_work_packages p
        SET billing_mode='FLAT_FEE',billing_confirmed_by=$3,qty_planned=$2,row_version=p.row_version+1
        FROM public.commande_fournisseur_ligne l
        JOIN public.commande_fournisseur cf ON cf.id=l.commande_id
        LEFT JOIN LATERAL (${issueOfficialEvidenceSql}) official ON true
        WHERE p.id=$1::uuid AND p.row_version=$4 AND p.supplier_order_line_id=l.id
          AND $2<=public.subcontract_flat_fee_limit(l.id,p.of_operation_id)
          AND (p.ged_evidence_document_id=official.id OR NOT EXISTS (
            SELECT 1 FROM public.authoritative_pdf_archives a WHERE a.entity_type='commande-fournisseur'
              AND a.document_kind='SUPPLIER_PURCHASE_ORDER' AND a.ged_document_id=p.ged_evidence_document_id))
        RETURNING p.*`, [prior.id,planned,req.user.id,expected])).rows[0];
      if (!changed) {
        const conflict = await c.query(`SELECT 1 FROM public.authoritative_pdf_archives a
          JOIN public.commande_fournisseur_ligne l ON l.id=$1::uuid
          WHERE a.ged_document_id=$2::uuid AND a.entity_type='commande-fournisseur'
            AND a.document_kind='SUPPLIER_PURCHASE_ORDER' AND a.entity_id<>l.commande_id::text
          LIMIT 1`, [line, prior.ged_evidence_document_id]);
        if (conflict.rows.length) throw new HttpError(409, "SUBCONTRACT_EVIDENCE_MISMATCH",
          "Le justificatif du dossier appartient à un autre bon fournisseur. Faites vérifier le rattachement au bon approuvé avant le départ. Aucun forfait enregistré.");
        throw flatFeeUnavailable();
      }
      await audit(c,req.user.id,"SUBCONTRACT_FLAT_FEE_CONFIRMED",prior.id,{
        line,operation,evidence:prior.ged_evidence_document_id,unit:packageUnit,previous_version:expected,
        previous_billing_mode:prior.billing_mode,billing_mode:billing,commercial_quantity:1,qty_planned:planned,
      });
      await c.query("COMMIT");
      return res.status(200).json(changed);
    }
    if (expected !== undefined) throw new HttpError(409, "SUBCONTRACT_PACKAGE_CHANGED", "Le dossier à confirmer est introuvable. Actualisez la ligne fournisseur.");
    if ((await c.query(`SELECT 1 FROM public.subcontract_purchase_origins WHERE line_id=$1::uuid
      AND preparation_snapshot->>'materialProvider'='SUPPLIER'`,[line])).rowCount) {
      throw new HttpError(409,"SUBCONTRACT_SUPPLIER_DISPATCH_NOT_REQUIRED",
        "Le sous-traitant fournit la matière. Réceptionnez les pièces et leurs justificatifs sans créer de départ CRP.");
    }
    const r = await c.query<any>(`INSERT INTO public.subcontract_work_packages(supplier_order_line_id,of_operation_id,status,unit,qty_planned,ged_evidence_document_id,created_by,billing_mode,billing_confirmed_by)
      SELECT l.id,o.id,'SENT',$3,$4,d.id,$6::integer,$8::text,CASE WHEN $8::text='FLAT_FEE' THEN $6::integer END
      FROM public.commande_fournisseur_ligne l
      JOIN public.commande_fournisseur cf ON cf.id=l.commande_id
      JOIN public.of_operations o ON o.id=$2::uuid AND o.of_id=l.of_id
      JOIN public.ordres_fabrication fabrication ON fabrication.id=o.of_id
      JOIN public.pieces_techniques_operations source ON source.id=o.source_piece_operation_id AND source.type_operation='SOUS_TRAITANCE'
      LEFT JOIN LATERAL (${issueOfficialEvidenceSql}) official ON true
      JOIN public.ged_documents d ON d.id=COALESCE($5::uuid,official.id) AND d.archived_at IS NULL
      WHERE l.id=$1::uuid AND l.type='SOUS_TRAITANCE' AND l.statut_ligne='ACTIVE' AND cf.statut=ANY($7::text[])
       AND CASE WHEN $8::text='FLAT_FEE' THEN $4<=public.subcontract_flat_fee_limit(l.id,o.id)
                ELSE $4<=l.quantite-COALESCE(l.qty_annulee,0) END AND upper(trim(l.unite))=$3
       AND ${subcontractOperationSql("o", "fabrication")}
       AND EXISTS(SELECT 1 FROM public.subcontract_purchase_origins origin WHERE origin.line_id=l.id AND origin.operation_id=o.id AND origin.of_id=o.of_id)
       -- Keep legacy, manually selected evidence available. A generated
       -- purchase order must always belong to this line and its current freeze.
       AND (d.id=official.id OR NOT EXISTS (SELECT 1 FROM public.authoritative_pdf_archives a
         WHERE a.entity_type='commande-fournisseur' AND a.document_kind='SUPPLIER_PURCHASE_ORDER'
           AND a.ged_document_id=d.id))
       AND o.status::text<>'CANCELLED' AND(o.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions revision WHERE revision.id=o.revision_id AND revision.statut='ACTIVE')) RETURNING *`, [line, operation, packageUnit, planned, evidence ?? null, req.user?.id ?? null, activeOrderStates,billing]);
    if (!r.rows[0]) throw new HttpError(409, "SUBCONTRACT_PACKAGE_PREREQUISITES", "La ligne sous-traitance active, l'opération OF canonique et la preuve GED active doivent correspondre.");
    // The immutable evidence FK records the package's documentary reference.
    // Preserve the source document's canonical GED parent and read policy.
    await audit(c,req.user?.id,"CREATE",r.rows[0].id,{line,operation,evidence:r.rows[0].ged_evidence_document_id,unit:packageUnit,
      qty_planned:planned,billing_mode:billing,...(billing === "FLAT_FEE" ? {commercial_quantity:1} : {})});
    await c.query("COMMIT"); res.status(201).json(r.rows[0]);
  } catch (e) {
    await c.query("ROLLBACK");
    if ((e as {code?:string})?.code === "23514" && (e as Error).message === "SUBCONTRACT_FLAT_FEE_NOT_ELIGIBLE")
      throw flatFeeUnavailable();
    throw e;
  } finally { c.release(); }
} catch (e) { next(e); } });

function flatFeeUnavailable() {
  return new HttpError(409,"SUBCONTRACT_FLAT_FEE_NOT_ELIGIBLE",
    "Forfait indisponible. Vérifiez la ligne à une prestation, sa preuve, les pièces conformes et l’absence de départ ou de réception.");
}

async function ledger(eventType: "ISSUE" | "RETURN", req: any, res: any, next: any) { try {
  const input=(eventType === "ISSUE" ? subcontractIssueSchema : subcontractLedgerSchema).safeParse(req.body);
  const packageId=id(req.params.id), key=String(req.header("Idempotency-Key") ?? "").trim();
  if(!input.success||!packageId||key.length<8||key.length>128) throw new HttpError(422,"SUBCONTRACT_INPUT_INVALID",eventType === "ISSUE"
    ? "Vérifiez le nombre entier de pièces, l’unité, la provenance et la clé d’envoi (8 à 128 caractères)."
    : "Indiquez le lot, la quantité, l’unité et la clé Idempotency-Key (8 à 128 caractères).");
  const { lot_id: requestedLot, unit: eventUnit, qty: amount, paper_attestations: paperAttestations }=input.data;
  if (eventType === "RETURN" && paperAttestations) throw new HttpError(422, "SUBCONTRACT_PAPER_SCOPE", "Joignez la fiche d’usinage au départ en traitement.");
  const c=await pool.connect(); try { await c.query("BEGIN");
    const flowInstalled=await subcontractFlowInstalled(c);
    if (!flowInstalled && paperAttestations) throw new HttpError(409,"SUBCONTRACT_FLOW_NOT_INSTALLED","Le raccordement de la sous-traitance doit être installé.");
    if(flowInstalled)await c.query('SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE');
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['subcontract-ledger:'+key]);
    const replay=await c.query<any>("SELECT id,package_id,event_type,lot_id,qty,unit FROM public.subcontract_work_package_ledger WHERE idempotency_key=$1 FOR KEY SHARE",[key]);
    if(replay.rows[0]) {
      const x=replay.rows[0];
      if(x.package_id!==packageId||x.event_type!==eventType||(requestedLot!==undefined&&x.lot_id!==requestedLot)||Number(x.qty)!==amount||unit(x.unit)!==eventUnit
        || (flowInstalled && eventType === "ISSUE" && await readPaperSubcontractIssueHash(c,x.id) !== hashPaperSubcontractAttestations(paperAttestations ?? []))) {
        throw new HttpError(409,"SUBCONTRACT_IDEMPOTENCY_KEY_REUSED","Cette clé correspond à une autre opération matière.");
      }
      await c.query("COMMIT"); return res.json({package_id:packageId,ledger_event_id:x.id,idempotent_replay:true});
    }
    const p=await lockPackage(c,packageId!); if(unit(p.unit)!==eventUnit) throw new HttpError(409,"SUBCONTRACT_UNIT_MISMATCH","Conversion implicite interdite.");
    let ofId: number | null = null;
    let lot: string | null = requestedLot ?? null;
    let wipPredecessorId: string | null = null;
    if (eventType === "ISSUE") {
      // One phase may be split over several lines and packages. Serialize
      // rereading the entitlement even when the requests have distinct keys.
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [p.of_operation_id]);
      const proposal = await readIssueProposalTx(c, p, true, flowInstalled);
      lot = resolveIssueOrigin(proposal, requestedLot, amount);
      if (lot === null && proposal.source_kind === "WIP") wipPredecessorId = proposal.predecessors[0].id;
      ofId = proposal.of_id;
    }
    if (!wipPredecessorId) {
      required(lot, "Le lot de retour est obligatoire.");
      const lots=await c.query<any>("SELECT lot_status FROM public.lots WHERE id=$1::uuid FOR UPDATE",[lot]); const expected=eventType==="ISSUE"?"LIBERE":"QUARANTAINE";
      if(lots.rows[0]?.lot_status!==expected) throw new HttpError(409,eventType==="ISSUE"?"SUBCONTRACT_QUALITY_BLOCK":"SUBCONTRACT_RETURN_NOT_QUARANTINED",eventType==="ISSUE"?"Le lot expédié doit être LIBERE.":"Le retour doit être en QUARANTAINE avant décision Qualité.");
    }
    if (eventType==="RETURN") {
      const balance=await c.query<{covered:boolean}>(`SELECT
        COALESCE(sum(qty) FILTER(WHERE event_type='ISSUE'),0) -
        COALESCE(sum(qty) FILTER(WHERE event_type='RETURN'),0) >= $2::numeric AS covered
        FROM public.subcontract_work_package_ledger WHERE package_id=$1::uuid`, [packageId,amount]);
      if (!balance.rows[0].covered) throw new HttpError(409,"SUBCONTRACT_OVER_RETURN",
        "Le retour dépasse le solde expédié. Vérifiez les retours du dossier.");
      if (flowInstalled) {
        required(lot,"Le lot de retour est obligatoire.");
        await assertSubcontractReturnReceipt(c,{packageId,orderLineId:p.supplier_order_line_id,lotId:lot,quantity:amount,unit:eventUnit});
      }
    }
    const inserted=await c.query<any>(
      "INSERT INTO public.subcontract_work_package_ledger(package_id,event_type,lot_id,qty,unit,idempotency_key,created_by,wip_predecessor_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id",
      [packageId,eventType,lot,amount,eventUnit,key,req.user?.id??null,wipPredecessorId]);
    const paperProofs = ofId !== null && flowInstalled ? await bindSubcontractIssueAutocontrol(c, {
      ofId, operationId: p.of_operation_id, issueId: inserted.rows[0].id, lotId: lot, wipPredecessorId,
      materialOriginId: p.material_origin_id ?? null, quantity: amount, unit: eventUnit, paperAttestations,
    }, { ...buildAuditContext(req), role: req.user?.role ?? null, request_id: req.header("x-request-id") ?? null }) : [];
    await audit(c,req.user?.id,eventType,packageId!,{lot,qty:amount,unit:eventUnit,idempotency_key:key,
      ...(wipPredecessorId ? { of_id: ofId, operation_id: p.of_operation_id, wip_predecessor_id: wipPredecessorId } : {}),
      ...(paperProofs.length ? { ledger_event_id: inserted.rows[0].id, paperProofs } : {})});
    await c.query("COMMIT"); res.status(201).json({package_id:packageId,ledger_event_id:inserted.rows[0].id,idempotent_replay:false});
  } catch(e) {
    await c.query("ROLLBACK");
    // On a concurrent or legacy mismatch the database backstop may still
    // refuse this hand-off. Surface only the known business conflicts.
    const error = e as { code?: string; message?: string };
    if (eventType==="RETURN" && error?.code==="55P03")
      throw new HttpError(409,"RECEIPT_PROCESSING_CHANGED","La réception est en cours de modification. Actualisez le dossier puis réessayez.");
    if (error?.code === "23514" && error.message &&
      /^SUBCONTRACT_WIP_(INVALID|SCOPE|OPENING_ORIGIN|PREDECESSOR|EXCEEDED)$/.test(error.message))
      throw new HttpError(409, error.message, "La phase ou les pièces disponibles ne permettent plus ce départ sans lot. Actualisez le dossier et vérifiez les origines.");
    throw e;
  } finally { c.release(); }
} catch(e) { next(e); } }
router.post("/:id/issues",access(true),(req,res,next)=>ledger("ISSUE",req,res,next));
router.post("/:id/returns",access(true),(req,res,next)=>ledger("RETURN",req,res,next));
async function finalise(status:"CLOSED"|"CANCELLED",req:any,res:any,next:any){
  try{
    const input=finaliseSubcontractWorkPackageSchema.safeParse(req.body),packageId=id(req.params.id);
    if(!input.success||!packageId) throw new HttpError(422,"SUBCONTRACT_INPUT_INVALID","expected_row_version et motif sont obligatoires.");
    const { expected_row_version: expected, reason }=input.data;
    const c=await pool.connect();
    try{
      await c.query("BEGIN");await lockRevision(c);
      const p=await lockPackage(c,packageId!,status==="CLOSED"?"CLOSE":"CUSTODY");
      if(Number(p.row_version)!==expected)throw new HttpError(409,"SUBCONTRACT_CONCURRENT_OR_FINAL","Dossier modifié ou déjà finalisé.");
      const b=await c.query<any>("SELECT COALESCE(sum(qty) FILTER(WHERE event_type='ISSUE'),0)-COALESCE(sum(qty) FILTER(WHERE event_type='RETURN'),0) qty FROM public.subcontract_work_package_ledger WHERE package_id=$1::uuid",[packageId]);
      if(Number(b.rows[0].qty)!==0)throw new HttpError(409,"SUBCONTRACT_CUSTODY_OPEN","Finalisation refusée : matière toujours chez le sous-traitant.");
      await assertReceiptProcessingClosed(c,{orderLineId:p.supplier_order_line_id, closeTreatment:status==="CLOSED"});
      const r=await c.query<any>("UPDATE public.subcontract_work_packages SET status=$2,row_version=row_version+1,closed_at=now(),closed_by=$3,close_reason=$4 WHERE id=$1::uuid AND status='SENT' AND row_version=$5 RETURNING *",[packageId,status,req.user?.id??null,reason,expected]);
      if(!r.rows[0])throw new HttpError(409,"SUBCONTRACT_CONCURRENT_OR_FINAL","Dossier modifié ou déjà finalisé.");
      await audit(c,req.user?.id,status,packageId!,{reason});
      if(status==="CLOSED")await syncClosedSubcontractOperationTx(c,p.of_operation_id,req.user!.id);
      await c.query("COMMIT");res.json(r.rows[0]);
    }catch(e){await c.query("ROLLBACK");throw e}finally{c.release()}
  }catch(e){next(e)}
}
router.post("/:id/close",access(true),(req,res,next)=>finalise("CLOSED",req,res,next));
router.post("/:id/cancel",access(true),(req,res,next)=>finalise("CANCELLED",req,res,next));
export default router;
