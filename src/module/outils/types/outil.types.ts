export type OperationalMediaAsset = { asset_id: string; status: "AVAILABLE" }

export type OutilListItem = {
  id_outil: number
  id_fabricant: number | null
  id_famille: number | null
  id_geometrie: number | null
  reference_fabricant: string | null
  designation_outil_cnc: string | null
  codification: string | null
  nom_fabricant: string | null
  nom_famille: string | null
  nom_geometrie: string | null
  image: OperationalMediaAsset | null
  image_path: OperationalMediaAsset | null
  famille_image_path?: OperationalMediaAsset | null
  fabricant_logo?: OperationalMediaAsset | null
  plan: OperationalMediaAsset | null
  esquisse: OperationalMediaAsset | null
  profondeur_utile?: string | null
  matiere_usiner?: string | null
  utilisation?: string | null
  longueur_coupe?: number | null
  longueur_detalonnee?: number | null
  longueur_totale?: number | null
  diametre_nominal?: number | null
  diametre_queue?: number | null
  diametre_trou?: number | null
  diametre_detalonnee?: number | null
  angle_helice?: number | null
  angle_pointe?: number | null
  angle_filetage?: number | null
  norme_filetage?: string | null
  pas_filetage?: number | null
  type_arrosage?: string | null
  type_entree?: string | null
  nombre_dents?: number | null
  quantite_stock: number
  quantite_reservee?: number
  quantite_disponible?: number | null
  quantite_minimale: number
  inventory_required: boolean
}

export type OutilRelationOption = {
  id: number
  label: string
}

export type OutillageWorkshopPageSize = 10 | 20 | 25 | 30 | 40 | 50 | 75 | 100

export type OutillageWorkshopFacet = OutilRelationOption & { count: number }

export type OutillageWorkshopPage = {
  items: OutilListItem[]
  total: number
  page: number
  pageSize: OutillageWorkshopPageSize
  criticalCount: number
  facets: {
    families: OutillageWorkshopFacet[]
    geometries: OutillageWorkshopFacet[]
    manufacturers: OutillageWorkshopFacet[]
  }
}

export type OutilValeurArete = {
  id_valeur_arete: number
  id_arete_coupe: number | null
  nom_arete_coupe: string | null
  valeur: number | null
}

export type OutilStockMovement = {
  id_mouvement: number
  type_mouvement: string | null
  quantite: number
  date_mouvement: string | null
  utilisateur: string | null
  user_id: number | null
  reason: string | null
  source: string | null
  note: string | null
  commentaire: string | null
  affaire_id: number | null
  id_fournisseur: number | null
  fournisseur_nom: string | null
  prix_unitaire: number | null
}

export type OutilPriceHistoryEntry = {
  id_historique: number
  id_outil: number | null
  id_fournisseur: number | null
  fournisseur_nom: string | null
  date_prix: string | null
  prix: number
}

export type OutilSupplierPriceSummary = {
  id_fournisseur: number
  fournisseur_nom: string
  transactions_count: number
  min_price: number | null
  max_price: number | null
  avg_price: number | null
  last_price: number | null
  last_price_date: string | null
}

export type OutilPricingResponse = {
  history: OutilPriceHistoryEntry[]
  supplier_summary: OutilSupplierPriceSummary[]
  replenishments: OutilStockMovement[]
}

export type OutillageControlCenterSummary = {
  total_tools: number
  stock_ruptures: number
  under_minimum: number
  to_replenish: number
  families_count: number
  geometries_count: number
  manufacturers_count: number
  movements_today: number
  active_sorties: number | null
  active_sorties_available: boolean
  import_batches_available: boolean
  inventory_pending?: number
}

export type OutillageRecentMovement = OutilStockMovement & {
  id_outil: number
  reference_fabricant: string | null
  designation_outil_cnc: string | null
  codification: string | null
  nom_famille: string | null
  nom_geometrie: string | null
  nom_fabricant: string | null
}

export type OutillageImportBatchSummaryItem = {
  id_import_batch: number
  source_filename: string | null
  source_catalogue: string | null
  status: string | null
  created_tools_count: number
  rejected_rows_count: number
  warning_rows_count: number
  created_at: string | null
  finished_at: string | null
}

export type OutillageImportBatchSummary = {
  configured: boolean
  batches: OutillageImportBatchSummaryItem[]
}

export type OutilDetail = OutilListItem & {
  purchasing: { offers: boolean; receipts: boolean; articleLinked: boolean }
  fournisseurs: OutilRelationOption[]
  fournisseur_ids?: Array<{ id: string; label: string }>
  revetements: OutilRelationOption[]
  valeurs_aretes: OutilValeurArete[]
  recent_movements: OutilStockMovement[]
  catalogue_source: {
    selection_id: string
    document: string
    sha256: string
    page: number
    rect: number[]
    confirmed_at: string | null
    source_specifications?: Record<string, unknown> | null
  } | null
}
