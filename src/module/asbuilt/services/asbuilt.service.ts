import crypto from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

import pool from "../../../config/database"
import { ensureDocumentStoragePath } from "../../../utils/cerpStorage"
import { HttpError } from "../../../utils/httpError"

import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository"
import { roleHasTraceabilityCapability } from "../../traceability/domain/traceability-policy"

import type { AsbuiltGenerateBodyDTO } from "../validators/asbuilt.validators"
import type { AsBuiltGenerateResult, AsBuiltPreview } from "../types/asbuilt.types"

import {
  buildAsbuiltFileName,
  repoAllocateAsbuiltVersionTx,
  repoReplayAsbuilt,
  repoCountNcForLot,
  repoFindAsbuiltDocumentFilePath,
  repoGetLotHeader,
  repoGetUserLabel,
  repoInsertAsbuiltPackVersionTx,
  repoInsertDocumentsClientTx,
  repoGetAsbuiltArchive,
  repoListBonLivraisonsForLot,
  repoListNonConformitiesForLot,
  repoListOfsForLot,
  repoListPackVersions,
} from "../repository/asbuilt.repository"
import {
  computeAsbuiltCoverage,
  repoLoadAsbuiltEnrichment,
} from "../repository/asbuilt-enrichment.repository"

import { svcRenderAsbuiltPdf } from "./asbuilt-pdf.service"

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function getPgErrorInfo(err: unknown) {
  if (!isRecord(err)) return { code: null as string | null, constraint: null as string | null }
  const code = typeof err.code === "string" ? err.code : null
  const constraint = typeof err.constraint === "string" ? err.constraint : null
  return { code, constraint }
}

async function ensureDocsDir(): Promise<string> {
  const baseDir = ensureDocumentStoragePath("asbuilt")
  await fs.mkdir(baseDir, { recursive: true })
  return baseDir
}

/**
 * Zone de PRÉPARATION, distincte de la zone documentaire. Rien n'atterrit dans
 * l'espace des documents avant d'avoir été écrit, mesuré, haché ET validé en
 * base : c'est ce qui empêche un fichier orphelin (écrit puis transaction en
 * échec) ou, pire, un enregistrement pointant vers un fichier absent.
 */
async function ensureStagingDir(): Promise<string> {
  // Keep the staging area on the same persistent volume, outside the
  // download root. A committed publication can be retried after a restart.
  const dir = ensureDocumentStoragePath("asbuilt-staging")
  await fs.mkdir(dir, { recursive: true })
  return dir
}

function sha256Of(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex")
}

function buildSummaryJson(
  preview: AsBuiltPreview,
  args: {
    version: number
    generated_by: number
    signataire_user_id: number
    commentaire: string | null
    pdf_document_id: string
    pdf_sha256: string
    as_of: string
  }
) {
  return {
    asbuilt: {
      version: args.version,
      generated_by: args.generated_by,
      signataire_user_id: args.signataire_user_id,
      commentaire: args.commentaire,
      pdf_document_id: args.pdf_document_id,
      pdf_sha256: args.pdf_sha256,
      as_of: args.as_of,
    },
    lot: {
      id: preview.lot.id,
      lot_code: preview.lot.lot_code,
      article_id: preview.lot.article_id,
      article_code: preview.lot.article_code,
      article_designation: preview.lot.article_designation,
      lot_status: preview.enrichment?.lot_status.current ?? null,
    },
    links: {
      of_ids: preview.ofs.map((o) => o.id),
      bon_livraison_ids: preview.bon_livraisons.map((b) => b.id),
      non_conformity_ids: preview.non_conformities.map((n) => n.id),
      nc_dispositions: preview.non_conformities.flatMap(nc => (nc.dispositions ?? []).map(d => ({
        nc_id: nc.id, disposition_id: d.id, movement_id: d.movement_id, quantity: d.qty, unit: d.unit,
      }))),
      of_links: preview.ofs.map(of => ({ id: of.id, kind: of.link_kind, receipt: of.receipt_number, nc_id: of.source_nc_id, remaining: of.remaining_isolated_qty })),
      consumed_lot_ids: (preview.enrichment?.consumed_lots ?? []).map((c) => c.lot_id),
      control_ids: (preview.enrichment?.controls ?? []).map((c) => c.control_id),
      instrument_ids: Array.from(
        new Set(
          (preview.enrichment?.measurements ?? [])
            .map((m) => m.instrument_id)
            .filter((id): id is string => Boolean(id))
        )
      ),
    },
    evidence_hashes: {
      technical_snapshots: (preview.enrichment?.technical_versions ?? [])
        .map((v) => ({ of_numero: v.of_numero, sha256: v.snapshot_sha256 }))
        .filter((v) => v.sha256),
      control_plans: (preview.enrichment?.controls ?? [])
        .map((c) => ({ reference: c.reference, sha256: c.plan_snapshot_sha256 }))
        .filter((c) => c.sha256),
    },
    checks: preview.checks,
    coverage_warnings: preview.coverage_warnings ?? [],
  }
}

/* -------------------------------------------------------------------------- */
/* Aperçu                                                                     */
/* -------------------------------------------------------------------------- */

export async function svcGetAsbuiltPreview(
  lotId: string,
  options: { role?: string | null } = {}
): Promise<AsBuiltPreview> {
  const lot = await repoGetLotHeader(lotId)
  if (!lot) throw new HttpError(404, "LOT_NOT_FOUND", "Lot introuvable")

  const [ofs, bonLivraisons, ncs, packVersions, ncCounts] = await Promise.all([
    repoListOfsForLot(lotId),
    repoListBonLivraisonsForLot(lotId),
    repoListNonConformitiesForLot(lotId),
    repoListPackVersions(lotId),
    repoCountNcForLot(lotId),
  ])

  // RGPD : sans le droit de lire une donnée personnelle, le dossier reste
  // complet et vérifiable, mais les opérateurs y sont pseudonymisés.
  const canReadPersonalData = roleHasTraceabilityCapability(
    options.role ?? null,
    "personal_data_read"
  )

  // An isolated return identifies its OF but is not a finished production
  // lot. Never borrow another lot's receipt, controls or accepted quantities.
  const producedBy = ofs.filter(of => of.link_kind !== "SUBCONTRACT_RETURN")
  const enrichment = await repoLoadAsbuiltEnrichment({
    lotId,
    ofIds: producedBy.map((o) => o.id),
    blIds: bonLivraisons.map((b) => b.id),
    canReadPersonalData,
  })

  const checks = {
    open_non_conformities: ncCounts.open,
    overdue_non_conformities: ncCounts.overdue,
    has_of_link: ofs.length > 0,
    has_shipping_link: bonLivraisons.length > 0,
  }

  return {
    lot,
    ofs: ofs.map(of => {
      if (of.link_kind !== "SUBCONTRACT_RETURN") return of
      const source = ncs.find(nc => nc.id === of.source_nc_id)
      if (!source?.qty || !source.dispositions || source.qty !== of.received_qty || source.unit !== of.received_unit) return of
      const posted = source.dispositions.reduce((total, d) => total + d.qty, 0)
      if (posted < 0 || posted > source.qty) return of
      return { ...of, remaining_isolated_qty: source.qty - posted }
    }),
    bon_livraisons: canReadPersonalData ? bonLivraisons : bonLivraisons.map(bl => ({
      ...bl, reception_nom_signataire: null,
    })),
    non_conformities: ncs,
    pack_versions: packVersions.map(version => ({
      ...version,
      ...(!canReadPersonalData ? { generated_by:null, signataire_user_id:null } : {}),
      ...(!roleHasTraceabilityCapability(options.role ?? null, "asbuilt_download")
        ? { pdf_document_id:null, pdf_document_name:null } : {}),
    })),
    checks,
    enrichment,
    coverage_warnings: computeAsbuiltCoverage(enrichment, {
      hasOf: checks.has_of_link,
      hasOutput: producedBy.length > 0,
      hasShipping: checks.has_shipping_link,
      openNc: checks.open_non_conformities,
    }),
    personal_data_masked: !canReadPersonalData,
  }
}

/* -------------------------------------------------------------------------- */
/* Génération                                                                 */
/* -------------------------------------------------------------------------- */

/**
 * Génération d'une version du dossier as-built.
 *
 * Séquence durcie (#142) :
 *   1. rendu du PDF en zone de PRÉPARATION (jamais dans l'espace documentaire) ;
 *   2. calcul de l'empreinte SHA-256 et de la taille réelles du fichier écrit ;
 *   3. transaction : allocation du numéro de version SOUS VERROU, insertion du
 *      document et de la version avec l'empreinte, journal d'audit ;
 *   4. promotion du fichier vers l'espace documentaire APRÈS le COMMIT ;
 *   5. en cas d'échec à n'importe quelle étape, nettoyage de la préparation.
 *
 * Conséquences : aucun enregistrement ne peut pointer vers un fichier absent,
 * aucun fichier ne peut rester orphelin silencieusement, et deux générations
 * concurrentes du même lot ne peuvent pas se voir attribuer le même numéro.
 */
export async function svcGenerateAsbuiltPack(params: {
  lotId: string
  actorUserId: number
  body: AsbuiltGenerateBodyDTO
  role?: string | null
}): Promise<AsBuiltGenerateResult> {
  const signataireUserId = params.body.signataire_user_id ?? params.actorUserId
  const commentaire = params.body.commentaire?.trim() || null
  const request = params.body.idempotency_key ? {
    lotId: params.lotId,
    actorUserId: params.actorUserId,
    key: params.body.idempotency_key.toLowerCase(),
    commentaire,
    signataireUserId,
  } : null
  if (request) {
    const replay = await repoReplayAsbuilt(pool, request)
    if (replay) return replay
  }
  const preview = await svcGetAsbuiltPreview(params.lotId, { role: params.role })
  const authorLabel = await repoGetUserLabel(params.actorUserId)
  const signataireLabel = signataireUserId === params.actorUserId ? authorLabel : await repoGetUserLabel(signataireUserId)

  const stagingDir = await ensureStagingDir()
  const docsDir = await ensureDocsDir()

  let attempt = 0
  let lastConflict: unknown = null

  while (attempt < 3) {
    attempt += 1

    const pdfDocumentId = crypto.randomUUID()
    const stagingPath = path.join(stagingDir, `${pdfDocumentId}.pdf.part`)
    const finalPath = path.join(docsDir, `${pdfDocumentId}.pdf`)
    const generatedAt = new Date()
    const asOf = generatedAt.toISOString()

    let committed = false
    let commitSent = false

    try {
      // ── 1) Rendu en zone de préparation ────────────────────────────────
      // Le numéro de version définitif n'est connu qu'après l'allocation sous
      // verrou : on rend d'abord un PDF avec la version PRESSENTIE, puis on la
      // confirme dans la transaction. Si elle diffère, on recommence — c'est
      // moins coûteux que de tenir un verrou pendant tout le rendu PDF.
      const expectedVersion = await peekNextVersion(params.lotId)
      const pdfBuffer = await svcRenderAsbuiltPdf({
        preview,
        version: expectedVersion,
        generatedAt,
        signataireLabel,
        authorLabel,
        commentaire,
      })
      await fs.writeFile(stagingPath, pdfBuffer, { flag: "wx", flush: true })

      // ── 2) Empreinte et taille du fichier RÉELLEMENT écrit ─────────────
      const written = await fs.readFile(stagingPath)
      const pdfSha256 = sha256Of(written)
      const pdfSizeBytes = written.byteLength

      // ── 3) Transaction ─────────────────────────────────────────────────
      const tx = await pool.connect()
      let version = expectedVersion
      let asbuiltVersionId = ""

      try {
        await tx.query("BEGIN")

        version = await repoAllocateAsbuiltVersionTx(tx, params.lotId)
        if (request) {
          const replay = await repoReplayAsbuilt(tx, request)
          if (replay) {
            await tx.query("ROLLBACK")
            await fs.unlink(stagingPath)
            return replay
          }
        }
        if (version !== expectedVersion) {
          // Une autre génération a pris le numéro pendant le rendu : on relâche
          // le verrou et on recommence avec le bon numéro plutôt que d'écrire
          // un PDF dont l'en-tête mentirait sur sa propre version.
          await tx.query("ROLLBACK")
          throw new VersionRaceError(version)
        }

        const fileName = buildAsbuiltFileName({ lot_code: preview.lot.lot_code, version })

        await repoInsertDocumentsClientTx(tx, {
          documentId: pdfDocumentId,
          documentName: fileName,
          type: "PDF",
        })

        const summaryJson = buildSummaryJson(preview, {
          version,
          generated_by: params.actorUserId,
          signataire_user_id: signataireUserId,
          commentaire,
          pdf_document_id: pdfDocumentId,
          pdf_sha256: pdfSha256,
          as_of: asOf,
        })

        asbuiltVersionId = await repoInsertAsbuiltPackVersionTx(tx, {
          lotId: params.lotId,
          version,
          actorUserId: params.actorUserId,
          signataireUserId,
          commentaire,
          pdfDocumentId,
          summaryJson,
          pdfSha256,
          pdfSizeBytes,
          asOf,
          scopeJson: {
            generation_key: request?.key,
            as_of: asOf,
            of_ids: preview.ofs.map((o) => o.id),
            bon_livraison_ids: preview.bon_livraisons.map((b) => b.id),
            personal_data_masked: preview.personal_data_masked ?? false,
            coverage_warning_codes: (preview.coverage_warnings ?? []).map((w) => w.code),
          },
        })

        await repoInsertAuditLog({
          user_id: params.actorUserId,
          body: {
            event_type: "ACTION",
            action: "asbuilt.pack.generated",
            page_key: "traceabilite",
            entity_type: "lots",
            entity_id: params.lotId,
            path: `/api/v1/asbuilt/lots/${params.lotId}/generate`,
            client_session_id: null,
            details: {
              lot_code: preview.lot.lot_code,
              version,
              asbuilt_version_id: asbuiltVersionId,
              pdf_document_id: pdfDocumentId,
              pdf_sha256: pdfSha256,
              coverage_warnings: (preview.coverage_warnings ?? []).length,
            },
          },
          ip: null,
          user_agent: null,
          device_type: null,
          os: null,
          browser: null,
          tx,
        })

        commitSent = true
        await tx.query("COMMIT")
        committed = true
      } catch (err) {
        if (!committed) await tx.query("ROLLBACK").catch(() => undefined)
        throw err
      } finally {
        tx.release()
      }

      // ── 4) Promotion APRÈS validation en base ──────────────────────────
      try {
        await fs.rename(stagingPath, finalPath)
      } catch {
        // The authorized download rechecks the digest and retries this exact
        // version. Never regenerate, unlink its bytes or allocate another ID.
        return { asbuilt_version_id: asbuiltVersionId, version, pdf_document_id: pdfDocumentId, publication_pending: true }
      }
      return { asbuilt_version_id: asbuiltVersionId, version, pdf_document_id: pdfDocumentId }
    } catch (err) {
      // A broken connection during COMMIT is ambiguous. Acknowledged storage
      // must survive for the next authorized read, just like a failed rename.
      if (commitSent && !committed) {
        throw new HttpError(503, "ASBUILT_COMMIT_UNKNOWN", "La création du dossier reste à confirmer. Actualisez les versions ou reprenez la même demande.")
      }
      if (!committed) await fs.unlink(stagingPath).catch(() => undefined)

      if (err instanceof VersionRaceError) {
        lastConflict = err
        continue
      }

      const pg = getPgErrorInfo(err)
      if (
        pg.code === "23505" &&
        (pg.constraint ?? "").includes("asbuilt_pack_versions_lot_version_uniq")
      ) {
        lastConflict = err
        continue
      }
      throw err
    }
  }

  throw new HttpError(
    409,
    "ASBUILT_VERSION_CONFLICT",
    "Une autre génération du dossier a abouti pendant celle-ci. Rechargez la fiche et réessayez.",
    { attempts: attempt, last_conflict: lastConflict instanceof Error ? lastConflict.message : null }
  )
}

class VersionRaceError extends Error {
  constructor(public readonly actualVersion: number) {
    super(`asbuilt version race: expected a different version, got ${actualVersion}`)
    this.name = "VersionRaceError"
  }
}

async function peekNextVersion(lotId: string): Promise<number> {
  const res = await pool.query<{ version: string | number }>(
    `SELECT COALESCE(MAX(version), 0) + 1 AS version
       FROM public.asbuilt_pack_versions
      WHERE lot_fg_id = $1::uuid`,
    [lotId]
  )
  const raw = res.rows[0]?.version
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN
  return Number.isInteger(n) && n > 0 ? n : 1
}

/* -------------------------------------------------------------------------- */
/* Téléchargement                                                             */
/* -------------------------------------------------------------------------- */

export async function svcResolveAsbuiltDocument(params: {
  lotId: string
  documentId: string
}): Promise<{ filePath: string; name: string }> {
  // Anti-IDOR : le document doit appartenir À CE lot. Connaître l'identifiant
  // d'un document ne suffit pas à le télécharger.
  const archive = await repoGetAsbuiltArchive(params.lotId, params.documentId)
  if (!archive) throw new HttpError(404, "DOCUMENT_NOT_FOUND", "Document introuvable")

  async function checkFile(file: string) {
    // Pre-#142 versions may have no recorded digest.
    if (!archive?.pdf_sha256 && archive?.pdf_size_bytes == null) return
    const bytes = await fs.readFile(file)
    if ((archive.pdf_size_bytes != null && bytes.byteLength !== Number(archive.pdf_size_bytes)) ||
        (archive.pdf_sha256 && sha256Of(bytes) !== archive.pdf_sha256)) {
      throw new HttpError(409, "ASBUILT_INTEGRITY", "Le PDF diffère de la version enregistrée. Signalez l’écart à l’administrateur.")
    }
  }

  let filePath = await repoFindAsbuiltDocumentFilePath(params.documentId)
  if (!filePath && archive.pdf_sha256 && archive.pdf_size_bytes != null) {
    const staged = path.join(await ensureStagingDir(), params.documentId + ".pdf.part")
    const target = path.join(await ensureDocsDir(), params.documentId + ".pdf")
    try {
      if (!(await fs.lstat(staged)).isFile()) throw new HttpError(404, "FILE_NOT_FOUND", "Fichier introuvable")
      await checkFile(staged)
      await fs.rename(staged, target)
      filePath = target
    } catch (err) {
      if (err instanceof HttpError) throw err
      // Another reader may have just completed the pending publication.
      filePath = await repoFindAsbuiltDocumentFilePath(params.documentId)
      if (!filePath && (!isRecord(err) || err.code !== "ENOENT")) {
        throw new HttpError(503, "ASBUILT_PUBLICATION_PENDING", "Le dossier est enregistré. Réessayez d’ouvrir cette version dans un instant.")
      }
    }
  }
  if (!filePath) throw new HttpError(404, "FILE_NOT_FOUND", "Le fichier est introuvable. Signalez cette version à l’administrateur.")
  await checkFile(filePath)
  const name = archive.document_name ? path.basename(archive.document_name) : path.basename(filePath)
  return { filePath, name }
}
