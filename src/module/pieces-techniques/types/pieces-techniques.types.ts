// src/module/pieces-techniques/types/pieces-techniques.types.ts

export type BomLine = {
  id?: string
  child_piece_id: string
  rang: number
  quantite: number
  repere?: string | null
  designation?: string | null
}

export type PieceTechniqueStatut = "DRAFT" | "ACTIVE" | "IN_FABRICATION" | "OBSOLETE"

export type FabricationTreeNode = {
  technical_version_id?: string | null;
  plan_reference?: string | null;
  indice?: string | null;
  key: string
  bom_line_id: string | null
  parent_piece_technique_id: string | null
  piece_technique_id: string
  article_id: string | null
  code_piece: string
  designation: string
  designation_2: string | null
  statut: PieceTechniqueStatut
  en_fabrication: boolean
  ensemble: boolean
  version_number: number
  level: number
  path: string[]
  ordre_affichage: number
  quantite_par_parent: number
  quantite_cumulee: number
  repere: string | null
  line_designation: string | null
  operations_count: number
  operations_temps_total: number
  operations_cout_mo: number
  achats_count: number
  achats_total_ht: number
  achats_total_ttc: number
  children: FabricationTreeNode[]
}

export type FabricationTreeResponse = {
  root: FabricationTreeNode
  nodes: FabricationTreeNode[]
  total_nodes: number
  max_depth: number
}

export type PieceTechniqueHistoryEntry = {
  id: string
  date_action: string
  user_id: number | null
  ancien_statut: PieceTechniqueStatut | null
  nouveau_statut: PieceTechniqueStatut
  commentaire: string | null
}

export type PieceTechniqueDocument = {
  id: string
  document_type_code?: string | null
  piece_technique_version_id?: string | null
  piece_technique_id: string
  original_name: string
  stored_name: string
  storage_path: string
  mime_type: string
  size_bytes: number
  sha256: string | null
  label: string | null
  created_at: string
  updated_at: string
  uploaded_by: number | null
  removed_at: string | null
  removed_by: number | null
}

export type PieceTechniqueAffaireLink = {
  via_of: boolean
  of_numbers: string[]
  affaire_id: number
  piece_technique_id: string
  role: string
  created_at: string
  created_by: number | null
  affaire_reference: string
  affaire_client_id: string
  affaire_statut: string
}

export type AffairePieceTechniqueLink = {
  affaire_id: number
  piece_technique_id: string
  role: string
  created_at: string
  created_by: number | null

  code_piece: string
  designation: string
  designation_2: string | null
  statut: PieceTechniqueStatut
  updated_at: string
}

export type Operation = {
  id?: string
  phase: number
  designation: string
  designation_2?: string | null
  cf_id?: string | null
  prix: number
  coef: number
  tp: number
  tf_unit: number
  qte: number
  taux_horaire: number
  temps_total: number
  cout_mo: number
}

export type TypeAchat =
  | "MATIERE"
  | "VISSERIE"
  | "COMPOSANT_CATALOGUE"
  | "CONSOMMABLE"
  | "TRAITEMENT"
  | "SOUS_TRAITANCE"
  | "CERTIFICAT"
  | "DIVERS"

export type Achat = {
  material_cost_basis?: import("../repository/purchase-material-basis.sql").MaterialCostBasis | null
  alternative_article_ids?: string[]
  traceability?: import("../../stock/validators/traceability").MaterialTraceability | null
  gamme_operation_id?: string | null
  article_id?: string | null
  piece_technique_version_id?: string | null
  id?: string
  phase?: number | null
  // Catégorie de nomenclature d'achat (B3.5). Défaut 'DIVERS' côté base.
  type_achat?: TypeAchat
  famille_piece_id?: string | null
  nom?: string | null
  fournisseur_id?: string | null
  fournisseur_nom?: string | null
  fournisseur_code?: string | null
  quantite: number
  quantite_brut_mm?: number | null
  longueur_mm?: number | null
  coefficient_chute?: number | null
  planned_blank_count?: number | null
  usable_blank_count?: number | null
  quantite_pieces?: number | null
  prix_par_quantite?: number | null
  tarif?: number | null
  prix?: number | null
  unite_prix?: string | null
  pu_achat?: number | null
  forfait_ht?: number | null
  minimum_facturation_ht?: number | null
  tva_achat?: number | null
  total_achat_ht?: number | null
  total_achat_ttc?: number | null
  designation?: string | null
  designation_2?: string | null
  designation_3?: string | null
}

export type PieceTechnique = {
  id: string
  article_id: string | null
  root_piece_technique_id: string
  parent_piece_technique_id: string | null
  version_number: number
  created_at: string
  updated_at: string

  client_id: string | null
  commercial_scope?: "CLIENTS" | "CRP" | null
  plan_reference?: string | null
  created_by: number | null
  updated_by: number | null
  creator_name?: string | null
  editor_name?: string | null

  famille_id: string | null
  name_piece: string
  code_piece: string
  designation: string
  designation_2: string | null
  designation_t1?: string | null
  designation_t2?: string | null
  prix_unitaire: number
  statut: PieceTechniqueStatut
  en_fabrication: boolean
  cycle: number | null
  cycle_fabrication: number | null
  code_client: string | null
  client_name: string | null
  ensemble: boolean
  quality_levels?: string[]
  piece_critique?: boolean

  bom: BomLine[]
  operations: Operation[]
  achats: Achat[]

  history?: PieceTechniqueHistoryEntry[]

  documents?: PieceTechniqueDocument[]
  affaires?: PieceTechniqueAffaireLink[]
}

// Payload envoyé par le front
export type CreatePieceTechniqueInput = {
  article_id?: string | null
  root_piece_technique_id?: string | null
  parent_piece_technique_id?: string | null
  version_number?: number
  client_id?: string | null
  created_by?: number | null
  updated_by?: number | null

  famille_id?: string | null
  name_piece: string
  code_piece: string
  designation: string
  designation_2?: string | null
  designation_t1?: string | null
  designation_t2?: string | null
  prix_unitaire: number
  statut?: PieceTechniqueStatut
  en_fabrication?: boolean
  cycle?: number | null
  cycle_fabrication?: number | null
  code_client?: string | null
  client_name?: string | null
  ensemble: boolean

  quality_levels?: string[]
  piece_critique?: boolean

  bom: BomLine[]
  operations: Operation[]
  achats: Achat[]
}

export type PieceTechniqueListItem = Pick<
  PieceTechnique,
  "id" | "article_id" | "root_piece_technique_id" | "parent_piece_technique_id" | "version_number" | "code_piece" | "designation" | "designation_2" | "client_id" | "commercial_scope" | "code_client" | "client_name" | "famille_id" | "statut" | "en_fabrication" | "prix_unitaire" | "created_at" | "updated_at" | "ensemble" | "quality_levels" | "piece_critique"
> & {
  bom_count: number
  operations_count: number
  achats_count: number
  cout_mo_total: number
  achats_total_ht: number

  famille_code?: string | null
  famille_designation?: string | null

  // --- #146 : complétude de niveau liste, strictement additive. ---
  /** Indice de la version APPLICABLE, `null` s'il n'y en a pas. */
  applicable_indice?: string | null
  applicable_sans_indice?: boolean
  /** Référence de plan de la version applicable — le champ le plus recherché au poste. */
  applicable_plan_reference?: string | null
  plan_reference?: string | null
  indice?: string | null
  client_code?: string | null
  applicable_date_effet?: string | null
  applicable_version_interne?: number | null
  has_applicable_version?: boolean
  has_gamme?: boolean
  /** Nomenclature OU nomenclature d'achat : l'une des deux suffit à structurer le dossier. */
  has_structure?: boolean
  has_article?: boolean
  has_documents?: boolean
  /**
   * Il manque au moins un des quatre éléments qui empêchent concrètement de lancer la
   * fabrication. Ce n'est PAS le verdict de `dossier-readiness`, qui exige l'arborescence
   * complète : c'est une couverture de niveau liste, nommée comme telle.
   */
  to_complete?: boolean
}

export type Paginated<T> = {
  items: T[]
  total: number
}

export type PiecesTechniquesStats = {
  total: number
  active: number
  in_fabrication: number
  obsolete: number
}
