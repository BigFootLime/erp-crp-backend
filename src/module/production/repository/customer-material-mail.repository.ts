import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { sendTransactionalEmail } from "../../../shared/email/resend.service";
import { isTestEmailEnvironment } from "../../../shared/email/test-email-routing";
import { materialCommandSchema } from "../validators/of-material.validators";
import { getOfMaterial, materialCommand, readMaterialTx } from "./of-material.repository";
import type { AuditContext } from "./production.repository";

const address = z.string().trim().email().max(254);
export const mailSchema = materialCommandSchema.extend({
  callId: z.string().guid(), recipient: address,
  subject: z.string().trim().min(1).max(180).regex(/^[^\r\n\0]+$/),
  message: z.string().trim().min(1).max(8000).refine(v => !v.includes("\0")),
});
type Mail = z.infer<typeof mailSchema>;
type Db = Pick<PoolClient, "query">;
type Dispatch = { id: string; state: "SENDING" | "SENT" | "FAILED" | "UNKNOWN"; recipient: string; subject: string;
  message: string; requested_at: string; actor_id: number; call_id: string };

export async function assertCallMutable(tx: Db, callId: string) {
  const locked = await tx.query(`SELECT 1 FROM public.of_customer_material_mail
    WHERE call_id=$1 AND state IN ('SENDING','UNKNOWN')`, [callId]);
  if (locked.rowCount) throw new HttpError(409,"MATERIAL_MAIL_PENDING","Transmission à vérifier avant de modifier la demande.");
}

async function draft(db: Db, current: Awaited<ReturnType<typeof readMaterialTx>>, callId: string) {
  const call = current.customerCalls.find(c => c.id === callId);
  if (!call || call.client_id !== current.clientId)
    throw new HttpError(404,"MATERIAL_CALL_NOT_FOUND","Demande introuvable pour cet OF.");
  const need = current.needs.find(n => n.id === call.need_id);
  const client = (await db.query<{name:string; addresses:(string|null)[]}>(`
    SELECT c.company_name AS name, array_prepend(c.email::text,ARRAY(
      SELECT ct.email::text FROM public.contacts ct WHERE ct.client_id=c.client_id AND ct.email IS NOT NULL ORDER BY ct.contact_id
    )) AS addresses FROM public.clients c WHERE c.client_id=$1`,[call.client_id])).rows[0];
  if (!client) throw new HttpError(409,"MATERIAL_CLIENT_MISSING","Client propriétaire introuvable.");
  const recipients = [...new Set(client.addresses.flatMap(v => {
    const email = address.safeParse(v);
    return email.success ? [email.data] : [];
  }))];
  const history = (await db.query<Dispatch>(`SELECT id,state,recipient,subject,message,requested_at,actor_id,call_id
    FROM public.of_customer_material_mail WHERE call_id=$1 ORDER BY requested_at DESC`, [call.id])).rows;
  const eligible = call.status === "PREPARED" && need?.supplyMode === "CUSTOMER" &&
    need.requirements.ownerClientId === call.client_id && !current.previousNeeds?.length && !need.blockers.length &&
    !["ANNULE","CLOTURE","TERMINE"].includes(current.executionStatus ?? "") &&
    history.every(h => h.state === "FAILED");
  const spec = call.requirements;
  const dimensions = Object.entries(spec.dimensions ?? {}).map(([key,v]) =>
    key.replace(/_mm$/,"").replace(/_/g," ") + " " + v + " mm").join(", ");
  const ref = need?.designation || current.number;
  const lines = ["Bonjour,", "", "Pourriez-vous nous fournir la matière suivante pour " + current.number + " ?",
    "Référence · " + ref, "Nuance · " + (spec.grade || "non renseignée"),
    "État · " + (spec.condition || "non renseigné"), "Dimensions · " + (dimensions || "non renseignées"),
    "Quantité · " + Number(call.quantity).toLocaleString("fr-FR") + " " + call.unit,
    "Date souhaitée · " + (call.need_date?.split("-").reverse().join("/") || "à convenir"),
    "", "Merci de confirmer votre date d’expédition.", "Croix Rousse Précision"];
  return { client:client.name, recipients, subject:("Demande de matière · " + current.number + " · " + ref).slice(0,180),
    message:lines.join("\n"), history, eligible, version:current.version, testMode:isTestEmailEnvironment() };
}

export async function previewMaterialMail(ofId:number, callId:string) {
  const material = await getOfMaterial(ofId);
  if (!material.enabled) throw new HttpError(409,"MATERIAL_DISABLED","Le parcours matière est indisponible.");
  return draft(pool,material,callId);
}

export async function sendMaterialMail(ofId:number, body: Mail, audit: AuditContext) {
  // Reserve once under the same OF lock as cancellation and manual acknowledgement.
  // Never hold a transaction or the planning lock across the provider request.
  const claim = await materialCommand(ofId,"CUSTOMER_MAIL",body,audit,async (tx,current) => {
    const preview = await draft(tx,current,body.callId);
    if (!preview.eligible || !preview.recipients.includes(body.recipient))
      throw new HttpError(409,"MATERIAL_MAIL_CHANGED","Vérifiez la demande, le destinataire et l’historique avant envoi.");
    const id = randomUUID();
    await tx.query(`INSERT INTO public.of_customer_material_mail(id,call_id,actor_id,recipient,subject,message)
      VALUES($1,$2,$3,$4,$5,$6)`,[id,body.callId,audit.user_id,body.recipient,body.subject,body.message]);
    return { id };
  });
  // Only the first transition to a durable transport attempt may hand off.
  const acquired = await pool.query(`UPDATE public.of_customer_material_mail SET transport_started_at=now()
    WHERE id=$1 AND state='SENDING' AND transport_started_at IS NULL AND call_id=$2 AND actor_id=$3 RETURNING id`,[claim.id,body.callId,audit.user_id]);
  if (!acquired.rowCount) {
    const prior = (await pool.query<Dispatch>("SELECT state FROM public.of_customer_material_mail WHERE id=$1",[claim.id])).rows[0];
    return {state:prior?.state ?? "UNKNOWN",replayed:true};
  }
  const escaped = body.message.replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/\n/g,"<br>");
  const response = await sendTransactionalEmail({to:[body.recipient],subject:body.subject,text:body.message,
    html:"<p>"+escaped+"</p>",idempotencyKey:"material-"+claim.id,timeoutMs:15000});
  if (!response.ok) {
    const failed = "skipped" in response || /^Resend API error \((400|401|403|404|413|422|429)\)/.test(response.error);
    await pool.query("UPDATE public.of_customer_material_mail SET state=$2,resolved_at=now() WHERE id=$1 AND state='SENDING'",[claim.id,failed ? "FAILED" : "UNKNOWN"]);
    return {state:failed ? "FAILED" : "UNKNOWN",replayed:false};
  }
  const providerId = response.id || claim.id;
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN");
    // Follow materialCommand lock order. Updating a call invalidates the central planning revision.
    await tx.query("SELECT revision FROM public.planning_central_settings WHERE singleton FOR UPDATE");
    await tx.query("SELECT id FROM public.ordres_fabrication WHERE id=$1 FOR UPDATE",[ofId]);
    const sent = await tx.query(`UPDATE public.of_customer_material_calls SET status='SENT',sent_reference=$2,
      sent_at=now(),updated_by=$3,updated_at=now(),row_version=row_version+1 WHERE id=$1 AND status='PREPARED'`,
      [body.callId,providerId,audit.user_id]);
    if (sent.rowCount!==1) throw new HttpError(409,"MATERIAL_MAIL_REVIEW","Transmission à rapprocher avant toute nouvelle action.");
    await tx.query("UPDATE public.of_customer_material_mail SET state='SENT',provider_id=$2,resolved_at=now() WHERE id=$1",[claim.id,providerId]);
    await tx.query("COMMIT");
    return {state:"SENT",replayed:false};
  } catch(e) { await tx.query("ROLLBACK"); throw e; } finally {tx.release();}
}
