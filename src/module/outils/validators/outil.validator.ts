import { z } from "zod"
import type { OutillageWorkshopPageSize } from "../types/outil.types"

const workshopPositiveId = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().min(1).max(2147483647))
const workshopIds = z.string().max(8000).transform((value) => value === "" ? [] : value.split(","))
  .pipe(z.array(workshopPositiveId)).transform((ids) => [...new Set(ids)])
const workshopStockStatus = z.enum(["available", "low", "under-minimum", "rupture", "to-count"])
const workshopStockStatuses = z.string().max(100).transform((value) => value === "" ? [] : value.split(","))
  .pipe(z.array(workshopStockStatus)).transform((statuses) => [...new Set(statuses)])

export const outillageWorkshopPageQuerySchema = z.object({
  page: workshopPositiveId.default(1),
  pageSize: z.enum(["10", "20", "25", "30", "40", "50", "75", "100"]).default("20").transform((value) => Number(value) as OutillageWorkshopPageSize),
  q: z.string().trim().max(400).default(""),
  qMode: z.enum(["literal", "terms"]).default("literal"),
  onlyInStock: z.enum(["true", "false"]).default("false").transform((value) => value === "true"),
  diameter: z.string().trim().max(40).transform((value) => value.replace(",", ".")).default(""),
  familyIds: workshopIds.default([]),
  geometryIds: workshopIds.default([]),
  manufacturerIds: workshopIds.default([]),
  stockStatuses: workshopStockStatuses.default([]),
  segment: z.enum(["all", "critical", "under-minimum", "rupture", "to-replenish", "imported"]).default("all"),
  sortBy: z.enum(["outil", "diametre", "famille", "geometrie", "fabricant", "stock"]).default("stock"),
  sortDir: z.enum(["asc", "desc"]).default("desc"),
})

export type OutillageWorkshopPageQuery = z.infer<typeof outillageWorkshopPageQuerySchema>

const profondeurUtileValues = [
  "3xd",
  "4xd",
  "5xd",
  "6xd",
  "8xd",
  "10xd",
  "12xd",
  "court",
  "long",
] as const

const typeArrosageValues = ["Arr-bc", "Arr-externe"] as const

function toFiniteNumber(value: unknown) {
  if (value === "" || value === null || value === undefined) return null
  if (typeof value === "number") return Number.isFinite(value) ? value : null
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (!trimmed) return null
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function toTrimmedString(value: unknown) {
  if (value === null || value === undefined) return ""
  return String(value).trim()
}

const requiredString = z.preprocess((value) => toTrimmedString(value), z.string().min(1, "Champ requis"))

const optionalString = z
  .preprocess((value) => toTrimmedString(value), z.string())
  .transform((value) => (value.length ? value : undefined))

const nullableString = z
  .preprocess((value) => toTrimmedString(value), z.string())
  .transform((value) => (value.length ? value : null))

const positiveInt = z.preprocess((value) => toFiniteNumber(value), z.number().int().positive())

const optionalPositiveInt = z.preprocess((value) => {
  const parsed = toFiniteNumber(value)
  return parsed === null ? undefined : parsed
}, z.number().int().positive().optional())

const nullableInt = z.preprocess((value) => {
  const parsed = toFiniteNumber(value)
  return parsed === null ? null : Math.trunc(parsed)
}, z.number().int().nullable())

const nullableFiniteNumber = z.preprocess((value) => toFiniteNumber(value), z.number().finite().nullable())

const nonNegativeInt = z.preprocess((value) => {
  const parsed = toFiniteNumber(value)
  return parsed === null ? 0 : Math.trunc(parsed)
}, z.number().int().nonnegative())

const nonNegativeNumber = z.preprocess((value) => {
  const parsed = toFiniteNumber(value)
  return parsed === null ? 0 : parsed
}, z.number().finite().nonnegative())

const positiveQuantity = z.preprocess((value) => toFiniteNumber(value), z.number().int().positive())

const positiveIntegerArray = z
  .array(z.union([z.string(), z.number()]))
  .optional()
  .default([])
  .transform((items) =>
    items
      .map((item) => toFiniteNumber(item))
      .filter((item): item is number => item !== null && Number.isInteger(item) && item > 0)
      .map((item) => Math.trunc(item))
  )

const outilUpsertBaseSchema = z.object({
  id_fabricant: positiveInt,
  id_famille: positiveInt,
  id_geometrie: nullableInt.optional(),

  codification: requiredString,
  designation_outil_cnc: requiredString,
  reference_fabricant: optionalString,

  profondeur_utile: z
    .preprocess(
      (value) => {
        const normalized = toTrimmedString(value).toLowerCase()
        return normalized.length ? normalized : null
      },
      z.enum(profondeurUtileValues).nullable()
    )
    .optional(),
  matiere_usiner: nullableString.optional(),
  utilisation: nullableString.optional(),

  longueur_coupe: nullableFiniteNumber.optional(),
  longueur_detalonnee: nullableFiniteNumber.optional(),
  longueur_totale: nullableFiniteNumber.optional(),
  diametre_nominal: nullableFiniteNumber.optional(),
  diametre_queue: nullableFiniteNumber.optional(),
  diametre_trou: nullableFiniteNumber.optional(),
  diametre_detalonnee: nullableFiniteNumber.optional(),
  angle_helice: nullableFiniteNumber.optional(),
  angle_pointe: nullableFiniteNumber.optional(),
  angle_filetage: nullableFiniteNumber.optional(),
  norme_filetage: nullableString.optional(),
  pas_filetage: nullableFiniteNumber.optional(),
  type_arrosage: z
    .preprocess((value) => {
      const normalized = toTrimmedString(value)
      return normalized.length ? normalized : null
    }, z.enum(typeArrosageValues).nullable())
    .optional(),
  type_entree: nullableString.optional(),
  nombre_dents: nullableInt.optional(),

  fournisseurs: positiveIntegerArray,
  fournisseur_ids: z.array(z.string().uuid()).optional(),
  revetements: positiveIntegerArray,
  prix_fournisseurs: z
    .array(
      z.object({
        id_fournisseur: positiveInt,
        prix: nonNegativeNumber,
      })
    )
    .optional()
    .default([]),
  valeurs_aretes: z
    .array(
      z.object({
        id_arete_coupe: positiveInt,
        valeur: nonNegativeNumber,
      })
    )
    .optional()
    .default([]),

  quantite_stock: nonNegativeInt.default(0),
  quantite_minimale: nonNegativeInt.default(0),
  stock_initial_reason: optionalString.default("creation_outil"),
  stock_initial_note: optionalString,
  stock_initial_id_fournisseur: optionalPositiveInt,
  stock_initial_prix_unitaire: z.preprocess((value) => {
    const parsed = toFiniteNumber(value)
    return parsed === null ? undefined : parsed
  }, z.number().finite().nonnegative().optional()),

  catalogue_source: z.object({
    selection_id: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,191}$/),
    reference_confirmed: z.literal(true),
  }).strict().optional(),

  esquisse_file: z.unknown().optional().nullable(),
  plan_file: z.unknown().optional().nullable(),
  image_file: z.unknown().optional().nullable(),

  _created_at: optionalString,
})

export const outilUpsertSchema = outilUpsertBaseSchema.superRefine((value, ctx) => {
  const hasInitialSupplier = typeof value.stock_initial_id_fournisseur === "number"
  const hasInitialPrice = typeof value.stock_initial_prix_unitaire === "number"
  if (hasInitialSupplier !== hasInitialPrice) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: hasInitialSupplier ? ["stock_initial_prix_unitaire"] : ["stock_initial_id_fournisseur"],
      message: "Le fournisseur et le prix initial doivent etre renseignes ensemble",
    })
  }
  if (value.catalogue_source && value.quantite_stock !== 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["quantite_stock"],
      message: "Une fiche issue du catalogue doit rester à zéro jusqu'à l'inventaire physique",
    })
  }
})

export const outilUpdateSchema = outilUpsertBaseSchema.omit({
  quantite_stock: true,
  stock_initial_reason: true,
  stock_initial_note: true,
  stock_initial_id_fournisseur: true,
  stock_initial_prix_unitaire: true,
  catalogue_source: true,
})

export type CreateOutilInput = z.infer<typeof outilUpsertSchema>
export type UpdateOutilInput = z.infer<typeof outilUpdateSchema>

const toolMovementTarget = {
  machine_id: z.string().uuid().nullish(),
  affaire_id: z.preprocess(value => value === "" || value == null ? undefined :
    typeof value === "string" && /^[0-9]+$/.test(value) ? Number(value) : value,
    z.number().int().positive().safe().optional()),
  idempotency_key: z.string().uuid().optional(),
}

export const sortieStockSchema = z.object({
  id: positiveInt,
  quantity: positiveQuantity,
  reason: optionalString,
  note: optionalString,
  ...toolMovementTarget,
})

export type SortieStockInput = z.infer<typeof sortieStockSchema>

export const retourStockSchema = z.object({
  id: positiveInt,
  quantity: positiveQuantity,
  reason: optionalString,
  note: optionalString,
  ...toolMovementTarget,
})

export type RetourStockInput = z.infer<typeof retourStockSchema>

export const reapprovisionnementSchema = z.object({
  id_outil: positiveInt,
  quantite: z.preprocess(toFiniteNumber,z.number().int().positive().max(2147483647)),
  prix_unitaire_ht: z.preprocess(value=>{
    if(typeof value !== "string") return toFiniteNumber(value)
    const raw=value.trim()
    return /^\d+(?:[.,]\d{1,4})?$/.test(raw)?Number(raw.replace(",",".")):null
  }, z.number().finite().nonnegative().lt(1e14)
    .refine(value=>Number(value.toFixed(4))===value,"Saisissez un prix avec quatre décimales au maximum.")),
  fournisseur_id: z.string().uuid(),
  purchased_at: z.string().date(),
  devise: z.string().trim().min(1).max(10),
  unite: z.string().trim().min(1).max(30),
  reception_ref: z.string().trim().min(1).max(200),
  idempotency_key: z.string().trim().min(8).max(200),
  reason: optionalString,
  note: optionalString,
  affaire_id: optionalPositiveInt,
})

export type ReapprovisionnementInput = z.infer<typeof reapprovisionnementSchema>

export const scanMovementSchema = z.object({
  barcode: requiredString,
  quantity: positiveQuantity.optional().default(1),
  prix: z.preprocess((value) => {
    const parsed = toFiniteNumber(value)
    return parsed === null ? undefined : parsed
  }, z.number().finite().nonnegative().optional()),
  id_fournisseur: optionalPositiveInt,
  reason: optionalString,
  note: optionalString,
  ...toolMovementTarget,
}).superRefine((value, ctx) => {
  const hasPrix = typeof value.prix === "number"
  const hasFournisseur = typeof value.id_fournisseur === "number"
  if (hasPrix !== hasFournisseur) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: hasPrix ? ["id_fournisseur"] : ["prix"],
      message: "Le fournisseur et le prix doivent etre renseignes ensemble",
    })
  }
})

export type ScanMovementInput = z.infer<typeof scanMovementSchema>

export const adjustStockSchema = z.object({
  id_outil: positiveInt,
  new_qty: z.preprocess((value) => toFiniteNumber(value), z.number().int().nonnegative()),
  reason: optionalString.default("inventaire"),
  note: optionalString,
  affaire_id: optionalPositiveInt,
})

export type AdjustStockInput = z.infer<typeof adjustStockSchema>

export const linkToolSupplierOfferSchema = z.object({
  catalogue_id: z.string().uuid(),
  source: z.union([z.object({
    document: z.string().trim().min(1).max(500),
    sha256: z.string().regex(/^[a-f0-9]{64}$/i),
    page: z.number().int().positive(),
    rect: z.array(z.number().finite()).length(4),
    source_date: z.string().date().nullable().optional(),
    tax_basis: z.enum(["HT", "UNKNOWN"]).default("UNKNOWN"),
  }).strict(), z.object({ kind: z.literal("MANUAL"), note: z.string().trim().min(3).max(1000) }).strict()]),
}).strict()

export const priceVariationReportQuerySchema = z.object({
  from: z.string().date(),
  to: z.string().date(),
  devise: z.string().trim().min(1).max(10),
  unite: z.string().trim().min(1).max(30),
}).strict()

export const createFabricantSchema = z.object({
  nom_fabricant: requiredString,
  fournisseur_ids: z.array(z.string().uuid()).default([]),
})

export const updateFabricantSchema = createFabricantSchema

export const createFournisseurSchema = z.object({
  nom: requiredString,
  adresse_ligne: optionalString,
  house_no: optionalString,
  postcode: optionalString,
  city: optionalString,
  country: optionalString,
  phone_num: optionalString,
  email: optionalString.refine((value) => !value || z.string().email().safeParse(value).success, {
    message: "Email invalide",
  }),
  nom_commercial: optionalString,
})

export const updateFournisseurSchema = createFournisseurSchema

export const createRevetementSchema = z.object({
  nom: requiredString,
  id_fabricant: positiveInt,
})

export const createFamilleSchema = z.object({
  nom_famille: requiredString,
})

export const updateFamilleSchema = createFamilleSchema

export const createGeometrieSchema = z.object({
  nom_geometrie: requiredString,
  id_famille: positiveInt,
})

export const updateGeometrieSchema = createGeometrieSchema
