import { assertToolTargetAccess, assertToolTargetRights, visibleToolMovements } from "./tool-targets"
import type { NextFunction, Request, Response } from "express"
import { HttpError } from "../../../utils/httpError"
import { parseId } from "../../../utils/parseId"
import { parseString } from "../../../utils/parseString"
import { requestHasGrantedAccountModuleAccess } from "../../access-control/context/account-module-access.context"
import { hasOutillageCapability } from "../domain/outillage-lifecycle"
import { outilService, outilSupportService } from "../services/outil.service"
import {
  adjustStockSchema,
  createFabricantSchema,
  createFamilleSchema,
  createFournisseurSchema,
  createGeometrieSchema,
  createRevetementSchema,
  outilUpdateSchema,
  outilUpsertSchema,
  outillageWorkshopPageQuerySchema,
  reapprovisionnementSchema,
  retourStockSchema,
  scanMovementSchema,
  sortieStockSchema,
  updateFamilleSchema,
  updateFabricantSchema,
  updateFournisseurSchema,
  updateGeometrieSchema,
} from "../validators/outil.validator"
import type { OutillageToolUploadFiles } from "../utils/outillage-upload"

function isPgUniqueViolation(err: unknown): err is { code?: string; constraint?: string; detail?: string; table?: string } {
  return typeof err === "object" && err !== null && "code" in err && (err as { code?: string }).code === "23505"
}

function uniqueViolationDetails(err: { constraint?: string; detail?: string; table?: string }) {
  return {
    constraint: err.constraint,
    detail: err.detail,
    table: err.table,
  }
}

function requireUser(req: Request) {
  const user = req.user
  if (!user) throw new HttpError(401, "UNAUTHORIZED", "Authentication required")
  return user
}

function parseMultipartJsonBody<T>(raw: unknown, schema: { parse: (value: unknown) => T }) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new HttpError(400, "MISSING_DATA", "Donnees manquantes (champ 'data')")
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch {
    throw new HttpError(400, "INVALID_JSON", "Le champ 'data' doit etre un JSON valide")
  }

  return schema.parse(parsedJson)
}

function extractUploadedToolFiles(files: Request["files"]): OutillageToolUploadFiles {
  const uploaded = files as Record<string, Express.Multer.File[]> | undefined
  return {
    esquisse: uploaded?.esquisse?.[0],
    plan: uploaded?.plan?.[0],
    image: uploaded?.image?.[0],
  }
}

function parseLimit(value: unknown, fallback: number, max: number) {
  const parsed = typeof value === "string" ? Number(value) : undefined
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(Math.max(Math.trunc(parsed as number), 1), max)
}

export const outilController = {
  async getAll(_req: Request, res: Response, next: NextFunction) {
    try {
      const outils = await outilService.getAllOutils()
      return res.status(200).json(outils)
    } catch (error) {
      next(error)
    }
  },

  async getFiltered(req: Request, res: Response, next: NextFunction) {
    try {
      const id_famille = req.query.id_famille ? Number(req.query.id_famille) : undefined
      const id_geometrie = req.query.id_geometrie ? Number(req.query.id_geometrie) : undefined
      const q = typeof req.query.q === "string" ? req.query.q : undefined
      const only_in_stock =
        typeof req.query.only_in_stock === "string"
          ? req.query.only_in_stock === "true" || req.query.only_in_stock === "1"
          : undefined

      const limit = req.query.limit ? Number(req.query.limit) : undefined
      const offset = req.query.offset ? Number(req.query.offset) : undefined

      if (id_famille !== undefined && (!Number.isFinite(id_famille) || id_famille <= 0)) {
        throw new HttpError(400, "INVALID_FAMILLE", "id_famille invalide")
      }
      if (id_geometrie !== undefined && (!Number.isFinite(id_geometrie) || id_geometrie <= 0)) {
        throw new HttpError(400, "INVALID_GEOMETRIE", "id_geometrie invalide")
      }
      if (limit !== undefined && (!Number.isFinite(limit) || limit <= 0)) {
        throw new HttpError(400, "INVALID_LIMIT", "limit invalide")
      }
      if (offset !== undefined && (!Number.isFinite(offset) || offset < 0)) {
        throw new HttpError(400, "INVALID_OFFSET", "offset invalide")
      }

      const outils = await outilService.getAllFiltered({
        id_famille,
        id_geometrie,
        q,
        only_in_stock,
        limit,
        offset,
      })

      return res.status(200).json(outils)
    } catch (error) {
      next(error)
    }
  },

  async getSummary(_req: Request, res: Response, next: NextFunction) {
    try {
      const summary = await outilService.getControlCenterSummary()
      return res.status(200).json(summary)
    } catch (error) {
      next(error)
    }
  },

  async getWorkshopPage(req: Request, res: Response, next: NextFunction) {
    try {
      const query = outillageWorkshopPageQuerySchema.parse(req.query)
      const page = await outilService.getWorkshopPage(query)
      const canOperate = hasOutillageCapability(requestHasGrantedAccountModuleAccess(req), req.user?.role, "operate")
      res.setHeader("Cache-Control", "private, no-store")
      return res.json({ ...page, permissions: { canOperate } })
    } catch (error) {
      next(error)
    }
  },

  async getRecentMovements(req: Request, res: Response, next: NextFunction) {
    try {
      const limit = parseLimit(req.query.limit, 20, 100)
      const rows = await outilService.getRecentMovements(limit)
      return res.status(200).json(await visibleToolMovements(req, rows))
    } catch (error) {
      next(error)
    }
  },

  async getImportBatchesSummary(req: Request, res: Response, next: NextFunction) {
    try {
      const limit = parseLimit(req.query.limit, 5, 50)
      const summary = await outilService.getImportBatchesSummary(limit)
      return res.status(200).json(summary)
    } catch (error) {
      next(error)
    }
  },

  async getLowStock(_req: Request, res: Response, next: NextFunction) {
    try {
      const rows = await outilService.getLowStock()
      return res.status(200).json(rows)
    } catch (error) {
      next(error)
    }
  },

  async getById(req: Request, res: Response, next: NextFunction) {
    try {
      const id = parseId(req.params.id, "ID Outil")
      const outil = await outilService.getOutil(id)
      const granted = requestHasGrantedAccountModuleAccess(req)
      return res.status(200).json({
        ...outil, recent_movements: await visibleToolMovements(req, outil.recent_movements),
        permissions:{
          canOperate: hasOutillageCapability(granted, req.user?.role, "operate"),
          canConfigure: hasOutillageCapability(granted, req.user?.role, "configure"),
        },
      })
    } catch (error) {
      next(error)
    }
  },

  async getPricing(req: Request, res: Response, next: NextFunction) {
    try {
      const id = parseId(req.params.id, "ID Outil")
      const pricing = await outilService.getOutilPricing(id)
      return res.status(200).json({ ...pricing, replenishments: await visibleToolMovements(req, pricing.replenishments) })
    } catch (error) {
      next(error)
    }
  },

  async getByReferenceFabricant(req: Request, res: Response, next: NextFunction) {
    try {
      const ref = parseString(req.params.ref_fabricant, "Reference fabricant")
      const outil = await outilService.getOutilByRefFabricant(ref)

      if (!outil) return res.status(404).json({ message: "Aucun outil trouve." })
      return res.status(200).json(outil)
    } catch (error) {
      next(error)
    }
  },

  async create(req: Request, res: Response, next: NextFunction) {
    try {
      const user = requireUser(req)
      const parsed = parseMultipartJsonBody(req.body.data, outilUpsertSchema)
      const result = await outilService.createOutil({
        ...parsed,
        utilisateur: user.username,
        user_id: user.id ?? null,
      }, extractUploadedToolFiles(req.files))

      return res.status(201).json(result)
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        return res.status(409).json({
          message: "Doublon: cette reference fabricant existe deja pour ce fabricant.",
          ...uniqueViolationDetails(error),
        })
      }

      next(error)
    }
  },

  async update(req: Request, res: Response, next: NextFunction) {
    const id = parseId(req.params.id, "ID Outil")

    try {
      const parsed = parseMultipartJsonBody(req.body.data, outilUpsertSchema)
      await outilService.updateOutil(id, parsed, extractUploadedToolFiles(req.files))

      return res.status(200).json({ id_outil: id })
    } catch (error) {
      if (isPgUniqueViolation(error)) {
        return res.status(409).json({
          message: "Doublon: cette reference fabricant existe deja pour ce fabricant.",
          ...uniqueViolationDetails(error),
        })
      }

      next(error)
    }
  },

  async remove(req: Request, res: Response, next: NextFunction) {
    try {
      const id = parseId(req.params.id, "ID Outil")
      await outilService.deleteOutil(id)

      return res.status(200).json({ success: true })
    } catch (error) {
      next(error)
    }
  },

  async sortieStock(req: Request, res: Response, next: NextFunction) {
    try {
      const user = requireUser(req)
      const payload = sortieStockSchema.parse(req.body)

      await outilService.sortieStock({
        id_outil: payload.id,
        quantite: payload.quantity,
        utilisateur: user.username,
        user_id: user.id ?? null,
        reason: payload.reason ?? null,
        source: "manual",
        note: payload.note ?? null,
        affaire_id: payload.affaire_id ?? null,
        machine_id: payload.machine_id ?? null,
        idempotency_key: await assertToolTargetRights(req,payload),
      })

      return res.status(200).json({
        success: true,
        message: `Outil ${payload.id} retire du stock, quantite : ${payload.quantity}`,
      })
    } catch (error) {
      next(error)
    }
  },

  async retourStock(req: Request, res: Response, next: NextFunction) {
    try {
      const user = requireUser(req)
      const payload = retourStockSchema.parse(req.body)

      await outilService.retourStock({
        id_outil: payload.id,
        quantite: payload.quantity,
        utilisateur: user.username,
        user_id: user.id ?? null,
        reason: payload.reason ?? null,
        source: "retour",
        note: payload.note ?? null,
        affaire_id: payload.affaire_id ?? null,
        machine_id: payload.machine_id ?? null,
        idempotency_key: await assertToolTargetRights(req,payload),
      })

      return res.status(200).json({
        success: true,
        message: `Retour outil ${payload.id} enregistre, quantite : ${payload.quantity}`,
      })
    } catch (error) {
      next(error)
    }
  },

  async reapprovisionner(req: Request, res: Response, next: NextFunction) {
    try {
      const user = requireUser(req)
      const payload = reapprovisionnementSchema.parse(req.body)
      const key=req.get("Idempotency-Key")?.trim()
      if (key && key!==payload.idempotency_key) throw new HttpError(422,"TOOL_REQUEST_KEY_MISMATCH","Les confirmations ne correspondent pas. Reprenez la saisie.")
      await assertToolTargetAccess(req, payload)

      const result = await outilService.reapprovisionner({
        ...payload,
        utilisateur: user.username,
        user_id: user.id ?? null,
        reason: payload.reason ?? null,
        source: "manual",
        note: payload.note ?? null,
        affaire_id: payload.affaire_id ?? null,
      })

      return res.status(200).json({
        ...result,
        message: `Outil ${payload.id_outil} reapprovisionne de ${payload.quantite} unite(s).`,
      })
    } catch (error) {
      next(error)
    }
  },

  async scanSortie(req: Request, res: Response, next: NextFunction) {
    try {
      const user = requireUser(req)
      const payload = scanMovementSchema.parse(req.body)

      const result = await outilService.scanSortie({
        reference_fabricant: payload.barcode,
        quantite: payload.quantity,
        utilisateur: user.username,
        user_id: user.id ?? null,
        reason: payload.reason ?? null,
        source: "scan",
        note: payload.note ?? null,
        affaire_id: payload.affaire_id ?? null,
        machine_id: payload.machine_id ?? null,
        idempotency_key: await assertToolTargetRights(req,payload),
      })

      return res.status(200).json({
        success: true,
        ...result,
        message: `Sortie stock OK (${payload.barcode}) x${payload.quantity}`,
      })
    } catch (error) {
      next(error)
    }
  },

  async scanEntree(req: Request, res: Response, next: NextFunction) {
    try {
      const user = requireUser(req)
      const payload = scanMovementSchema.parse(req.body)

      const result = await outilService.scanEntree({
        reference_fabricant: payload.barcode,
        quantite: payload.quantity,
        prix: payload.prix,
        id_fournisseur: payload.id_fournisseur,
        utilisateur: user.username,
        user_id: user.id ?? null,
        reason: payload.reason ?? null,
        source: "scan",
        note: payload.note ?? null,
        affaire_id: payload.affaire_id ?? null,
        machine_id: payload.machine_id ?? null,
        idempotency_key: await assertToolTargetRights(req,payload),
      })

      return res.status(200).json({
        success: true,
        ...result,
        message: `Entree stock OK (${payload.barcode}) x${payload.quantity}`,
      })
    } catch (error) {
      next(error)
    }
  },

  async inventaireSet(req: Request, res: Response, next: NextFunction) {
    try {
      const user = requireUser(req)
      const payload = adjustStockSchema.parse(req.body)

      await outilService.inventaireSet({
        id_outil: payload.id_outil,
        new_qty: payload.new_qty,
        utilisateur: user.username,
        user_id: user.id ?? null,
        reason: payload.reason ?? "inventaire",
        source: "manual",
        note: payload.note ?? null,
      })

      return res.status(200).json({ success: true, message: `Inventaire OK (outil ${payload.id_outil} => ${payload.new_qty})` })
    } catch (error) {
      next(error)
    }
  },
}

export const outilSupportController = {
  getFamilles: async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const familles = await outilSupportService.getFamilles()
      return res.json(familles)
    } catch (error) {
      next(error)
    }
  },

  postFamille: async (req: Request, res: Response, next: NextFunction) => {
    try {
      requireUser(req)
      const parsed = createFamilleSchema.parse(req.body)
      const famille = await outilSupportService.createFamille(parsed.nom_famille, req.file)
      return res.status(201).json(famille)
    } catch (error) {
      next(error)
    }
  },

  patchFamille: async (req: Request, res: Response, next: NextFunction) => {
    try {
      requireUser(req)
      const id = parseId(req.params.id, "ID Famille")
      const parsed = updateFamilleSchema.parse(req.body)
      const famille = await outilSupportService.updateFamille(id, parsed.nom_famille, req.file)
      return res.status(200).json(famille)
    } catch (error) {
      next(error)
    }
  },

  getFabricants: async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const fabricants = await outilSupportService.getFabricants()
      return res.json(fabricants)
    } catch (error) {
      next(error)
    }
  },

  postFabricant: async (req: Request, res: Response, next: NextFunction) => {
    try {
      requireUser(req)
      let fournisseursPayload: unknown = []
      if (req.body.fournisseur_ids) {
        try {
          fournisseursPayload = JSON.parse(req.body.fournisseur_ids)
        } catch {
          throw new HttpError(400, "INVALID_JSON", "fournisseur_ids doit etre un JSON valide")
        }
      }

      const parsed = createFabricantSchema.parse({
        nom_fabricant: req.body.nom_fabricant,
        fournisseur_ids: fournisseursPayload,
      })

      const id = await outilSupportService.createFabricant(parsed.nom_fabricant, req.file, parsed.fournisseur_ids)
      return res.status(201).json({ message: "Fabricant cree", id })
    } catch (error) {
      next(error)
    }
  },

  patchFabricant: async (req: Request, res: Response, next: NextFunction) => {
    try {
      requireUser(req)
      const id = parseId(req.params.id, "ID Fabricant")
      let fournisseursPayload: unknown = []
      if (req.body.fournisseur_ids) {
        try {
          fournisseursPayload = JSON.parse(req.body.fournisseur_ids)
        } catch {
          throw new HttpError(400, "INVALID_JSON", "fournisseur_ids doit etre un JSON valide")
        }
      }

      const parsed = updateFabricantSchema.parse({
        nom_fabricant: req.body.nom_fabricant,
        fournisseur_ids: fournisseursPayload,
      })

      const fabricant = await outilSupportService.updateFabricant(
        id,
        parsed.nom_fabricant,
        req.file,
        parsed.fournisseur_ids
      )

      return res.status(200).json(fabricant)
    } catch (error) {
      next(error)
    }
  },

  getFournisseurs: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const fabricantId = req.query.fabricantId ? parseId(req.query.fabricantId as string, "ID Fabricant") : undefined
      const fournisseurs = await outilSupportService.getFournisseurs(fabricantId)
      return res.json(fournisseurs)
    } catch (error) {
      next(error)
    }
  },

  postFournisseur: async (req: Request, res: Response, next: NextFunction) => {
    try {
      requireUser(req)
      const parsed = createFournisseurSchema.parse(req.body)
      await outilSupportService.createFournisseur(parsed)
      return res.status(201).json({ message: "Fournisseur cree" })
    } catch (error) {
      next(error)
    }
  },

  patchFournisseur: async (req: Request, res: Response, next: NextFunction) => {
    try {
      requireUser(req)
      const id = parseId(req.params.id, "ID Fournisseur")
      const parsed = updateFournisseurSchema.parse(req.body)
      const fournisseur = await outilSupportService.updateFournisseur(id, parsed)

      return res.status(200).json(fournisseur)
    } catch (error) {
      next(error)
    }
  },

  getGeometries: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = req.query.id_famille ? parseId(req.query.id_famille as string, "ID Famille") : undefined
      const result = await outilSupportService.getGeometries(id)
      return res.json(result)
    } catch (error) {
      next(error)
    }
  },

  postGeometrie: async (req: Request, res: Response, next: NextFunction) => {
    try {
      requireUser(req)
      const parsed = createGeometrieSchema.parse(req.body)
      const geometrie = await outilSupportService.createGeometrie(parsed.nom_geometrie, parsed.id_famille, req.file)
      return res.status(201).json(geometrie)
    } catch (error) {
      next(error)
    }
  },

  patchGeometrie: async (req: Request, res: Response, next: NextFunction) => {
    try {
      requireUser(req)
      const id = parseId(req.params.id, "ID Geometrie")
      const parsed = updateGeometrieSchema.parse(req.body)
      const geometrie = await outilSupportService.updateGeometrie(
        id,
        parsed.nom_geometrie,
        parsed.id_famille,
        req.file
      )
      return res.status(200).json(geometrie)
    } catch (error) {
      next(error)
    }
  },

  getRevetements: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = req.query.id_fabricant ? parseId(req.query.id_fabricant as string, "ID Fabricant") : undefined
      const result = await outilSupportService.getRevetements(id)
      return res.json(result)
    } catch (error) {
      next(error)
    }
  },

  getAretes: async (req: Request, res: Response, next: NextFunction) => {
    try {
      const id = req.query.id_geometrie ? parseId(req.query.id_geometrie as string, "ID Geometrie") : undefined
      const result = await outilSupportService.getAretes(id)
      return res.json(result)
    } catch (error) {
      next(error)
    }
  },

  postRevetement: async (req: Request, res: Response, next: NextFunction) => {
    try {
      requireUser(req)
      const parsed = createRevetementSchema.parse(req.body)
      const id = await outilSupportService.createRevetement(parsed.nom, parsed.id_fabricant)

      return res.status(201).json({ message: "Revetement cree", id })
    } catch (error) {
      next(error)
    }
  },
}
