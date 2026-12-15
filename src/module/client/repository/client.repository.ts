// src/module/clients/repository/clients.repository.ts
import type { PoolClient } from "pg";

import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import type { CreateClientDTO, ClientPatchDTO } from "../validators/client.validators";
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";
import type { CreateAuditLogBodyDTO } from "../../audit-logs/validators/audit-logs.validators";
import { generateClientCode } from "../../../shared/codes/code-generator.service";
import type { CreateClientContactInput, ClientContactRow } from "../services/client.service";
import type { DuplicateCheckDTO } from "../validators/client.validators";
import { queueCreationPdfArchive } from "../../../shared/authoritative-documents/authoritative-document.service";
import { authoritativePdfFilename } from "../../../shared/authoritative-documents/authoritative-document.filename";
import { buildInternalCreationSnapshot } from "../../../shared/authoritative-documents/internal-creation-snapshot";
import { repoFindAuthoritativePdfByIdempotency } from "../../../shared/authoritative-documents/authoritative-document.repository";

export type AuditContext = {
  user_id: number;
  ip: string | null;
  user_agent: string | null;
  device_type: string | null;
  os: string | null;
  browser: string | null;
  path: string | null;
  page_key: string | null;
  client_session_id: string | null;
};

type DbQueryer = Pick<PoolClient, "query">;

const clientCodeExistsMessage = "Un client avec ce code existe déjà.";
const clientSiretExistsMessage = "Un client avec ce SIRET existe déjà.";

function getPgErrorInfo(err: unknown): { code: string | null; constraint: string | null } {
  const e = err as { code?: unknown; constraint?: unknown } | null;
  return {
    code: typeof e?.code === "string" ? e.code : null,
    constraint: typeof e?.constraint === "string" ? e.constraint : null,
  };
}

async function insertAuditLog(
  tx: DbQueryer,
  audit: AuditContext,
  entry: {
    action: string;
    entity_type?: string | null;
    entity_id?: string | null;
    details?: Record<string, unknown> | null;
  }
) {
  const body: CreateAuditLogBodyDTO = {
    event_type: "ACTION",
    action: entry.action,
    page_key: audit.page_key,
    entity_type: entry.entity_type ?? null,
    entity_id: entry.entity_id ?? null,
    path: audit.path,
    client_session_id: audit.client_session_id,
    details: entry.details ?? null,
  };

  await repoInsertAuditLog({
    user_id: audit.user_id,
    body,
    ip: audit.ip,
    user_agent: audit.user_agent,
    device_type: audit.device_type,
    os: audit.os,
    browser: audit.browser,
    tx,
  });
}

async function insertAddressFacturation(client: any, a: CreateClientDTO["bill_address"]) {
  const { rows } = await client.query(
    `INSERT INTO adresse_facturation (street,house_number,address_complement,postal_code,city,country,name)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     RETURNING bill_address_id`,
    [a.street, a.house_number ?? null, a.address_complement ?? null, a.postal_code, a.city, a.country, a.name]
  );
  return rows[0].bill_address_id as string;
}

/**
 * Duplicate guard on SIRET (14 digits = unique legal establishment id).
 * Application-level check inside the same transaction : legacy rows may hold
 * duplicates, so a DB unique index cannot be created yet (see patch verify
 * script). The race window left open is closed operationally by this check +
 * the audit trail; the unique index is the documented target once legacy data
 * is confirmed clean.
 */
async function ensureSiretAvailable(db: DbQueryer, siret: string | null | undefined, excludeClientId?: string) {
  const normalized = typeof siret === "string" ? siret.trim() : "";
  if (!normalized) return;

  const result = await db.query(
    `SELECT client_id::text AS client_id, company_name, client_code
       FROM clients
      WHERE siret = $1
      LIMIT 1`,
    [normalized]
  );
  const existing = (result.rows as Array<{ client_id: string; company_name: string; client_code: string | null }>)[0];
  if (existing && existing.client_id !== excludeClientId) {
    throw new HttpError(409, "CLIENT_SIRET_EXISTS", clientSiretExistsMessage, {
      client_id: existing.client_id,
      company_name: existing.company_name,
      client_code: existing.client_code,
    });
  }
}

async function insertAddressLivraison(client: any, a: CreateClientDTO["delivery_address"]) {
  const { rows } = await client.query(
    `INSERT INTO adresse_livraison (street,house_number,address_complement,postal_code,city,country,name)
     VALUES ($1,$2,$3,$4,$5,$6,$7)
     RETURNING delivery_address_id`,
    [a.street, a.house_number ?? null, a.address_complement ?? null, a.postal_code, a.city, a.country, a.name]
  );
  return rows[0].delivery_address_id as string;
}

async function upsertBank(client: any, bank: NonNullable<CreateClientDTO["bank"]>) {
  const { rows } = await client.query(
    `INSERT INTO informations_bancaires (iban,bic,name)
     VALUES ($1,$2,$3)
     ON CONFLICT (iban) DO UPDATE SET bic=EXCLUDED.bic, name=EXCLUDED.name
     RETURNING bank_info_id`,
    [bank.iban, bank.bic ?? null, bank.bank_name ?? null]
  );
  return rows[0].bank_info_id as string;
}

async function insertClient(
  db: any,
  dto: CreateClientDTO,
  billAddrId: string,
  delivAddrId: string,
  bankInfoId: string | null,
  clientCode: string,
  createdBy: number
): Promise<string> {
  const normalizedProvidedDocsId =
    dto.provided_documents_id && dto.provided_documents_id.trim() !== ''
      ? dto.provided_documents_id
      : null;

  const normalizedBillerId =
    typeof dto.biller_id === "string" && dto.biller_id.trim() !== "" ? dto.biller_id : null;

  const q = `
  INSERT INTO clients (
    client_code,
    company_name, customer_type, individual_first_name, individual_last_name, contact_id,
    email, phone, website_url,
    siret, siren, vat_number, naf_code,
    status, blocked, reason, creation_date,
    biller_id,
     delivery_address_id, bill_address_id, bank_info_id,
    observations, provided_documents_id,
    quality_levels,
    devise, encours_max, incoterm, langue,
    compte_tiers, groupe_financier,
    electronic_address_scheme, electronic_address_value,
    electronic_address_directory_entry_id, electronic_address_verified_at,
    created_by, updated_by
  ) VALUES (
    $1, $2, $3, NULLIF($4,''), NULLIF($5,''), $6,
    NULLIF($7,''), NULLIF($8,''), NULLIF($9,''),
    NULLIF($10,''), NULLIF($11,''), NULLIF($12,''), NULLIF($13,''),
    $14, $15, NULLIF($16,''), COALESCE($17::timestamp, now()),
    $18,
    $19, $20, $21,
    NULLIF($22,''), $23,
    COALESCE($24::text[], '{}'),
    NULLIF($25,''), $26, NULLIF($27,''), NULLIF($28,''),
    NULLIF($29,''), NULLIF($30,''),
    NULLIF($31,''), NULLIF($32,''), NULL, NULL,
    $33, $33
  )
  RETURNING client_id
`;


 const { rows } = await db.query(q, [
  clientCode,
  dto.company_name, dto.customer_type ?? "PROFESSIONAL", dto.individual_first_name ?? "", dto.individual_last_name ?? "", null,
  dto.email ?? "", dto.phone ?? "", dto.website_url ?? "",
  dto.siret ?? "", dto.siren ?? "", dto.vat_number ?? "", dto.naf_code ?? "",
  dto.status, dto.blocked, dto.reason ?? "", dto.creation_date,
   normalizedBillerId,
   delivAddrId, billAddrId, bankInfoId,
   dto.observations ?? "", normalizedProvidedDocsId,
   dto.quality_levels ?? [],
   dto.devise ?? "", dto.encours_max ?? null, dto.incoterm ?? "", dto.langue ?? "",
   dto.compte_tiers ?? "", dto.groupe_financier ?? "",
   dto.electronic_address?.scheme ?? "", dto.electronic_address?.value ?? "",
   createdBy
]);

  return rows[0].client_id as string;
}

async function insertPrimaryContact(
  client: any,
  dto: NonNullable<CreateClientDTO["primary_contact"]>,
  clientId: string
) {
  const { rows } = await client.query(
    `INSERT INTO contacts (first_name,last_name,civility,role,phone_direct,phone_personal,email,client_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     RETURNING contact_id`,
    [
      dto.first_name,
      dto.last_name,
      dto.civility ?? null,
      dto.role ?? null,
      dto.phone_direct ?? null,
      dto.phone_personal ?? null,
      dto.email,
      clientId,
    ]
  );
  return rows[0].contact_id as string;
}

async function insertContact(db: any, c: NonNullable<CreateClientDTO["contacts"]>[number], clientId: string) {
  const { rows } = await db.query(
    `INSERT INTO contacts (first_name,last_name,civility,role,phone_direct,phone_personal,email,client_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
     RETURNING contact_id`,
    [
      c.first_name,
      c.last_name,
      c.civility ?? null,
      c.role ?? null,
      c.phone_direct ?? null,
      c.phone_personal ?? null,
      c.email,
      clientId,
    ]
  );
  return rows[0].contact_id as string;
}

async function updateContact(
  db: any,
  contactId: string,
  c: NonNullable<CreateClientDTO["contacts"]>[number]
) {
  await db.query(
    `UPDATE contacts
        SET first_name     = $1,
            last_name      = $2,
            civility       = $3,
            role           = $4,
            phone_direct   = $5,
            phone_personal = $6,
            email          = $7
      WHERE contact_id = $8`,
    [
      c.first_name,
      c.last_name,
      c.civility ?? null,
      c.role ?? null,
      c.phone_direct ?? null,
      c.phone_personal ?? null,
      c.email,
      contactId,
    ]
  );
}

async function fetchExistingContacts(db: any, clientId: string) {
  const { rows } = await db.query(
    `SELECT contact_id
       FROM contacts
      WHERE client_id = $1`,
    [clientId]
  );
  return rows.map((r: any) => String(r.contact_id));
}



async function linkPaymentModes(db: any, clientId: string, idsOrCodes: string[]) {
  if (!idsOrCodes?.length) return;

  const paymentIds = await resolvePaymentIds(db, idsOrCodes);

  const params = [clientId, ...paymentIds];
  const values = paymentIds.map((_, i) => `($1,$${i + 2})`).join(',');

  await db.query(
    `INSERT INTO client_payment_modes (client_id, payment_id)
     VALUES ${values}
     ON CONFLICT (client_id,payment_id) DO NOTHING`,
    params
  );
}




// src/module/clients/repository/clients.repository.ts

type PaymentRow = { payment_id: string };

const uuidRe =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function resolvePaymentIds(db: any, ids: string[]): Promise<string[]> {
  if (!Array.isArray(ids) || ids.length === 0) return [];

  // keep only valid-looking UUIDs; trim & dedupe
  const asked = Array.from(
    new Set(
      ids
        .map((v) => (v ?? "").trim())
        .filter((v): v is string => v.length > 0 && uuidRe.test(v))
    )
  );
  if (asked.length === 0) return [];

  // select by UUIDs
  const result = await db.query(
    `SELECT payment_id
       FROM mode_reglement
      WHERE payment_id = ANY($1::uuid[])`,
    [asked]
  );
  const rows = result.rows as PaymentRow[];

  const found = new Set(rows.map((r) => r.payment_id));
  const missing = asked.filter((id) => !found.has(id));

  if (missing.length) {
    const err = new Error(`Unknown payment_id(s): ${missing.join(", ")}`);
    (err as any).status = 400;
    throw err;
  }

  return Array.from(found);
}



async function findIdempotentReplay(
  db: DbQueryer,
  idempotencyKey: string
): Promise<{ client_id: string; client_code: string } | null> {
  const existing = await db.query(
    `SELECT c.client_id::text AS client_id, c.client_code
       FROM client_create_idempotency k
       JOIN clients c ON c.client_id::text = k.client_id
      WHERE k.idempotency_key = $1
      LIMIT 1`,
    [idempotencyKey]
  );
  const row = (existing.rows as Array<{ client_id: string; client_code: string | null }>)[0];
  if (!row) return null;
  return { client_id: row.client_id, client_code: row.client_code ?? "" };
}

function text(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const normalized = String(value).trim();
  return normalized || null;
}

function addressLine(row: Record<string, unknown>, prefix: "bill" | "delivery"): string | null {
  const street = [text(row[`${prefix}_house_number`]), text(row[`${prefix}_street`])].filter(Boolean).join(" ");
  const city = [text(row[`${prefix}_postal_code`]), text(row[`${prefix}_city`])].filter(Boolean).join(" ");
  return [text(row[`${prefix}_name`]), street, text(row[`${prefix}_address_complement`]), city, text(row[`${prefix}_country`])]
    .filter(Boolean)
    .join(", ") || null;
}

/** Server-read, bank-secret-free snapshot for the consolidated GED client fiche. */
export async function buildClientProfileSnapshot(tx: DbQueryer, clientId: string) {
  const detail = await tx.query(
    `SELECT c.client_id::text AS client_id, c.client_code, c.company_name,
            c.email, c.phone, c.website_url, c.siret, c.vat_number, c.naf_code,
            c.status, c.blocked, c.reason, c.creation_date::text AS creation_date,
            c.observations, c.updated_at::text AS source_revision,
            logo.version_id AS entity_image_version_id,
            NULLIF(btrim(to_jsonb(c)->>'devise'), '') AS devise,
            NULLIF(btrim(to_jsonb(c)->>'encours_max'), '') AS encours_max,
            NULLIF(btrim(to_jsonb(c)->>'incoterm'), '') AS incoterm,
            NULLIF(btrim(to_jsonb(c)->>'langue'), '') AS langue,
            NULLIF(btrim(to_jsonb(c)->>'compte_tiers'), '') AS compte_tiers,
            NULLIF(btrim(to_jsonb(c)->>'groupe_financier'), '') AS groupe_financier,
            c.contact_id::text AS primary_contact_id,
            f.biller_name,
            af.name AS bill_name, af.house_number AS bill_house_number, af.street AS bill_street,
            af.address_complement AS bill_address_complement, af.postal_code AS bill_postal_code,
            af.city AS bill_city, af.country AS bill_country,
            al.name AS delivery_name, al.house_number AS delivery_house_number, al.street AS delivery_street,
            al.address_complement AS delivery_address_complement, al.postal_code AS delivery_postal_code,
            al.city AS delivery_city, al.country AS delivery_country
       FROM clients c
       LEFT JOIN factureur f ON f.biller_id = c.biller_id
       LEFT JOIN adresse_facturation af ON af.bill_address_id = c.bill_address_id
       LEFT JOIN adresse_livraison al ON al.delivery_address_id = c.delivery_address_id
       LEFT JOIN LATERAL (
         SELECT v.id::text AS version_id
           FROM public.ged_document_links l
           JOIN public.ged_documents d ON d.id = l.document_id
           JOIN public.ged_document_versions v ON v.id = d.current_version_id
           JOIN public.ged_blobs b ON b.id = v.blob_id
           JOIN public.ged_upload_sessions s ON s.id = v.upload_session_id
          WHERE l.entity_type = 'CLIENT'
            AND l.entity_id = c.client_id::text
            AND d.class_key = 'IMAGE_ENTITE'
            AND d.archived_at IS NULL
            AND s.scan_status = 'clean'
            AND b.mime_type IN ('image/png', 'image/jpeg')
          ORDER BY d.updated_at DESC, d.id DESC
          LIMIT 1
       ) logo ON true
      WHERE c.client_id = $1
      FOR UPDATE OF c`,
    [clientId]
  );
  const row = detail.rows[0] as Record<string, unknown> | undefined;
  if (!row) throw new HttpError(404, "CLIENT_NOT_FOUND", "Client not found");

  const contacts = await tx.query(
    `SELECT first_name, last_name, email, phone_direct, role,
            CASE WHEN contact_id::text = $2 THEN 'Oui' ELSE 'Non' END AS principal
       FROM contacts
      WHERE client_id = $1
      ORDER BY (contact_id::text = $2) DESC, last_name, first_name`,
    [clientId, text(row.primary_contact_id) ?? ""]
  );
  const paymentModes = await tx.query(
    `SELECT mr.payment_code AS code, mr.type
       FROM client_payment_modes cpm
       JOIN mode_reglement mr ON mr.payment_id = cpm.payment_id
      WHERE cpm.client_id = $1
      ORDER BY mr.payment_code`,
    [clientId]
  );

  const code = text(row.client_code);
  const companyName = text(row.company_name);
  const clientSourceRevision = text(row.source_revision);
  const entityImageVersionId = text(row.entity_image_version_id);
  if (!code || !companyName || !clientSourceRevision) throw new Error("CLIENT_PROFILE_SOURCE_INVALID");
  const sourceRevision = `${clientSourceRevision}:${entityImageVersionId ?? "no-image"}`;

  const paymentLabel = paymentModes.rows
    .map((mode: Record<string, unknown>) => [text(mode.code), text(mode.type)].filter(Boolean).join(" — "))
    .filter(Boolean)
    .join(", ") || null;
  const credit = text(row.encours_max);
  const creditLabel = credit ? [credit, text(row.devise) ?? "EUR"].join(" ") : null;

  return {
    code,
    companyName,
    sourceRevision,
    snapshot: buildInternalCreationSnapshot({
      entityLabel: companyName,
      reference: code,
      entityImageVersionId,
      summary: [
        { label: "Statut", value: row.status },
        { label: "Bloqué", value: row.blocked ? "Oui" : "Non" },
        { label: "Client depuis", value: row.creation_date },
        { label: "Factureur", value: row.biller_name },
      ],
      sections: [
        { title: "Coordonnées", rows: [
          { label: "Email", value: row.email }, { label: "Téléphone", value: row.phone },
          { label: "Site web", value: row.website_url }, { label: "SIRET", value: row.siret },
          { label: "TVA intracommunautaire", value: row.vat_number }, { label: "Code NAF", value: row.naf_code },
        ] },
        { title: "Adresses", table: {
          columns: [{ key: "type", label: "Type" }, { key: "adresse", label: "Adresse" }],
          rows: [
            { type: "Facturation", adresse: addressLine(row, "bill") },
            { type: "Livraison", adresse: addressLine(row, "delivery") },
          ],
        } },
        { title: "Contacts", table: {
          columns: [
            { key: "nom", label: "Nom" }, { key: "email", label: "Email" },
            { key: "telephone", label: "Téléphone" }, { key: "fonction", label: "Fonction" },
            { key: "principal", label: "Principal" },
          ],
          rows: contacts.rows.map((contact: Record<string, unknown>) => ({
            nom: [text(contact.first_name), text(contact.last_name)].filter(Boolean).join(" "),
            email: contact.email, telephone: contact.phone_direct, fonction: contact.role, principal: contact.principal,
          })),
        } },
        { title: "Facturation et gestion", rows: [
          { label: "Modes de règlement", value: paymentLabel }, { label: "Encours maximum", value: creditLabel },
          { label: "Incoterm", value: row.incoterm }, { label: "Langue", value: row.langue },
          { label: "Compte tiers", value: row.compte_tiers }, { label: "Groupe financier", value: row.groupe_financier },
          ...(row.blocked ? [{ label: "Motif de blocage", value: row.reason }] : []),
        ] },
        { title: "Observations", notes: row.observations },
      ],
    }),
  };
}

/** Explicit current-fiche issue/reissue; the immutable creation receipt remains separate. */
export async function repoQueueClientProfileOfficialDocument(
  clientId: string,
  idempotencyKey: string,
  audit: AuditContext,
  input: { source_revision: string; reissue_reason?: string | null }
) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    const profile = await buildClientProfileSnapshot(db, clientId);
    const replay = await repoFindAuthoritativePdfByIdempotency(db, idempotencyKey);
    if (replay) {
      if (replay.entityType !== "client" || replay.entityId !== clientId || replay.documentKind !== "CLIENT_PROFILE") {
        throw new HttpError(409, "OFFICIAL_DOCUMENT_IDEMPOTENCY_CONFLICT", "La clé d'idempotence est déjà utilisée.");
      }
      await insertAuditLog(db, audit, {
        action: "CLIENT_PROFILE_PDF_IDEMPOTENT_REPLAY", entity_type: "client", entity_id: clientId,
        details: { archive_id: replay.id, render_version: replay.renderVersion },
      });
      await db.query("COMMIT");
      return replay;
    }
    const countResult = await db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM authoritative_pdf_archives
        WHERE entity_type = 'client' AND entity_id = $1 AND document_kind = 'CLIENT_PROFILE'`,
      [clientId]
    );
    const existingCount = Number(countResult.rows[0]?.n ?? 0);
    if (existingCount > 0 && !input.reissue_reason?.trim()) {
      throw new HttpError(422, "OFFICIAL_DOCUMENT_REISSUE_REASON_REQUIRED", "Un motif de réémission est requis.");
    }
    if (profile.sourceRevision !== input.source_revision.trim()) {
      throw new HttpError(409, "OFFICIAL_DOCUMENT_SOURCE_REVISION_CONFLICT", "La fiche client a changé. Rechargez avant de créer le PDF.");
    }
    const version = existingCount + 1;
    const archive = await queueCreationPdfArchive(db, {
      entityType: "client", entityId: clientId, documentKind: "CLIENT_PROFILE", documentVersion: version,
      renderVersion: "client-profile-pdf-v3", idempotencyKey,
      title: `Fiche client ${profile.code}`, originalName: authoritativePdfFilename(["Fiche-client", profile.code, `v${version}`]),
      sourceRevision: profile.sourceRevision, sourceSnapshot: profile.snapshot, actorUserId: audit.user_id,
    });
    await insertAuditLog(db, audit, {
      action: "CLIENT_PROFILE_PDF_QUEUE", entity_type: "client", entity_id: clientId,
      details: { archive_id: archive.id, document_version: version, source_revision: profile.sourceRevision, reissue_reason: input.reissue_reason?.trim() ?? null },
    });
    await db.query("COMMIT");
    return archive;
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  } finally {
    db.release();
  }
}

/**
 * A newly published GED logo is a material revision of the current client fiche.
 * Queue a new immutable PDF edition; the previous bytes remain available as history.
 */
export async function repoQueueClientProfileAfterLogoUpload(
  clientId: string,
  imageVersionId: string,
  actorUserId: number
): Promise<void> {
  const profile = await buildClientProfileSnapshot(pool, clientId);
  if (!profile.sourceRevision.endsWith(`:${imageVersionId}`)) return;
  await repoQueueClientProfileOfficialDocument(
    clientId,
    imageVersionId,
    {
      user_id: actorUserId,
      ip: null,
      user_agent: null,
      device_type: null,
      os: null,
      browser: null,
      path: "ged:auto-client-profile-logo",
      page_key: "client-profile",
      client_session_id: null,
    },
    {
      source_revision: profile.sourceRevision,
      reissue_reason: "Mise à jour automatique du logo client depuis la GED",
    }
  );
}

/** Native client creation inside an optional caller-owned transaction.
 * `sideEffects: "none"` is reserved for the controlled cutover: it retains all
 * native validation/audit writes but never queues GED creation snapshots. */
export async function repoCreateClient(
  dto: CreateClientDTO,
  audit: AuditContext,
  idempotencyKey?: string | null,
  options: { client?: import("pg").PoolClient; sideEffects?: "normal" | "none" } = {}
): Promise<{ client_id: string; client_code: string; replayed: boolean }> {
  const ownsTransaction = !options.client;
  const db = options.client ?? await pool.connect();
  try {
    if (ownsTransaction) await db.query('BEGIN');

    // Rejeu : la même Idempotency-Key renvoie la fiche déjà créée, sans double
    // insertion (double clic, retry réseau). Table du patch 20260720.
    if (idempotencyKey) {
      const replay = await findIdempotentReplay(db, idempotencyKey);
      if (replay) {
        if (ownsTransaction) await db.query('ROLLBACK');
        return { ...replay, replayed: true };
      }
    }

    // Doublon légal : un même établissement (SIRET) ne peut pas donner deux fiches.
    await ensureSiretAvailable(db, dto.siret);

    // Code visible : exclusivement généré côté serveur, dans la transaction,
    // via la séquence non réutilisable de l'ADR-0013. Aucune valeur cliente
    // n'est acceptée (le contrôleur rejette toute tentative en amont).
    const clientCode = await generateClientCode(db);

    const billAddrId = await insertAddressFacturation(db, dto.bill_address);
    const delivAddrId = await insertAddressLivraison(db, dto.delivery_address);
    const bankInfoId = dto.bank ? await upsertBank(db, dto.bank) : null;

    // ✅ récupère l'ID généré par le trigger
    let clientId = "";
    try {
      clientId = await insertClient(db, dto, billAddrId, delivAddrId, bankInfoId, clientCode, audit.user_id);
    } catch (err) {
      const { code, constraint } = getPgErrorInfo(err);
      if (code === "23505" && constraint === "clients_client_code_key") {
        throw new HttpError(409, "CLIENT_CODE_EXISTS", clientCodeExistsMessage);
      }
      throw err;
    }

    // (optionnel) verrou léger pour s'assurer de la visibilité dans la TX
    await db.query(`SELECT 1 FROM clients WHERE client_id = $1 FOR UPDATE`, [clientId]);
    if (dto.planning_dependency_current_pct !== undefined || dto.planning_dependency_target_pct !== undefined) {
      await db.query(`UPDATE public.clients SET planning_dependency_current_pct=$2, planning_dependency_target_pct=$3
        WHERE client_id=$1`, [clientId, dto.planning_dependency_current_pct ?? null, dto.planning_dependency_target_pct ?? null]);
    }

    let contactId: string | null = null;
    if (dto.primary_contact) {
      contactId = await insertPrimaryContact(db, dto.primary_contact, clientId);
      await db.query(`UPDATE clients SET contact_id = $1 WHERE client_id = $2`, [contactId, clientId]);
    }

    if (Array.isArray(dto.contacts) && dto.contacts.length) {
  const ids: string[] = [];
  for (const c of dto.contacts) {
    const id = await insertContact(db, c, clientId);
    ids.push(id);
  }
  // Si pas de primary_contact défini, on pointe sur le 1er de la liste
  if (!contactId && ids.length) {
    await db.query(`UPDATE clients SET contact_id = $1 WHERE client_id = $2`, [ids[0], clientId]);
  }
}

    await linkPaymentModes(db, clientId, dto.payment_mode_ids);

    if (idempotencyKey) {
      await db.query(
        `INSERT INTO client_create_idempotency (idempotency_key, client_id) VALUES ($1, $2)`,
        [idempotencyKey, clientId]
      );
    }

    await insertAuditLog(db, audit, {
      action: "CLIENT_CREATE",
      entity_type: "client",
      entity_id: clientId,
      details: {
        client_id: clientId,
        client_code: clientCode,
        company_name: dto.company_name,
        status: dto.status,
        blocked: dto.blocked,
        contacts_count: Array.isArray(dto.contacts) ? dto.contacts.length : 0,
        payment_modes_count: Array.isArray(dto.payment_mode_ids) ? dto.payment_mode_ids.length : 0,
      },
    });

    // The creation receipt is built from the aggregate just written in this
    // transaction. Bank credentials intentionally never enter this snapshot.
    if (options.sideEffects !== "none") {
    const revision = await db.query<{ updated_at: string }>(
      `SELECT updated_at::text AS updated_at FROM clients WHERE client_id = $1 FOR UPDATE`, [clientId]
    );
    const sourceRevision = revision.rows[0]?.updated_at;
    if (!sourceRevision) throw new Error("CLIENT_CREATION_SNAPSHOT_REVISION_MISSING");
    await queueCreationPdfArchive(db, {
      entityType: "client", entityId: clientId, documentKind: "CLIENT_CREATION_SNAPSHOT", documentVersion: 1,
      renderVersion: "internal-creation-snapshot-v1+style-20261019", idempotencyKey: `client:${clientId}:creation-snapshot:v1`,
      title: `Création fiche client ${clientCode}`, originalName: authoritativePdfFilename(["Client", clientCode, "creation"]), sourceRevision,
      sourceSnapshot: buildInternalCreationSnapshot({
        entityLabel: "Fiche client", reference: clientCode,
        summary: [{ label: "Client", value: dto.company_name }, { label: "Code", value: clientCode }, { label: "Statut", value: dto.status }, { label: "Créé par", value: String(audit.user_id) }],
        sections: [
          { title: "Coordonnées", rows: [{ label: "Email", value: dto.email }, { label: "Téléphone", value: dto.phone }, { label: "SIRET", value: dto.siret }, { label: "TVA", value: dto.vat_number }, { label: "Site web", value: dto.website_url }] },
          { title: "Adresses", table: { columns: [{ key: "type", label: "Type" }, { key: "adresse", label: "Adresse" }], rows: [
            { type: "Facturation", adresse: [dto.bill_address.house_number, dto.bill_address.street, dto.bill_address.postal_code, dto.bill_address.city, dto.bill_address.country].filter(Boolean).join(", ") },
            { type: "Livraison", adresse: [dto.delivery_address.house_number, dto.delivery_address.street, dto.delivery_address.postal_code, dto.delivery_address.city, dto.delivery_address.country].filter(Boolean).join(", ") },
          ] } },
          { title: "Contacts créés", table: { columns: [{ key: "nom", label: "Nom" }, { key: "email", label: "Email" }, { key: "role", label: "Rôle" }], rows: [dto.primary_contact, ...(dto.contacts ?? [])].filter(Boolean).map((contact) => ({ nom: [contact!.first_name, contact!.last_name].filter(Boolean).join(" "), email: contact!.email ?? null, role: contact!.role ?? null })) } },
        ],
      }), actorUserId: audit.user_id,
    });

    // The real consolidated client fiche is a separate, official GED document.
    // Version 1 is automatic at creation; later editions are explicit reissues.
    const profile = await buildClientProfileSnapshot(db, clientId);
    await queueCreationPdfArchive(db, {
      entityType: "client", entityId: clientId, documentKind: "CLIENT_PROFILE", documentVersion: 1,
      renderVersion: "client-profile-pdf-v3", idempotencyKey: `client:${clientId}:profile:v1`,
      title: `Fiche client ${clientCode}`, originalName: authoritativePdfFilename(["Fiche-client", clientCode, "v1"]),
      sourceRevision: profile.sourceRevision, sourceSnapshot: profile.snapshot, actorUserId: audit.user_id,
    });
    }

    if (ownsTransaction) await db.query('COMMIT');
    return { client_id: clientId, client_code: clientCode, replayed: false };
  } catch (e) {
    if (ownsTransaction) await db.query('ROLLBACK');
    // Course entre deux soumissions identiques : le perdant du conflit de clé
    // renvoie la fiche créée par le gagnant.
    const { code, constraint } = getPgErrorInfo(e);
    if (ownsTransaction && idempotencyKey && code === "23505" && constraint === "client_create_idempotency_pkey") {
      const replay = await findIdempotentReplay(db, idempotencyKey);
      if (replay) return { ...replay, replayed: true };
    }
    throw e;
  } finally {
    if (ownsTransaction) db.release();
  }
}

/** Cutover alias making the transaction/side-effect contract explicit. */
export const repoCreateClientCutoverTx = (
  client: import("pg").PoolClient, dto: CreateClientDTO, audit: AuditContext, idempotencyKey: string
) => repoCreateClient(dto, audit, idempotencyKey, { client, sideEffects: "none" });

// EDIT CLIENT 

// PATCH partiel : ne met à jour QUE les champs réellement fournis. Un champ absent n'est
// jamais écrasé ni supprimé, et aucun contact existant n'est détruit par ce chemin.
// La liste des champs fournis (`fields`) vient du contrôleur (clés réellement présentes dans le body).
export async function repoPatchClient(
  id: string,
  patch: ClientPatchDTO,
  fields: ReadonlySet<string>,
  audit: AuditContext
): Promise<void> {
  const has = (k: string) => fields.has(k);
  const db = await pool.connect();
  try {
    await db.query("BEGIN");

    const current = await db.query(
      `SELECT client_id, bill_address_id, delivery_address_id, bank_info_id, contact_id AS primary_contact_id,
              COALESCE(NULLIF(btrim(to_jsonb(clients)->>'customer_type'), ''), 'PROFESSIONAL') AS customer_type,
              NULLIF(btrim(to_jsonb(clients)->>'individual_first_name'), '') AS individual_first_name,
              NULLIF(btrim(to_jsonb(clients)->>'individual_last_name'), '') AS individual_last_name
         FROM clients WHERE client_id = $1 FOR UPDATE`,
      [id]
    );
    if (current.rows.length === 0) {
      const err = new Error("Client not found");
      (err as any).status = 404;
      throw err;
    }
    const { bill_address_id, delivery_address_id, bank_info_id, primary_contact_id, customer_type, individual_first_name, individual_last_name } = current.rows[0] as {
      bill_address_id: string | null;
      delivery_address_id: string | null;
      bank_info_id: string | null;
      primary_contact_id: string | null;
      customer_type: "PROFESSIONAL" | "INDIVIDUAL";
      individual_first_name: string | null;
      individual_last_name: string | null;
    };

    const targetCustomerType = has("customer_type") ? patch.customer_type : customer_type;
    const targetFirstName = has("individual_first_name") ? patch.individual_first_name : individual_first_name;
    const targetLastName = has("individual_last_name") ? patch.individual_last_name : individual_last_name;
    const shouldRefreshIndividualLabel = targetCustomerType === "INDIVIDUAL" &&
      (has("customer_type") || has("individual_first_name") || has("individual_last_name") || has("company_name"));
    if (shouldRefreshIndividualLabel && (!targetFirstName || !targetLastName)) {
      throw new HttpError(400, "CLIENT_INDIVIDUAL_NAME_REQUIRED", "Un particulier doit avoir un prénom et un nom.");
    }
    if (targetCustomerType === "INDIVIDUAL" && ["siret", "siren", "vat_number", "naf_code"].some(field => has(field) && Boolean(patch[field as keyof ClientPatchDTO]))) {
      throw new HttpError(400, "CLIENT_INDIVIDUAL_FISCAL_ID_FORBIDDEN", "Les identifiants professionnels ne concernent pas un particulier.");
    }
    const becomingProfessional = customer_type === "INDIVIDUAL" && targetCustomerType === "PROFESSIONAL";
    if (becomingProfessional && (!has("company_name") || !patch.company_name?.trim())) {
      throw new HttpError(400, "CLIENT_PROFESSIONAL_NAME_REQUIRED", "Indiquez la raison sociale lors du passage en client professionnel.");
    }

    // 1) Champs scalaires — SET dynamique, uniquement ceux fournis.
    const sets: string[] = [];
    const vals: unknown[] = [];
    const put = (sql: (ph: string) => string, value: unknown) => {
      vals.push(value);
      sets.push(sql(`$${vals.length}`));
    };
    if (has("customer_type")) put((p) => `customer_type = ${p}`, patch.customer_type);
    if (becomingProfessional) {
      sets.push("individual_first_name = NULL", "individual_last_name = NULL");
    } else {
      if (has("individual_first_name")) put((p) => `individual_first_name = NULLIF(${p}, '')`, patch.individual_first_name ?? "");
      if (has("individual_last_name")) put((p) => `individual_last_name = NULLIF(${p}, '')`, patch.individual_last_name ?? "");
    }
    if (shouldRefreshIndividualLabel) {
      put((p) => `company_name = ${p}`, `${targetFirstName!.trim()} ${targetLastName!.trim()}`);
    } else if (has("company_name")) {
      put((p) => `company_name = ${p}`, patch.company_name);
    }
    if (has("email")) put((p) => `email = NULLIF(${p}, '')`, patch.email ?? "");
    if (has("phone")) put((p) => `phone = NULLIF(${p}, '')`, patch.phone ?? "");
    if (has("website_url")) put((p) => `website_url = NULLIF(${p}, '')`, patch.website_url ?? "");
    if (has("siret")) put((p) => `siret = NULLIF(${p}, '')`, patch.siret ?? "");
    if (has("siren")) put((p) => `siren = NULLIF(${p}, '')`, patch.siren ?? "");
    if (has("vat_number")) put((p) => `vat_number = NULLIF(${p}, '')`, patch.vat_number ?? "");
    if (has("naf_code")) put((p) => `naf_code = NULLIF(${p}, '')`, patch.naf_code ?? "");
    if (has("status")) put((p) => `status = ${p}`, patch.status);
    if (has("blocked")) put((p) => `blocked = ${p}`, patch.blocked);
    if (has("reason")) put((p) => `reason = NULLIF(${p}, '')`, patch.reason ?? "");
    if (has("planning_dependency_current_pct")) put((p) => `planning_dependency_current_pct = ${p}`, patch.planning_dependency_current_pct ?? null);
    if (has("planning_dependency_target_pct")) put((p) => `planning_dependency_target_pct = ${p}`, patch.planning_dependency_target_pct ?? null);
    if (has("observations")) put((p) => `observations = NULLIF(${p}, '')`, patch.observations ?? "");
    if (has("biller_id")) {
      const biller = typeof patch.biller_id === "string" && patch.biller_id.trim() !== "" ? patch.biller_id : null;
      put((p) => `biller_id = ${p}`, biller);
    }
    if (has("provided_documents_id")) {
      const docs =
        typeof patch.provided_documents_id === "string" && patch.provided_documents_id.trim() !== ""
          ? patch.provided_documents_id
          : null;
      put((p) => `provided_documents_id = ${p}`, docs);
    }
    if (has("quality_levels")) put((p) => `quality_levels = ${p}::text[]`, patch.quality_levels ?? []);
    if (has("devise")) put((p) => `devise = NULLIF(${p}, '')`, patch.devise ?? "");
    if (has("encours_max")) put((p) => `encours_max = ${p}`, patch.encours_max ?? null);
    if (has("incoterm")) put((p) => `incoterm = NULLIF(${p}, '')`, patch.incoterm ?? "");
    if (has("langue")) put((p) => `langue = NULLIF(${p}, '')`, patch.langue ?? "");
    if (has("compte_tiers")) put((p) => `compte_tiers = NULLIF(${p}, '')`, patch.compte_tiers ?? "");
    if (has("groupe_financier")) put((p) => `groupe_financier = NULLIF(${p}, '')`, patch.groupe_financier ?? "");
    if (has("electronic_address")) {
      put((p) => `electronic_address_scheme = NULLIF(${p}, '')`, patch.electronic_address?.scheme ?? "");
      put((p) => `electronic_address_value = NULLIF(${p}, '')`, patch.electronic_address?.value ?? "");
      sets.push("electronic_address_directory_entry_id = NULL");
      sets.push("electronic_address_verified_at = NULL");
    }
    // Réactivation : repasser en prospect/client efface l'horodatage d'archivage.
    if (has("status") && patch.status && patch.status !== "inactif") {
      sets.push("archived_at = NULL");
      sets.push("archived_by = NULL");
    }
    // client_code n'est jamais patchable : code visible immuable, généré serveur
    // (ADR-0013). Toute tentative est rejetée en amont par le contrôleur.

    if (has("siret")) {
      await ensureSiretAvailable(db, patch.siret, id);
    }

    if (sets.length > 0) {
      put((p) => `updated_by = ${p}`, audit.user_id);
      vals.push(id);
      try {
        await db.query(`UPDATE clients SET ${sets.join(", ")} WHERE client_id = $${vals.length}`, vals);
      } catch (err) {
        const { code, constraint } = getPgErrorInfo(err);
        if (code === "23505" && constraint === "clients_client_code_key") {
          throw new HttpError(409, "CLIENT_CODE_EXISTS", clientCodeExistsMessage);
        }
        throw err;
      }
    }

    // 2) Adresses — uniquement si fournies.
    if (has("bill_address") && patch.bill_address && bill_address_id) {
      const a = patch.bill_address;
      await db.query(
        `UPDATE adresse_facturation SET street=$1, house_number=$2, address_complement=$3, postal_code=$4, city=$5, country=$6, name=$7 WHERE bill_address_id=$8`,
        [a.street, a.house_number ?? null, a.address_complement ?? null, a.postal_code, a.city, a.country, a.name, bill_address_id]
      );
    }
    if (has("delivery_address") && patch.delivery_address && delivery_address_id) {
      const a = patch.delivery_address;
      await db.query(
        `UPDATE adresse_livraison SET street=$1, house_number=$2, address_complement=$3, postal_code=$4, city=$5, country=$6, name=$7 WHERE delivery_address_id=$8`,
        [a.street, a.house_number ?? null, a.address_complement ?? null, a.postal_code, a.city, a.country, a.name, delivery_address_id]
      );
    }

    // 3) Banque — uniquement si fournie.
    if (has("bank") && patch.bank) {
      const newBankInfoId = await upsertBank(db, patch.bank);
      if (!bank_info_id || bank_info_id !== newBankInfoId) {
        await db.query(`UPDATE clients SET bank_info_id = $1 WHERE client_id = $2`, [newBankInfoId, id]);
      }
    }

    // 4) Modes de règlement — uniquement si fournis (remplacement contrôlé).
    if (has("payment_mode_ids")) {
      await db.query(`DELETE FROM client_payment_modes WHERE client_id = $1`, [id]);
      for (const pid of patch.payment_mode_ids ?? []) {
        await db.query(
          `INSERT INTO client_payment_modes (client_id, payment_id) VALUES ($1,$2) ON CONFLICT (client_id,payment_id) DO NOTHING`,
          [id, pid]
        );
      }
    }

    // 5) Contacts — uniquement si fournis : upsert SANS supprimer les absents.
    if (has("contacts") && Array.isArray(patch.contacts) && patch.contacts.length > 0) {
      const existing = await fetchExistingContacts(db, id);
      for (const c of patch.contacts) {
        const cid = (c as { contact_id?: string }).contact_id;
        if (cid && existing.includes(cid)) await updateContact(db, cid, c);
        else await insertContact(db, c, id);
      }
    }

    // 6) Contact principal — uniquement si fourni.
    if (has("primary_contact") && patch.primary_contact) {
      if (primary_contact_id) {
        await updateContact(db, primary_contact_id, patch.primary_contact);
      } else {
        const newId = await insertPrimaryContact(db, patch.primary_contact, id);
        await db.query(`UPDATE clients SET contact_id = $1 WHERE client_id = $2`, [newId, id]);
      }
    }

    // Child-table changes (addresses, contacts, payment modes) are part of the
    // consolidated fiche and must invalidate its optimistic source revision too.
    await db.query(`UPDATE clients SET updated_at = clock_timestamp(), updated_by = $2 WHERE client_id = $1`, [id, audit.user_id]);

    await insertAuditLog(db, audit, {
      action: "CLIENT_PATCH",
      entity_type: "client",
      entity_id: id,
      details: { fields: Array.from(fields) },
    });

    await db.query("COMMIT");
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}

/**
 * « Suppression » d'un client = archivage logique (#162).
 * Aucune destruction physique : le client, ses contacts et ses modes de paiement
 * sont conservés pour la traçabilité industrielle et les obligations RGPD de
 * rétention contrôlée. Le client passe en status 'inactif' + blocked, et la
 * demande de suppression est auditée comme telle.
 */
export async function repoDeleteClient(id: string, audit: AuditContext): Promise<void> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");

    const currentRes = await db.query<{ client_id: string; company_name: string; status: string }>(
      `
        SELECT client_id::text AS client_id,
               company_name,
               status::text AS status
          FROM clients
         WHERE client_id = $1
         FOR UPDATE
      `,
      [id]
    );

    const current = currentRes.rows[0];
    if (!current) {
      throw new HttpError(404, "CLIENT_NOT_FOUND", "Client not found");
    }

    await db.query(
      `UPDATE clients
          SET status = 'inactif', blocked = true, archived_at = now(), archived_by = $2, updated_by = $2
        WHERE client_id = $1`,
      [id, audit.user_id]
    );

    await insertAuditLog(db, audit, {
      action: "CLIENT_DELETE",
      entity_type: "client",
      entity_id: id,
      details: {
        client_id: id,
        company_name: current.company_name,
        mode: "logical_archive",
        from_status: current.status,
        to_status: "inactif",
      },
    });

    await db.query("COMMIT");
  } catch (err) {
    await db.query("ROLLBACK");
    throw err;
  } finally {
    db.release();
  }
}

export async function repoArchiveClient(id: string, audit: AuditContext): Promise<void> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");

    const beforeRes = await db.query<{ client_id: string; company_name: string; status: string; archived:boolean }>(
      `
        SELECT client_id::text AS client_id,
               company_name,
               status::text AS status, archived_at IS NOT NULL AS archived
          FROM clients
         WHERE client_id = $1
         FOR UPDATE
      `,
      [id]
    );
    const before = beforeRes.rows[0];
    if (!before) {
      throw new HttpError(404, "CLIENT_NOT_FOUND", "Client not found");
    }

    if (before.archived && String(before.status).toLowerCase() === "inactif") {
      await db.query("COMMIT");
      return;
    }
    await db.query(
        `UPDATE clients
            SET status = 'inactif', archived_at = COALESCE(archived_at, now()), archived_by = COALESCE(archived_by, $2), updated_by = $2
          WHERE client_id = $1`,
        [id, audit.user_id]
      );

    await insertAuditLog(db, audit, {
      action: "CLIENT_ARCHIVE",
      entity_type: "client",
      entity_id: id,
      details: {
        client_id: id,
        company_name: before.company_name,
        from_status: before.status,
        to_status: "inactif",
      },
    });

    await db.query("COMMIT");
  } catch (err) {
    await db.query("ROLLBACK");
    throw err;
  } finally {
    db.release();
  }
}




/**
 * Contact principal : le contact doit appartenir au client ciblé, et la
 * bascule (vérification + affectation + audit) se fait sous transaction avec
 * verrou FOR UPDATE — un contact d'un autre client ne peut jamais devenir
 * principal (#162, constat P0-3).
 */
export async function repoSetPrimaryContact(
  clientId: string,
  contactId: string,
  audit: AuditContext
): Promise<void> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");

    const clientRes = await db.query<{ contact_id: string | null }>(
      `SELECT contact_id FROM clients WHERE client_id = $1 FOR UPDATE`,
      [clientId]
    );
    if (clientRes.rows.length === 0) {
      throw new HttpError(404, "CLIENT_NOT_FOUND", "Client not found");
    }
    const previousContactId = clientRes.rows[0]?.contact_id ?? null;

    const ownership = await db.query(
      `SELECT 1 FROM contacts WHERE contact_id = $1 AND client_id = $2 LIMIT 1`,
      [contactId, clientId]
    );
    if (ownership.rows.length === 0) {
      throw new HttpError(
        422,
        "CONTACT_NOT_OF_CLIENT",
        "Ce contact n'appartient pas à ce client."
      );
    }

    await db.query(`UPDATE clients SET contact_id = $1, updated_at = clock_timestamp(), updated_by = $3 WHERE client_id = $2`, [contactId, clientId, audit.user_id]);

    await insertAuditLog(db, audit, {
      action: "CLIENT_PRIMARY_CONTACT_SET",
      entity_type: "client",
      entity_id: clientId,
      details: { contact_id: contactId, previous_contact_id: previousContactId },
    });

    await db.query("COMMIT");
  } catch (err) {
    await db.query("ROLLBACK");
    throw err;
  } finally {
    db.release();
  }
}

/**
 * Création d'un contact + éventuelle promotion en principal, sous une seule
 * transaction (l'ancien chemin service faisait deux requêtes séparées hors
 * transaction : un échec de la seconde laissait un état incohérent).
 */
export async function repoCreateClientContact(
  clientId: string,
  input: CreateClientContactInput,
  audit: AuditContext,
  idempotencyKey?: string | null
): Promise<ClientContactRow> {
  const db = await pool.connect();
  try {
    await db.query("BEGIN");

    if (idempotencyKey) {
      const replay = await findClientContactIdempotentReplay(db, idempotencyKey, clientId);
      if (replay) {
        await db.query("ROLLBACK");
        return replay;
      }
    }

    const clientRes = await db.query(
      `SELECT 1 FROM clients WHERE client_id = $1 FOR UPDATE`,
      [clientId]
    );
    if (clientRes.rows.length === 0) {
      throw new HttpError(404, "CLIENT_NOT_FOUND", "Client not found");
    }

    const { rows } = await db.query(
      `
      INSERT INTO contacts (first_name,last_name,civility,role,phone_direct,phone_personal,email,client_id)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      RETURNING
        contact_id::text AS contact_id,
        first_name,
        last_name,
        email,
        phone_direct,
        phone_personal,
        role,
        civility
      `,
      [
        input.first_name,
        input.last_name,
        input.civility ?? null,
        input.role ?? null,
        input.phone_direct ?? null,
        input.phone_personal ?? null,
        input.email,
        clientId,
      ]
    );
    const row = rows[0] as Omit<ClientContactRow, "label">;

    if (input.set_primary) {
      await db.query(`UPDATE clients SET contact_id = $1 WHERE client_id = $2`, [row.contact_id, clientId]);
    }

    await db.query(`UPDATE clients SET updated_at = clock_timestamp(), updated_by = $2 WHERE client_id = $1`, [clientId, audit.user_id]);

    if (idempotencyKey) {
      await db.query(
        `INSERT INTO client_contact_create_idempotency (idempotency_key, contact_id)
         VALUES ($1, $2::uuid)`,
        [idempotencyKey, row.contact_id]
      );
    }

    await insertAuditLog(db, audit, {
      action: "CLIENT_CONTACT_CREATE",
      entity_type: "client",
      entity_id: clientId,
      details: { contact_id: row.contact_id, set_primary: Boolean(input.set_primary) },
    });

    await db.query("COMMIT");
    return { ...row, label: `${row.first_name} ${row.last_name} — ${row.email}` };
  } catch (err) {
    await db.query("ROLLBACK");
    const { code, constraint } = getPgErrorInfo(err);
    if (
      idempotencyKey
      && code === "23505"
      && constraint === "client_contact_create_idempotency_pkey"
    ) {
      const replay = await findClientContactIdempotentReplay(db, idempotencyKey, clientId);
      if (replay) return replay;
    }
    throw err;
  } finally {
    db.release();
  }
}

async function findClientContactIdempotentReplay(
  db: DbQueryer,
  idempotencyKey: string,
  clientId: string
): Promise<ClientContactRow | null> {
  const replay = await db.query(
    `SELECT
       c.contact_id::text AS contact_id,
       c.first_name,
       c.last_name,
       c.email,
       c.phone_direct,
       c.phone_personal,
       c.role,
       c.civility
     FROM client_contact_create_idempotency k
     JOIN contacts c ON c.contact_id = k.contact_id
     WHERE k.idempotency_key = $1
       AND c.client_id::text = $2::text
     LIMIT 1`,
    [idempotencyKey, clientId]
  );
  const row = replay.rows[0] as Omit<ClientContactRow, "label"> | undefined;
  return row
    ? { ...row, label: `${row.first_name} ${row.last_name} — ${row.email}` }
    : null;
}

/**
 * Recherche de doublons candidats (SIRET exact, TVA exacte, raison sociale
 * insensible à la casse). Lecture seule, réponse minimisée : identité et
 * critères correspondants uniquement — jamais de coordonnées ni de PII.
 */
export async function repoCheckDuplicates(criteria: DuplicateCheckDTO): Promise<
  Array<{
    client_id: string;
    client_code: string | null;
    company_name: string;
    status: string;
    matched_on: string[];
  }>
> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  const push = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };

  if (criteria.siret) conditions.push(`c.siret = ${push(criteria.siret)}`);
  if (criteria.vat_number) conditions.push(`UPPER(c.vat_number) = UPPER(${push(criteria.vat_number)})`);
  if (criteria.company_name) conditions.push(`LOWER(c.company_name) = LOWER(${push(criteria.company_name)})`);
  if (conditions.length === 0) return [];

  let excludeSql = "";
  if (criteria.exclude_client_id) {
    excludeSql = ` AND c.client_id::text <> ${push(criteria.exclude_client_id)}`;
  }

  const { rows } = await pool.query(
    `
    SELECT
      c.client_id::text AS client_id,
      COALESCE(
        NULLIF(btrim(to_jsonb(c)->>'client_code'), ''),
        NULLIF(btrim(to_jsonb(c)->>'code_client'), '')
      ) AS client_code,
      c.company_name,
      c.status::text AS status,
      c.siret,
      c.vat_number
    FROM clients c
    WHERE (${conditions.join(" OR ")})${excludeSql}
    ORDER BY c.company_name ASC
    LIMIT 10
    `,
    params
  );

  return (rows as Array<{
    client_id: string;
    client_code: string | null;
    company_name: string;
    status: string;
    siret: string | null;
    vat_number: string | null;
  }>).map((r) => {
    const matched: string[] = [];
    if (criteria.siret && r.siret === criteria.siret) matched.push("siret");
    if (criteria.vat_number && (r.vat_number ?? "").toUpperCase() === criteria.vat_number.toUpperCase()) {
      matched.push("vat_number");
    }
    if (criteria.company_name && r.company_name.toLowerCase() === criteria.company_name.toLowerCase()) {
      matched.push("company_name");
    }
    return {
      client_id: r.client_id,
      client_code: r.client_code,
      company_name: r.company_name,
      status: r.status,
      matched_on: matched,
    };
  });
}
