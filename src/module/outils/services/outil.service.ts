import { assertToolReceiptNotPostedTx } from "../repository/tool-receipt-guard"
import { attachToolMovement, toolMovementReplay, type ToolMovementTarget } from "../repository/tool-movement.repository"
import crypto from "node:crypto"
import fs from "node:fs/promises"

import type { PoolClient } from "pg"

import db from "../../../config/database"
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction"
import { enqueueEntityChanged } from "../../../shared/realtime/realtime-outbox.service"
import { deleteStoredImageFile, normalizeStoredImagePath } from "../../../utils/imageStorage"
import { findAssetIdsByStorageKeys } from "../../operational-media/repository/operational-media.repository"
import { promoteOperationalImage } from "../../operational-media/services/operational-media-promotion.service"
import { HttpError } from "../../../utils/httpError"
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository"
import {
  type UploadCommitReconciliation,
  withUploadTransaction,
} from "../../../shared/uploads/upload-transaction"
import { outilRepository } from "../repository/outil.repository"
import { getToolCatalogueSourceProvenance, type CatalogueSourceProvenance } from "./outil-catalogue.service"
import type { OutillageImportBatchSummary, OutillageRecentMovement, OutilPricingResponse } from "../types/outil.types"
import type { OutillageWorkshopPageQuery } from "../validators/outil.validator"
import {
  type OutillageToolUploadFiles,
  type PromotedOutillageFile,
  promoteOutillageFabricantFile,
  promoteOutillageFamilleFile,
  promoteOutillageGeometrieFile,
  promoteOutillageToolFiles,
} from "../utils/outillage-upload"
import type {
  CreateOutilInput,
  UpdateOutilInput,
} from "../validators/outil.validator"

type SortieStockPayload = ToolMovementTarget & {
  id_outil: number
  quantite: number
  utilisateur: string
  user_id?: number | null
  reason?: string | null
  source?: string | null
  note?: string | null
  affaire_id?: number | null
}

type RetourStockPayload = SortieStockPayload

type ReapproPayload = {
  id_outil: number
  quantite: number
  prix_unitaire_ht: number
  fournisseur_id: string
  purchased_at: string
  devise: string
  unite: string
  reception_ref: string
  idempotency_key: string
  utilisateur: string
  user_id?: number | null
  reason?: string | null
  source?: string | null
  note?: string | null
  affaire_id?: number | null
}

type ScanSortiePayload = ToolMovementTarget & {
  reference_fabricant: string
  quantite: number
  utilisateur: string
  user_id?: number | null
  reason?: string | null
  source?: string | null
  note?: string | null
  affaire_id?: number | null
}

type ScanEntreePayload = ToolMovementTarget & {
  reference_fabricant: string
  quantite: number
  utilisateur: string
  prix?: number
  id_fournisseur?: number
  user_id?: number | null
  reason?: string | null
  source?: string | null
  note?: string | null
  affaire_id?: number | null
}

type InventaireSetPayload = {
  id_outil: number
  new_qty: number
  utilisateur: string
  user_id?: number | null
  reason?: string | null
  source?: string | null
  note?: string | null
}

function assertPositiveInt(n: number, label: string) {
  if (!Number.isFinite(n) || n <= 0) throw new HttpError(422, "INVALID_ID", `${label} invalide`)
}

function assertPositiveNumber(n: number, label: string) {
  if (!Number.isFinite(n) || n <= 0) throw new HttpError(422, "INVALID_NUMBER", `${label} invalide (doit etre > 0)`)
}

function assertNonNegativeNumber(n: number, label: string) {
  if (!Number.isFinite(n) || n < 0) throw new HttpError(422, "INVALID_NUMBER", `${label} invalide (doit etre >= 0)`)
}

function assertUser(utilisateur: string) {
  if (!utilisateur) throw new HttpError(401, "UNAUTHORIZED", "Utilisateur requis")
}

async function requireReceiptSchema(client: Pick<PoolClient, "query">) {
  const result = await client.query<{ table_name: string | null }>(
    `SELECT to_regclass('public.outillage_tool_actual_purchase_prices')::text AS table_name,
            to_regclass('public.outillage_tool_receipt_idempotence')::text AS idempotence_table_name`
  )
  const row = result.rows[0] as { table_name?: string | null; idempotence_table_name?: string | null } | undefined
  if (!row?.table_name || !row.idempotence_table_name) {
    throw new HttpError(503, "OUTILLAGE_RECEIPT_SCHEMA_UNAVAILABLE", "La réception Outillage n'est pas disponible sur cette base.")
  }
}

function normalizeTaxonomyLabel(value: string) {
  return value.trim().toLocaleUpperCase("fr-FR")
}

type ExpectedOutillageUpload = Readonly<{
  column: string
  storedPath: string
  absolutePath: string
}>

async function classifyOutillageUploadCommit(
  row: Record<string, unknown> | undefined,
  expected: readonly ExpectedOutillageUpload[],
  operation: "create" | "update"
): Promise<UploadCommitReconciliation> {
  if (!row) return "not-committed"
  if (expected.length === 0) return operation === "create" ? "committed" : "uncertain"

  const matches = expected.filter(({ column, storedPath }) =>
    normalizeStoredImagePath(typeof row[column] === "string" ? row[column] as string : null) === storedPath
  )
  if (matches.length === 0) return operation === "create" ? "uncertain" : "not-committed"
  if (matches.length !== expected.length) return "uncertain"

  const present = await Promise.all(
    expected.map(({ absolutePath }) => fs.stat(absolutePath).then((stat) => stat.isFile()).catch(() => false))
  )
  return present.every(Boolean) ? "committed" : "uncertain"
}

function toolUploadFiles(files: OutillageToolUploadFiles): Express.Multer.File[] {
  return [files.esquisse, files.plan, files.image].filter((file): file is Express.Multer.File => Boolean(file))
}

function expectedToolUploads(
  promoted: Awaited<ReturnType<typeof promoteOutillageToolFiles>>
): ExpectedOutillageUpload[] {
  return (["esquisse", "plan", "image"] as const).flatMap((column) => {
    const entry = promoted[column]
    return entry ? [{ column, storedPath: entry.storedPath, absolutePath: entry.absolutePath }] : []
  })
}

type SingleUploadTransactionOptions<T> = Readonly<{
  context: string
  operation: "create" | "update"
  file?: Express.Multer.File
  column: string
  promote: (file: Express.Multer.File) => Promise<PromotedOutillageFile>
  mutate: (client: PoolClient) => Promise<T>
  persist: (client: PoolClient, result: T, storedPath: string) => Promise<void>
  readFresh: (result: T) => Promise<Record<string, unknown> | undefined>
  decorate?: (result: T, storedPath: string) => Promise<T>
}>

async function withSingleOutillageUpload<T>(options: SingleUploadTransactionOptions<T>): Promise<T> {
  const client = await db.connect()
  let expected: ExpectedOutillageUpload[] = []
  const completed = await withUploadTransaction({
    client,
    files: options.file ? [options.file] : [],
    context: options.context,
    work: async () => {
      let result = await options.mutate(client) as T
      if (!options.file) return result

       const promoted = await options.promote(options.file)
       await options.persist(client, result, promoted.storedPath)
       await requireOperationalImagePromotion(client, [promoted])
       expected = [{
        column: options.column,
        storedPath: promoted.storedPath,
        absolutePath: promoted.absolutePath,
      }]
      return result
    },
    reconcile: async (result) => classifyOutillageUploadCommit(
      await options.readFresh(result),
      expected,
      options.operation
    ),
  })
  if (!options.file || !options.decorate || expected.length === 0) return completed
  return options.decorate(completed, expected[0].storedPath)
}

async function resolveMediaId(storedPath: string) {
  const ids = await findAssetIdsByStorageKeys([storedPath])
  const assetId = ids.get(normalizeStoredImagePath(storedPath) ?? "") ?? null
  return assetId ? { asset_id: assetId, status: "AVAILABLE" as const } : null
}

async function requireOperationalImagePromotion(client: PoolClient, promoted: readonly PromotedOutillageFile[]) {
  for (const entry of promoted) {
    const result = await promoteOperationalImage({ tx: client, storedPath: entry.storedPath, file: entry.file })
    if (!result.activated) {
      // The enclosing upload transaction rolls back the parent/path binding;
      // never acknowledge a business write whose private image cannot read.
      throw new HttpError(503, "OPERATIONAL_MEDIA_NOT_READY", "Le média sécurisé n'a pas pu être activé.")
    }
    // `tool-media` deliberately preserves PDFs for plans and sketches, but
    // the primary tool image feeds image-only UI surfaces. Reject a PDF in
    // that field after byte verification and before COMMIT so the binding and
    // activation both roll back together.
    if (entry.field === "image" && result.mime_type === "application/pdf") {
      throw new HttpError(422, "OPERATIONAL_MEDIA_IMAGE_TYPE_INVALID", "L'image de l'outil doit être un PNG, JPEG, WebP ou GIF.")
    }
  }
}

export const outilService = {
  async getAllOutils() {
    return outilRepository.findAll()
  },

  async getControlCenterSummary() {
    return outilRepository.getControlCenterSummary()
  },

  async getRecentMovements(limit: number): Promise<OutillageRecentMovement[]> {
    const safeLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 100) : 20
    return outilRepository.getRecentMovements(safeLimit)
  },

  async getImportBatchesSummary(limit: number): Promise<OutillageImportBatchSummary> {
    const safeLimit = Number.isFinite(limit) ? Math.min(Math.max(Math.trunc(limit), 1), 50) : 5
    return outilRepository.getImportBatchesSummary(safeLimit)
  },

  async getAllFiltered(filters: {
    id_famille?: number
    id_geometrie?: number
    q?: string
    only_in_stock?: boolean
    limit?: number
    offset?: number
  }) {
    return outilRepository.findAllFiltered(filters)
  },

  async getLowStock() {
    return outilRepository.getLowStock()
  },

  async getWorkshopPage(query: OutillageWorkshopPageQuery) {
    return outilRepository.getWorkshopPage(query)
  },

  async getOutil(id: number) {
    assertPositiveInt(id, "ID outil")
    const outil = await outilRepository.findById(id)
    if (!outil) throw new HttpError(404, "OUTIL_NOT_FOUND", "Outil introuvable")
    return outil
  },

  async getOutilPricing(id: number): Promise<OutilPricingResponse> {
    assertPositiveInt(id, "ID outil")
    const exists = await outilRepository.exists(id)
    if (!exists) throw new HttpError(404, "OUTIL_NOT_FOUND", "Outil introuvable")
    return outilRepository.getPricingAnalytics(id)
  },

  async getOutilByRefFabricant(reference_fabricant: string) {
    if (!reference_fabricant || typeof reference_fabricant !== "string") {
      throw new HttpError(422, "INVALID_REFERENCE", "Reference fabricant invalide")
    }
    return outilRepository.findByReferenceFabricant(reference_fabricant)
  },

  async createOutil(
    data: CreateOutilInput & {
      utilisateur: string
      user_id?: number | null
    },
    files: OutillageToolUploadFiles = {},
    internal?: { catalogueSourceOverride?: CatalogueSourceProvenance; sourceSpecifications?: Record<string, unknown> }
  ) {
    assertUser(data.utilisateur)

    // Resolve immutable source evidence before opening the database transaction.
    // A missing private corpus or un-applied provenance patch never creates a partial tool.
    const catalogueSource = internal?.catalogueSourceOverride
      ?? (data.catalogue_source
        ? await getToolCatalogueSourceProvenance(data.catalogue_source.selection_id)
        : null)
    if (catalogueSource) await outilRepository.assertCatalogueProvenanceSchema()

    const client = await db.connect()
    let expected: ExpectedOutillageUpload[] = []
    return withUploadTransaction({
      client,
      files: toolUploadFiles(files),
      context: "outillage.outils.create",
      work: async () => {
        // All referential and uniqueness validation is executed before a file
        // leaves staging. The paths are attached only after that succeeds.
        const id_outil = await outilRepository.create({
          ...data,
          esquisse: null,
          plan: null,
          image: null,
        }, client)
        if (catalogueSource) {
          await outilRepository.createCatalogueProvenance(client, id_outil, catalogueSource, {
            id: data.user_id,
            username: data.utilisateur,
          }, internal?.sourceSpecifications)
        }
        const promoted = await promoteOutillageToolFiles(files)
        expected = expectedToolUploads(promoted)
        await outilRepository.setOutilUploadPaths(client, id_outil, {
          esquisse: promoted.esquisse?.storedPath,
          plan: promoted.plan?.storedPath,
          image: promoted.image?.storedPath,
        })
        await requireOperationalImagePromotion(client, Object.values(promoted).filter((entry): entry is PromotedOutillageFile => Boolean(entry)))
        await enqueueEntityChanged(client, {
          entityType: "OUTIL",
          entityId: String(id_outil),
          action: "created",
          module: "outillage",
          at: new Date().toISOString(),
          invalidateKeys: ["outils", "outils-low-stock", "outils-summary"],
        }, {
          deduplicationKey: `outillage:outil:${id_outil}:created`,
        })
        return { id_outil }
      },
      reconcile: async ({ id_outil }) => {
        const result = await db.query(
          `SELECT esquisse, plan, image FROM gestion_outils_outil WHERE id_outil = $1`,
          [id_outil]
        )
        return classifyOutillageUploadCommit(result.rows[0], expected, "create")
      },
    })
  },

  async updateOutil(
    id_outil: number,
    data: UpdateOutilInput,
    files: OutillageToolUploadFiles = {}
  ) {
    assertPositiveInt(id_outil, "ID outil")
    // One id per requested mutation: retries inside the commit verifier retain
    // this key, while a later A -> B -> A update receives a distinct event.
    const realtimeMutationId = crypto.randomUUID()

    const client = await db.connect()
    let expected: ExpectedOutillageUpload[] = []
    return withUploadTransaction({
      client,
      files: toolUploadFiles(files),
      context: "outillage.outils.update",
      work: async () => {
        await outilRepository.update(id_outil, {
          ...data,
          esquisse: undefined,
          plan: undefined,
          image: undefined,
        }, client)
        const promoted = await promoteOutillageToolFiles(files)
        expected = expectedToolUploads(promoted)
        await outilRepository.setOutilUploadPaths(client, id_outil, {
          esquisse: promoted.esquisse?.storedPath,
          plan: promoted.plan?.storedPath,
          image: promoted.image?.storedPath,
        })
        await requireOperationalImagePromotion(client, Object.values(promoted).filter((entry): entry is PromotedOutillageFile => Boolean(entry)))
        await enqueueEntityChanged(client, {
          entityType: "OUTIL",
          entityId: String(id_outil),
          action: "updated",
          module: "outillage",
          at: new Date().toISOString(),
          invalidateKeys: ["outils", "outils-low-stock", "outils-summary"],
        }, {
          deduplicationKey: `outillage:outil:${id_outil}:updated:${realtimeMutationId}`,
        })
        return { id_outil }
      },
      reconcile: async () => {
        const result = await db.query(
          `SELECT esquisse, plan, image FROM gestion_outils_outil WHERE id_outil = $1`,
          [id_outil]
        )
        return classifyOutillageUploadCommit(result.rows[0], expected, "update")
      },
    })
  },

  async deleteOutil(id_outil: number) {
    assertPositiveInt(id_outil, "ID outil")

    const client = await db.connect()
    const deletedAssets = await withRealtimeOutboxTransaction(client, async () => {
      const assets = await outilRepository.delete(id_outil, client)
      await enqueueEntityChanged(client, {
        entityType: "OUTIL",
        entityId: String(id_outil),
        action: "deleted",
        module: "outillage",
        at: new Date().toISOString(),
        invalidateKeys: ["outils", "outils-low-stock", "outils-summary", "outils-recent-movements"],
      }, {
        deduplicationKey: `outillage:outil:${id_outil}:deleted`,
      })
      return assets
    })
    // Storage cleanup happens after the durable delete and must never turn a
    // committed business mutation into a retryable 5xx.
    await Promise.allSettled([
      deleteStoredImageFile(deletedAssets.image),
      deleteStoredImageFile(deletedAssets.plan),
      deleteStoredImageFile(deletedAssets.esquisse),
    ])
    return { success: true }
  },

  async sortieStock(payload: SortieStockPayload) {
    const { id_outil, quantite, utilisateur } = payload

    assertPositiveInt(id_outil, "id_outil")
    assertPositiveNumber(quantite, "quantite")
    assertUser(utilisateur)

    const client = await db.connect()
    return withRealtimeOutboxTransaction(client, async () => {
      const request = await toolMovementReplay(client, "ISSUE", payload)
      if (request?.toolId) return { success: true }
      await outilRepository.removeFromStock(client, id_outil, quantite)
      const movement = await outilRepository.logMouvementStock(client, {
        id_outil,
        quantite,
        type: "sortie",
        utilisateur,
        user_id: payload.user_id ?? null,
        reason: payload.reason ?? null,
        source: payload.source ?? "manual",
        note: payload.note ?? null,
        affaire_id: payload.affaire_id && payload.affaire_id <= 2147483647 ? payload.affaire_id : null,
      })
      await attachToolMovement(client, movement.id, payload, request)
      await enqueueEntityChanged(client, {
        entityType: "OUTIL",
        entityId: String(id_outil),
        action: "updated",
        module: "outillage",
        at: new Date(movement.date).toISOString(),
        invalidateKeys: ["outils", "outils-low-stock", "outils-summary", "outils-recent-movements"],
      }, { deduplicationKey: `outillage:movement:${movement.id}` })
      return { success: true }
    })
  },

  async retourStock(payload: RetourStockPayload) {
    const { id_outil, quantite, utilisateur } = payload

    assertPositiveInt(id_outil, "id_outil")
    assertPositiveNumber(quantite, "quantite")
    assertUser(utilisateur)

    const client = await db.connect()
    return withRealtimeOutboxTransaction(client, async () => {
      const request = await toolMovementReplay(client, "RETURN", payload)
      if (request?.toolId) return { success: true }
      const exists = await outilRepository.exists(id_outil)
      if (!exists) throw new HttpError(404, "OUTIL_NOT_FOUND", "Outil introuvable")

      await outilRepository.addToStock(client, id_outil, quantite)
      const movement = await outilRepository.logMouvementStock(client, {
        id_outil,
        quantite,
        type: "entr\u00e9e",
        utilisateur,
        user_id: payload.user_id ?? null,
        reason: payload.reason ?? "retour_outil",
        source: payload.source ?? "retour",
        note: payload.note ?? null,
        affaire_id: payload.affaire_id && payload.affaire_id <= 2147483647 ? payload.affaire_id : null,
      })
      await attachToolMovement(client, movement.id, payload, request)
      await enqueueEntityChanged(client, {
        entityType: "OUTIL",
        entityId: String(id_outil),
        action: "updated",
        module: "outillage",
        at: new Date(movement.date).toISOString(),
        invalidateKeys: ["outils", "outils-low-stock", "outils-summary", "outils-recent-movements"],
      }, { deduplicationKey: `outillage:movement:${movement.id}` })
      return { success: true }
    })
  },

  async reapprovisionner(payload: ReapproPayload) {
    const { id_outil, quantite, prix_unitaire_ht, fournisseur_id, utilisateur } = payload

    assertPositiveInt(id_outil, "id_outil")
    assertPositiveNumber(quantite, "quantite")
    assertNonNegativeNumber(prix_unitaire_ht, "prix_unitaire_ht")
    assertUser(utilisateur)

    const client = await db.connect()
    return withRealtimeOutboxTransaction(client, async () => {
      // Le registre des achats reste optionnel selon la base. En son absence,
      // refuser l'opération avant de toucher au stock.
      await requireReceiptSchema(client)
      const hash = crypto.createHash("sha256").update(JSON.stringify({ ...payload, utilisateur: undefined, user_id: undefined })).digest("hex")
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`outillage-receipt:${payload.user_id ?? 0}:${payload.idempotency_key}`])
      const replay = await client.query(`SELECT request_hash,result FROM outillage_tool_receipt_idempotence WHERE actor_id=$1 AND idempotency_key=$2 FOR UPDATE`, [payload.user_id ?? 0, payload.idempotency_key])
      if (replay.rows[0]) {
        if (replay.rows[0].request_hash !== hash) throw new HttpError(409, "IDEMPOTENCY_KEY_REUSED", "Clé d'idempotence réutilisée avec une autre réception.")
        return { ...(replay.rows[0].result as object), idempotent_replay: true }
      }
      const supplier = await client.query(`SELECT 1 FROM fournisseurs f JOIN fournisseur_domaine_lien dl ON dl.fournisseur_id=f.id AND dl.domaine_code='outillage' WHERE f.id=$1::uuid AND f.actif=true AND f.status NOT IN ('archive','inactif')`, [fournisseur_id])
      if (!supplier.rows[0]) throw new HttpError(422, "OUTILLAGE_SUPPLIER_INVALID", "Le fournisseur maître doit être actif et qualifié Outillage.")
      await assertToolReceiptNotPostedTx(client,"direct",id_outil,fournisseur_id,payload.reception_ref)
      await outilRepository.addToStock(client, id_outil, quantite)
      const movement = await outilRepository.logMouvementStock(client, {
        id_outil,
        quantite,
        type: "entrée",
        utilisateur,
        user_id: payload.user_id ?? null,
        reason: "Réception fournisseur · " + payload.reception_ref +
          (payload.reason && !["reappro", "reception_outillage"].includes(payload.reason) ? " · " + payload.reason : ""),
        source: payload.source ?? "manual",
        note: payload.note ?? null,
        affaire_id: payload.affaire_id && payload.affaire_id <= 2147483647 ? payload.affaire_id : null,
        id_fournisseur: null,
        prix_unitaire: null,
      })
      if (payload.affaire_id) await attachToolMovement(client, movement.id, payload, null)
      const evidence = await client.query<{id:string}>(`INSERT INTO outillage_tool_actual_purchase_prices(id_outil,fournisseur_id,prix_unitaire_ht,devise,unite,purchased_at,purchase_source_ref,created_by,quantite)
        VALUES($1,$2::uuid,$3,$4,$5,$6::date,$7,$8,$9)
        ON CONFLICT (id_outil,fournisseur_id,purchase_source_ref) DO NOTHING RETURNING id`, [id_outil, fournisseur_id, prix_unitaire_ht, payload.devise, payload.unite, payload.purchased_at, payload.reception_ref, payload.user_id ?? null, quantite])
      if(!evidence.rows.length) {
        throw new HttpError(409,"TOOL_RECEIPT_ALREADY_RECORDED","Ce bon a déjà été enregistré pour cet outil et ce fournisseur. Vérifiez le journal avant de poursuivre.")
      }
      await repoInsertAuditLog({ user_id: payload.user_id ?? null, tx: client, ip: null, user_agent: null, device_type: null, os: null, browser: null,
        body: { event_type: "ACTION", action: "outillage.receipt.recorded", entity_type: "OUTIL", entity_id: String(id_outil), details: { movement_id:movement.id, purchase_id:evidence.rows[0].id, fournisseur_id, reception_ref: payload.reception_ref, quantite, prix_unitaire_ht, devise: payload.devise, unite: payload.unite, purchased_at: payload.purchased_at } } })
      await enqueueEntityChanged(client, {
        entityType: "OUTIL",
        entityId: String(id_outil),
        action: "updated",
        module: "outillage",
        at: new Date(movement.date).toISOString(),
        invalidateKeys: ["outils", "outils-low-stock", "outils-summary", "outils-recent-movements", "outil-pricing"],
      }, { deduplicationKey: `outillage:movement:${movement.id}` })
      const result = { success: true, id_outil, movement_id:movement.id, purchase_id:evidence.rows[0].id, reception_ref: payload.reception_ref, actual_purchase_price_recorded: true }
      await client.query(`INSERT INTO outillage_tool_receipt_idempotence(actor_id,idempotency_key,request_hash,result) VALUES($1,$2,$3,$4::jsonb)`, [payload.user_id ?? 0, payload.idempotency_key, hash, JSON.stringify(result)])
      return { ...result, idempotent_replay: false }
    })
  },

  async scanSortie(payload: ScanSortiePayload) {
    const { reference_fabricant, quantite, utilisateur } = payload

    if (!reference_fabricant) throw new HttpError(422, "INVALID_REFERENCE", "reference_fabricant requis")
    assertPositiveNumber(quantite, "quantite")
    assertUser(utilisateur)

    const client = await db.connect()
    return withRealtimeOutboxTransaction(client, async () => {
      const request = await toolMovementReplay(client, "SCAN_ISSUE", payload)
      if (request?.toolId) return { id_outil: request.toolId, reference_fabricant, quantite }
      const outil = await outilRepository.findByReferenceFabricant(reference_fabricant, client)
      if (!outil) throw new HttpError(404, "OUTIL_NOT_FOUND", `Aucun outil pour la reference fabricant: ${reference_fabricant}`)

      const id_outil = Number(outil.id_outil)
      await outilRepository.removeFromStock(client, id_outil, quantite)
      const movement = await outilRepository.logMouvementStock(client, {
        id_outil,
        quantite,
        type: "sortie",
        utilisateur,
        user_id: payload.user_id ?? null,
        reason: payload.reason ?? "scan",
        source: payload.source ?? "scan",
        note: payload.note ?? null,
        affaire_id: payload.affaire_id && payload.affaire_id <= 2147483647 ? payload.affaire_id : null,
      })
      await attachToolMovement(client, movement.id, payload, request)
      await enqueueEntityChanged(client, {
        entityType: "OUTIL",
        entityId: String(id_outil),
        action: "updated",
        module: "outillage",
        at: new Date(movement.date).toISOString(),
        invalidateKeys: ["outils", "outils-low-stock", "outils-summary", "outils-recent-movements"],
      }, { deduplicationKey: `outillage:movement:${movement.id}` })
      return { id_outil, reference_fabricant, quantite }
    })
  },

  async scanEntree(payload: ScanEntreePayload) {
    const { reference_fabricant, quantite, utilisateur } = payload

    if (!reference_fabricant) throw new HttpError(422, "INVALID_REFERENCE", "reference_fabricant requis")
    assertPositiveNumber(quantite, "quantite")
    assertUser(utilisateur)

    const hasSupplierPricing = payload.prix !== undefined || payload.id_fournisseur !== undefined
    if (hasSupplierPricing) {
      if (payload.prix === undefined || payload.id_fournisseur === undefined) {
        throw new HttpError(422, "SUPPLIER_PRICE_REQUIRED", "Le fournisseur et le prix doivent etre renseignes ensemble")
      }
      assertNonNegativeNumber(Number(payload.prix), "prix")
      assertPositiveInt(Number(payload.id_fournisseur), "id_fournisseur")
    }

    const client = await db.connect()
    return withRealtimeOutboxTransaction(client, async () => {
      const request = await toolMovementReplay(client, "SCAN_IN", payload)
      if (request?.toolId) return { id_outil: request.toolId, reference_fabricant, quantite }
      const outil = await outilRepository.findByReferenceFabricant(reference_fabricant, client)
      if (!outil) throw new HttpError(404, "OUTIL_NOT_FOUND", `Aucun outil pour la reference fabricant: ${reference_fabricant}`)

      const id_outil = Number(outil.id_outil)
      await outilRepository.addToStock(client, id_outil, quantite)
      const movement = await outilRepository.logMouvementStock(client, {
        id_outil,
        quantite,
        type: "entrée",
        utilisateur,
        user_id: payload.user_id ?? null,
        reason: payload.reason ?? "scan",
        source: payload.source ?? "scan",
        note: payload.note ?? null,
        affaire_id: payload.affaire_id && payload.affaire_id <= 2147483647 ? payload.affaire_id : null,
        id_fournisseur: payload.id_fournisseur ?? null,
        prix_unitaire: payload.prix ?? null,
      })

      if (payload.prix !== undefined && payload.id_fournisseur !== undefined) {
        await outilRepository.insertHistoriquePrix(client, id_outil, Number(payload.prix), Number(payload.id_fournisseur))
      }
      await attachToolMovement(client, movement.id, payload, request)
      await enqueueEntityChanged(client, {
        entityType: "OUTIL",
        entityId: String(id_outil),
        action: "updated",
        module: "outillage",
        at: new Date(movement.date).toISOString(),
        invalidateKeys: ["outils", "outils-low-stock", "outils-summary", "outils-recent-movements", "outil-pricing"],
      }, { deduplicationKey: `outillage:movement:${movement.id}` })
      return { id_outil, reference_fabricant, quantite }
    })
  },

  async inventaireSet(payload: InventaireSetPayload) {
    const { id_outil, new_qty, utilisateur } = payload

    assertPositiveInt(id_outil, "id_outil")
    assertNonNegativeNumber(new_qty, "new_qty")
    assertUser(utilisateur)

    const client = await db.connect()
    return withRealtimeOutboxTransaction(client, async () => {
      await outilRepository.setStockAbsolute(client, id_outil, new_qty)
      const movement = await outilRepository.logMouvementStock(client, {
        id_outil,
        quantite: Number(new_qty),
        type: "inventaire",
        utilisateur,
        user_id: payload.user_id ?? null,
        reason: payload.reason ?? "inventaire",
        source: payload.source ?? "manual",
        note: payload.note ?? null,
        affaire_id: null,
      })
      await enqueueEntityChanged(client, {
        entityType: "OUTIL",
        entityId: String(id_outil),
        action: "updated",
        module: "outillage",
        at: new Date(movement.date).toISOString(),
        invalidateKeys: ["outils", "outils-low-stock", "outils-summary", "outils-recent-movements"],
      }, { deduplicationKey: `outillage:movement:${movement.id}` })
      return { success: true }
    })
  },
}

export const outilSupportService = {
  getFamilles: () => outilRepository.getFamilles(),
  async createFamille(nom_famille: string, file?: Express.Multer.File) {
    const normalizedName = normalizeTaxonomyLabel(nom_famille)
    return withSingleOutillageUpload({
      context: "outillage.familles.create",
      operation: "create",
      file,
      column: "image_path",
      promote: promoteOutillageFamilleFile,
      mutate: (client) => outilRepository.createFamille(normalizedName, null, client),
      persist: (client, result, storedPath) => outilRepository.setFamilleImagePath(client, result.value, storedPath),
      readFresh: async (result) => (await db.query(
        `SELECT image_path FROM gestion_outils_famille WHERE id_famille = $1`,
        [result.value]
      )).rows[0],
      decorate: async (result, storedPath) => ({ ...result, imagePath: await resolveMediaId(storedPath) }),
    })
  },
  async updateFamille(id_famille: number, nom_famille: string, file?: Express.Multer.File) {
    const normalizedName = normalizeTaxonomyLabel(nom_famille)
    return withSingleOutillageUpload({
      context: "outillage.familles.update",
      operation: "update",
      file,
      column: "image_path",
      promote: promoteOutillageFamilleFile,
      mutate: (client) => outilRepository.updateFamille(id_famille, normalizedName, null, client),
      persist: (client, _result, storedPath) => outilRepository.setFamilleImagePath(client, id_famille, storedPath),
      readFresh: async () => (await db.query(
        `SELECT image_path FROM gestion_outils_famille WHERE id_famille = $1`,
        [id_famille]
      )).rows[0],
      decorate: async (result, storedPath) => ({ ...result, imagePath: await resolveMediaId(storedPath) }),
    })
  },
  getFabricants: () => outilRepository.getFabricants(),
  getFournisseurs: (fabricantId?: number) => outilRepository.getFournisseurs(fabricantId),
  async createFabricant(nom: string, file: Express.Multer.File | undefined, fournisseurs: string[]) {
    return withSingleOutillageUpload({
      context: "outillage.fabricants.create",
      operation: "create",
      file,
      column: "logo",
      promote: promoteOutillageFabricantFile,
      mutate: (client) => outilRepository.createFabricant(nom, null, fournisseurs, client),
      persist: (client, id, storedPath) => outilRepository.setFabricantLogo(client, id, storedPath),
      readFresh: async (id) => (await db.query(
        `SELECT logo FROM gestion_outils_fabricant WHERE id_fabricant = $1`,
        [id]
      )).rows[0],
    })
  },
  async updateFabricant(
    id_fabricant: number,
    nom: string,
    file: Express.Multer.File | undefined,
    fournisseurs: string[]
  ) {
    const realtimeMutationId = crypto.randomUUID()
    return withSingleOutillageUpload({
      context: "outillage.fabricants.update",
      operation: "update",
      file,
      column: "logo",
      promote: promoteOutillageFabricantFile,
      mutate: async (client) => {
        const result = await outilRepository.updateFabricant(id_fabricant, nom, null, fournisseurs, client)
        await enqueueEntityChanged(client, {
          entityType: "OUTIL_FABRICANT",
          entityId: String(id_fabricant),
          action: "updated",
          module: "outillage",
          at: new Date().toISOString(),
          invalidateKeys: ["outils-fabricants", "outils"],
        }, {
          deduplicationKey: `outillage:fabricant:${id_fabricant}:updated:${realtimeMutationId}`,
        })
        return result
      },
      persist: (client, _result, storedPath) => outilRepository.setFabricantLogo(client, id_fabricant, storedPath),
      readFresh: async () => (await db.query(
        `SELECT logo FROM gestion_outils_fabricant WHERE id_fabricant = $1`,
        [id_fabricant]
      )).rows[0],
      decorate: async (result, storedPath) => ({ ...result, logo: await resolveMediaId(storedPath) }),
    })
  },
  createFournisseur: (data: {
    nom: string
    adresse_ligne?: string
    house_no?: string
    postcode?: string
    city?: string
    country?: string
    phone_num?: string
    email?: string
    nom_commercial?: string
  }) => outilRepository.createFournisseur(data),
  updateFournisseur: (id_fournisseur: number, data: {
    nom: string
    adresse_ligne?: string
    house_no?: string
    postcode?: string
    city?: string
    country?: string
    phone_num?: string
    email?: string
    nom_commercial?: string
  }) => outilRepository.updateFournisseur(id_fournisseur, data),
  getGeometries: (id_famille?: number) => outilRepository.getGeometries(id_famille),
  async createGeometrie(nom_geometrie: string, id_famille: number, file?: Express.Multer.File) {
    const normalizedName = normalizeTaxonomyLabel(nom_geometrie)
    return withSingleOutillageUpload({
      context: "outillage.geometries.create",
      operation: "create",
      file,
      column: "image_path",
      promote: promoteOutillageGeometrieFile,
      mutate: (client) => outilRepository.createGeometrie(normalizedName, id_famille, null, client),
      persist: (client, result, storedPath) => outilRepository.setGeometrieImagePath(client, result.value, storedPath),
      readFresh: async (result) => (await db.query(
        `SELECT image_path FROM gestion_outils_geometrie WHERE id_geometrie = $1`,
        [result.value]
      )).rows[0],
      decorate: async (result, storedPath) => ({ ...result, imagePath: await resolveMediaId(storedPath) }),
    })
  },
  async updateGeometrie(
    id_geometrie: number,
    nom_geometrie: string,
    id_famille: number,
    file?: Express.Multer.File
  ) {
    const normalizedName = normalizeTaxonomyLabel(nom_geometrie)
    return withSingleOutillageUpload({
      context: "outillage.geometries.update",
      operation: "update",
      file,
      column: "image_path",
      promote: promoteOutillageGeometrieFile,
      mutate: (client) => outilRepository.updateGeometrie(id_geometrie, normalizedName, id_famille, null, client),
      persist: (client, _result, storedPath) => outilRepository.setGeometrieImagePath(client, id_geometrie, storedPath),
      readFresh: async () => (await db.query(
        `SELECT image_path FROM gestion_outils_geometrie WHERE id_geometrie = $1`,
        [id_geometrie]
      )).rows[0],
      decorate: async (result, storedPath) => ({ ...result, imagePath: await resolveMediaId(storedPath) }),
    })
  },
  getRevetements: (id_fabricant?: number) => outilRepository.getRevetements(id_fabricant),
  getAretes: (id_geometrie?: number) => outilRepository.getAretes(id_geometrie),
  createRevetement: (nom: string, id_fabricant: number) => outilRepository.createRevetement(nom, id_fabricant),
}
