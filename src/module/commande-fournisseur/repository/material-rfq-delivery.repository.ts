import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { readCommercialEmailSetting } from "../../../shared/email/commercial-email-settings.repository";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { HttpError } from "../../../utils/httpError";
import { insertAuditLog, type AuditContext } from "./commande-fournisseur.repository";
import { lockRfqTx, materialRfqSupplierEmail } from "./material-rfq.repository";

type Db = Pick<PoolClient, "query">;
const validEmail = /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const normalizeEmail = (email: string | null) => {
  const clean = email?.trim().toLowerCase();
  return clean && clean.length <= 254 && validEmail.test(clean) ? clean : null;
};

export async function readFrozenMaterialRfqPdf(id: string, tx: Db = pool) {
  const { rows: [header] } = await tx.query<{ pdf: Buffer | null }>(
    "SELECT frozen_pdf AS pdf FROM public.material_rfqs WHERE id=$1::uuid", [id],
  );
  if (!header) throw new HttpError(404, "MATERIAL_RFQ_NOT_FOUND", "Appel d’offres introuvable.");
  return header.pdf;
}

export async function prepareMaterialRfqDispatch(id: string, renderedPdf: Buffer, audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    const header = await lockRfqTx(tx, id);
    if (header.status !== "OPEN") throw new HttpError(409, "MATERIAL_RFQ_CLOSED", "Cet appel d’offres est clôturé.");
    const setting = await readCommercialEmailSetting(tx);
    if (!setting.value_json.enabled) {
      throw new HttpError(409, "COMMERCIAL_EMAIL_DISABLED", "L’envoi des mails commerciaux est désactivé.");
    }
    const { rows: [frozen] } = await tx.query<{ pdf: Buffer }>(
      `UPDATE public.material_rfqs SET frozen_pdf=COALESCE(frozen_pdf,$2::bytea)
       WHERE id=$1::uuid RETURNING frozen_pdf AS pdf`, [id, renderedPdf],
    );
    const { rows } = await tx.query<{ id: string }>(
      `SELECT supplier_id::text AS id FROM public.material_rfq_suppliers
        WHERE rfq_id=$1::uuid AND send_status<>'SENT' ORDER BY supplier_id`, [id],
    );
    await insertAuditLog(tx, audit, { action: "material_purchasing.rfq.send_requested", entity_type: "material_rfq",
      entity_id: id, details: { count: rows.length, mode: setting.mode } });
    return { pdf: frozen.pdf, supplierIds: rows.map(row => row.id) };
  });
}

export async function claimMaterialRfqDispatch(id: string, supplierId: string, audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    // This batch was initiated while the solicitation was open. Awarding it
    // does not interrupt the other messages already requested in that batch.
    if ((await lockRfqTx(tx, id)).status === "CANCELLED") return null;
    const setting = await readCommercialEmailSetting(tx);
    if (!setting.value_json.enabled) return null;
    const { rows: [row] } = await tx.query<{
      state: string; supplierEmail: string | null; actorEmail: string | null; active: boolean; blocked: boolean;
      busy: boolean; expired: boolean; mode: "test" | "production" | null; originalRecipient: string | null;
    }>(
      `SELECT s.send_status AS state,${materialRfqSupplierEmail} AS "supplierEmail",
        CASE WHEN u.directory_profile_id IS NOT NULL THEN u.directory_email ELSE u.email END AS "actorEmail",
        f.actif IS NOT FALSE AND COALESCE(f.status,'') NOT IN ('archive','inactif') AS active,
        s.dispatch_mode AS mode,s.dispatch_recipient AS "originalRecipient",
        s.dispatch_started_at IS NOT NULL AND s.dispatch_mode<>$4 AS blocked,
        s.dispatch_claimed_at IS NOT NULL AND s.dispatch_claimed_at>now()-interval '30 seconds' AS busy,
        s.dispatch_started_at IS NOT NULL AND s.dispatch_started_at<=now()-interval '23 hours' AS expired
       FROM public.material_rfq_suppliers s JOIN public.fournisseurs f ON f.id=s.supplier_id
       LEFT JOIN public.users u ON u.id=$3 AND u.status='Active'
       WHERE s.rfq_id=$1::uuid AND s.supplier_id=$2::uuid FOR UPDATE OF s`,
      [id, supplierId, audit.user_id, setting.mode],
    );
    if (!row || row.state === "SENT" || row.busy) return null;
    const supplierEmail = normalizeEmail(row.supplierEmail);
    const sink = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1" &&
      process.env.CERP_E2E_EMAIL_SINK === "1";
    const recipient = row.originalRecipient ??
      (setting.mode === "test" && !sink ? normalizeEmail(row.actorEmail) : supplierEmail);
    const issue = !row.active ? "Fournisseur inactif." :
      row.blocked || row.expired ? "Vérifiez la remise du précédent envoi avant de relancer." :
      !supplierEmail ? "Renseignez une adresse valide dans la fiche fournisseur ou désignez un contact principal avec une adresse." :
      !recipient ? "L’adresse e-mail du compte de recette est manquante ou invalide." : null;
    if (issue || !recipient) {
      await tx.query(`UPDATE public.material_rfq_suppliers SET send_status='FAILED',dispatch_issue=$3
        WHERE rfq_id=$1::uuid AND supplier_id=$2::uuid`, [id, supplierId, issue]);
      return null;
    }
    const { rows: [claim] } = await tx.query<{ id: string }>(
      `UPDATE public.material_rfq_suppliers SET email=COALESCE(email,$3),dispatch_recipient=$4,dispatch_mode=$5,
        dispatch_claimed_at=now(),dispatch_started_at=COALESCE(dispatch_started_at,now()),
        dispatch_claim_id=gen_random_uuid(),dispatch_issue=NULL
       WHERE rfq_id=$1::uuid AND supplier_id=$2::uuid RETURNING dispatch_claim_id::text AS id`,
      [id, supplierId, supplierEmail, recipient, setting.mode],
    );
    return { claimId: claim.id, recipient, mode: setting.mode };
  });
}

export async function finishMaterialRfqDispatch(id: string, supplierId: string, claimId: string, result: {
  status: "SENT" | "FAILED"; providerId?: string; issue?: string; transportSkipped?: boolean;
}, audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    const updated = await tx.query(`UPDATE public.material_rfq_suppliers SET send_status=$4,
      sent_at=CASE WHEN $4='SENT' THEN now() END,provider_id=$5,dispatch_issue=$6,
      dispatch_claim_id=NULL,dispatch_claimed_at=NULL,
      dispatch_started_at=CASE WHEN $7 THEN NULL ELSE dispatch_started_at END,
      dispatch_mode=CASE WHEN $7 THEN NULL ELSE dispatch_mode END,
      dispatch_recipient=CASE WHEN $7 THEN NULL ELSE dispatch_recipient END,
      email=CASE WHEN $7 THEN NULL ELSE email END
      WHERE rfq_id=$1::uuid AND supplier_id=$2::uuid AND dispatch_claim_id=$3::uuid`,
    [id, supplierId, claimId, result.status, result.providerId ?? null, result.issue ?? null, result.transportSkipped === true]);
    if (updated.rowCount) await insertAuditLog(tx, audit,
      { action: "material_purchasing.rfq.send_result", entity_type: "material_rfq", entity_id: id,
        details: { supplierId, status: result.status, providerId: result.providerId ?? null } });
  });
}
