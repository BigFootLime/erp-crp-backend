// Traçabilité industrielle 360 (#142) — recherche universelle par CODE MÉTIER.
//
// Le module historique demandait à l'opérateur de saisir un UUID de lot. Un
// atelier ne connaît pas d'UUID : il connaît un code de lot gravé sur une
// étiquette, un numéro d'OF sur une fiche suiveuse, un numéro de BL sur un
// bordereau. Cette recherche prend ces codes-là.
//
// Sécurité : chaque source déclare son type de nœud, et le service retire les
// types que l'appelant n'a pas le droit de voir AVANT de renvoyer quoi que ce
// soit. L'autocomplétion ne révèle jamais l'existence d'un objet interdit.
//
// Performance : une seule requête `UNION ALL`, chaque branche bornée par
// `LIMIT`, recherche insensible à la casse et aux accents via `unaccent` quand
// l'extension existe, `lower()` sinon.

import { receiptBagAt } from "../../../shared/receipt-label-batches";
import { affaireIdentitySql } from "../../../shared/affaire-identity.sql";
import pool from "../../../config/database";
import type { DocumentParents } from "../services/traceability-source-access";
import { visibleDocumentByCode } from "./traceability-neighbors.repository";

import {
  NODE_TYPE_FAMILY,
  NODE_TYPE_LABELS,
  authoritativeRoute,
  nodeKey,
  type TraceabilityNodeType,
} from "../domain/traceability-model";
import { nodeTypeIsVisible, type TraceabilityCapabilitySet } from "../domain/traceability-policy";

export type TraceabilitySearchHit = {
  node_id: string;
  type: TraceabilityNodeType;
  type_label: string;
  family: string;
  id: string;
  code: string;
  label: string;
  status: string | null;
  date: string | null;
  context: string | null;
  matched_bag_code?: string;
  route: string | null;
};

type Row = Record<string, unknown>;

function str(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s.length ? s : null;
}

function iso(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v.toISOString();
  const s = String(v).trim();
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toISOString();
}

let unaccentAvailable: boolean | null = null;

async function hasUnaccent(): Promise<boolean> {
  if (unaccentAvailable !== null) return unaccentAvailable;
  try {
    const res = await pool.query(
      `SELECT 1 FROM pg_extension WHERE extname = 'unaccent' LIMIT 1`
    );
    unaccentAvailable = (res?.rows?.length ?? 0) > 0;
  } catch {
    unaccentAvailable = false;
  }
  return unaccentAvailable;
}

/** Exposé pour les tests : réinitialise la détection d'extension. */
export function __resetUnaccentCache(): void {
  unaccentAvailable = null;
}

/**
 * Normalisation de la saisie opérateur : un code scanné arrive parfois avec des
 * espaces, un retour chariot du lecteur code-barres, ou en minuscules.
 * On ne « corrige » jamais le code au-delà de ça — inventer une correspondance
 * approximative serait fabriquer une traçabilité.
 */
export function normalizeSearchTerm(raw: string): string {
  return raw.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
}

/** `match(col)` normalise une colonne comme le terme saisi (minuscules, accents). */
type ColumnMatcher = (column: string) => string;

type SearchBranch = {
  type: TraceabilityNodeType;
  sql: (match: ColumnMatcher) => string;
};

/**
 * `$1` = motif LIKE préfixé/suffixé de `%`, déjà normalisé côté service.
 * `match(col)` applique la même normalisation à la colonne cible.
 */
const affair = affaireIdentitySql("af");
// A typed number can denote several years. Never equate it to the database id.
const shortOfMatch = `substring(lower(o.numero) from '^of-[0-9]{4}-0*([1-9][0-9]{0,13})$')
  = substring($2 from '^(?:of[- ]?)?0*([1-9][0-9]{0,13})$')`;

const BRANCHES: SearchBranch[] = [
  {
    type: "lot",
    sql: (m) => `
      SELECT 'lot' AS type, l.id::text AS id, l.lot_code AS code,
             COALESCE(a.designation, a.code, l.lot_code) AS label,
             l.lot_status AS status,
             COALESCE(l.manufactured_at::text, l.received_at::text) AS date,
             NULLIF(CONCAT_WS(' · ', a.code, NULLIF(l.supplier_lot_code, ''),
               CASE WHEN lower(l.material_properties#>>'{traceability,certificate_reference}')=$2
                 THEN 'Certificat ' || (l.material_properties#>>'{traceability,certificate_reference}') END,
               CASE WHEN lower(l.material_properties#>>'{traceability,heat_number}')=$2
                 THEN 'Coulée ' || (l.material_properties#>>'{traceability,heat_number}') END), '') AS context,
             CASE WHEN ${m("l.lot_code")} = $2 OR lower(l.material_properties#>>'{traceability,certificate_reference}')=$2
               OR lower(l.material_properties#>>'{traceability,heat_number}')=$2 THEN 0 ELSE 1 END AS rank
        FROM public.lots l
        LEFT JOIN public.articles a ON a.id = l.article_id
       WHERE ${m("l.lot_code")} LIKE $1
          OR ${m("COALESCE(l.supplier_lot_code, '')")} LIKE $1
          OR lower(l.material_properties#>>'{traceability,certificate_reference}')=$2
          OR lower(l.material_properties#>>'{traceability,heat_number}')=$2
       ORDER BY rank, l.created_at DESC
       LIMIT 25`,
  },
  {
    type: "material_bar",
    sql: () => `
      SELECT 'material_bar' AS type, bar.id::text AS id,
             bar.receipt_bar_code AS code,
             COALESCE(a.designation,a.code) AS label,
             CASE WHEN bar.retired_at IS NOT NULL OR bar.remaining_length_mm=0 THEN 'Soldée'
                  WHEN bar.depreciated_length_mm>0 THEN 'Bloquée' ELSE l.lot_status::text END AS status,
             bar.updated_at::text AS date,concat_ws(' · ',l.lot_code,a.code,bar.remaining_length_mm::float8::text||' mm') AS context,
             0 AS rank
        FROM public.stock_material_bars bar
        JOIN public.stock_batches b ON b.id=bar.stock_batch_id
        JOIN public.lots l ON l.id=b.lot_id JOIN public.articles a ON a.id=l.article_id
       WHERE $1::text IS NOT NULL AND bar.receipt_bar_code=CASE WHEN $2 ~ '^[0-9]{4,}-[1-9][0-9]*$' THEN 'MP-'||$2 ELSE upper($2) END
          OR (bar.public_number=substring(lower($2) from '^bar-([0-9]{6,18})$')::bigint AND EXISTS (SELECT 1 FROM public.identification_labels old_label WHERE old_label.entity_type='STOCK_MATERIAL_BAR' AND old_label.entity_id=bar.id::text AND old_label.human_code=upper($2)))
       LIMIT 1`,
  },
  {
    type: "of",
    sql: (m) => `
      SELECT 'of' AS type, o.id::text AS id, o.numero AS code,
             COALESCE(p.designation, p.code_piece, o.numero) AS label,
             o.statut::text AS status,
             COALESCE(o.date_lancement_reelle::text, o.date_lancement_prevue::text) AS date,
             NULLIF(CONCAT_WS(' · ', p.code_piece, af.reference), '') AS context,
             CASE WHEN ${m("o.numero")} = $2 THEN 0 WHEN ${shortOfMatch} THEN 1 ELSE 2 END AS rank
        FROM public.ordres_fabrication o
        LEFT JOIN public.pieces_techniques p ON p.id = o.piece_technique_id
        LEFT JOIN public.affaire af ON af.id = o.affaire_id
       WHERE ${m("o.numero")} LIKE $1 OR ${shortOfMatch}
       ORDER BY rank, o.id DESC
       LIMIT 25`,
  },
  {
    type: "article",
    sql: (m) => `
      SELECT 'article' AS type, a.id::text AS id, a.code AS code,
             a.designation AS label, a.status AS status, a.updated_at::text AS date,
             a.article_type AS context,
             CASE WHEN ${m("a.code")} = $2 THEN 0 ELSE 1 END AS rank
        FROM public.articles a
       WHERE ${m("a.code")} LIKE $1
          OR ${m("COALESCE(a.designation, '')")} LIKE $1
       ORDER BY rank, a.code ASC
       LIMIT 25`,
  },
  {
    type: "piece_technique",
    sql: (m) => `
      SELECT 'piece_technique' AS type, p.id::text AS id, p.code_piece AS code,
             p.designation AS label, p.statut AS status, p.updated_at::text AS date,
             p.client_name AS context,
             CASE WHEN ${m("COALESCE(p.code_piece, '')")} = $2 THEN 0 ELSE 1 END AS rank
        FROM public.pieces_techniques p
       WHERE p.deleted_at IS NULL
         AND (${m("COALESCE(p.code_piece, '')")} LIKE $1
              OR ${m("COALESCE(p.designation, '')")} LIKE $1)
       ORDER BY rank, p.code_piece ASC
       LIMIT 25`,
  },
  {
    type: "bon_livraison",
    sql: (m) => `
      SELECT 'bon_livraison' AS type, bl.id::text AS id, bl.numero AS code,
             COALESCE(c.company_name, bl.numero) AS label,
             bl.statut AS status,
             COALESCE(bl.date_livraison::text, bl.date_expedition::text, bl.date_creation::text) AS date,
             bl.tracking_number AS context,
             CASE WHEN ${m("bl.numero")} = $2 THEN 0
                  WHEN ${m("bl.numero")} = 'bl-' || $2 THEN 1 ELSE 2 END AS rank
        FROM public.bon_livraison bl
        LEFT JOIN public.clients c ON c.client_id = bl.client_id
       WHERE ${m("bl.numero")} LIKE $1
          OR ${m("COALESCE(bl.tracking_number, '')")} LIKE $1
       ORDER BY rank, bl.date_creation DESC
       LIMIT 25`,
  },
  {
    type: "reception_fournisseur",
    sql: (m) => `
      SELECT 'reception_fournisseur' AS type, r.id::text AS id, r.reception_no AS code,
             COALESCE(f.raison_sociale, f.nom, r.reception_no) AS label,
             r.status AS status, r.reception_date::text AS date,
             r.supplier_reference AS context,
             CASE WHEN ${m("r.reception_no")} = $2 THEN 0
                  WHEN ${m("r.reception_no")} = 'rf-' || $2 THEN 1 ELSE 2 END AS rank
        FROM public.receptions_fournisseurs r
        LEFT JOIN public.fournisseurs f ON f.id = r.fournisseur_id
       WHERE ${m("r.reception_no")} LIKE $1
          OR ${m("COALESCE(r.supplier_reference, '')")} LIKE $1
       ORDER BY rank, r.reception_date DESC
       LIMIT 25`,
  },
  {
    type: "commande_fournisseur",
    sql: (m) => `
      SELECT 'commande_fournisseur' AS type, cf.id::text AS id, cf.code AS code,
             COALESCE(f.raison_sociale, f.nom, cf.code) AS label,
             cf.statut AS status, cf.created_at::text AS date,
             cf.reference_fournisseur AS context,
             CASE WHEN ${m("cf.code")} = $2 THEN 0 ELSE 1 END AS rank
        FROM public.commande_fournisseur cf
        LEFT JOIN public.fournisseurs f ON f.id = cf.fournisseur_id
       WHERE ${m("cf.code")} LIKE $1
          OR ${m("COALESCE(cf.reference_fournisseur, '')")} LIKE $1
       ORDER BY rank, cf.created_at DESC
       LIMIT 25`,
  },
  {
    type: "commande",
    sql: (m) => `
      SELECT 'commande' AS type, cc.id::text AS id, cc.numero AS code,
             COALESCE(c.company_name, cc.numero) AS label,
             cc.order_type AS status, cc.date_commande::text AS date,
             cc.code_client AS context,
             CASE WHEN ${m("cc.numero")} = $2 THEN 0 ELSE 1 END AS rank
        FROM public.commande_client cc
        LEFT JOIN public.clients c ON c.client_id = cc.client_id
       WHERE ${m("cc.numero")} LIKE $1
       ORDER BY rank, cc.date_commande DESC
       LIMIT 25`,
  },
  {
    type: "affaire",
    sql: (m) => `
      SELECT 'affaire' AS type, af.id::text AS id, ${affair.code} AS code,
             COALESCE(c.company_name, ${affair.code}) AS label,
             af.statut AS status, af.date_ouverture::text AS date,
             CONCAT_WS(' · ',af.type_affaire,${affair.extra}) AS context,
             CASE WHEN ${m("af.reference")} = $2 OR ${m(affair.alternate)} = $2 THEN 0 ELSE 1 END AS rank
        FROM public.affaire af
        LEFT JOIN public.clients c ON c.client_id = af.client_id
       WHERE ${m("af.reference")} LIKE $1 OR ${m(affair.alternate)} LIKE $1
       ORDER BY rank, af.date_ouverture DESC
       LIMIT 25`,
  },
  {
    type: "non_conformity",
    sql: (m) => `
      SELECT 'non_conformity' AS type, nc.id::text AS id, nc.reference AS code,
             LEFT(COALESCE(nc.description, nc.reference), 120) AS label,
             nc.status::text AS status, nc.detection_date::text AS date,
             nc.severity::text AS context,
             CASE WHEN ${m("nc.reference")} = $2 THEN 0 ELSE 1 END AS rank
        FROM public.non_conformity nc
       WHERE ${m("nc.reference")} LIKE $1
       ORDER BY rank, nc.detection_date DESC
       LIMIT 25`,
  },
  {
    type: "derogation",
    sql: (m) => `
      SELECT 'derogation' AS type, d.id::text AS id, d.code AS code,
             LEFT(COALESCE(d.deviation, d.code), 120) AS label,
             d.status AS status, COALESCE(d.approved_at::text, d.requested_at::text) AS date,
             d.derogation_type AS context,
             CASE WHEN ${m("d.code")} = $2 THEN 0 ELSE 1 END AS rank
        FROM public.quality_derogation d
       WHERE ${m("d.code")} LIKE $1
       ORDER BY rank, d.created_at DESC
       LIMIT 25`,
  },
  {
    type: "quality_control",
    sql: (m) => `
      SELECT 'quality_control' AS type, qc.id::text AS id,
             COALESCE(qc.reference, qc.id::text) AS code,
             ('Contrôle ' || COALESCE(qc.control_type::text, '')) AS label,
             qc.status::text AS status, qc.control_date::text AS date,
             qc.verdict AS context,
             CASE WHEN ${m("COALESCE(qc.reference, '')")} = $2 THEN 0 ELSE 1 END AS rank
        FROM public.quality_control qc
       WHERE ${m("COALESCE(qc.reference, '')")} LIKE $1
       ORDER BY rank, qc.control_date DESC
       LIMIT 25`,
  },
  {
    type: "metrology_equipment",
    sql: (m) => `
      SELECT 'metrology_equipment' AS type, e.id::text AS id, e.code AS code,
             e.designation AS label, COALESCE(e.etat, e.statut) AS status,
             e.updated_at::text AS date, e.numero_serie AS context,
             CASE WHEN ${m("e.code")} = $2 THEN 0 ELSE 1 END AS rank
        FROM public.metrologie_equipements e
       WHERE e.deleted_at IS NULL
         AND (${m("e.code")} LIKE $1
              OR ${m("COALESCE(e.numero_serie, '')")} LIKE $1
              OR ${m("COALESCE(e.designation, '')")} LIKE $1)
       ORDER BY rank, e.code ASC
       LIMIT 25`,
  },
  {
    type: "metrology_certificate",
    sql: (m) => `
      SELECT 'metrology_certificate' AS type, c.id::text AS id,
             COALESCE(c.numero_externe, c.id::text) AS code,
             ('Certificat ' || COALESCE(c.document_kind, '')) AS label,
             COALESCE(c.statut, c.resultat) AS status, c.date_etalonnage::text AS date,
             c.organisme AS context,
             CASE WHEN ${m("COALESCE(c.numero_externe, '')")} = $2 THEN 0 ELSE 1 END AS rank
        FROM public.metrologie_certificats c
       WHERE c.deleted_at IS NULL
         AND (${m("COALESCE(c.numero_externe, '')")} LIKE $1
              OR ${m("COALESCE(c.sha256, '')")} LIKE $1)
       ORDER BY rank, c.date_etalonnage DESC
       LIMIT 25`,
  },
  {
    type: "asbuilt_pack",
    sql: (m) => `
      SELECT 'asbuilt_pack' AS type, p.id::text AS id, d.document_name AS code,
             ('Dossier de lot · V' || p.version::text) AS label, p.status::text AS status,
             p.generated_at::text AS date, l.lot_code AS context,
             CASE WHEN ${m("d.document_name")} = $2 THEN 0 ELSE 1 END AS rank
        FROM public.asbuilt_pack_versions p
        JOIN public.documents_clients d ON d.id=p.pdf_document_id
        JOIN public.lots l ON l.id=p.lot_fg_id
       WHERE p.status='GENERATED' AND ${m("d.document_name")} LIKE $1
       ORDER BY rank, p.generated_at DESC, p.id
       LIMIT 25`,
  },
  {
    type: "facture",
    sql: (m) => `
      SELECT 'facture' AS type, f.id::text AS id, f.legal_number AS code,
             ('Facture ' || f.legal_number) AS label, f.document_status AS status,
             f.date_emission::text AS date, NULL::text AS context,
             CASE WHEN ${m("f.legal_number")} = $2 THEN 0 ELSE 1 END AS rank
        FROM public.facture f
       WHERE f.document_status = 'ISSUED' AND f.legal_number IS NOT NULL
         AND ${m("f.legal_number")} LIKE $1
       ORDER BY rank, f.date_emission DESC, f.id DESC
       LIMIT 25`,
  },
  {
    type: "devis",
    sql: (m) => `
      SELECT 'devis' AS type, d.id::text AS id, d.numero AS code,
             COALESCE(c.company_name, d.numero) AS label,
             d.statut::text AS status, d.date_creation::text AS date,
             NULL::text AS context,
             CASE WHEN ${m("d.numero")} = $2 THEN 0 ELSE 1 END AS rank
        FROM public.devis d
        LEFT JOIN public.clients c ON c.client_id = d.client_id
       WHERE ${m("d.numero")} LIKE $1
       ORDER BY rank, d.date_creation DESC
       LIMIT 25`,
  },
];

// A numbered receipt bag remains traceable after shipment. It describes
// the original split and never authorizes a current pick or a reprint.
async function findReceiptBag(lotCode: string, position: number): Promise<Row | null> {
  const { rows } = await pool.query<{
    id: string; code: string; label: string; status: string; date: string;
    quantity: number; batches: unknown; posted: boolean
  }>(`
    SELECT l.id::text AS id, l.lot_code AS code,
           COALESCE(a.designation, a.code, l.lot_code) AS label, l.lot_status AS status,
           COALESCE(l.manufactured_at::text, l.received_at::text) AS date,
           r.qty_ok::float8 AS quantity, r.result_payload->'label_batches' AS batches,
           (m.status='POSTED' AND m.movement_type='IN' AND m.qty=r.qty_ok
             AND NOT EXISTS (SELECT 1 FROM public.stock_movements undo
               WHERE undo.reversal_of_id=m.id AND undo.status='POSTED')) AS posted
      FROM public.lots l
      JOIN public.of_receipts r ON r.lot_id=l.id
      LEFT JOIN public.stock_movements m ON m.id=r.stock_movement_id
      LEFT JOIN public.articles a ON a.id=l.article_id
     WHERE l.lot_code=$1
     LIMIT 2`, [lotCode])
  if (rows.length !== 1 || !rows[0].posted) return null
  const {id, code, label, status, date, quantity, batches} = rows[0]
  const bag = receiptBagAt(batches, quantity, position)
  if (!bag) return null
  const lane = bag.lane && { FREE:"Stock libre", DELIVERY:"Livraison", ASSEMBLY:"Assemblage" }[bag.lane]
  const context = ["Sachet " + position, bag.pieces + (bag.pieces > 1 ? " pièces" : " pièce"), lane && lane + " à l’entrée"].filter(Boolean).join(" · ")
  return {type:"lot", id, code, label, status, date, context, rank:0, matched_bag_code:code+"-"+position}
}

export type SearchParams = {
  includeInvoices?: boolean;
  documentParents?: DocumentParents;
  term: string;
  caps: TraceabilityCapabilitySet;
  types: ReadonlySet<TraceabilityNodeType> | null;
  limit: number;
  offset: number;
};

export type SearchResult = {
  hits: TraceabilitySearchHit[];
  has_more: boolean;
  partial?: boolean;
  searched_types: TraceabilityNodeType[];
};

export async function repoSearchTraceability(params: SearchParams): Promise<SearchResult> {
  const term = normalizeSearchTerm(params.term);
  if (term.length < 2) return { hits: [], has_more: false, searched_types: [] };

  const useUnaccent = await hasUnaccent();
  const match = (col: string) =>
    useUnaccent ? `unaccent(lower(${col}))` : `lower(${col})`;

  const branches = BRANCHES.filter((b) => {
    if (!nodeTypeIsVisible(params.caps, b.type)) return false;
    if (b.type === "material_bar" && !/^(?:(?:MP-)?\d{4,}-[1-9]\d*|BAR-\d{6,18})$/i.test(term)) return false;
    if (b.type === "asbuilt_pack" && !params.caps.asbuilt_download) return false;
    if (b.type === "facture" && !params.includeInvoices) return false;
    if (params.types && !params.types.has(b.type)) return false;
    return true;
  });

  const withDocuments = Boolean(params.documentParents?.size && nodeTypeIsVisible(params.caps,"document")
    && (!params.types || params.types.has("document")));

  const normalized = term.toLowerCase();
  const like = `%${normalized.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;

  // One query when every source is available. If an optional relation, column
  // or grant is missing, isolate only the offending branches. Never broaden
  // the authorized type list or trust an empty result from a failed UNION.
  const rows: Row[] = [];
  const searched: TraceabilityNodeType[] = [];
  async function search(group: SearchBranch[]): Promise<void> {
    if (!group.length) return;
    const sql = group.map(branch => `(${branch.sql(match)})`).join("\n UNION ALL \n");
    try {
      const result = await pool.query(sql, [like, normalized]);
      rows.push(...(result?.rows ?? []));
      searched.push(...group.map(branch => branch.type));
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code !== "42P01" && code !== "42501" && code !== "42703") throw error;
      if (group.length === 1) return;
      const middle = Math.floor(group.length / 2);
      await search(group.slice(0, middle));
      await search(group.slice(middle));
    }
  }
  await search(branches);
  const bagNumber = /^(LOT-[0-9]{4}-[0-9]{6,12})-([1-9][0-9]{0,8})$/.exec(term.toUpperCase())
  let bagUnavailable = false
  if (bagNumber && searched.includes("lot") &&
      !rows.some(row => row.type === "lot" && str(row.code)?.toLowerCase() === normalized)) {
    try {
      const match = await findReceiptBag(bagNumber[1], Number(bagNumber[2]))
      if (match) {
        const previous = rows.findIndex(row => row.type === "lot" && row.id === match.id)
        if (previous < 0) rows.push(match)
        else rows[previous] = match
      }
    } catch (error) {
      if (!["42P01","42501","42703"].includes((error as {code?:string}).code ?? "")) throw error
      bagUnavailable = true
    }
  }

  const all: TraceabilitySearchHit[] = [];
  if (withDocuments && params.documentParents) {
    for (const found of await visibleDocumentByCode(term,params.documentParents)) {
      const {node_id,type,type_label,family,id,code,label,status,date,route} = found;
      all.push({node_id,type,type_label,family,id,code,label,status,date,route,context:null});
    }
  }
  const exactLots = new Set<string>();
  for (const row of rows) {
    const type = str(row.type) as TraceabilityNodeType | null;
    const id = str(row.id);
    if (!type || !id) continue;
    if (type==="lot" && Number(row.rank)===0) exactLots.add(id);
    const ref = { type, id };
    all.push({
      node_id: nodeKey(ref),
      type,
      type_label: NODE_TYPE_LABELS[type] ?? type,
      family: NODE_TYPE_FAMILY[type] ?? "preuve",
      id,
      code: str(row.code) ?? id,
      label: str(row.label) ?? str(row.code) ?? (NODE_TYPE_LABELS[type] ?? type),
      status: str(row.status),
      date: iso(row.date),
      context: str(row.context),
      ...(typeof row.matched_bag_code === "string" && {matched_bag_code:row.matched_bag_code}),
      route: authoritativeRoute(ref),
    });
  }

  // Tri stable : correspondance exacte d'abord, puis code, puis type. Le tri
  // final est fait ici et non en SQL : `UNION ALL` de sous-requêtes ordonnées
  // ne garantit pas d'ordre global, et un `ORDER BY` externe forcerait un tri
  // sur l'ensemble du résultat côté PostgreSQL.
  // A short logistics reference matches both an RF and a BL, and can also
  // occur inside OF-2026-… or LOT-2026-…. Surface both full codes for a
  // human choice without treating the shared suffix as a unique scan.
  const logistics = /^[0-9]{2}-[0-9]{5,19}$/.test(normalized);
  const ofSequence = /^(?:of[- ]?)?0*([1-9][0-9]{0,13})$/.exec(normalized)?.[1];
  const rank = (hit: (typeof all)[number]) => {
    const code = hit.code.toLowerCase();
    if (code === normalized || hit.type === "material_bar" || (hit.type === "lot" && exactLots.has(hit.id))) return 0;
    if (ofSequence && hit.type === "of" && /^of-[0-9]{4}-0*([1-9][0-9]*)$/.exec(code)?.[1] === ofSequence) return 1;
    if (logistics && ((hit.type === "bon_livraison" && code === "bl-" + normalized)
      || (hit.type === "reception_fournisseur" && code === "rf-" + normalized))) return 1;
    return 2;
  };
  all.sort((a, b) => {
    const delta = rank(a) - rank(b);
    if (delta !== 0) return delta;
    // Keep an explicit choice when the same short number exists in multiple years.
    if (ofSequence && a.type === "of" && b.type === "of" && rank(a) === 1) {
      return b.code.slice(3, 7).localeCompare(a.code.slice(3, 7));
    }
    const startsA = a.code.toLowerCase().startsWith(normalized) ? 0 : 1;
    const startsB = b.code.toLowerCase().startsWith(normalized) ? 0 : 1;
    if (startsA !== startsB) return startsA - startsB;
    return a.code.localeCompare(b.code, "fr");
  });

  const page = all.slice(params.offset, params.offset + params.limit);
  return {
    hits: page,
    has_more: all.length > params.offset + params.limit,
    ...((bagUnavailable || searched.length < branches.length) && { partial: true }),
    searched_types: [...searched, ...(withDocuments ? ["document" as const] : [])],
  };
}
