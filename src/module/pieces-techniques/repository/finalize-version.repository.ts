import type { PoolClient } from "pg"
import db from "../../../config/database"
import { HttpError } from "../../../utils/httpError"
import { publishGammeTx, readGammePublicationBlockersTx } from "../../gammes/repository/gamme-operations.repository"
import type { FinalizeVersionBodyDTO } from "../validators/versions.validators"
import { activatePreparedPieceTx, type AuditContext } from "./pieces-techniques.repository"
import { publishVersionTx } from "./versions.repository"

type Routing = { id: string; statut: string; updated_at: string; is_current: boolean }

export function selectFinalRouting(routes: Routing[], selected?: string) {
  if (selected) {
    const chosen = routes.find(row => row.id === selected)
    if (!chosen) throw new HttpError(409, "GAMME_CHANGED", "La gamme choisie ne correspond plus à cette version.")
    return chosen
  }
  const current = routes.find(row => row.is_current)
  if (!current && routes.length > 1) {
    throw new HttpError(409, "GAMME_SELECTION_REQUIRED", "Choisissez la gamme à publier parmi les gammes de cette version.")
  }
  return current ?? routes[0]
}

export async function finalizeVersionTx(
  tx: PoolClient, pieceId: string, versionId: string, body: FinalizeVersionBodyDTO, audit: AuditContext
) {
  // Same lock order as version cloning. Any later error cancels activation and its audit.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('piece-bom:' || $1::text, 0))", [pieceId])
  await activatePreparedPieceTx(tx, pieceId, audit, "PT")
  const versions = (await tx.query<{ id: string; statut: string; updated_at: string }>(`
    SELECT id::text,statut,updated_at::text FROM public.piece_technique_versions
    WHERE piece_technique_id=$1 AND (id=$2 OR statut='APPLICABLE') ORDER BY id FOR UPDATE
  `, [pieceId, versionId])).rows
  const target = versions.find(row => row.id === versionId)
  if (!target) throw new HttpError(404, "VERSION_NOT_FOUND", "Version introuvable.")
  const previous = versions.find(row => row.statut === "APPLICABLE")?.id ?? null
  if (previous !== body.expected_applicable_version_id || target.updated_at !== body.expected_updated_at) {
    throw new HttpError(409, "CONCURRENT_MODIFICATION", "La version a changé. Actualisez le dossier avant de confirmer.")
  }

  const routes = await tx.query<Routing>(`
    SELECT id::text,statut,updated_at::text,is_current FROM public.gammes
    WHERE piece_technique_version_id=$1 AND statut <> 'OBSOLETE' ORDER BY id FOR UPDATE
  `, [versionId])
  const routing = selectFinalRouting(routes.rows, body.gamme_id)
  // Use the same preview as OF preparation, then recheck on locked rows at publication.
  const blockers = routing && routing.statut !== "APPLICABLE"
    ? await readGammePublicationBlockersTx(tx, routing.id) : []
  if (routing && routing.statut !== "APPLICABLE" && blockers.length === 0) {
    await publishGammeTx(tx, routing.id, routing.updated_at, audit)
  }

  const published = await publishVersionTx(tx, pieceId, versionId, {
    expected_updated_at: body.expected_updated_at,
    commentaire_validation: "Finalisation de la pièce technique.",
    date_application: null,
  }, audit)
  if (!published) throw new HttpError(404, "VERSION_NOT_FOUND", "Version introuvable.")
  return {
    version: published,
    gamme_id: routing?.id ?? null,
    gamme_status: !routing ? "MISSING" : blockers.length ? "INCOMPLETE" : "APPLICABLE",
    blockers,
  }
}

export async function repoFinalizeVersion(
  pieceId: string, versionId: string, body: FinalizeVersionBodyDTO, audit: AuditContext
) {
  const tx = await db.connect()
  try {
    await tx.query("BEGIN")
    const result = await finalizeVersionTx(tx, pieceId, versionId, body, audit)
    await tx.query("COMMIT")
    return result
  } catch (error) {
    await tx.query("ROLLBACK").catch(() => {})
    throw error
  } finally { tx.release() }
}
