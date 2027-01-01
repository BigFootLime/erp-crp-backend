import { isMaterialDimensionMm } from "../../../shared/codes/material-article-code";
import { traceabilityError, traceabilitySchema } from "./traceability";
import { subcontractDefinitionSchema } from "./subcontract-definition";
import { createCatalogueSchema } from "../../fournisseurs/validators/fournisseurs.validators";
import { z } from "zod";
import { nuanceNormeShape } from "../domain/nuance-library";
import { materialBarMovementCommandSchema } from './material-bar-movement.validators';
import { materialBarInventoryCommand, receivedMaterialBarsSchema } from './material-bars.validators';
import { finishedBagsSchema, historicalFinishedPackaging } from '../domain/historical-finished-packaging';
import { receivedMaterialBarLengths } from '../domain/material-bar-receipt';
import { HttpError } from '../../../utils/httpError';
import { canonicalizeStockUnitCode } from '../../../shared/stock-unit';

export const articleSupplierConditionSchema = createCatalogueSchema.shape.body.omit({article_id:true,type:true,designation:true}).partial().extend({
  // This schema updates an existing supplier condition. Do not let create-only
  // defaults overwrite its quality policy or pricing basis when absent.
  pricing_basis: z.enum(["NONE", "KG", "M"]).optional(),
  devise: z.string().trim().min(1).max(10).optional(),
  requiert_controle_reception: z.boolean().optional(),
  actif: z.boolean().optional(),
  supplier_id: z.string().guid(), catalogue_id: z.string().guid().optional(), preferred: z.boolean().default(false),
  expected_catalogue_updated_at: z.string().trim().min(1).max(100).optional(),
});
export type ArticleSupplierCondition = z.infer<typeof articleSupplierConditionSchema>;

const uuid = z.string().guid();

const positiveInt = z.coerce.number().int().positive();

const dimensionMm = z.preprocess(
  value => typeof value === "string" && /^\d+(?:[.,]\d{1,3})?$/.test(value.trim())
    ? Number(value.trim().replace(",", ".")) : value,
  z.number().refine(isMaterialDimensionMm, "Saisissez une cote positive avec trois décimales au maximum.")
);
const nullableDimensionMm = z.preprocess(
  value => value === "" || value == null ? null : value,
  dimensionMm.nullable()
);

const optionalPositiveInt = z.preprocess(
  (value) => (value === "" || value === null || value === undefined ? undefined : value),
  positiveInt.optional()
);

const nullablePositiveInt = z.preprocess(
  (value) => (value === "" || value === null || value === undefined ? null : value),
  z.coerce.number().int().positive().nullable()
);

const nullablePositiveNumber = z.preprocess(
  (value) => (value === "" || value === null || value === undefined ? null : value),
  z.coerce.number().positive().nullable()
);

function parseBoolean(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value === 1 ? true : value === 0 ? false : undefined;
  if (typeof value !== "string") return undefined;
  const v = value.trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes" || v === "y") return true;
  if (v === "false" || v === "0" || v === "no" || v === "n") return false;
  return undefined;
}

export const sortDirSchema = z.enum(["asc", "desc"]);

export const articleTypeSchema = z.enum(["PIECE_TECHNIQUE", "PURCHASED"]);
export type ArticleTypeDTO = z.infer<typeof articleTypeSchema>;
export const articleCategorySchema = z.enum(["fabrique", "matiere", "traitement", "achat"]);
export type ArticleCategoryDTO = z.infer<typeof articleCategorySchema>;
export const articleBusinessCategorySchema = z.enum([
  "consommable",
  "matiere_premiere",
  "traitement_surface",
  "achat_revente",
  "achat_transforme",
  "sous_traitance",
  "piece_finie_fabriquee",
  "fabrique",
  "matiere",
  "traitement",
  "achat",
]);
export const articleWorkflowStatusSchema = z.enum(["EN_DEVIS", "VALIDE"]);
export type ArticleWorkflowStatusDTO = z.infer<typeof articleWorkflowStatusSchema>;

// Mirrors DB enum: public.movement_type
export const stockMovementTypeSchema = z.enum([
  "IN",
  "OUT",
  "TRANSFER",
  "ADJUST",
  "RESERVE",
  "UNRESERVE",
  "DEPRECIATE",
  "ADJUSTMENT",
  "SCRAP",
]);
export type StockMovementTypeDTO = z.infer<typeof stockMovementTypeSchema>;

export const stockMovementStatusSchema = z.enum(["DRAFT", "POSTED", "CANCELLED"]);
export type StockMovementStatusDTO = z.infer<typeof stockMovementStatusSchema>;

export const idParamSchema = z.object({
  params: z.object({ id: uuid }),
});

export const docIdParamSchema = z.object({
  params: z.object({
    id: uuid,
    docId: uuid,
  }),
});

const articleFacet = positiveInt.max(2147483647).optional();
export const listArticlesQuerySchema = z.object({
  q: z.string().trim().optional(),
  nuance_id: articleFacet,
  etat_id: articleFacet,
  sous_etat_id: articleFacet,
  largeur_mm: dimensionMm.optional(),
  epaisseur_mm: dimensionMm.optional(),
  longueur_mm: dimensionMm.optional(),
  hauteur_mm: dimensionMm.optional(),
  diametre_mm: dimensionMm.optional(),
  client_id: z.string().trim().regex(/^[0-9]{3}$/).optional(),
  client_code: z.string().trim().min(1).max(40).optional(),
  article_type: articleTypeSchema.optional(),
  article_category: articleCategorySchema.optional(),
  business_category: z.string().trim().min(1).max(60).optional(),
  subcontract_version_id: z.string().guid().optional(),
  status: articleWorkflowStatusSchema.optional(),
  projet_id: z.coerce.number().int().positive().optional(),
  family_code: z.string().trim().min(1).max(40).optional(),
  is_active: z.preprocess(parseBoolean, z.boolean().optional()),
  lot_tracking: z.preprocess(parseBoolean, z.boolean().optional()),
  stock_managed: z.preprocess(parseBoolean, z.boolean().optional()),
  /**
   * #395 — Ne renvoyer que les articles VENDABLES en commande client.
   *
   * `article_category` n'accepte qu'UNE catégorie : il ne peut donc pas exprimer « les cinq
   * catégories vendables ». Ce drapeau délègue la question au référentiel
   * (`commande_client_selectable`), qui reste ainsi le seul endroit à modifier pour élargir
   * ou restreindre — écran de création ET recherche de ligne suivent ensemble.
   *
   * ATTENTION : ce schéma est `.strict()`. Un frontend qui envoie ce paramètre à un backend
   * qui ne le connaît pas encore reçoit un 400, pas un filtre ignoré. Les deux dépôts se
   * déploient donc ensemble, backend d'abord.
   */
  commande_client_selectable: z.preprocess(parseBoolean, z.boolean().optional()),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(200).optional().default(20),
  sortBy: z.enum(["updated_at", "created_at", "code", "designation", "plan_reference", "client_code", "qty_total", "qty_available", "available_lots_count"]).optional().default("updated_at"),
  sortDir: sortDirSchema.optional().default("desc"),
}).strict();

export type ListArticlesQueryDTO = z.infer<typeof listArticlesQuerySchema>;

export const listAvailableArticleLotsQuerySchema = z.object({
  params: z.object({ id: uuid }),
  query: z.object({
    page: z.coerce.number().int().min(1).optional().default(1),
    limit: z.coerce.number().int().min(1).max(200).optional().default(50),
  }),
});
export type ListAvailableArticleLotsQueryDTO = z.infer<typeof listAvailableArticleLotsQuerySchema>["query"];

/**
 * #226 — Détection d'articles similaires AVANT création.
 *
 * « Article manquant » veut dire ABSENT DU RÉFÉRENTIEL, jamais « stock à zéro » :
 * cette recherche ignore donc totalement les quantités et interroge la seule
 * table `articles`. Les articles archivés ou inactifs SONT retournés — « il
 * existe déjà mais il a été archivé » est précisément ce qu'il faut savoir
 * avant d'en créer un second.
 */
export const similarArticlesQuerySchema = z
  .object({
    designation: z.string().trim().min(2, "Deux caractères au minimum.").max(300),
    article_category: articleCategorySchema.optional(),
    /** CAT métier (`article_category_link`), plus fine que la catégorie primaire. */
    business_category: z.string().trim().min(1).max(60).optional(),
    family_code: z.string().trim().min(1).max(40).optional(),
    piece_technique_id: z.string().guid().optional(),
    limit: z.coerce.number().int().min(1).max(20).optional().default(8),
  })
  .strict();
export type SimilarArticlesQueryDTO = z.infer<typeof similarArticlesQuerySchema>;

export const listArticleFamiliesQuerySchema = z.object({
  category: articleCategorySchema.optional(),
});
export type ListArticleFamiliesQueryDTO = z.infer<typeof listArticleFamiliesQuerySchema>;

export const listMatiereNuancesQuerySchema = z.object({
  q: z.string().trim().optional(),
  etat_id: optionalPositiveInt,
  is_active: z.preprocess(parseBoolean, z.boolean().optional()),
});
export type ListMatiereNuancesQueryDTO = z.infer<typeof listMatiereNuancesQuerySchema>;

export const createMatiereNuanceSchema = z.object({
  body: z
    .object({
      ...nuanceNormeShape,
      code: z.string().trim().min(1).max(40).optional(),
      designation: z
        .union([z.string().trim().max(160), z.null()])
        .optional()
        .transform((value) => (value && value.length > 0 ? value : null)),
      /**
       * Unité canonique #164 : kg/m³. La colonne historique `densite`
       * reste convertie à la frontière du repository tant que le patch
       * additif n'a pas créé `densite_kg_m3`.
       */
      densite: z.coerce.number().min(100).max(30_000).optional().nullable(),
      etat_ids: z.array(positiveInt).optional().default([]),
      is_active: z.boolean().optional().default(true),
    })
    .strict().superRefine((value, ctx) => {
      if (![value.norme_fr, value.norme_en, value.norme_werkstoff, value.norme_usa].some(Boolean)) {
        ctx.addIssue({ code: "custom", path: ["norme_fr"], message: "Renseignez au moins une désignation normalisée." });
      }
      const keys = { FR: "norme_fr", EN: "norme_en", WERKSTOFF: "norme_werkstoff", USA: "norme_usa" } as const;
      if (value.designation_principale === "LEGACY" || (value.designation_principale && !value[keys[value.designation_principale]])) {
        ctx.addIssue({ code: "custom", path: ["designation_principale"], message: "La désignation principale doit être renseignée." });
      }
    }),
});
export type CreateMatiereNuanceBodyDTO = z.infer<typeof createMatiereNuanceSchema>["body"];

export const matiereReferentialIdParamSchema = z.object({ params: z.object({ id: positiveInt }) });
const optionalReferentialCode = z.string().trim().min(1).max(40).optional();
const optionalReferentialDesignation = z.union([z.string().trim().max(160), z.null()]).optional()
  .transform((value) => (value === undefined ? undefined : value && value.length > 0 ? value : null));

export const updateMatiereNuanceSchema = z.object({
  body: z.object({
    ...nuanceNormeShape,
    code: optionalReferentialCode,
    designation: optionalReferentialDesignation,
    densite: z.coerce.number().min(100).max(30_000).nullable().optional(),
    is_active: z.boolean().optional(),
  }).strict().refine((value) => Object.keys(value).length > 0, "At least one field is required"),
});
export type UpdateMatiereNuanceBodyDTO = z.infer<typeof updateMatiereNuanceSchema>["body"];

export const listMatiereEtatsQuerySchema = z.object({
  q: z.string().trim().optional(),
  nuance_id: optionalPositiveInt,
  is_active: z.preprocess(parseBoolean, z.boolean().optional()),
});
export type ListMatiereEtatsQueryDTO = z.infer<typeof listMatiereEtatsQuerySchema>;

export const createMatiereEtatSchema = z.object({
  body: z
    .object({
      code: z.string().trim().min(1).max(40),
      /**
       * #164 — La désignation d'un état est FACULTATIVE, comme celle d'une
       * nuance. Un état d'approvisionnement est souvent connu par son seul code
       * atelier (`BRUT`, `RECT`) ; exiger une phrase poussait à saisir un
       * doublon du code. Le code sert de libellé de secours à l'affichage.
       */
      designation: z
        .union([z.string().trim().max(160), z.null()])
        .optional()
        .transform((value) => (value && value.length > 0 ? value : null)),
      unite_achat: optionalPositiveInt,
      nuance_ids: z.array(positiveInt).optional().default([]),
      is_active: z.boolean().optional().default(true),
    })
    .strict(),
});
export type CreateMatiereEtatBodyDTO = z.infer<typeof createMatiereEtatSchema>["body"];

export const updateMatiereEtatSchema = z.object({
  body: z.object({
    code: optionalReferentialCode,
    designation: optionalReferentialDesignation,
    // Backward-compatible only; procurement length is material-driven.
    unite_achat: optionalPositiveInt,
    is_active: z.boolean().optional(),
  }).strict().refine((value) => Object.keys(value).length > 0, "At least one field is required"),
});
export type UpdateMatiereEtatBodyDTO = z.infer<typeof updateMatiereEtatSchema>["body"];

export const listMatiereSousEtatsQuerySchema = z.object({
  q: z.string().trim().optional(),
  etat_id: optionalPositiveInt,
  is_active: z.preprocess(parseBoolean, z.boolean().optional()),
});
export type ListMatiereSousEtatsQueryDTO = z.infer<typeof listMatiereSousEtatsQuerySchema>;

export const createMatiereSousEtatSchema = z.object({
  body: z
    .object({
      // A sub-state is a standalone referential. The optional field remains
      // accepted to keep legacy clients compatible during rollout.
      etat_id: nullablePositiveInt.optional(),
      code: z.string().trim().min(1).max(40),
      designation: z.union([z.string().trim().max(160), z.null()]).optional()
        .transform((value) => (value && value.length > 0 ? value : null)),
      informations: z.union([z.string().trim().max(10000), z.null()]).optional()
        .transform((value) => (value && value.length > 0 ? value : null)),
      is_active: z.boolean().optional().default(true),
    })
    .strict(),
});
export type CreateMatiereSousEtatBodyDTO = z.infer<typeof createMatiereSousEtatSchema>["body"];

export const updateMatiereSousEtatSchema = z.object({
  body: z.object({
    code: optionalReferentialCode,
    designation: optionalReferentialDesignation,
    informations: z.union([z.string().trim().max(10000), z.null()]).optional(),
    is_active: z.boolean().optional(),
  }).strict().refine((value) => Object.keys(value).length > 0, "At least one field is required"),
});
export type UpdateMatiereSousEtatBodyDTO = z.infer<typeof updateMatiereSousEtatSchema>["body"];

/**
 * #164 — Aperçu SERVEUR de la référence matière.
 *
 * Le corps reprend exactement la configuration matière du formulaire. Le
 * serveur relit lui-même les codes de nuance, d'état, de sous-état et du client
 * propriétaire : aucun libellé fourni par le navigateur n'entre dans la
 * référence.
 */
export const previewMaterialArticleCodeSchema = z.object({
  body: z
    .object({
      family_code: z.string().trim().min(1).max(40),
      nuance_id: nullablePositiveInt.optional(),
      etat_id: nullablePositiveInt.optional(),
      sous_etat_id: nullablePositiveInt.optional(),
      client_proprietaire_id: z.string().trim().regex(/^[0-9]{3}$/).optional().nullable(),
      reference_suffix: z.string().trim().min(1).max(60).optional().nullable(),
      barre_a_decouper: z.boolean().optional().default(false),
      longueur_barre_source_mm: nullableDimensionMm.optional(),
      longueur_coupe_mm: nullableDimensionMm.optional(),
      longueur_brut_mm: nullableDimensionMm.optional(),
      longueur_mm: nullableDimensionMm.optional(),
      largeur_mm: nullableDimensionMm.optional(),
      hauteur_mm: nullableDimensionMm.optional(),
      epaisseur_mm: nullableDimensionMm.optional(),
      diametre_mm: nullableDimensionMm.optional(),
      largeur_plat_mm: nullableDimensionMm.optional(),
    })
    .strict(),
});
export type PreviewMaterialArticleCodeBodyDTO = z.infer<typeof previewMaterialArticleCodeSchema>["body"];

export const createArticleFamilySchema = z.object({
  body: z
    .object({
      code: z.string().trim().min(1).max(40),
      designation: z.string().trim().min(1).max(160),
      category: articleCategorySchema,
    })
    .strict(),
});
export type CreateArticleFamilyBodyDTO = z.infer<typeof createArticleFamilySchema>["body"];

const articleMatiereSchema = z
  .object({
    nuance_id: nullablePositiveInt.optional(),
    etat_id: nullablePositiveInt.optional(),
    sous_etat_id: nullablePositiveInt.optional(),
    client_proprietaire_id: z.string().trim().regex(/^[0-9]{3}$/).optional().nullable(),
    /**
     * Suffixe métier des profils qu'aucune géométrie n'identifie
     * (`FOND`, `PROFIL`, `BRUTCL`). Il entre dans la référence calculée par le
     * serveur ; ce n'est pas un code libre, seulement un segment normalisé.
     */
    reference_suffix: z.string().trim().min(1).max(60).optional().nullable(),
    barre_a_decouper: z.boolean().optional().default(false),
    longueur_barre_source_mm: nullableDimensionMm.optional(),
    longueur_coupe_mm: nullableDimensionMm.optional(),
    longueur_brut_mm: nullableDimensionMm.optional(),
    quantite_lineaire_totale_mm: nullablePositiveNumber.optional(),
    /**
     * Champs historiques conservés pendant la transition. Ils ne portent plus
     * l'invariant erroné « barre à découper => longueur théorique obligatoire ».
     */
    longueur_mm: nullableDimensionMm.optional(),
    longueur_unitaire_mm: nullableDimensionMm.optional(),
    largeur_mm: nullableDimensionMm.optional(),
    hauteur_mm: nullableDimensionMm.optional(),
    epaisseur_mm: nullableDimensionMm.optional(),
    diametre_mm: nullableDimensionMm.optional(),
    largeur_plat_mm: nullableDimensionMm.optional(),
  })
  .strict();

const fournitureClientSchema = z.object({
  reference: z.string().trim().min(1).max(120), indice: z.string().trim().min(1).max(40).optional().nullable(), numero_client: z.string().trim().min(1).max(40),
}).strict();

const articleProcurementSchema = z
  .object({
    manufacturer_name: z.string().trim().min(1).max(200).optional().nullable(),
    manufacturer_reference: z.string().trim().min(1).max(200).optional().nullable(),
    preferred_catalogue_id: uuid.optional().nullable(),
    packaging: z.string().trim().min(1).max(200).optional().nullable(),
    process: z.string().trim().min(1).max(200).optional().nullable(),
    finish: z.string().trim().min(1).max(200).optional().nullable(),
    requirements: z.string().trim().min(1).max(2000).optional().nullable(),
    certificate_required: z.boolean().optional().default(false),
    min_stock: z.coerce.number().min(0).optional().nullable(),
    max_stock: z.coerce.number().min(0).optional().nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.min_stock != null && value.max_stock != null && value.min_stock > value.max_stock) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "min_stock must be less than or equal to max_stock", path: ["max_stock"] });
    }
  });

const articlePurchasePriceSchema = z.preprocess(
  value => {
    if (typeof value !== "string") return value;
    const match = /^(\d+)(?:[,.](\d{1,6}))?$/.exec(value.trim());
    if (!match) return value;
    const whole = match[1].replace(/^0+(?=\d)/, "");
    const decimal = (match[2] ?? "").replace(/0+$/, "");
    const exact = decimal ? whole + "." + decimal : whole;
    const price = Number(exact);
    // The JSON numeric representation must round-trip without changing the amount.
    return String(price) === exact ? price : value;
  },
  z.number({ error:"Saisissez un prix exact avec six décimales au maximum." }).min(0).lt(10_000_000_000).refine(price=>price===Number(price.toFixed(6)),
    "Le prix d’achat accepte six décimales au maximum.").optional().nullable()
);

const articleSalePriceSchema = z.preprocess(
  (value) => typeof value === "string" && value.trim() !== "" ? Number(value.replace(",", ".")) : value,
  z.number().nonnegative().optional().nullable()
);

export const createArticleSchema = z.object({
  body: z
    .object({
      commercial_scope: z.enum(['CLIENTS', 'CRP']).nullable().optional(),
      client_ids: z.array(z.string().regex(/^[0-9]{3}$/)).max(500).optional(),
      tool_id: z.number().int().positive().nullable().optional(),
      supplier_conditions: z.array(articleSupplierConditionSchema).max(30).optional(),
      subcontract_definition: subcontractDefinitionSchema.optional(),
      internal_reference: z.string().trim().min(1).max(160).nullable().optional(),
      consumption_mode: z.enum(["UNIT", "GLOBAL_PACK"]).optional(),
      purchase_pack_qty: z.number().finite().positive().multipleOf(0.001).optional(),
      receipt_quality_required: z.boolean().optional(),
      /**
       * Facultative pour une MATIÈRE uniquement : l'écran n'expose plus de champ
       * Désignation et le serveur produit la forme canonique depuis la
       * configuration matière. Elle reste exigée partout ailleurs (superRefine).
       */
      designation: z.string().trim().min(1).max(400).optional(),
      designation_secondary: z.string().trim().min(1).max(400).optional().nullable(),
      /**
       * Empreinte de l'aperçu de référence matière. Facultative — un client qui
       * ne l'envoie pas garde le comportement précédent — mais si elle est
       * fournie et périmée, la création est refusée (409) plutôt que de produire
       * une référence différente de celle affichée.
       */
      customer_part: z.object({
        client_id: z.string().trim().regex(/^[0-9]{3}$/),
        reference: z.string().trim().min(1).max(120),
        indice: z.string().trim().min(1).max(40).nullable(),
        sans_indice: z.boolean(),
      }).strict().refine(p => p.sans_indice === (p.indice === null), "Renseignez l’indice ou cochez Sans indice.").optional(),
      material_code_preview_hash: z.string().regex(/^[0-9a-f]{64}$/, "Aperçu matière invalide.").optional(),
      article_type: articleTypeSchema.optional(),
      article_category: articleCategorySchema,
      article_categories: z.array(articleBusinessCategorySchema).min(1).max(8).optional(),
      family_code: z.string().trim().min(1).max(40),
      status: articleWorkflowStatusSchema.optional().default("VALIDE"),
      projet_id: z.coerce.number().int().positive().optional().nullable(),
      stock_managed: z.boolean().optional().default(true),
      piece_technique_id: uuid.optional().nullable(),
      unite: z.string().trim().min(1).max(30).optional().nullable(),
      lot_tracking: z.boolean().optional(),
      is_sold: z.boolean().optional().default(false),
      sale_price_reference: articleSalePriceSchema,
      purchase_price_reference: articlePurchasePriceSchema,
      is_active: z.boolean().optional().default(true),
      notes: z.string().trim().min(1).optional().nullable(),
      traceability: traceabilitySchema.optional(),
      article_matiere: articleMatiereSchema.optional(),
      procurement: articleProcurementSchema.optional(),
      fourniture_client: fournitureClientSchema.optional(),
    })
    .strict()
    .transform(body => ({
      ...body,
      lot_tracking: body.lot_tracking ?? (body.article_category === "traitement" || (body.article_category === "matiere" && body.stock_managed)),
    }))
    .superRefine((body, ctx) => {
      if (body.customer_part && (body.article_category !== "achat" || !body.article_categories?.includes("consommable"))) {
        ctx.addIssue({code: "custom", path: ["customer_part"], message: "La pièce client doit être un consommable."});
      }
      if ((body.article_category === "matiere" || body.article_category === "traitement") && body.traceability) {
        const message = traceabilityError(body.traceability, body.article_category === "matiere");
        if (message) ctx.addIssue({ code: "custom", message, path: ["traceability"] });
      } else if (body.traceability) {
        ctx.addIssue({ code: "custom", message: "Ces numéros sont réservés aux matières et procédés spéciaux.", path: ["traceability"] });
      }
      if (body.article_category !== "matiere" && body.article_category !== "fabrique"
        && !(body.article_category === "achat" && body.article_categories?.includes("sous_traitance") && body.subcontract_definition)
        && !body.designation) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "La désignation de l'article est obligatoire.",
          path: ["designation"],
        });
      }
      if (body.material_code_preview_hash && body.article_category !== "matiere") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "material_code_preview_hash n'existe que pour une matière première.",
          path: ["material_code_preview_hash"],
        });
      }
      if (body.article_category === "fabrique") {
        if (!body.piece_technique_id) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: "piece_technique_id is required for fabricated articles", path: ["piece_technique_id"] });
        }
      }
      if (body.article_category !== "fabrique" && body.piece_technique_id) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Only fabricated articles may reference a piece technique", path: ["piece_technique_id"] });
      }
      if (!body.stock_managed && body.lot_tracking && body.article_category !== "traitement") {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "lot_tracking requires stock_managed=true", path: ["lot_tracking"] });
      }

      if (body.article_matiere && body.article_category !== "matiere") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "article_matiere is only allowed for article_category=matiere",
          path: ["article_matiere"],
        });
      }
      if (
        body.article_category === "matiere"
        && /^(BRUTCL|BRUT-CL|BRUT-CLIENT)$/.test(body.family_code.trim().toUpperCase())
        && !body.article_matiere?.client_proprietaire_id
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Le client propriétaire est obligatoire pour un brut client.",
          path: ["article_matiere", "client_proprietaire_id"],
        });
      }
      const isFournitureClient = body.article_categories?.includes("achat_transforme") === true;
      if (isFournitureClient && !body.fourniture_client) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "Les informations de Fourniture Client sont obligatoires.",
          path: ["fourniture_client"],
        });
      }
      if (!isFournitureClient && body.fourniture_client) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "fourniture_client est réservé à la catégorie achat_transforme.",
          path: ["fourniture_client"],
        });
      }
      if (isFournitureClient && !body.fourniture_client?.indice?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "L'indice client est obligatoire.",
          path: ["fourniture_client", "indice"],
        });
      }
    }),
});

export type CreateArticleBodyDTO = z.infer<typeof createArticleSchema>["body"];

export const updateArticleSchema = z.object({
  body: z
    .object({
      commercial_scope: z.enum(['CLIENTS', 'CRP']).nullable().optional(),
      client_ids: z.array(z.string().regex(/^[0-9]{3}$/)).max(500).optional(),
      tool_id: z.number().int().positive().nullable().optional(),
      supplier_conditions: z.array(articleSupplierConditionSchema).max(30).optional(),
      subcontract_definition: subcontractDefinitionSchema.optional(),
      internal_reference: z.string().trim().min(1).max(160).nullable().optional(),
      consumption_mode: z.enum(["UNIT", "GLOBAL_PACK"]).optional(),
      purchase_pack_qty: z.number().finite().positive().multipleOf(0.001).optional(),
      receipt_quality_required: z.boolean().optional(),
      expected_row_version: positiveInt,
      designation: z.string().trim().min(1).max(400).optional(),
      designation_secondary: z.string().trim().min(1).max(400).optional().nullable(),
      article_type: articleTypeSchema.optional(),
      article_category: articleCategorySchema.optional(),
      article_categories: z.array(articleBusinessCategorySchema).min(1).max(8).optional(),
      family_code: z.string().trim().min(1).max(40).optional(),
      status: articleWorkflowStatusSchema.optional(),
      projet_id: z.coerce.number().int().positive().optional().nullable(),
      stock_managed: z.boolean().optional(),
      piece_technique_id: uuid.optional().nullable(),
      unite: z.string().trim().min(1).max(30).optional().nullable(),
      lot_tracking: z.boolean().optional(),
      is_sold: z.boolean().optional(),
      sale_price_reference: articleSalePriceSchema,
      purchase_price_reference: articlePurchasePriceSchema,
      confirm_sale_price_overwrite: z.boolean().optional().default(false),
      sale_price_change_reason: z.string().trim().min(3).max(500).optional().nullable(),
      notes: z.string().trim().min(1).optional().nullable(),
      traceability: traceabilitySchema.optional(),
      article_matiere: articleMatiereSchema.extend({ barre_a_decouper: z.boolean().optional() }).optional(),
      procurement: articleProcurementSchema.optional(),
      fourniture_client: fournitureClientSchema.optional(),
    })
    .strict()
    .superRefine((body, ctx) => {
      if (body.stock_managed === false && body.lot_tracking === true && body.article_category && body.article_category !== "traitement") {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "lot_tracking requires stock_managed=true", path: ["lot_tracking"] });
      }
      if (body.article_matiere && body.article_category && body.article_category !== "matiere") {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "article_matiere is only allowed for article_category=matiere", path: ["article_matiere"] });
      }
    }),
});

export type UpdateArticleBodyDTO = z.infer<typeof updateArticleSchema>["body"];

export const validateArticleSchema = z.object({
  body: z.object({
    expected_row_version: positiveInt,
  }).strict(),
});
export type ValidateArticleBodyDTO = z.infer<typeof validateArticleSchema>["body"];

export const archiveArticleSchema = z.object({
  body: z.object({
    archive_piece_id: z.string().uuid().optional(),
    visa: z.literal(true).optional(),
    expected_row_version: positiveInt,
    reason: z.string().trim().min(3).max(500).optional().nullable(),
  }).strict(),
});
export type ArchiveArticleBodyDTO = z.infer<typeof archiveArticleSchema>["body"];

// Service databases use bigint. Older responses exposed small keys as JSON
// numbers, while some installations use UUIDs. Never round a history key.
const archiveHistoryId = z.union([
  z.string().uuid(),
  z.string().regex(/^[1-9][0-9]{0,18}$/).refine((id) => id.length < 19 || id <= "9223372036854775807"),
  z.number().int().positive().max(Number.MAX_SAFE_INTEGER).transform(String),
]);

export const reactivateArticleSchema = z.object({
  body: z.object({
    expected_row_version: positiveInt,
    undo: z.object({ piece_id: z.string().uuid(), history_id: archiveHistoryId,
      visa: z.literal(true), reason: z.string().trim().min(3).max(500) }).strict().optional(),
  }).strict(),
});
export type ReactivateArticleBodyDTO = z.infer<typeof reactivateArticleSchema>["body"];

export const listArticleWhereUsedQuerySchema = z.object({
  usage_type: z.enum([
    "PIECE_CURRENT", "PIECE_HISTORICAL", "QUOTE", "CUSTOMER_ORDER", "SUPPLIER_ORDER",
    "WORK_ORDER", "RECEIPT", "LOT", "STOCK_MOVEMENT", "DELIVERY",
  ]).optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(25),
}).strict();
export type ListArticleWhereUsedQueryDTO = z.infer<typeof listArticleWhereUsedQuerySchema>;

export const listArticleVersionsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(100).optional().default(25),
}).strict();
export type ListArticleVersionsQueryDTO = z.infer<typeof listArticleVersionsQuerySchema>;

export const articleDocumentMetadataSchema = z.object({
  body: z.object({
    type: z.string().trim().min(1).max(80).optional().nullable(),
    revision: z.string().trim().min(1).max(80).optional().nullable(),
  }).strict(),
});
export type ArticleDocumentMetadataDTO = z.infer<typeof articleDocumentMetadataSchema>["body"];

export const listMagasinsQuerySchema = z.object({
  q: z.string().trim().optional(),
  is_active: z.preprocess(parseBoolean, z.boolean().optional()),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(200).optional().default(20),
  sortBy: z.enum(["updated_at", "created_at", "code", "name"]).optional().default("updated_at"),
  sortDir: sortDirSchema.optional().default("desc"),
});

export type ListMagasinsQueryDTO = z.infer<typeof listMagasinsQuerySchema>;

export const createMagasinSchema = z.object({
  body: z
    .object({
      code: z.string().trim().min(1).max(40),
      name: z.string().trim().min(1).max(200),
      is_active: z.boolean().optional().default(true),
      notes: z.string().trim().min(1).optional().nullable(),
    })
    .strict(),
});

export type CreateMagasinBodyDTO = z.infer<typeof createMagasinSchema>["body"];

export const updateMagasinSchema = z.object({
  body: z
    .object({
      expected_updated_at: z.string().min(1).max(64).optional(),
      code: z.string().trim().min(1).max(40).optional(),
      name: z.string().trim().min(1).max(200).optional(),
      is_active: z.boolean().optional(),
      notes: z.string().trim().min(1).optional().nullable(),
    })
    .strict(),
});

export type UpdateMagasinBodyDTO = z.infer<typeof updateMagasinSchema>["body"];

export const magasinIdParamSchema = z.object({
  params: z.object({ magasinId: uuid }),
});

export const emplacementIdParamSchema = z.object({
  params: z.object({ id: z.coerce.number().int().positive() }),
});

export const listEmplacementsQuerySchema = z.object({
  q: z.string().trim().optional(),
  magasin_id: uuid.optional(),
  is_active: z.preprocess(parseBoolean, z.boolean().optional()),
  is_scrap: z.preprocess(parseBoolean, z.boolean().optional()),
  location_type: z
    .enum(["RECEIVING", "PRODUCTION", "QUARANTINE", "SCRAP", "SHIPPING", "STORAGE"])
    .optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(200).optional().default(50),
  sortBy: z.enum(["updated_at", "created_at", "code"]).optional().default("updated_at"),
  sortDir: sortDirSchema.optional().default("desc"),
});

export type ListEmplacementsQueryDTO = z.infer<typeof listEmplacementsQuerySchema>;

export const stockLocationTypeSchema = z.enum([
  "RECEIVING",
  "PRODUCTION",
  "QUARANTINE",
  "SCRAP",
  "SHIPPING",
  "STORAGE",
]);

export const createEmplacementSchema = z.object({
  body: z
    .object({
      code: z.string().trim().min(1).max(40),
      name: z.string().trim().min(1).max(200).optional().nullable(),
      is_scrap: z.boolean().optional().default(false),
      is_active: z.boolean().optional().default(true),
      location_type: stockLocationTypeSchema.optional().default("STORAGE"),
      allow_inbound: z.boolean().optional().default(true),
      allow_outbound: z.boolean().optional().default(true),
      restrictions: z.record(z.string(), z.unknown()).optional().default({}),
      notes: z.string().trim().min(1).optional().nullable(),
    })
    .strict()
    .superRefine((body, ctx) => {
      if (body.is_scrap && body.location_type !== "SCRAP") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["location_type"],
          message: "A scrap emplacement must use location_type SCRAP",
        });
      }
      if (body.location_type === "SCRAP" && !body.is_scrap) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["is_scrap"],
          message: "A SCRAP location must be marked as scrap",
        });
      }
      if (body.location_type === "SCRAP" && body.allow_outbound) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["allow_outbound"],
          message: "A SCRAP location cannot provide stock",
        });
      }
    }),
});

export type CreateEmplacementBodyDTO = z.infer<typeof createEmplacementSchema>["body"];

export const updateEmplacementSchema = z.object({
  body: z
    .object({
      code: z.string().trim().min(1).max(40).optional(),
      name: z.string().trim().min(1).max(200).optional().nullable(),
      is_scrap: z.boolean().optional(),
      is_active: z.boolean().optional(),
      location_type: stockLocationTypeSchema.optional(),
      allow_inbound: z.boolean().optional(),
      allow_outbound: z.boolean().optional(),
      restrictions: z.record(z.string(), z.unknown()).optional(),
      notes: z.string().trim().min(1).optional().nullable(),
    })
    .strict(),
});

export type UpdateEmplacementBodyDTO = z.infer<typeof updateEmplacementSchema>["body"];

export const listLotsQuerySchema = z.object({
  q: z.string().trim().optional(),
  article_id: uuid.optional(),
  lot_status: z.enum(["LIBERE", "EN_ATTENTE", "QUARANTAINE", "BLOQUE"]).optional(),
  quality_queue: z.literal("1").optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(200).optional().default(50),
  sortBy: z.enum(["updated_at", "created_at", "lot_code", "received_at"]).optional().default("updated_at"),
  sortDir: sortDirSchema.optional().default("desc"),
});

export type ListLotsQueryDTO = z.infer<typeof listLotsQuerySchema>;

export const createLotSchema = z.object({
  body: z
    .object({
      article_id: uuid,
      traceability: traceabilitySchema.optional(),
      lot_code: z.string().trim().min(1).max(80).optional(),
      supplier_lot_code: z.string().trim().min(1).max(120).optional().nullable(),
      received_at: z.string().trim().optional().nullable(),
      manufactured_at: z.string().trim().optional().nullable(),
      expiry_at: z.string().trim().date().optional().nullable(),
      quantite_lineaire_totale_mm: nullablePositiveNumber.optional(),
      notes: z.string().trim().min(1).optional().nullable(),
    })
    .strict(),
});

export type CreateLotBodyDTO = z.infer<typeof createLotSchema>["body"];

export const updateLotSchema = z.object({
  body: z
    .object({
      lot_code: z.string().trim().min(1).max(80).optional(),
      supplier_lot_code: z.string().trim().min(1).max(120).optional().nullable(),
      received_at: z.string().trim().optional().nullable(),
      manufactured_at: z.string().trim().optional().nullable(),
      expiry_at: z.string().trim().date().optional().nullable(),
      quantite_lineaire_totale_mm: nullablePositiveNumber.optional(),
      notes: z.string().trim().min(1).optional().nullable(),
    })
    .strict(),
});

export type UpdateLotBodyDTO = z.infer<typeof updateLotSchema>["body"];

export const updateLotQualitySchema = z.object({
  body: z
    .object({
      lot_status: z.enum(["LIBERE", "EN_ATTENTE", "QUARANTAINE", "BLOQUE"]),
      reason: z.string().trim().min(3).max(500),
      expected_updated_at: z.string().datetime({ offset: true }),
    })
    .strict(),
});

export type UpdateLotQualityBodyDTO = z.infer<typeof updateLotQualitySchema>["body"];

const lotGenealogyContributionSchema = z
  .object({
    lot_id: uuid,
    qty: z.coerce.number().positive().max(1_000_000_000),
  })
  .strict();

export const createLotGenealogySchema = z.object({
  body: z
    .object({
      operation_type: z.enum(["SPLIT", "MERGE", "TRANSFORM"]),
      parents: z.array(lotGenealogyContributionSchema).min(1).max(100),
      children: z.array(lotGenealogyContributionSchema).min(1).max(100),
      unit_code: z.string().trim().min(1).max(30),
      stock_movement_id: uuid,
    })
    .strict()
    .superRefine((body, ctx) => {
      if (body.operation_type === "SPLIT" && (body.parents.length !== 1 || body.children.length < 2)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["children"],
          message: "SPLIT requires exactly one parent and at least two children",
        });
      }
      if (body.operation_type === "MERGE" && (body.parents.length < 2 || body.children.length !== 1)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["parents"],
          message: "MERGE requires at least two parents and exactly one child",
        });
      }
      if (body.operation_type === "TRANSFORM" && (body.parents.length !== 1 || body.children.length !== 1)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["parents"],
          message: "TRANSFORM requires exactly one parent and one child",
        });
      }
      const allIds = [...body.parents, ...body.children].map((item) => item.lot_id);
      if (new Set(allIds).size !== allIds.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["children"],
          message: "A lot cannot appear twice or on both sides of one genealogy operation",
        });
      }
    }),
});

export type CreateLotGenealogyBodyDTO = z.infer<typeof createLotGenealogySchema>["body"];

export const listBalancesQuerySchema = z.object({
  q: z.string().trim().max(120).optional(),
  article_id: uuid.optional(),
  magasin_id: uuid.optional(),
  emplacement_id: z.coerce.number().int().positive().optional(),
  lot_id: uuid.optional(),
  lot_status: z.enum(["LIBERE", "EN_ATTENTE", "QUARANTAINE", "BLOQUE"]).optional(),
  only_available: z.preprocess(parseBoolean, z.boolean().optional()),
  physical_state: z.enum(["present", "archived"]).optional(),
  piece_technique_version_id: uuid.optional(),
  warehouse_id: uuid.optional(),
  location_id: uuid.optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(200).optional().default(100),
});

export type ListBalancesQueryDTO = z.infer<typeof listBalancesQuerySchema>;

export const stockScopeSchema = z.enum(["OLD", "NEW"]);
export type StockScopeDTO = z.infer<typeof stockScopeSchema>;

const historicalPfImportSchema = z.object({
    finished_bags: finishedBagsSchema.optional(),
    kind: z.literal("PF"),
    client_number: z.string().trim().min(1).max(40),
    article_id: uuid.optional(),
    // Optional for the established historical-import endpoint.  Controlled
    // cutover supplies it after an exact plan/revision lookup so an OLD lot
    // cannot silently attach to the current technical version.
    technical_version_id: uuid.optional().nullable(),
    unite: z.string().trim().min(1).max(30).optional().nullable(),
    supplier_lot_code: z.string().trim().min(1).max(120).optional().nullable(),
    reference: z.string().trim().min(1).max(120).optional(),
    indice: z.string().trim().min(1).max(40).optional().nullable(),
    family_code: z.string().trim().min(1).max(40).optional(),
    designation: z.string().trim().min(1).max(400).optional(),
    quantity: z.union([z.number(), z.string()]).transform(Number).pipe(z.number().positive()),
    historical_reference_type: z.literal("AFFAIRE").optional(),
    of_affaire_refs: z.array(z.string().trim().min(1).max(120)).max(4).optional().default([]),
    mp_lot_refs: z.array(z.string().trim().min(1).max(120)).max(4).optional().default([]),
    traitement_lot_refs: z.array(z.string().trim().min(1).max(120)).max(4).optional().default([]),
    historical_lot_reference: z.string().trim().min(1).max(120).optional().nullable(),
    historical_shelf: z.string().trim().min(1).max(120).optional().nullable(),
    historical_lot_status: z.enum(["LIBERE", "QUARANTAINE", "BLOQUE", "EN_ATTENTE"]).optional(),
    owner_client_id: z.string().trim().regex(/^[0-9]{3}$/).optional().nullable(),
    historical_traceability: z.object({
      certificate_reference: z.string().trim().min(1).max(120).optional(),
      heat_number: z.string().trim().min(1).max(120).optional(),
      source: z.object({ legacy_key: z.string().trim().min(1).max(240), source_id: z.string().trim().min(1).max(240), sheet: z.string().trim().min(1).max(240), row_number: z.number().int().positive() }).strict(),
    }).strict().optional(),
    notes: z.string().trim().min(1).max(2000).optional().nullable(),
  }).strict();
const historicalMpImportSchema = z.object({
    material_bars: receivedMaterialBarsSchema.optional(),
    traceability: traceabilitySchema.optional(),
    kind: z.literal("MP"),
    article_id: uuid.optional(),
    article: createArticleSchema.shape.body.optional(),
    quantity: z.coerce.number().positive(),
    unite: z.string().trim().min(1).max(30).optional().nullable(),
    lot_number: z.string().trim().min(1).max(120),
    supplier_lot_code: z.string().trim().min(1).max(120).optional().nullable(),
    historical_lot_reference: z.string().trim().min(1).max(120).optional().nullable(),
    historical_shelf: z.string().trim().min(1).max(120).optional().nullable(),
    historical_lot_status: z.enum(["LIBERE", "QUARANTAINE", "BLOQUE", "EN_ATTENTE"]).optional(),
    owner_client_id: z.string().trim().regex(/^[0-9]{3}$/).optional().nullable(),
    historical_traceability: z.object({
      certificate_reference: z.string().trim().min(1).max(120).optional(),
      heat_number: z.string().trim().min(1).max(120).optional(),
      source: z.object({ legacy_key: z.string().trim().min(1).max(240), source_id: z.string().trim().min(1).max(240), sheet: z.string().trim().min(1).max(240), row_number: z.number().int().positive() }).strict(),
    }).strict().optional(),
    notes: z.string().trim().min(1).max(2000).optional().nullable(),
  }).strict();
export const historicalImportSchema = z.object({ body: z.discriminatedUnion("kind", [historicalPfImportSchema, historicalMpImportSchema]) }).superRefine((value, ctx) => {
  if (value.body.kind === "PF") {
    if (value.body.finished_bags !== undefined) {
      const { quantity, finished_bags, unite } = value.body;
      if (unite && canonicalizeStockUnitCode(unite) !== "u")
        ctx.addIssue({ code: "custom", path: ["body", "unite"], message: "Le conditionnement en sachets exige une quantité en pièces." });
      try { historicalFinishedPackaging(quantity, finished_bags, null); }
      catch (error) {
        if (!(error instanceof HttpError)) throw error;
        ctx.addIssue({ code: "custom", path: ["body", "finished_bags"], message: error.message });
      }
    }
    if (!value.body.article_id && !value.body.reference) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["body", "reference"], message: "reference is required when article_id is absent" });
    if (!value.body.article_id && !value.body.designation) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["body", "designation"], message: "designation is required when article_id is absent" });
    if (value.body.article_id && (value.body.reference || value.body.indice || value.body.family_code || value.body.designation)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["body", "article_id"], message: "article_id and article creation fields are mutually exclusive" });
    }
    return;
  }
  if (value.body.material_bars) {
    const { article, material_bars, quantity, unite } = value.body;
    if (article && (article.article_category !== "matiere" || !article.article_matiere?.barre_a_decouper))
      ctx.addIssue({ code: "custom", path: ["body", "material_bars"], message: "Sélectionnez une matière configurée en barres à découper." });
    if ([unite, article?.unite].some(unit => unit && canonicalizeStockUnitCode(unit) !== "mm"))
      ctx.addIssue({ code: "custom", path: ["body", "unite"], message: "Indiquez le total des longueurs en millimètres." });
    try { receivedMaterialBarLengths(material_bars, quantity); }
    catch (error) {
      if (!(error instanceof HttpError)) throw error;
      ctx.addIssue({ code: "custom", path: ["body", "material_bars"], message: error.message });
    }
  }
  if (value.body.traceability) {
    const message = traceabilityError(value.body.traceability, true)
    if (message || value.body.article) ctx.addIssue({ code: "custom", path: ["body","traceability"], message: message ?? "Renseignez les numéros sur la nouvelle fiche matière." })
  }
  if (!value.body.article_id && !value.body.article) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["body", "article_id"], message: "article_id or article is required" });
  if (value.body.article_id && value.body.article) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["body", "article"], message: "article_id and article are mutually exclusive" });
});
export type HistoricalImportBodyDTO = z.infer<typeof historicalImportSchema>["body"];

export const listConsolidatedInventoryQuerySchema = z.object({
  scope: stockScopeSchema.optional(),
  magasin_id: uuid.optional(),
  rayon: z.string().trim().max(40).optional(),
  lot: z.string().trim().max(120).optional(),
  q: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(200).optional().default(100),
  sortBy: z.enum(["article_code", "scope", "magasin_code", "rayon_code", "lot_code", "qty_available"]).optional().default("article_code"),
  sortDir: sortDirSchema.optional().default("asc"),
}).strict();
export type ListConsolidatedInventoryQueryDTO = z.infer<typeof listConsolidatedInventoryQuerySchema>;

const stockAnalyticsBoundary = z.string().trim().pipe(z.union([
  z.string().date(),
  z.string().datetime({ offset: true }),
]));

function validStockRange({ from, to }: { from?: string; to?: string }): boolean {
  if (!from || !to) return true;
  if (from.length > 10 && to.length > 10) return Date.parse(from) <= Date.parse(to);
  const localDay = (value: string) => value.length === 10 ? value :
    new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Paris" }).format(new Date(value));
  return localDay(from) <= localDay(to);
}

export const listStockAlertsQuerySchema = z.object({
  kind: z.enum(["OUT_OF_STOCK", "BELOW_MINIMUM", "HELD_LOT"]),
  magasin_id: uuid.optional(),
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
}).strict();
export type ListStockAlertsQueryDTO = z.infer<typeof listStockAlertsQuerySchema>;

export const listAnalyticsQuerySchema = z.object({
  from: stockAnalyticsBoundary.optional(),
  to: stockAnalyticsBoundary.optional(),
  magasin_id: uuid.optional(),
  with_units: z.preprocess(value => parseBoolean(value) ?? value, z.boolean().optional()),
}).refine(validStockRange, { path: ["to"], message: "La fin de période précède le début." });

export type ListAnalyticsQueryDTO = z.infer<typeof listAnalyticsQuerySchema>;

export const listMovementsQuerySchema = z.object({
  q: z.string().trim().optional(),
  movement_type: stockMovementTypeSchema.optional(),
  status: stockMovementStatusSchema.optional(),
  article_id: uuid.optional(),
  piece_technique_version_id: uuid.optional(),
  from: stockAnalyticsBoundary.optional(),
  to: stockAnalyticsBoundary.optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(200).optional().default(50),
  sortBy: z.enum(["updated_at", "created_at", "effective_at", "posted_at", "movement_no", "id"]).optional().default("effective_at"),
  sortDir: sortDirSchema.optional().default("desc"),
}).refine(validStockRange, { path: ["to"], message: "La fin de période précède le début." });

export type ListMovementsQueryDTO = z.infer<typeof listMovementsQuerySchema>;

export const createMovementLineSchema = z
  .object({
    line_no: z.coerce.number().int().min(1).optional(),
    article_id: uuid,
    lot_id: uuid.optional().nullable(),
    qty: z.coerce.number().positive(),
    unite: z.string().trim().min(1).max(30).optional().nullable(),
    unit_cost: z.coerce.number().min(0).optional().nullable(),
    currency: z.string().trim().min(1).max(10).optional().nullable(),
    src_magasin_id: uuid.optional().nullable(),
    src_emplacement_id: z.coerce.number().int().positive().optional().nullable(),
    dst_magasin_id: uuid.optional().nullable(),
    dst_emplacement_id: z.coerce.number().int().positive().optional().nullable(),
    note: z.string().trim().min(1).optional().nullable(),
    direction: z.enum(["IN", "OUT"]).optional(),
  })
  .strict();

export type CreateMovementLineDTO = z.infer<typeof createMovementLineSchema>;

const createMovementBodySchema = z
  .object({
    movement_type: stockMovementTypeSchema,
    effective_at: z.string().trim().optional().nullable(),
    source_document_type: z.string().trim().min(1).max(80).optional().nullable(),
    source_document_id: z.string().trim().min(1).max(120).optional().nullable(),
    reason_code: z.string().trim().min(1).max(80).optional().nullable(),
    notes: z.string().trim().min(1).optional().nullable(),
    idempotency_key: z.string().trim().min(1).max(200).optional().nullable(),
    lines: z.array(createMovementLineSchema).min(1),
  })
  .strict()
  .superRefine((body, ctx) => {
    for (let i = 0; i < body.lines.length; i++) {
      const line = body.lines[i];
      const srcOk = !!(line.src_magasin_id && line.src_emplacement_id);
      const dstOk = !!(line.dst_magasin_id && line.dst_emplacement_id);

      const addIssue = (message: string) => {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message,
          path: ["lines", i],
        });
      };

      switch (body.movement_type) {
        case "IN":
          if (!dstOk) addIssue("IN line requires dst_magasin_id and dst_emplacement_id");
          break;
        case "OUT":
          if (!srcOk) addIssue("OUT line requires src_magasin_id and src_emplacement_id");
          break;
        case "TRANSFER":
          if (!srcOk || !dstOk) addIssue("TRANSFER line requires both src_* and dst_* location fields");
          break;
        case "RESERVE":
        case "UNRESERVE":
        case "DEPRECIATE":
        case "SCRAP":
          if (!srcOk) addIssue(`${body.movement_type} line requires src_magasin_id and src_emplacement_id`);
          break;
        case "ADJUST":
        case "ADJUSTMENT":
          if (line.direction !== "IN" && line.direction !== "OUT") {
            addIssue("ADJUSTMENT line requires direction IN or OUT");
            break;
          }
          if (line.direction === "IN" && !dstOk) addIssue("ADJUSTMENT IN line requires dst_* location fields");
          if (line.direction === "OUT" && !srcOk) addIssue("ADJUSTMENT OUT line requires src_* location fields");
          break;
      }
    }

    // DB model is per-article movement; keep lines on a single article.
    const first = body.lines[0]?.article_id;
    if (first) {
      for (let i = 1; i < body.lines.length; i++) {
        if (body.lines[i]?.article_id !== first) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "All movement lines must have the same article_id",
            path: ["lines", i, "article_id"],
          });
        }
      }
    }
  });
export const createMovementSchema = z.object({
  body: createMovementBodySchema,
});

export type CreateMovementBodyDTO = z.infer<typeof createMovementSchema>["body"];

export const compensateMovementSchema = z.object({
  body: z
    .object({
      reason: z.string().trim().min(3).max(500),
      notes: z.string().trim().min(1).max(2_000).optional().nullable(),
      expected_posted_at: z.string().datetime({ offset: true }),
    })
    .strict(),
});

export type CompensateMovementBodyDTO = z.infer<typeof compensateMovementSchema>["body"];

export const postMovementSchema = z.object({
  body: z
    .object({
      material_bars: materialBarMovementCommandSchema.optional(),
      negative_stock_override: z
        .object({
          maximum_negative_qty: z.coerce.number().positive().max(1_000_000),
          reason: z.string().trim().min(10).max(500),
        })
        .strict()
        .optional(),
    })
    .strict()
    .optional()
    .default({}),
});

export type PostMovementBodyDTO = z.infer<typeof postMovementSchema>["body"];

export const stockInventorySessionStatusSchema = z.enum([
  "DRAFT",
  "OPEN",
  "APPROVED",
  "CLOSED",
  "CANCELLED",
]);
export type StockInventorySessionStatusDTO = z.infer<typeof stockInventorySessionStatusSchema>;

export const listInventorySessionsQuerySchema = z.object({
  q: z.string().trim().optional(),
  status: stockInventorySessionStatusSchema.optional(),
  page: z.coerce.number().int().min(1).optional().default(1),
  pageSize: z.coerce.number().int().min(1).max(200).optional().default(50),
  sortBy: z.enum(["started_at", "created_at", "updated_at", "session_no"]).optional().default("started_at"),
  sortDir: sortDirSchema.optional().default("desc"),
});

export type ListInventorySessionsQueryDTO = z.infer<typeof listInventorySessionsQuerySchema>;

export const createInventorySessionSchema = z.object({
  body: z
    .object({
      notes: z.string().trim().min(1).optional().nullable(),
      scope_magasin_id: uuid.optional().nullable(),
      scope_emplacement_id: z.coerce.number().int().positive().optional().nullable(),
      scope_article_id: uuid.optional().nullable(),
      scope_article_category: articleCategorySchema.optional().nullable(),
      scope_article_prefix: z.string().trim().min(1).max(120).optional().nullable(),
      blind_count: z.boolean().optional().default(false),
      requires_second_count: z.boolean().optional().default(false),
    })
    .strict()
    .superRefine((body, ctx) => {
      if (
        !body.scope_magasin_id &&
        !body.scope_emplacement_id &&
        !body.scope_article_id &&
        !body.scope_article_category &&
        !body.scope_article_prefix
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["scope_magasin_id"],
          message: "Inventory scope must include a magasin, emplacement, article or category",
        });
      }
      if (body.scope_emplacement_id && !body.scope_magasin_id) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["scope_magasin_id"],
          message: "scope_magasin_id is required with scope_emplacement_id",
        });
      }
    }),
});

export type CreateInventorySessionBodyDTO = z.infer<typeof createInventorySessionSchema>["body"];

export const upsertInventoryLineSchema = z.object({
  body: z
    .object({
      article_id: uuid,
      magasin_id: uuid,
      emplacement_id: z.coerce.number().int().positive(),
      lot_id: uuid.optional().nullable(),
      counted_qty: z.preprocess(value => typeof value === "string" && value.trim() ? Number(value) : value,
        z.number({error:"Indiquez la quantité comptée."}).min(0,"La quantité comptée doit être positive ou nulle.")),
      material_bars: materialBarInventoryCommand.optional(),
      count_round: z.coerce.number().int().min(1).max(2).optional().default(1),
      reason_code: z.string().trim().min(2).max(80).optional().nullable(),
      expected_session_version: z.coerce.number().int().positive(),
      note: z.string().trim().min(1).optional().nullable(),
      of_references: z.array(z.string().trim().min(1).max(120)).max(4).optional(),
      mp_references: z.array(z.string().trim().min(1).max(120)).max(4).optional(),
      tr_references: z.array(z.string().trim().min(1).max(120)).max(4).optional(),
    })
    .strict(),
});

export type UpsertInventoryLineBodyDTO = z.infer<typeof upsertInventoryLineSchema>["body"];

export const inventorySessionActionSchema = z.object({
  body: z
    .object({
      expected_version: z.coerce.number().int().positive(),
      reason: z.string().trim().min(3).max(500).optional().nullable(),
    })
    .strict(),
});

export type InventorySessionActionBodyDTO = z.infer<typeof inventorySessionActionSchema>["body"];

export const cancelInventorySessionSchema = z.object({
  body: z
    .object({
      expected_version: z.coerce.number().int().positive(),
      reason: z.string().trim().min(3).max(500),
    })
    .strict(),
});

export type CancelInventorySessionBodyDTO = z.infer<typeof cancelInventorySessionSchema>["body"];
