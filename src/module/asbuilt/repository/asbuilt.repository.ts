import fs from "node:fs/promises"
import path from "node:path"

import type { PoolClient } from "pg"

import { NC_EXIT_JOINS, NC_EXIT_MATCH, SUPPLIER_NC_RECEIPT_JOINS, postedMovementSql } from "../../receptions/repository/supplier-nc-evidence.sql"
import pool from "../../../config/database"
import { ensureDocumentStoragePath } from "../../../utils/cerpStorage"
import { HttpError } from "../../../utils/httpError"

import type {
  AsBuiltGenerateResult,
  AsBuiltBonLivraisonLite,
  AsBuiltLotHeader,
  AsBuiltNonConformityLite,
  AsBuiltOfLite,
  AsBuiltPackVersion,
} from "../types/asbuilt.types"

function toInt(value: unknown, label = "id"): number {
  if (typeof value === "number" && Number.isInteger(value)) return value
  if (typeof value === "string" && /^\d+$/.test(value)) return Number.parseInt(value, 10)
  throw new Error(`Invalid ${label}: ${String(value)}`)
}

function toNullableInt(value: unknown, label = "id"): number | null {
  if (value === null || value === undefined) return null
  return toInt(value, label)
}

function safeFileToken(input: string): string {
  const raw = String(input ?? "").trim()
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, "_")
  return cleaned.length ? cleaned.slice(0, 80) : "LOT"
}

export async function repoGetLotHeader(lotId: string): Promise<AsBuiltLotHeader | null> {
  const res = await pool.query<AsBuiltLotHeader>(
    `
      SELECT
        l.id::text AS id,
        l.article_id::text AS article_id,
        a.code AS article_code,
        a.designation AS article_designation,
        l.lot_code,
        l.supplier_lot_code,
        l.received_at::text AS received_at,
        l.manufactured_at::text AS manufactured_at,
        l.expiry_at::text AS expiry_at,
        l.notes,
        l.created_at::text AS created_at,
        l.updated_at::text AS updated_at
      FROM public.lots l
      JOIN public.articles a ON a.id = l.article_id
      WHERE l.id = $1::uuid
      LIMIT 1
    `,
    [lotId]
  )
  return res.rows[0] ?? null
}

export async function repoListOfsForLot(lotId: string): Promise<AsBuiltOfLite[]> {
  const res = await pool.query<{
    id: string
    numero: string
    statut: string
    priority: string | null
    affaire_id: string | null
    commande_id: string | null
    piece_technique_id: string
    piece_code: string
    piece_designation: string
    link_kind: "OUTPUT" | "SUBCONTRACT_RETURN"
    receipt_number: string | null
    received_qty: number | null
    received_unit: string | null
    source_nc_id: string | null
    quantite_lancee: number
    quantite_bonne: number
    quantite_rebut: number
  }>(
    `
      WITH linked AS (
        SELECT ool.of_id, 'OUTPUT' AS link_kind, NULL::text AS receipt_number,
          NULL::float8 AS received_qty, NULL::text AS received_unit, NULL::text AS source_nc_id
        FROM public.of_output_lots ool WHERE ool.lot_id=$1::uuid
        UNION ALL
        SELECT op.of_id, 'SUBCONTRACT_RETURN', rf.reception_no, nc.qty::float8, nc.unite, nc.id::text
        FROM public.non_conformity nc
        ${SUPPLIER_NC_RECEIPT_JOINS}
        JOIN public.receptions_fournisseurs rf ON rf.id=source.reception_id
        WHERE nc.lot_id=$1::uuid AND nc.status::text<>'CANCELLED' AND nc.qty>0
          AND ${postedMovementSql("m")}
      )
      SELECT DISTINCT ON (o.id)
        linked.link_kind, linked.receipt_number, linked.received_qty, linked.received_unit, linked.source_nc_id,
        o.id::text AS id,
        o.numero,
        o.statut::text AS statut,
        o.priority::text AS priority,
        o.affaire_id::text AS affaire_id,
        o.commande_id::text AS commande_id,
        o.piece_technique_id::text AS piece_technique_id,
        pt.code_piece AS piece_code,
        pt.designation AS piece_designation,
        o.quantite_lancee::float8 AS quantite_lancee,
        o.quantite_bonne::float8 AS quantite_bonne,
        o.quantite_rebut::float8 AS quantite_rebut
      FROM linked
      JOIN public.ordres_fabrication o ON o.id = linked.of_id
      JOIN public.pieces_techniques pt ON pt.id = o.piece_technique_id
      ORDER BY o.id DESC, linked.link_kind
      LIMIT 50
    `,
    [lotId]
  )

  return res.rows.map((r) => ({
    id: toInt(r.id, "ordres_fabrication.id"),
    link_kind: r.link_kind,
    receipt_number: r.receipt_number,
    source_nc_id: r.source_nc_id,
    received_qty: r.received_qty,
    received_unit: r.received_unit,
    numero: r.numero,
    statut: r.statut,
    priority: r.priority,
    affaire_id: toNullableInt(r.affaire_id, "ordres_fabrication.affaire_id"),
    commande_id: toNullableInt(r.commande_id, "ordres_fabrication.commande_id"),
    piece_technique_id: r.piece_technique_id,
    piece_code: r.piece_code,
    piece_designation: r.piece_designation,
    quantite_lancee: Number(r.quantite_lancee),
    quantite_bonne: Number(r.quantite_bonne),
    quantite_rebut: Number(r.quantite_rebut),
  }))
}

export async function repoListBonLivraisonsForLot(lotId: string): Promise<AsBuiltBonLivraisonLite[]> {
  const res = await pool.query<{
    id: string
    numero: string
    statut: string
    date_creation: string | null
    date_livraison: string | null
    transporteur: string | null
    tracking_number: string | null
    reception_nom_signataire: string | null
    reception_date_signature: string | null
    commande_id: string | null
    affaire_id: string | null
  }>(
    `
      SELECT
        bl.id::text AS id,
        bl.numero,
        bl.statut,
        bl.date_creation::text AS date_creation,
        bl.date_livraison::text AS date_livraison,
        bl.transporteur,
        bl.tracking_number,
        bl.reception_nom_signataire,
        bl.reception_date_signature::text AS reception_date_signature,
        bl.commande_id::text AS commande_id,
        bl.affaire_id::text AS affaire_id
      FROM public.bon_livraison_ligne_allocations a
      JOIN public.bon_livraison_ligne l ON l.id = a.bon_livraison_ligne_id
      JOIN public.bon_livraison bl ON bl.id = l.bon_livraison_id
      WHERE a.lot_id = $1::uuid
      GROUP BY bl.id
      ORDER BY MAX(bl.created_at) DESC, bl.id DESC
      LIMIT 50
    `,
    [lotId]
  )

  return res.rows.map((r) => ({
    id: r.id,
    numero: r.numero,
    statut: r.statut,
    date_creation: r.date_creation,
    date_livraison: r.date_livraison,
    transporteur: r.transporteur,
    tracking_number: r.tracking_number,
    reception_nom_signataire: r.reception_nom_signataire,
    reception_date_signature: r.reception_date_signature,
    commande_id: toNullableInt(r.commande_id, "bon_livraison.commande_id"),
    affaire_id: toNullableInt(r.affaire_id, "bon_livraison.affaire_id"),
  }))
}

export async function repoListNonConformitiesForLot(lotId: string): Promise<AsBuiltNonConformityLite[]> {
  const res = await pool.query<AsBuiltNonConformityLite>(
    `
      SELECT
        target.id::text AS id,
        target.reference,
        target.status::text AS status,
        target.severity::text AS severity,
        target.detection_date::text AS detection_date,
        target.due_date::text AS due_date,
        target.description, target.qty::float8 AS qty, target.unite AS unit, target.root_cause,
        COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id',disp.id, 'type',disp.disposition_type, 'qty',disp.qty, 'unit',nc.unite,
            'decided_at',disp.decided_at, 'movement_id',sent.id, 'movement_no',sent.movement_no,
            'derogation_code',concession.code
          ) ORDER BY disp.decided_at,disp.id)
          FROM public.non_conformity nc
          ${NC_EXIT_JOINS}
          WHERE nc.id=target.id AND ${NC_EXIT_MATCH} AND ${postedMovementSql("sent")}
        ),'[]'::jsonb) AS dispositions
      FROM public.non_conformity target
      WHERE target.lot_id = $1::uuid
      ORDER BY target.detection_date DESC, target.id DESC
      LIMIT 200
    `,
    [lotId]
  )
  return res.rows
}

export async function repoCountNcForLot(lotId: string): Promise<{ open: number; overdue: number }> {
  const res = await pool.query<{ open_total: number; overdue_total: number }>(
    `
      SELECT
        COUNT(*) FILTER (WHERE nc.status::text NOT IN ('CLOSED','CANCELLED'))::int AS open_total,
        COUNT(*) FILTER (WHERE nc.status::text NOT IN ('CLOSED','CANCELLED') AND nc.due_date IS NOT NULL AND nc.due_date < CURRENT_DATE)::int AS overdue_total
      FROM public.non_conformity nc
      WHERE nc.lot_id = $1::uuid
    `,
    [lotId]
  )
  return { open: res.rows[0]?.open_total ?? 0, overdue: res.rows[0]?.overdue_total ?? 0 }
}

export async function repoListPackVersions(lotId: string): Promise<AsBuiltPackVersion[]> {
  const res = await pool.query<{
    id: string
    lot_fg_id: string
    version: number
    status: string
    generated_at: string
    generated_by_id: number | null
    generated_by_username: string | null
    generated_by_name: string | null
    generated_by_surname: string | null
    signataire_user_id: number | null
    commentaire: string | null
    pdf_document_id: string | null
    pdf_document_name: string | null
  }>(
    `
      SELECT
        v.id::text AS id,
        v.lot_fg_id::text AS lot_fg_id,
        v.version,
        v.status,
        v.generated_at::text AS generated_at,
        u.id AS generated_by_id,
        u.username AS generated_by_username,
        u.name AS generated_by_name,
        u.surname AS generated_by_surname,
        v.signataire_user_id,
        v.commentaire,
        v.pdf_document_id::text AS pdf_document_id,
        dc.document_name AS pdf_document_name
      FROM public.asbuilt_pack_versions v
      LEFT JOIN public.users u ON u.id = v.generated_by
      LEFT JOIN public.documents_clients dc ON dc.id = v.pdf_document_id
      WHERE v.lot_fg_id = $1::uuid
      ORDER BY v.version DESC, v.generated_at DESC, v.id DESC
      LIMIT 200
    `,
    [lotId]
  )

  return res.rows.map((r) => {
    const generated_by =
      typeof r.generated_by_id === "number" && r.generated_by_username
        ? {
            id: r.generated_by_id,
            username: r.generated_by_username,
            name: r.generated_by_name,
            surname: r.generated_by_surname,
            label:
              r.generated_by_name && r.generated_by_surname
                ? `${r.generated_by_name} ${r.generated_by_surname}`
                : r.generated_by_username,
          }
        : null

    return {
      id: r.id,
      lot_fg_id: r.lot_fg_id,
      version: r.version,
      status: r.status === "REVOKED" ? "REVOKED" : "GENERATED",
      generated_at: r.generated_at,
      generated_by,
      signataire_user_id: r.signataire_user_id,
      commentaire: r.commentaire,
      pdf_document_id: r.pdf_document_id,
      pdf_document_name: r.pdf_document_name,
    }
  })
}

/**
 * Numéro de version — allocation SANS COURSE (#142).
 *
 * `MAX(version) + 1` hors transaction est une course : deux générations
 * simultanées lisent le même maximum, calculent le même numéro, et l'une des
 * deux échoue sur l'index unique (ou pire, la seconde écrase la première si
 * l'index venait à manquer). Ici, un verrou consultatif de TRANSACTION,
 * dérivé de l'identifiant du lot, sérialise les générations concurrentes du
 * MÊME lot sans bloquer les autres. Le verrou est relâché automatiquement au
 * COMMIT ou au ROLLBACK — aucune fuite possible.
 */
export async function repoAllocateAsbuiltVersionTx(tx: DbQueryer, lotId: string): Promise<number> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`asbuilt:${lotId.toLowerCase()}`])
  const res = await tx.query<{ version: string | number }>(
    `SELECT COALESCE(MAX(version), 0) + 1 AS version
       FROM public.asbuilt_pack_versions
      WHERE lot_fg_id = $1::uuid`,
    [lotId]
  )
  const raw = res.rows[0]?.version
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN
  if (!Number.isInteger(n) || n <= 0) throw new Error("Failed to allocate asbuilt version")
  return n
}

export async function repoGetUserLabel(userId: number): Promise<string> {
  const res = await pool.query<{ username: string; name: string | null; surname: string | null }>(
    `SELECT username, name, surname FROM public.users WHERE id = $1`,
    [userId]
  )
  const row = res.rows[0] ?? null
  if (!row) throw new HttpError(400, "SIGNATAIRE_NOT_FOUND", "Le signataire sélectionné est introuvable. Actualisez la liste.")
  const name = typeof row.name === "string" && row.name.trim() ? row.name.trim() : null
  const surname = typeof row.surname === "string" && row.surname.trim() ? row.surname.trim() : null
  if (name && surname) return `${name} ${surname}`
  return row.username
}

type DbQueryer = Pick<PoolClient, "query">

// All writers for the same lot already serialize on the version lock. The
// second read after acquiring it is authoritative, even after a lost response.
export async function repoReplayAsbuilt(
  db: DbQueryer,
  request: {
    lotId: string
    actorUserId: number
    signataireUserId: number
    commentaire: string | null
    key: string
  }
): Promise<AsBuiltGenerateResult | null> {
  const { rows } = await db.query<{
    asbuilt_version_id: string
    version: number
    pdf_document_id: string | null
    status: string
    commentaire: string | null
    signataire_user_id: number | null
  }>(
    `SELECT id::text AS asbuilt_version_id, version, pdf_document_id::text, status, commentaire, signataire_user_id
       FROM public.asbuilt_pack_versions
      WHERE lot_fg_id = $1::uuid AND generated_by = $2 AND scope_json->>'generation_key' = $3
      LIMIT 2`,
    [request.lotId, request.actorUserId, request.key]
  )
  const row = rows[0]
  if (!row) return null
  if (rows.length !== 1 || row.status !== "GENERATED" || !row.pdf_document_id ||
      row.commentaire !== request.commentaire || row.signataire_user_id !== request.signataireUserId) {
    throw new HttpError(409, "ASBUILT_IDEMPOTENCY_CONFLICT", "Cette demande correspond à un autre dossier ou à une version révoquée. Consultez les versions du lot.")
  }
  return {
    asbuilt_version_id: row.asbuilt_version_id,
    pdf_document_id: row.pdf_document_id,
    version: row.version,
  }
}



export async function repoInsertDocumentsClientTx(
  tx: DbQueryer,
  params: { documentId: string; documentName: string; type: string }
) {
  await tx.query(`INSERT INTO public.documents_clients (id, document_name, type) VALUES ($1, $2, $3)`, [
    params.documentId,
    params.documentName,
    params.type,
  ])
}

export async function repoInsertAsbuiltPackVersionTx(
  tx: DbQueryer,
  params: {
    lotId: string
    version: number
    actorUserId: number
    signataireUserId: number | null
    commentaire: string | null
    pdfDocumentId: string
    summaryJson: unknown
    /** Empreinte du PDF réellement écrit, calculée AVANT cette transaction. */
    pdfSha256?: string | null
    pdfSizeBytes?: number | null
    asOf?: string | null
    scopeJson?: unknown
  }
): Promise<string> {
  const ins = await tx.query<{ id: string }>(
    `
      INSERT INTO public.asbuilt_pack_versions (
        lot_fg_id,
        version,
        status,
        generated_by,
        signataire_user_id,
        commentaire,
        pdf_document_id,
        summary_json,
        pdf_sha256,
        pdf_size_bytes,
        as_of,
        scope_json,
        created_by,
        updated_by
      )
      VALUES ($1::uuid,$2,'GENERATED',$3,$4,$5,$6::uuid,$7::jsonb,$8,$9::bigint,$10::timestamptz,$11::jsonb,$3,$3)
      RETURNING id::text AS id
    `,
    [
      params.lotId,
      params.version,
      params.actorUserId,
      params.signataireUserId,
      params.commentaire,
      params.pdfDocumentId,
      JSON.stringify(params.summaryJson ?? {}),
      params.pdfSha256 ?? null,
      params.pdfSizeBytes ?? null,
      params.asOf ?? null,
      JSON.stringify(params.scopeJson ?? {}),
    ]
  )
  const id = ins.rows[0]?.id
  if (!id) throw new Error("Failed to create asbuilt_pack_versions row")
  return id
}

async function ensureDocsDir(): Promise<string> {
  const baseDir = ensureDocumentStoragePath("asbuilt")
  await fs.mkdir(baseDir, { recursive: true })
  return baseDir
}

export async function repoFindAsbuiltDocumentFilePath(documentId: string): Promise<string | null> {
  const baseDir = await ensureDocsDir()
  const pdfCandidate = path.join(baseDir, `${documentId}.pdf`)
  try {
    return (await fs.lstat(pdfCandidate)).isFile() ? pdfCandidate : null
  } catch {
    // continue
  }

  const entries = await fs.readdir(baseDir).catch(() => [])
  // Older exports may carry a descriptive suffix. Never guess which
  // revision to open and never serve a staging or backup file.
  const matches = entries.filter(e => e.startsWith(documentId) && /^[-_ ].+\.pdf$/i.test(e.slice(documentId.length)))
  if (matches.length !== 1) return null
  const candidate = path.join(baseDir, matches[0])
  try {
    return (await fs.lstat(candidate)).isFile() ? candidate : null
  } catch {
    return null
  }
}

export async function repoGetAsbuiltArchive(lotId: string, documentId: string) {
  const res = await pool.query<{pdf_sha256: string | null;pdf_size_bytes: string | null;document_name:string | null}>(`
    SELECT v.pdf_sha256, v.pdf_size_bytes::text, doc.document_name
    FROM public.asbuilt_pack_versions v
    LEFT JOIN public.documents_clients doc ON doc.id=v.pdf_document_id
    WHERE v.lot_fg_id=$1::uuid AND v.pdf_document_id=$2::uuid AND v.status='GENERATED'
    LIMIT 1`, [lotId, documentId])
  return res.rows[0] ?? null
}

export function buildAsbuiltFileName(params: { lot_code: string; version: number }): string {
  const token = safeFileToken(params.lot_code)
  const ref = /^LOT[-_]/i.test(token) ? token : `LOT_${token}`
  return `DOSSIER_${ref}_V${params.version}.pdf`
}
