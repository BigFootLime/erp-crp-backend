import type { TechnicalDraftDTO } from "../../devis/types/technical-draft.types";

export type ClientLite = {
  client_id: string;
  client_code?: string | null;
  company_name: string;
  email: string | null;
  phone: string | null;
  delivery_address_id: string | null;
  bill_address_id: string | null;
};

export type CommandeOrderType = "FERME" | "CADRE" | "INTERNE";
export type CommandeFulfilmentMode = "STANDARD" | "SUPPLIER_DROPSHIP";
export type CommandeCreationFlowVersion = 1 | 2;
export type CommandeReconciliationSource = "ORDER" | "QUOTE" | "CERP";

export type CadreReleaseStatus = "PLANNED" | "SENT" | "CONFIRMED" | "DELIVERED" | "CANCELLED";

export type CommandeClient = {
  delivery_prepayment_requirement?: "NOT_REQUIRED" | "PROFORMA" | null;
  id: number;
  numero: string;
  client_id: string | null;
  devis_id?: number | null;
  source_devis_version_id?: number | null;
  creation_flow_version: CommandeCreationFlowVersion;
  contact_id: string | null;
  destinataire_id: string | null;
  adresse_facturation_id: string | null;
  emetteur: string | null;
  code_client: string | null;
  date_commande: string;
  arc_edi: boolean;
  arc_date_envoi: string | null;
  compteur_affaire_id: string | null;
  type_affaire: string;
  order_type: CommandeOrderType;
  cadre_start_date: string | null;
  cadre_end_date: string | null;
  dest_stock_magasin_id: string | null;
  dest_stock_emplacement_id: string | null;
  mode_port_id: string | null;
  mode_reglement_id: string | null;
  conditions_paiement_id: number | null;
  biller_id: string | null;
  compte_vente_id: string | null;
  commentaire: string | null;
  shipping_fee_ht?: number | null;
  shipping_fee_tax_rate_percent?: number | null;
  shipping_fee_tax_amount?: number | null;
  shipping_fee_ttc?: number | null;
  remise_globale: number;
  total_ht: number;
  total_ttc: number;
  created_at: string;
  updated_at: string;
  statut: string;
};

export type CommandeListItem = Pick<
  CommandeClient,
  | "id"
  | "numero"
  | "client_id"
  | "order_type"
  | "date_commande"
  | "total_ttc"
  | "updated_at"
  | "statut"
  | "total_ht"
> & {
  created_at?: string;
  arc_date_envoi?: string | null;
  dates_besoin?: string[];
  dates_livraison?: string[];
  delivery_progress?: {
    next_due_date: string | null;
    remaining: { unit: string; quantity: string }[];
  } | null;
  client?: ClientLite | null;
};

export type CommandeCadreRelease = {
  id: number;
  commande_cadre_id: number;
  numero_release: string;
  date_demande: string;
  date_livraison_prevue: string | null;
  statut: CadreReleaseStatus;
  notes: string | null;
  created_at: string;
  updated_at: string;
  created_by: number | null;
  updated_by: number | null;
};

export type CommandeCadreReleaseLine = {
  id: number;
  release_id: number;
  ordre: number;
  commande_ligne_id: number | null;
  article_id?: string | null;
  piece_technique_id?: string | null;
  designation: string;
  code_piece: string | null;
  quantite: number;
  unite: string | null;
  delai_client: string | null;
  created_at: string;
  updated_at: string;
  created_by: number | null;
  updated_by: number | null;
};

export type CommandeClientLine = {
  id: number;
  commande_id: number;
  article_id?: string | null;
  piece_technique_id?: string | null;
  piece_technique_version_id?: string | null;
  source_devis_ligne_id?: number | null;
  source_article_devis_id?: string | null;
  source_dossier_devis_id?: string | null;
  designation: string;
  code_piece: string | null;
  quantite: number;
  unite: string | null;
  prix_unitaire_ht: number;
  sale_price_reference_at_entry: number | null;
  sale_price_reference_source: "ARTICLE_SHEET" | "QUOTE" | "CUSTOMER_ORDER" | null;
  sale_price_decision: "KEEP" | "SET" | "OVERWRITE";
  sale_price_history_id: string | null;
  remise_ligne: number | null;
  taux_tva: number | null;
  delai_client: string | null;
  delai_interne: string | null;
  total_ht: number;
  total_ttc: number;
  devis_numero: string | null;
  famille: string | null;
  reconciliation_status: "LEGACY" | "PENDING" | "RESOLVED";
  reconciliation_sources: Record<string, unknown>;
  reconciliation_decisions: Record<string, CommandeReconciliationSource>;
  reconciliation_resolved_at: string | null;
};

export type CommandeEcheance = {
  id: number;
  commande_id: number;
  libelle: string;
  date_echeance: string;
  pourcentage: number;
  montant: number;
};

export type DocumentClient = {
  id: string;
  document_name: string;
  type?: string | null;
  creation_date?: string | null;
  created_by?: string | null;
};

export type CommandeDocument = {
  id: number;
  commande_id: number;
  document_id: string;
  type?: string | null;
  document?: DocumentClient | null;
};

export type CommandeHistorique = {
  id: number;
  commande_id: number;
  user_id: number | null;
  date_action: string;
  ancien_statut: string | null;
  nouveau_statut: string;
  commentaire: string | null;
};

export type Affaire = {
  id: number;
  reference: string;
  client_id: string;
  commande_id: number | null;
  devis_id: number | null;
  type_affaire: string;
  statut: string;
  date_ouverture: string;
  date_cloture: string | null;
  commentaire: string | null;
  created_at: string;
  updated_at: string;
};

export type CommandeToAffaire = {
  id: number;
  commande_id: number;
  affaire_id: number;
  date_conversion: string;
  commentaire: string | null;
  role?: "LIVRAISON" | null;
  affaire?: Affaire;
};

export type CommandeLigneInput = {
  intercompany_catalogue_mapping_id?: string | null;
  client_forecast_allocations?: Array<{forecast_id:string;expected_version:number;quantity:number}>;
  client_contract_line_id?: string | null;
  id?: number;
  article_id?: string | null;
  piece_technique_id?: string | null;
  piece_technique_version_id?: string | null;
  source_devis_ligne_id?: number | null;
  source_article_devis_id?: string | null;
  source_dossier_devis_id?: string | null;
  designation: string;
  code_piece?: string | null;
  quantite: number;
  unite?: string | null;
  prix_unitaire_ht: number;
  reference_price_decision?: "KEEP" | "SET" | "OVERWRITE";
  expected_reference_price?: number;
  reference_price_quote_line_id?: number | null;
  remise_ligne?: number | null;
  taux_tva?: number | null;
  delai_client?: string | null;
  delai_interne?: string | null;
  devis_numero?: string | null;
  famille?: string | null;
  reconciliation?: {
    status: "PENDING" | "RESOLVED";
    sources: Record<string, unknown>;
    decisions: Record<string, CommandeReconciliationSource>;
  } | null;
  article_devis_data?: {
    id: string;
    devis_id: number;
    code: string;
    designation: string;
    primary_category: string;
    article_categories: string[];
    family_code: string;
    plan_index: number;
    projet_id?: number | null;
    source_official_article_id?: string | null;
  } | null;
  dossier_technique_piece_devis_data?: {
    id: string;
    article_devis_id: string;
    devis_id: number;
    code_piece: string;
    designation: string;
    source_official_piece_technique_id?: string | null;
    payload?: Record<string, unknown>;
  } | null;
  technical_draft?: TechnicalDraftDTO | null;
};

export type CommandeEcheanceInput = {
  libelle: string;
  date_echeance: string;
  pourcentage: number;
  montant: number;
};

export type CreateCommandeInput = {
  fulfilment_mode?: CommandeFulfilmentMode;
  intercompany_delivery_address?: {
    recipient_name: string;
    address_line_1?: string;
    address_line_2?: string;
    postal_code?: string;
    city?: string;
    country_code?: string;
    contact_name?: string;
    contact_phone?: string;
    address_lines?: string[];
  } | null;
  delivery_prepayment_requirement?: "NOT_REQUIRED" | "PROFORMA";
  client_contract_call?: {contract_id:string;expected_version:number;idempotency_key:string} | null;
  numero?: string;
  client_id?: string | null;
  devis_id?: number | null;
  source_devis_updated_at?: string | null;
  source_devis_version_id?: number | null;
  creation_flow_version?: CommandeCreationFlowVersion;
  save_intent?: "DRAFT" | "VALIDATE";
  return_line_ids?: boolean;
  expected_updated_at?: string;
  officialize_preparatory_data?: boolean;
  date_commande?: string;
  contact_id?: string | null;
  destinataire_id?: string | null;
  adresse_facturation_id?: string | null;
  emetteur?: string | null;
  code_client?: string | null;
  arc_edi?: boolean;
  arc_date_envoi?: string | null;
  compteur_affaire_id?: string | null;
  type_affaire?: string;
  order_type?: CommandeOrderType;
  cadre_start_date?: string | null;
  cadre_end_date?: string | null;
  dest_stock_magasin_id?: string | null;
  dest_stock_emplacement_id?: string | null;
  mode_port_id?: string | null;
  mode_reglement_id?: string | null;
  conditions_paiement_id?: number | null;
  biller_id?: string | null;
  compte_vente_id?: string | null;
  commentaire?: string | null;
  shipping_fee_ht?: number | null;
  shipping_fee_tax_rate_percent?: number | null;
  remise_globale?: number;
  total_ht?: number;
  total_ttc?: number;
  lignes: CommandeLigneInput[];
  echeances?: CommandeEcheanceInput[];
};

export type CreateCadreReleaseInput = {
  date_demande?: string;
  date_livraison_prevue?: string | null;
  statut?: CadreReleaseStatus;
  notes?: string | null;
  lignes?: Array<{
    ordre?: number;
    commande_ligne_id?: number | null;
    designation: string;
    code_piece?: string | null;
    quantite: number;
    unite?: string | null;
    delai_client?: string | null;
  }>;
};

export type UpdateCadreReleasePatch = {
  date_demande?: string;
  date_livraison_prevue?: string | null;
  statut?: CadreReleaseStatus;
  notes?: string | null;
};

export type CreateCadreReleaseLineInput = {
  ordre?: number;
  commande_ligne_id?: number | null;
  article_id?: string | null;
  designation: string;
  code_piece?: string | null;
  quantite: number;
  unite?: string | null;
  delai_client?: string | null;
};

export type UpdateCadreReleaseLinePatch = {
  ordre?: number;
  commande_ligne_id?: number | null;
  article_id?: string | null;
  designation?: string;
  code_piece?: string | null;
  quantite?: number;
  unite?: string | null;
  delai_client?: string | null;
};

export type UploadedDocument = {
  sha256?: string;
  originalname: string;
  path: string;
  mimetype: string;
};
