import type { CommandeArticleIneligibilityCode } from "../domain/commande-article-eligibility";
export type { CommandeArticleIneligibilityCode } from "../domain/commande-article-eligibility";

export type Paginated<T> = {
  items: T[];
  total: number;
};

export type HistoricalStockImport = {
  article_code?: string;
  stock_date?: string;
  article_id: string; lot_id: string; lot_code: string; movement_id: string;
  stock_trace_code: string; qr_payload: string; replayed: boolean;
  stock_batch_id?: string;
  created_bars?: Array<{ id: string; code: string; lengthMm: number }>;
  material_bars_pending?: true;
  finished_packaging?: { quantity: number; portions: number[]; technical_version_id: string | null };
};
export type ConsolidatedInventoryRow = {
  position_id: string; unit_code: string | null;
  article_id: string; article_code: string; article_designation: string; old_material_definition: string | null; scope: "OLD" | "NEW";
  article_reference: string | null; piece_indice: string | null; client_code: string | null;
  magasin_id: string; magasin_code: string; rayon_code: string; lot_id: string | null; lot_code: string | null;
  of_references: string[]; mp_references: string[]; tr_references: string[];
  stock_trace_code: string | null; qr_payload: string | null; qty_initial: number | null; qty_total: number; qty_reserved: number; qty_available: number;
  updated_at: string;
};

export type ArticleType = "PIECE_TECHNIQUE" | "PURCHASED";
export type ArticleCategory = "fabrique" | "matiere" | "traitement" | "achat";
export type ArticleBusinessCategory =
  | "consommable"
  | "matiere_premiere"
  | "traitement_surface"
  | "achat_revente"
  | "achat_transforme"
  | "sous_traitance"
  | "piece_finie_fabriquee";
export type ArticleWorkflowStatus = "EN_DEVIS" | "VALIDE";
export type ArticleSalePriceSource = "ARTICLE_SHEET" | "QUOTE" | "CUSTOMER_ORDER";

export type ArticleQuotePriceSuggestion = {
  devis_id: number;
  devis_numero: string;
  devis_ligne_id: number;
  price: number;
  designation: string;
  code_piece: string | null;
  source_article_devis_id: string | null;
  source_dossier_devis_id: string | null;
};

export type ArticleFinancialAnalysis = {
  method: "MARGIN_ENGINE_ACTUAL_OF_WEIGHTED";
  currency: string;
  completed_work_orders: number;
  covered_work_orders: number;
  produced_quantity: number;
  actual_hours: number;
  actual_cost_total_ht: number | null;
  average_actual_cost_per_unit: number | null;
  delivered_quantity: number;
  delivered_revenue_ht: number;
  average_invoiced_unit_price: number | null;
  coverage_complete: boolean;
  missing_inputs: string[];
  work_order_scopes: Array<{
    of_id: number;
    of_number: string;
    produced_quantity: number;
    cost_total_ht: number | null;
    reliability: "ESTIMATED" | "PARTIAL" | "ACTUAL";
    missing_inputs: string[];
  }>;
  calculated_at: string;
};

export type StockArticleCategoryOption = {
  code: ArticleBusinessCategory;
  label: string;
  code_segment: string;
  stock_managed_default: boolean;
  piece_technique_required: boolean;
  commande_client_selectable: boolean;
  is_active: boolean;
  sort_order: number;
};

export type StockArticleFamily = {
  code: string;
  designation: string;
  category: ArticleCategory;
  is_active: boolean;
  created_at: string | null;
  updated_at: string | null;
};

export type StockMatiereNuance = {
  norme_fr?: string | null;
  norme_en?: string | null;
  norme_werkstoff?: string | null;
  norme_usa?: string | null;
  designation_principale?: "FR" | "EN" | "WERKSTOFF" | "USA" | "LEGACY";
  libelle?: string;
  id: number;
  code: string;
  designation: string | null;
  densite: number | null;
  is_active: boolean;
  etat_ids: number[];
};

export type StockMatiereEtat = {
  id: number;
  code: string;
  /** #164 — Facultative. `null` quand l'état n'est connu que par son code. */
  designation: string | null;
  unite_achat: number;
  is_active: boolean;
  nuance_ids: number[];
};

export type StockMatiereSousEtat = {
  id: number;
  /** Historical rows can retain their original state link. New entries do not require one. */
  etat_id: number | null;
  code: string;
  designation: string;
  /** Optional explanatory paragraph displayed as a contextual hint in material selectors. */
  informations: string | null;
  is_active: boolean;
};

export type ArticleMatierePayload = {
  nuance_id?: number | null;
  etat_id?: number | null;
  sous_etat_id?: number | null;
  client_proprietaire_id?: string | null;
  barre_a_decouper?: boolean;
  longueur_barre_source_mm?: number | null;
  longueur_coupe_mm?: number | null;
  longueur_brut_mm?: number | null;
  quantite_lineaire_totale_mm?: number | null;
  longueur_mm?: number | null;
  longueur_unitaire_mm?: number | null;
  largeur_mm?: number | null;
  hauteur_mm?: number | null;
  epaisseur_mm?: number | null;
  diametre_mm?: number | null;
  largeur_plat_mm?: number | null;
};

export type ArticleTechnicalVersion = {
  plan_version?:string|null;
  sans_version?:boolean;
  indice_externe_original?:string|null;
  id: string;
  indice: string;
  statut: string;
  plan_reference: string | null;
  date_application: string | null;
  manufacturing_mode: "SIMPLE" | "ASSEMBLY" | null;
  assembly_supply_strategy: "MAKE_TO_ORDER" | "INTERNAL_CONTRACT" | null;
};

export type ArticleProcurementProfile = {
  manufacturer_name: string | null;
  manufacturer_reference: string | null;
  preferred_catalogue_id: string | null;
  packaging: string | null;
  process: string | null;
  finish: string | null;
  requirements: string | null;
  certificate_required: boolean;
  min_stock: number | null;
  max_stock: number | null;
};

export type ArticleSupplierReference = {
  forfait_ht?: number | null; minimum_facturation_ht?: number | null; price_tiers?: Array<{ qty_min: number; qty_max: number | null; unit_price: number }>;

  lot_achat?: number | null;
  stock_unit?: string | null;
  conversion_coefficient?: number | null;
  catalogue_id: string;
  catalogue_updated_at?: string;
  supplier_id: string;
  supplier_code: string | null;
  supplier_name: string;
  supplier_reference: string | null;
  unit: string | null;
  unit_price: number | null;
  pricing_basis: "NONE" | "KG" | "M";
  currency: string | null;
  lead_time_days: number | null;
  moq: number | null;
  conditions: string | null;
  preferred: boolean;
  active: boolean;
  available_for_purchase: boolean;
  price_multiple?: number | null;
};

export type ArticleOpenSupplierOrderAllocation = {
  of_id: number;
  of_number: string | null;
  allocated_quantity: number | null;
};

export type ArticleOpenSupplierOrder = {
  order_id: string;
  order_code: string;
  order_status: "APPROUVEE" | "ENVOYEE" | "ACCUSE_RECU" | "PARTIELLEMENT_RECUE";
  supplier_id: string;
  supplier_code: string | null;
  supplier_name: string;
  line_id: string;
  line_position: number;
  ordered_quantity: number;
  received_quantity: number;
  remaining_quantity: number;
  unit: string | null;
  need_date: string | null;
  promised_date: string | null;
  lead_time_days: number | null;
  of_allocations: ArticleOpenSupplierOrderAllocation[];
};

export type StockArticleListItem = {
  material?: {
    nuance_code: string | null;
    etat_code: string | null;
    sous_etat_code: string | null;
    largeur_mm: number | null;
    epaisseur_mm: number | null;
    longueur_mm: number | null;
    hauteur_mm: number | null;
    diametre_mm: number | null;
  } | null;
  traceability?: import("../validators/traceability").MaterialTraceability | null;
  internal_reference?: string | null;
  commercial_scope?: 'CLIENTS' | 'CRP' | null;
  client_ids?: string[];
  associated_clients?: Array<{ id: string; code: string; name: string }>;
  tool_id?: number | null;
  receipt_mp_article_id?: string | null;
  consumption_mode?: "UNIT" | "GLOBAL_PACK";
  purchase_pack_qty?: number;
  receipt_quality_required?: boolean;
  id: string;
  root_article_id: string;
  parent_article_id: string | null;
  version_number: number;
  plan_index: number;
  status: ArticleWorkflowStatus;
  projet_id: number | null;
  code: string;
  designation: string;
  old_material_definition?: string | null;
  designation_secondary: string | null;
  article_type: ArticleType;
  article_category: ArticleCategory;
  article_categories: ArticleBusinessCategory[];
  family_code: string;
  stock_managed: boolean;
  piece_technique_id: string | null;
  piece_code: string | null;
  piece_status?: string | null;
  technical_draft?: boolean;
  joint_archive?: { id: string; previous: "ACTIVE" | "DRAFT" } | null;
  creator_name?: string | null;
  editor_name?: string | null;
  piece_designation: string | null;
  piece_client_code: string | null;
  piece_plan_reference: string | null;
  piece_indice: string | null;
  unite: string | null;
  lot_tracking: boolean;
  is_sold: boolean;
  is_active: boolean;
  sale_price_reference: number | null;
  sale_price_currency: string;
  sale_price_source: ArticleSalePriceSource | null;
  sale_price_source_entity_type: string | null;
  sale_price_source_entity_id: string | null;
  sale_price_updated_at: string | null;
  quote_price_suggestion: ArticleQuotePriceSuggestion | null;
  commande_client_eligible: boolean;
  commande_client_ineligibility_code: CommandeArticleIneligibilityCode | null;
  row_version: number;
  archived_at: string | null;
  archive_reason: string | null;
  applicable_version: ArticleTechnicalVersion | null;
  qty_available: number;
  qty_reserved: number;
  qty_total: number;
  stock_unit_code?: string | null;
  available_lots_count: number;
  plan_reference: string | null;
  client_code: string | null;
  locations_count: number;
  updated_at: string;
  created_at: string;
};

export type StockAvailableLotItem = {
  lot_id: string;
  source_scope: "OLD" | "NEW";
  lot_code: string;
  qty_total: number;
  qty_reserved: number;
  qty_available: number;
  magasin_code: string | null;
  emplacement_code: string | null;
  of_number: string | null;
  mp_reference: string | null;
  tr_reference: string | null;
  fifo_received_at: string | null;
  created_at: string;
};

export type StockArticleDetail = StockArticleListItem & {
  purchase_price_reference?: number | null;
  finish_definition?: { piece_technique_id: string; piece_technique_version_id: string; finish_revision_id: string } | null;
  subcontract_definition?: import("../validators/subcontract-definition").SubcontractDefinition & {plan_reference:string;piece_reference:string;piece_designation:string;indice:string} | null;
  notes: string | null;
  article_matiere: ArticleMatierePayload | null;
  fourniture_client: {
    reference: string;
    indice: string | null;
    numero_client: string;
  } | null;
  procurement: ArticleProcurementProfile | null;
  suppliers: ArticleSupplierReference[];
  open_supplier_orders: ArticleOpenSupplierOrder[];
  documents: StockDocument[];
  costs_redacted: boolean;
  financial_analysis: ArticleFinancialAnalysis | null;
};

export type ArticleWhereUsedType =
  | "PIECE_CURRENT"
  | "PIECE_HISTORICAL"
  | "QUOTE"
  | "CUSTOMER_ORDER"
  | "SUPPLIER_ORDER"
  | "WORK_ORDER"
  | "RECEIPT"
  | "LOT"
  | "STOCK_MOVEMENT"
  | "DELIVERY";

export type ArticleWhereUsedItem = {
  usage_type: ArticleWhereUsedType;
  usage_id: string;
  parent_id: string | null;
  label: string;
  occurred_at: string | null;
};

export type StockArticleKpis = {
  total: number;
  active: number;
  lot_tracked: number;
  stock_managed: number;
  fabricated: number;
  purchased: number;
  matiere: number;
  treatment: number;
  achat: number;
};

export type StockMagasinListItem = {
  id: string;
  code: string;
  name: string;
  is_active: boolean;
  updated_at: string;
  created_at: string;
  emplacements_count: number;
  scrap_emplacements_count: number;
};

export type StockMagasinDetail = {
  magasin: {
    id: string;
    code: string;
    name: string;
    is_active: boolean;
    notes: string | null;
    updated_at: string;
    created_at: string;
  };
  emplacements: StockEmplacementListItem[];
};

export type StockMagasinKpis = {
  magasins_total: number;
  magasins_active: number;
  emplacements_total: number;
  emplacements_scrap: number;
};

export type StockEmplacementListItem = {
  id: number;
  magasin_id: string;
  magasin_code: string;
  magasin_name: string;
  code: string;
  name: string | null;
  is_scrap: boolean;
  is_active: boolean;
  location_type: "RECEIVING" | "PRODUCTION" | "QUARANTINE" | "SCRAP" | "SHIPPING" | "STORAGE";
  allow_inbound: boolean;
  is_mapped?: boolean;
  allow_outbound: boolean;
  restrictions: Record<string, unknown>;
  updated_at: string;
  created_at: string;
};

export type StockLotListItem = {
  locations?: string[];
  article_category?: string | null;
  id: string;
  article_id: string;
  article_code: string;
  article_designation: string;
  unit_code: string | null;
  quantity_on_hand: number;
  quantity_reserved: number;
  qty_available: number;
  qty_quarantine: number;
  qty_blocked: number;
  qty_depreciated: number;
  lot_code: string;
  lot_status: "LIBERE" | "EN_ATTENTE" | "QUARANTAINE" | "BLOQUE";
  lot_status_note: string | null;
  supplier_lot_code: string | null;
  received_at: string | null;
  manufactured_at: string | null;
  expiry_at: string | null;
  quantite_lineaire_totale_mm: number | null;
  updated_at: string;
  created_at: string;
};

export type StockLotDetail = StockLotListItem & {
  notes: string | null;
  client_proprietaire_id?: string | null;
  owner_client_name?: string | null;
  material_properties?: Record<string, unknown>;
};

export type StockLotGenealogyEdge = {
  id: string;
  parent_lot_id: string;
  parent_lot_code: string;
  parent_article_id: string;
  parent_article_code: string;
  child_lot_id: string;
  child_lot_code: string;
  child_article_id: string;
  child_article_code: string;
  operation_type: "SPLIT" | "MERGE" | "TRANSFORM";
  qty_contributed: number;
  unit_code: string;
  stock_movement_id: string | null;
  correlation_id: string;
  created_at: string;
};

export type StockLotProductionSource = {
  source_lot_id: string;
  source_lot_code: string;
  kind: "MP_LOT" | "TRAITEMENT_LOT";
  of_id: number;
  of_number: string;
  phase: number | null;
};

export type StockLotGenealogy = {
  documentary_sources?: StockLotProductionSource[];
  lot: StockLotDetail;
  ancestors: StockLotGenealogyEdge[];
  descendants: StockLotGenealogyEdge[];
};

// This endpoint now reflects stock_levels (via v_stock_current).
export type StockBalanceRow = {
  stock_batch_id: string | null;
  material_bars_required?: boolean;
  article_id: string;
  article_code: string;
  article_designation: string;
  magasin_id: string | null;
  magasin_code: string | null;
  magasin_name: string | null;
  emplacement_id: number | null;
  emplacement_code: string | null;
  emplacement_name: string | null;
  lot_id: string | null;
  lot_code: string | null;
  piece_technique_version_id: string | null;
  piece_technique_indice: string | null;
  piece_plan_reference: string | null;
  of_references: string[];
  mp_references: string[];
  tr_references: string[];
  warehouse_id: string;
  warehouse_code: string;
  warehouse_name: string;
  location_id: string;
  location_code: string;
  location_description: string | null;
  unit_id: string;
  unit_code: string;
  managed_in_stock: boolean;
  qty_on_hand: number;
  qty_reserved: number;
  qty_depreciated: number;
  qty_quarantine: number;
  qty_blocked: number;
  qty_available: number;
  qty_scrap_recorded: number;
  lot_status: "LIBERE" | "EN_ATTENTE" | "QUARANTAINE" | "BLOQUE" | null;
  updated_at: string;
};

export type StockMovementType =
  | "IN"
  | "OUT"
  | "TRANSFER"
  | "ADJUST"
  | "RESERVE"
  | "UNRESERVE"
  | "DEPRECIATE"
  | "ADJUSTMENT"
  | "SCRAP";

export type StockMovementStatus = "DRAFT" | "POSTED" | "CANCELLED";

export type StockMovementListItem = {
  id: string;
  movement_no: string | null;
  movement_type: StockMovementType;
  status: StockMovementStatus;
  article_id: string;
  article_code: string;
  article_designation: string;
  article_reference: string | null;
  piece_technique_version_id: string | null;
  piece_technique_indice: string | null;
  piece_technique_version: string | null;
  direction: "IN" | "OUT" | "TRANSFER" | null;
  qty_total: number;
  unit_code?: string | null;
  effective_at: string;
  posted_at: string | null;
  source_document_type: string | null;
  source_document_id: string | null;
  source_document_no: string | null;
  reason_code: string | null;
  correlation_id: string | null;
  reversal_of_id: string | null;
  updated_at: string;
  created_at: string;
  lines_count: number;
};

export type StockMovementLineDetail = {
  id: string;
  movement_id: string;
  line_no: number;
  article_id: string;
  article_code: string;
  article_designation: string;
  lot_id: string | null;
  lot_code: string | null;
  qty: number;
  unite: string | null;
  unit_cost: number | null;
  currency: string | null;
  src_magasin_id: string | null;
  src_magasin_code: string | null;
  src_magasin_name: string | null;
  src_emplacement_id: number | null;
  src_emplacement_code: string | null;
  src_emplacement_name: string | null;
  dst_magasin_id: string | null;
  dst_magasin_code: string | null;
  dst_magasin_name: string | null;
  dst_emplacement_id: number | null;
  dst_emplacement_code: string | null;
  dst_emplacement_name: string | null;
  note: string | null;
  direction: "IN" | "OUT" | null;
};

export type StockDocument = {
  document_id: string;
  document_name: string;
  type: string | null;
  revision?: string | null;
  version?: number;
  mime_type?: string;
  size_bytes?: number;
  sha256?: string | null;
  uploaded_by?: number | null;
  created_at?: string;
  updated_at?: string;
  is_active?: boolean;
};

export type StockMovementEvent = {
  id: string;
  stock_movement_id: string;
  event_type: string;
  old_values: unknown | null;
  new_values: unknown | null;
  user_id: number | null;
  created_at: string;
};

export type StockMovementDetail = {
  bar_selection?: {
    kind: "ISSUE" | "RECEIVE" | "TRANSFER" | "DEPRECIATE";
    batch_id: string;
    destination_batch_id: string | null;
    quantity_mm: number;
  };
  movement: {
    id: string;
    movement_no: string | null;
    movement_type: StockMovementType;
    status: StockMovementStatus;
    article_id: string;
    stock_level_id: string;
    stock_batch_id: string | null;
    parent_transfer_id?: string | null;
    qty: number;
    effective_at: string;
    posted_at: string | null;
    source_document_type: string | null;
    source_document_id: string | null;
    reason_code: string | null;
    correlation_id: string | null;
    reversal_of_id: string | null;
    notes: string | null;
    created_at: string;
    updated_at: string;
    created_by: number | null;
    updated_by: number | null;
    posted_by: number | null;
  };
  lines: StockMovementLineDetail[];
  documents: StockDocument[];
  events: StockMovementEvent[];
};

export type StockMovementCompensationPreview = {
  authoritative: true;
  as_of: string;
  original_movement_id: string;
  original_movement_no: string | null;
  outcome: "ELIGIBLE" | "INELIGIBLE" | "ALREADY_COMPENSATED";
  compensable: boolean;
  blockers: Array<{ code: string; message: string }>;
  prerequisites: Array<{
    code: string;
    label: string;
    satisfied: boolean;
    message: string;
  }>;
  existing_compensation: {
    id: string;
    movement_no: string | null;
    status: string;
  } | null;
  proposed_movement: {
    movement_type: StockMovementType;
    source_document_type: "STOCK_COMPENSATION";
    source_document_id: string;
    reason_code: "COMPENSATION";
    notes: string;
    lines: Array<{
      article_id: string;
      lot_id: string | null;
      qty: number;
      unite: string | null;
      src_magasin_id: string | null;
      src_emplacement_id: number | null;
      dst_magasin_id: string | null;
      dst_emplacement_id: number | null;
      direction?: "IN" | "OUT";
    }>;
  } | null;
};

export type StockMovementImpactPreview = {
  authoritative: true;
  as_of: string;
  movement_type: StockMovementType;
  qty_total: number;
  can_post: boolean;
  blockers: Array<{ code: string; message: string }>;
  /** A draft is possible. Posting still requires an exact, versioned selection. */
  can_draft_with_bars?: boolean;
  impacts: Array<{
    side: "SOURCE" | "DESTINATION";
    magasin_id: string;
    emplacement_id: number;
    lot_id: string | null;
    before: {
      qty_on_hand: number;
      qty_reserved: number;
      qty_depreciated: number;
      qty_quarantine: number;
      qty_blocked: number;
      qty_available: number;
    };
    after: {
      qty_on_hand: number;
      qty_reserved: number;
      qty_depreciated: number;
      qty_quarantine: number;
      qty_blocked: number;
      qty_available: number;
    };
  }>;
};

export type StockMovementKpis = {
  movements_total: number;
  movements_posted: number;
  movements_draft: number;
  qty_in_30d: number;
  qty_out_30d: number;
};

export type StockQuantityGroup = StockAnalytics["series"] & {
  unit_id: string;
  unit_code: string;
  position: Pick<StockAnalytics["kpis"], "qty_on_hand" | "qty_available" | "qty_reserved"> | null;
};

export type StockUnitSummary = {
  groups: StockQuantityGroup[];
  incomplete_positions: boolean;
  incomplete_movements: boolean;
};

export type StockAlertItem = {
  id: string;
  article_id: string;
  article_code: string;
  article_designation: string | null;
} & ({
  kind: "HELD_LOT";
  lot_code: string;
  lot_status: string;
  locations_count: number;
} | {
  kind: "OUT_OF_STOCK" | "BELOW_MINIMUM";
  magasin_code: string | null;
  emplacement_code: string | null;
  qty_available: number;
  min_qty: number;
  unit_code: string | null;
});

export type StockAnalytics = {
  units?: StockUnitSummary;
  authoritative: true;
  as_of: string;
  scope: {
    magasin_id: string | null;
    from: string | null;
    to: string | null;
  };
  kpis: {
    articles_count: number;
    stock_managed_articles: number;
    qty_on_hand: number;
    qty_available: number;
    qty_reserved: number;
    ruptures_count: number;
    below_minimum_count: number;
    at_risk_reservations_count: number;
    quarantine_lots_count: number;
    active_inventory_count: number;
    discrepancies_to_review_count: number;
  };
  magasins: Array<{
    id: string;
    code: string;
    name: string;
  }>;
  category_counts: Array<{
    article_category: ArticleCategory;
    articles_count: number;
    stock_managed_count: number;
  }>;
  series: {
    net_by_date: Array<{
      date: string;
      qty_in: number;
      qty_out: number;
      net_qty: number;
    }>;
    top_articles: Array<{
      article_id: string;
      code: string;
      designation: string;
      qty_moved: number;
      qty_on_hand: number;
      qty_available: number;
    }>;
  };
};

export type StockInventorySessionStatus = "DRAFT" | "OPEN" | "APPROVED" | "CLOSED" | "CANCELLED";

export type StockInventorySessionListItem = {
  id: string;
  session_no: string;
  status: StockInventorySessionStatus;
  scope_magasin_id: string | null;
  scope_emplacement_id: number | null;
  scope_article_id: string | null;
  scope_article_category: ArticleCategory | null;
  scope_article_prefix: string | null;
  scope_magasin_code: string | null;
  scope_rayon_code: string | null;
  blind_count: boolean;
  requires_second_count: boolean;
  snapshot_at: string | null;
  approved_at: string | null;
  cancelled_at: string | null;
  cancellation_reason: string | null;
  row_version: number;
  correlation_id: string | null;
  started_at: string | null;
  closed_at: string | null;
  notes: string | null;
  updated_at: string;
  created_at: string;
  adjustment_movements_count: number;
  last_adjustment_movement_id: string | null;
  lines_count: number;
  counted_lines_count: number;
};

export type StockInventorySessionLine = {
  unit_code?: string;
  material_bar_count_required?: boolean;
  stock_batch_id: string | null;
  count_event_id: string | null;
  material_bars?: import('../validators/material-bars.validators').MaterialBarInventoryCommand | null;
  id: string;
  snapshot_line_id: string;
  session_id: string;
  line_no: number;
  article_id: string;
  article_code: string;
  article_designation: string;
  article_reference: string | null;
  piece_technique_version_id: string | null;
  piece_technique_indice: string | null;
  magasin_id: string;
  magasin_code: string;
  magasin_name: string;
  emplacement_id: number;
  emplacement_code: string;
  emplacement_name: string | null;
  lot_id: string | null;
  lot_code: string | null;
  of_references: string[];
  mp_references: string[];
  tr_references: string[];
  counted_qty: number | null;
  qty_on_hand: number | null;
  delta_qty: number | null;
  count_round: 1 | 2 | null;
  second_count_pending?: boolean;
  reason_code: string | null;
  note: string | null;
  updated_at: string;
  created_at: string;
};

export type StockInventorySessionDetail = {
  session: StockInventorySessionListItem;
  lines: StockInventorySessionLine[];
  adjustment_movement_ids: string[];
};
