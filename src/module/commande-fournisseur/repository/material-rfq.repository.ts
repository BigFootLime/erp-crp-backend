import { computeLigneTotaux } from "../domain/commande-fournisseur-totaux";
import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { HttpError } from "../../../utils/httpError";
import { materialPurchaseQuantity, quantity } from "../../production/domain/of-material";
import type { MaterialPurchasingPage, MaterialRfqAward, MaterialRfqOffer, MaterialsRfqDraft } from "../validators/material-purchasing.validators";
import {
  assertFournisseurCommandable, createMaterialDraftsTx, fetchFournisseurMini, insertAuditLog, type AuditContext,
} from "./commande-fournisseur.repository";
import {
  assertPurchaseNeedsCurrent, lockMaterialPurchaseNeedOfsTx, lockMaterialPurchaseNeedsTx, materialNeedToOrderLine,
  saveMaterialPurchaseNeedTx, type MaterialPurchaseNeedInput,
} from "./material-purchasing.repository";

type Db = Pick<PoolClient, "query">;
type Header = {
  id: string;
  title: string;
  currency: string;
  status: "OPEN" | "AWARDED" | "CANCELLED";
  awardedSupplierId: string | null;
  orderId: string | null;
  awardTierIds: string[] | null;
  createdAt: string;
  closedAt: string | null;
};
type LineRow = { id: string; rfqId: string; needId: string; snapshot: MaterialPurchaseNeedInput };
type TierRow = { id: string; lineId: string; quantity: number };
type SupplierRow = {
  started: boolean; supplierEmail: string | null; primaryEmail: string | null;
  id: string; rfqId: string; name: string; email: string | null; sendStatus: "PENDING" | "SENT" | "FAILED";
  sentAt: string | null; respondedAt: string | null; attachmentName: string | null; dispatchIssue: string | null;
  attachments: { id: string; name: string; createdAt: string }[];
};
type StoredOffer = { tierId: string; price: number; delay: number; supplierReference: string; deliveryDate: string };
type OfferRow = StoredOffer & { rfqId: string; supplierId: string; draftPrice: number; quantity: number };
// Both projections use the supplier's first response date, even after a partial update.
const deliveryDateSql = `to_char((s.responded_at AT TIME ZONE 'Europe/Paris')::date + o.delay_days,'YYYY-MM-DD')`;
const headerColumns = `id::text,title,currency,status,awarded_supplier_id::text AS "awardedSupplierId",
  order_id::text AS "orderId",award_tier_ids::text[] AS "awardTierIds",created_at::text AS "createdAt",closed_at::text AS "closedAt"`;

// Preview and dispatch use exactly the same validity rules. Never pick an
// arbitrary secondary contact when the supplier has no usable destination.
export const materialRfqSupplierEmails = `
  f.email AS "supplierEmail", (
    SELECT contact.email FROM public.fournisseur_contacts contact
    WHERE contact.fournisseur_id=f.id AND contact.actif AND contact.is_primary
  ) AS "primaryEmail"`;

export function normalizeRfqEmail(email: string | null) {
  const clean = email?.trim().toLowerCase();
  return clean && clean.length <= 254 && /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(clean) ? clean : null;
}

export function resolveRfqSupplierEmail(supplierEmail: string | null, primaryEmail: string | null) {
  return normalizeRfqEmail(supplierEmail) ?? normalizeRfqEmail(primaryEmail);
}

function rfqNotFound() {
  return new HttpError(404, "MATERIAL_RFQ_NOT_FOUND", "Appel d’offres introuvable.");
}

function rfqNotOpen() {
  return new HttpError(409, "MATERIAL_RFQ_CLOSED", "Cet appel d’offres est clôturé.");
}

async function readHeadersTx(tx: Db, ids: string[], lock = false): Promise<Header[]> {
  const { rows } = await tx.query<Header>(
    `SELECT ${headerColumns} FROM public.material_rfqs WHERE id=ANY($1::uuid[]) ${lock ? "FOR UPDATE" : ""}`, [ids],
  );
  return rows;
}

export async function lockRfqTx(tx: PoolClient, id: string) {
  const [header] = await readHeadersTx(tx, [id], true);
  if (!header) throw rfqNotFound();
  return header;
}

async function readDetailsTx(tx: Db, headers: Header[]) {
  if (!headers.length) return [];
  const ids = headers.map(row => row.id);
  const lines = await tx.query<LineRow>(
      `SELECT id::text,rfq_id::text AS "rfqId",need_id::text AS "needId",snapshot
       FROM public.material_rfq_lines WHERE rfq_id=ANY($1::uuid[]) ORDER BY position`, [ids]);
  const tiers = await tx.query<TierRow>(
      `SELECT id::text,line_id::text AS "lineId",quantity::float8
       FROM public.material_rfq_tiers WHERE rfq_id=ANY($1::uuid[]) ORDER BY quantity,id`, [ids]);
  const suppliers = await tx.query<SupplierRow>(
      `SELECT s.supplier_id::text AS id,s.rfq_id::text AS "rfqId",s.supplier_name AS name,
        s.dispatch_started_at IS NOT NULL AS started,s.email,${materialRfqSupplierEmails},
        s.send_status AS "sendStatus",s.sent_at::text AS "sentAt",s.responded_at::text AS "respondedAt",s.dispatch_issue AS "dispatchIssue",
        attachment.name AS "attachmentName",COALESCE(attachment.items,'[]'::jsonb) AS attachments
       FROM public.material_rfq_suppliers s JOIN public.fournisseurs f ON f.id=s.supplier_id
       LEFT JOIN LATERAL (
         SELECT (array_agg(filename ORDER BY created_at DESC,id DESC))[1] AS name,
           jsonb_agg(jsonb_build_object('id',id,'name',filename,'createdAt',created_at)
             ORDER BY created_at DESC,id DESC) AS items
         FROM public.material_rfq_response_attachments a WHERE a.rfq_id=s.rfq_id AND a.supplier_id=s.supplier_id
       ) attachment ON true WHERE s.rfq_id=ANY($1::uuid[]) ORDER BY s.supplier_name,s.supplier_id`, [ids]);
  const offers = await tx.query<OfferRow>(
      `SELECT o.rfq_id::text AS "rfqId",o.supplier_id::text AS "supplierId",o.tier_id::text AS "tierId",o.price::float8,
        o.price::numeric(16,4)::float8 AS "draftPrice",t.quantity::float8,
        o.delay_days AS delay,o.supplier_reference AS "supplierReference",${deliveryDateSql} AS "deliveryDate"
       FROM public.material_rfq_offers o JOIN public.material_rfq_suppliers s USING (rfq_id,supplier_id)
       JOIN public.material_rfq_tiers t ON t.id=o.tier_id AND t.rfq_id=o.rfq_id
       WHERE o.rfq_id=ANY($1::uuid[]) ORDER BY o.tier_id`, [ids]);
  return headers.map(header => ({
    ...header,
    lines: lines.rows.filter(line => line.rfqId === header.id).map(({ id, needId, snapshot }) => ({
      id, needId, designation: snapshot.designation, section: snapshot.section ?? snapshot.designation,
      requirements: snapshot.requirements, sourceBarLengthMm: snapshot.sourceBarLengthMm ?? null,
      unit: snapshot.unit, due: snapshot.due,
      tiers: tiers.rows.filter(tier => tier.lineId === id).map(({ id, quantity }) => ({ id, quantity })),
    })),
    suppliers: suppliers.rows.filter(row => row.rfqId === header.id).map(({ rfqId: _rfqId, started, supplierEmail, primaryEmail, ...supplier }) => ({
      ...supplier, email: started ? supplier.email : resolveRfqSupplierEmail(supplierEmail, primaryEmail),
      offers: offers.rows.filter(offer => offer.rfqId === header.id && offer.supplierId === supplier.id)
        .map(({ tierId, price, delay, supplierReference, deliveryDate, draftPrice, quantity }) => ({
          tierId, price, delay, supplierReference, deliveryDate, draftPrice,
          // The offer keeps 6 decimals. The order stores unit prices at scale 4.
          merchandiseHT: computeLigneTotaux({
            quantite: quantity, prix_unitaire_ht: draftPrice, remise_pct: 0, tva_pct: 20, frais_ht: 0,
          }).net_ht,
        })),
    })),
  }));
}

export type MaterialRfq = Awaited<ReturnType<typeof readDetailsTx>>[number];

export async function readMaterialRfq(id: string, tx: Db = pool) {
  const headers = await readHeadersTx(tx, [id]);
  if (!headers.length) throw rfqNotFound();
  return (await readDetailsTx(tx, headers))[0];
}

export async function listMaterialRfqs({ page, limit }: MaterialPurchasingPage) {
  const { rows } = await pool.query<Header>(
    `SELECT ${headerColumns} FROM public.material_rfqs ORDER BY created_at DESC,id LIMIT $1 OFFSET $2`,
    [limit + 1, (page - 1) * limit],
  );
  return { rfqs: await readDetailsTx(pool, rows.slice(0, limit)), hasMore: rows.length > limit };
}

async function addSuppliersTx(tx: PoolClient, id: string, supplierIds: string[]) {
  const { rows } = await tx.query<{ id: string }>(
    "SELECT supplier_id::text AS id FROM public.material_rfq_suppliers WHERE rfq_id=$1::uuid", [id],
  );
  const prior = new Set(rows.map(supplier => supplier.id));
  const additional = supplierIds.filter(supplierId => !prior.has(supplierId));
  if (prior.size + additional.length > 20) {
    throw new HttpError(422, "MATERIAL_RFQ_SUPPLIERS_LIMIT", "Un appel d’offres peut avoir jusqu’à 20 fournisseurs.");
  }
  for (const supplierId of additional) {
    const supplier = await fetchFournisseurMini(tx, supplierId);
    assertFournisseurCommandable(supplier);
    await tx.query(`INSERT INTO public.material_rfq_suppliers(rfq_id,supplier_id,supplier_name)
      VALUES($1::uuid,$2::uuid,$3)`, [id, supplierId, supplier.nom || supplier.code || "Fournisseur"]);
  }
}

function assertTierQuantityValid(need: MaterialPurchaseNeedInput, requested: number) {
  const result = materialPurchaseQuantity(requested, null, null, need.unit, need.sourceBarLengthMm,
    { stockUnit: need.stockUnit ?? need.unit, coefficient: need.coefficient ?? 1 });
  if (result.problem || Math.abs(result.ordered - requested) > 0.0005 ||
      /^barres?$/i.test(need.unit) && !Number.isInteger(requested)) {
    throw new HttpError(422, "MATERIAL_RFQ_BAR_QUANTITY",
      `La quantité pour « ${need.section ?? need.designation} » doit correspondre à un nombre de barres entières.`);
  }
}

export async function createMaterialRfq(input: MaterialsRfqDraft, audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    const ids = input.lines.map(line => line.needId);
    await lockMaterialPurchaseNeedOfsTx(tx, ids);
    const needs = await lockMaterialPurchaseNeedsTx(tx, ids);
    await assertPurchaseNeedsCurrent(tx, needs, "OPEN");
    const { rows: currency } = await tx.query("SELECT code FROM public.currencies WHERE code=$1", [input.currency]);
    if (!currency.length) throw new HttpError(422, "MATERIAL_RFQ_CURRENCY", "La devise n’existe pas.");
    const { rows: [header] } = await tx.query<{ id: string }>(
      `INSERT INTO public.material_rfqs(title,currency,created_by) VALUES($1,$2,$3) RETURNING id::text`,
      [input.title, input.currency, audit.user_id],
    );
    for (const [index, need] of needs.entries()) {
      const row = input.lines[index];
      const snapshot = { ...need.snapshot, due: row.due };
      for (const count of row.quantities) assertTierQuantityValid(snapshot, count);
      const { rows: [line] } = await tx.query<{ id: string }>(
        `INSERT INTO public.material_rfq_lines(rfq_id,need_id,position,snapshot)
         VALUES($1::uuid,$2::uuid,$3,$4::jsonb) RETURNING id::text`,
        [header.id, need.id, index + 1, JSON.stringify(snapshot)],
      );
      await tx.query(`INSERT INTO public.material_rfq_tiers(rfq_id,line_id,quantity)
        SELECT $1::uuid,$2::uuid,n FROM unnest($3::numeric[]) n`, [header.id, line.id, row.quantities]);
    }
    await addSuppliersTx(tx, header.id, input.supplierIds);
    await tx.query(`UPDATE public.material_purchase_needs SET status='RFQ',updated_by=$2,updated_at=now()
      WHERE id=ANY($1::uuid[])`, [ids, audit.user_id]);
    await insertAuditLog(tx, audit, { action: "material_purchasing.rfq.created", entity_type: "material_rfq",
      entity_id: header.id, details: { needs: ids, suppliers: input.supplierIds } });
    return readMaterialRfq(header.id, tx);
  });
}

export async function addMaterialRfqSuppliers(id: string, supplierIds: string[], audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    const header = await lockRfqTx(tx, id);
    if (header.status !== "OPEN") throw rfqNotOpen();
    await addSuppliersTx(tx, id, supplierIds);
    await insertAuditLog(tx, audit, { action: "material_purchasing.rfq.suppliers_added", entity_type: "material_rfq",
      entity_id: id, details: { supplierIds } });
    return readMaterialRfq(id, tx);
  });
}

async function lockInvitationTx(tx: PoolClient, id: string, supplierId: string) {
  const { rows: [invitation] } = await tx.query<{ responseDate: string }>(`
    SELECT to_char(COALESCE(responded_at,now()) AT TIME ZONE 'Europe/Paris','YYYY-MM-DD') AS "responseDate"
    FROM public.material_rfq_suppliers
    WHERE rfq_id=$1::uuid AND supplier_id=$2::uuid FOR UPDATE`, [id, supplierId]);
  if (!invitation) throw new HttpError(404, "MATERIAL_RFQ_SUPPLIER_NOT_FOUND", "Ce fournisseur ne participe pas à cet appel d’offres.");
  return invitation.responseDate;
}

export async function saveMaterialRfqOffers(id: string, supplierId: string, offers: MaterialRfqOffer[], audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    const header = await lockRfqTx(tx, id);
    const responseDate = await lockInvitationTx(tx, id, supplierId);
    const normalized = offers.map(offer => {
      // ISO calendar days are parsed at UTC midnight, so DST never adds or removes a day.
      const delay = offer.deliveryDate === undefined ? offer.delay :
        (Date.parse(offer.deliveryDate) - Date.parse(responseDate)) / 86_400_000;
      if (delay === undefined || !Number.isInteger(delay) || delay < 0 || delay > 3650) {
        throw new HttpError(422, "MATERIAL_RFQ_DELIVERY_DATE_INVALID",
          "La date de livraison doit se situer entre la première réponse du fournisseur et 3 650 jours après celle-ci.",
          { tierId: offer.tierId, field: "deliveryDate" });
      }
      return { ...offer, delay };
    });
    const ids = normalized.map(offer => offer.tierId);
    const { rows: valid } = await tx.query<{ id: string }>(
      "SELECT id::text FROM public.material_rfq_tiers WHERE rfq_id=$1::uuid AND id=ANY($2::uuid[])", [id, ids],
    );
    if (valid.length !== ids.length) {
      throw new HttpError(422, "MATERIAL_RFQ_TIER_UNKNOWN", "Un palier ne fait pas partie de cette consultation.");
    }
    const selected = header.awardedSupplierId === supplierId ? new Set(header.awardTierIds) : new Set<string>();
    const current = selected.size ? (await readMaterialRfq(id, tx)).suppliers.find(s => s.id === supplierId)?.offers ?? [] : [];
    for (const offer of normalized) {
      if (!selected.has(offer.tierId)) continue;
      const awarded = current.find(row => row.tierId === offer.tierId);
      if (awarded?.price !== offer.price || awarded.delay !== offer.delay ||
          (offer.supplierReference !== undefined && awarded.supplierReference !== offer.supplierReference)) {
        throw new HttpError(409, "MATERIAL_RFQ_OFFER_AWARDED", "Les conditions reprises dans le bon de commande sont figées.");
      }
    }
    const changes = normalized.filter(offer => !selected.has(offer.tierId));
    if (changes.length) {
      // Historical column is NOT NULL. Empty means no code supplied, never erase an existing reference.
      await tx.query(`INSERT INTO public.material_rfq_offers(rfq_id,supplier_id,tier_id,price,delay_days,supplier_reference)
        SELECT $1::uuid,$2::uuid,(o->>'tierId')::uuid,(o->>'price')::numeric,(o->>'delay')::integer,COALESCE(o->>'supplierReference','')
        FROM jsonb_array_elements($3::jsonb) o
        ON CONFLICT (rfq_id,supplier_id,tier_id) DO UPDATE SET price=EXCLUDED.price,delay_days=EXCLUDED.delay_days,
          supplier_reference=COALESCE(NULLIF(EXCLUDED.supplier_reference,''),material_rfq_offers.supplier_reference),updated_at=now()`,
      [id, supplierId, JSON.stringify(changes)]);
    }
    await tx.query(`UPDATE public.material_rfq_suppliers SET responded_at=COALESCE(responded_at,now())
      WHERE rfq_id=$1::uuid AND supplier_id=$2::uuid`, [id, supplierId]);
    await insertAuditLog(tx, audit, { action: "material_purchasing.rfq.response", entity_type: "material_rfq",
      entity_id: id, details: { supplierId, offers } });
    return readMaterialRfq(id, tx);
  });
}

export async function saveMaterialRfqAttachment(id: string, supplierId: string, file: {
  filename: string; mimeType: string; sha256: string; bytes: Buffer;
}, audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    await lockRfqTx(tx, id);
    await lockInvitationTx(tx, id, supplierId);
    const row = await tx.query(`INSERT INTO public.material_rfq_response_attachments(rfq_id,supplier_id,filename,mime_type,sha256,content,created_by)
      VALUES($1::uuid,$2::uuid,$3,$4,$5,$6,$7)
      ON CONFLICT (rfq_id,supplier_id,sha256) DO NOTHING`, [id, supplierId, file.filename, file.mimeType, file.sha256, file.bytes, audit.user_id]);
    await tx.query(`UPDATE public.material_rfq_suppliers SET responded_at=COALESCE(responded_at,now())
      WHERE rfq_id=$1::uuid AND supplier_id=$2::uuid`, [id, supplierId]);
    if (row.rowCount) await insertAuditLog(tx, audit, { action: "material_purchasing.rfq.attachment", entity_type: "material_rfq",
      entity_id: id, details: { supplierId, sha256: file.sha256 } });
    return readMaterialRfq(id, tx);
  });
}

export async function readMaterialRfqAttachment(id: string, supplierId: string, attachmentId?: string) {
  const { rows: [file] } = await pool.query<{ filename: string; mimeType: string; bytes: Buffer }>(
    `SELECT filename,mime_type AS "mimeType",content AS bytes FROM public.material_rfq_response_attachments
      WHERE rfq_id=$1::uuid AND supplier_id=$2::uuid AND ($3::uuid IS NULL OR id=$3::uuid)
      ORDER BY created_at DESC,id DESC LIMIT 1`, [id, supplierId, attachmentId ?? null],
  );
  if (!file) throw new HttpError(404, "MATERIAL_RFQ_ATTACHMENT_NOT_FOUND", "Aucune pièce jointe pour cette réponse.");
  return file;
}

export async function awardMaterialRfq(id: string, input: MaterialRfqAward, audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    const header = await lockRfqTx(tx, id);
    if (header.status === "AWARDED" && header.awardedSupplierId === input.supplierId &&
        header.awardTierIds?.length === input.tierIds.length && input.tierIds.every(tier => header.awardTierIds?.includes(tier))) {
      const { rows } = await tx.query<{ id: string; code: string }>(
        "SELECT id::text,code FROM public.commande_fournisseur WHERE id=$1::uuid", [header.orderId],
      );
      return { rfq: await readMaterialRfq(id, tx), commands: rows };
    }
    if (header.status !== "OPEN") throw rfqNotOpen();
    await lockInvitationTx(tx, id, input.supplierId);
    const { rows } = await tx.query<LineRow & StoredOffer & { quantity: number }>(
      `SELECT l.id::text,l.need_id::text AS "needId",l.snapshot,t.id::text AS "tierId",t.quantity::float8,
          o.price::float8,o.delay_days AS delay,o.supplier_reference AS "supplierReference",${deliveryDateSql} AS "deliveryDate"
       FROM public.material_rfq_lines l
       JOIN public.material_rfq_tiers t ON t.line_id=l.id
       JOIN public.material_rfq_offers o ON o.rfq_id=l.rfq_id AND o.tier_id=t.id AND o.supplier_id=$3::uuid
       JOIN public.material_rfq_suppliers s ON s.rfq_id=o.rfq_id AND s.supplier_id=o.supplier_id
       WHERE l.rfq_id=$1::uuid AND t.id=ANY($2::uuid[]) ORDER BY l.position`, [id, input.tierIds, input.supplierId],
    );
    const { rows: allLines } = await tx.query<{ id: string }>("SELECT id::text FROM public.material_rfq_lines WHERE rfq_id=$1::uuid", [id]);
    if (rows.length !== input.tierIds.length || rows.length !== allLines.length ||
        new Set(rows.map(row => row.id)).size !== allLines.length) {
      throw new HttpError(422, "MATERIAL_RFQ_AWARD_INCOMPLETE", "Choisissez un palier chiffré par ce fournisseur pour chaque ligne.");
    }
    if (input.expectedOffers) {
      const expected = new Map(input.expectedOffers.map(item => [item.tierId, item]));
      if (expected.size !== input.expectedOffers.length || expected.size !== rows.length || rows.some(row => {
        const previous = expected.get(row.tierId);
        return !previous || previous.price !== row.price || previous.deliveryDate !== row.deliveryDate;
      })) {
        throw new HttpError(409, "MATERIAL_RFQ_TERMS_CHANGED",
          "Les conditions ont changé. Relisez la réponse avant de confirmer l’attribution.");
      }
    }
    const needIds = rows.map(row => row.needId);
    await lockMaterialPurchaseNeedOfsTx(tx, needIds);
    const needs = await lockMaterialPurchaseNeedsTx(tx, needIds);
    await assertPurchaseNeedsCurrent(tx, needs, "RFQ");
    const lines = rows.map((row, index) => materialNeedToOrderLine({ ...row.snapshot,needId:needs[index].effectiveNeedId }, input.supplierId,
      { ...row, due: row.snapshot.due, currency: header.currency }));
    const commands = await createMaterialDraftsTx(tx, lines, audit, { standalone: true });
    const [order] = commands;
    await tx.query(`UPDATE public.material_purchase_needs SET status='ORDERED',order_id=$2::uuid,updated_by=$3,updated_at=now()
      WHERE id=ANY($1::uuid[])`, [needIds, order.id, audit.user_id]);
    for (const [index, row] of rows.entries()) {
      const line = lines[index];
      const assigned = quantity(row.snapshot.assigned - line.assigned);
      if (assigned <= 0) continue;
      const coefficient = row.snapshot.coefficient ?? 1;
      const remainder = materialPurchaseQuantity(Math.ceil(assigned / (row.snapshot.usablePerBar ?? coefficient) * 1000 - 1e-8) / 1000,
        null, null, row.snapshot.unit, row.snapshot.sourceBarLengthMm,
        { coefficient, stockUnit: row.snapshot.stockUnit ?? row.snapshot.unit });
      if (remainder.problem) throw new HttpError(422, "MATERIAL_RFQ_REMAINDER_INVALID", remainder.problem);
      const orderedQuantity = /^barres?$/i.test(row.snapshot.unit) ? Math.ceil(remainder.ordered) : remainder.ordered;
      await saveMaterialPurchaseNeedTx(tx, { ...row.snapshot, needId: needs[index].effectiveNeedId, quantity: orderedQuantity, assigned }, audit);
    }
    await tx.query(`UPDATE public.material_rfqs SET status='AWARDED',awarded_supplier_id=$2::uuid,
      order_id=$3::uuid,award_tier_ids=$4::uuid[],award_snapshot=$5::jsonb,closed_at=now() WHERE id=$1::uuid`,
    [id, input.supplierId, order.id, input.tierIds, JSON.stringify(rows)]);
    await insertAuditLog(tx, audit, { action: "material_purchasing.rfq.awarded", entity_type: "material_rfq",
      entity_id: id, details: { supplierId: input.supplierId, orderId: order.id, tierIds: input.tierIds } });
    return { rfq: await readMaterialRfq(id, tx), commands };
  });
}

export async function cancelMaterialRfq(id: string, audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    const header = await lockRfqTx(tx, id);
    if (header.status === "CANCELLED") return readMaterialRfq(id, tx);
    if (header.status !== "OPEN") throw rfqNotOpen();
    const { rows } = await tx.query<{ id: string }>(
      "SELECT need_id::text AS id FROM public.material_rfq_lines WHERE rfq_id=$1::uuid ORDER BY need_id", [id],
    );
    const ids = rows.map(row => row.id);
    await lockMaterialPurchaseNeedOfsTx(tx, ids);
    await lockMaterialPurchaseNeedsTx(tx, ids);
    await tx.query(`UPDATE public.material_purchase_needs SET status='OPEN',updated_at=now(),updated_by=$2
      WHERE id=ANY($1::uuid[]) AND status='RFQ'`, [ids, audit.user_id]);
    await tx.query("UPDATE public.material_rfqs SET status='CANCELLED',closed_at=now() WHERE id=$1::uuid", [id]);
    await insertAuditLog(tx, audit, { action: "material_purchasing.rfq.cancelled", entity_type: "material_rfq", entity_id: id, details: {} });
    return readMaterialRfq(id, tx);
  });
}
