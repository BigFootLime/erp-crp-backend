// Traçabilité industrielle 360 (#142) — expansion de voisinage BATCHÉE.
//
// Contrat : une requête par (type de nœud × famille de relation × direction) et
// par NIVEAU de parcours, jamais une requête par nœud. Le moteur historique
// faisait deux requêtes par nœud visité (`repoListHardNeighbors` +
// `repoListTraceabilityLinks`) : ~240 allers-retours pour 120 nœuds. Ici, une
// chaîne de profondeur 4 coûte ~4 × (nombre de types présents) requêtes.
//
// Règle de preuve : chaque arête déclare `proof_level` et `proof_source`.
// - `proven`   → clé étrangère, mouvement comptabilisé, snapshot, ou
//                enregistrement métier autoritaire.
// - `declared` → référence documentaire libre (`source_document_type` /
//                `source_document_id`), vraie mais non contrainte.
// AUCUNE arête n'est fabriquée par rapprochement de codes, de textes, de dates
// proches ou de quantités supposées.

import { barCutEvidence } from "../domain/bar-cut-evidence";
import { documentLabel } from "../domain/traceability-document-label"
import pool from "../../../config/database";
import { NC_EXIT_JOINS, NC_EXIT_MATCH, SUPPLIER_NC_RECEIPT_JOINS } from "../../receptions/repository/supplier-nc-evidence.sql";

import type { DocumentParents } from "../services/traceability-source-access";
import type { TraceabilityNodeDTO } from "./traceability-hydrate.repository";
import type { NeighborEdge } from "../domain/traceability-graph";
import {
  TRACEABILITY_NODE_TYPES,
  isBigintId,
  isUuid,
  type TraceabilityNodeRef,
  type TraceabilityNodeType,
  type TraceabilityProofLevel,
  type TraceabilityRelationType,
} from "../domain/traceability-model";
import { TRACEABILITY_LIMITS } from "../domain/traceability-policy";

/* -------------------------------------------------------------------------- */
/* Utilitaires                                                                */
/* -------------------------------------------------------------------------- */

type Row = Record<string, unknown>;

function str(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  return s.length ? s : null;
}

function num(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const s = String(value).trim();
  if (!s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toISOString();
}

/**
 * Une table peut ne pas exister sur un environnement qui n'a pas encore reçu le
 * patch (`42P01`) ou ne pas être lisible par le rôle applicatif (`42501`, le
 * piège d'ownership documenté dans le runbook HYPERBOX2). Dans les deux cas la
 * chaîne doit rester lisible : on renvoie zéro voisin pour CETTE famille, on ne
 * renvoie pas une 500 pour tout le graphe. La lacune est ensuite visible dans
 * `coverage`, elle n'est pas masquée.
 */
async function safeQuery(sql: string, params: unknown[]): Promise<Row[]> {
  try {
    const res = await pool.query(sql, params);
    return (res?.rows ?? []) as Row[];
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "42P01" || code === "42501" || code === "42703") return [];
    throw err;
  }
}

const CAP = TRACEABILITY_LIMITS.MAX_NEIGHBORS_PER_NODE * 4;

/** Un type stocké en texte libre par la table historique peut ne plus exister. */
const NODE_TYPE_SET: ReadonlySet<string> = new Set(TRACEABILITY_NODE_TYPES);

type EdgeSpec = {
  direction: NeighborEdge["direction"];
  relation: TraceabilityRelationType;
  fromType: TraceabilityNodeType;
  toType: TraceabilityNodeType;
  proof: TraceabilityProofLevel;
  source: string;
};

/**
 * CONVENTION D'ARÊTE, non négociable pour tout le module :
 * `from` est TOUJOURS l'extrémité AMONT dans le flux industriel, `to`
 * l'extrémité AVAL. Une arête se lit donc toujours dans le sens de la matière,
 * quel que soit le côté par lequel on l'a découverte.
 *
 * Le nœud d'ancrage (celui qu'on était en train de déplier) n'est donc pas
 * toujours `from` : en parcours AMONT c'est `to`. Le moteur le déduit de
 * `direction`, ce qui évite d'inverser les libellés selon le sens de lecture.
 */
function toEdge(spec: EdgeSpec, row: Row): NeighborEdge | null {
  const fromId = str(row.from_id);
  const toId = str(row.to_id);
  if (!fromId || !toId) return null;
  return {
    direction: spec.direction,
    relation: spec.relation,
    from: { type: spec.fromType, id: fromId },
    to: { type: spec.toType, id: toId },
    proof_level: spec.proof,
    proof_source: spec.source,
    effective_at: iso(row.effective_at),
    qty: num(row.qty),
    unit: str(row.unit),
    correlation_id: str(row.correlation_id),
    evidence_ref: str(row.evidence_ref),
    historical_status: str(row.historical_status),
    meta: spec.relation === "BAR_CUT_FOR" ? barCutEvidence(num(row.qty), row.cut_sources) : null,
  };
}

async function edgesFrom(spec: EdgeSpec, sql: string, params: unknown[]): Promise<NeighborEdge[]> {
  const rows = await safeQuery(sql, params);
  const out: NeighborEdge[] = [];
  for (const row of rows) {
    const edge = toEdge(spec, row);
    if (edge) out.push(edge);
  }
  return out;
}

function uuids(ids: string[]): string[] {
  return ids.filter(isUuid);
}

function bigints(ids: string[]): string[] {
  return ids.filter(isBigintId);
}

/* -------------------------------------------------------------------------- */
/* Contexte d'expansion                                                       */
/* -------------------------------------------------------------------------- */

export type NeighborContext = {
  /** Point de départ explicite, y compris pour le dépliage manuel. */
  root?: TraceabilityNodeRef;
  includeInvoices?: boolean;
  documentParents?: DocumentParents;
  documents?: Map<string, TraceabilityNodeDTO>;
  /**
   * Direction qui porte les arêtes LATÉRALES (preuves attachées : contrôles,
   * NC, dérogations, documents). Elles ne sont émises qu'une fois pour ne pas
   * doubler le coût SQL quand l'appelant demande `both`.
   */
  lateralOn: "upstream" | "downstream";
  /** Date de référence : on n'affiche jamais une preuve postérieure à `as_of`. */
  asOf: string | null;
};

/* -------------------------------------------------------------------------- */
/* Expansion par type                                                         */
/* -------------------------------------------------------------------------- */

type Expander = (
  ids: string[],
  direction: "upstream" | "downstream",
  ctx: NeighborContext
) => Promise<NeighborEdge[]>;

/* ------------------------------- LOT -------------------------------------- */

/** Physical identities are never inferred from similar labels or from a lot
 * balance. The two sides of a return must name one another and the exact cut. */
function barLotEdges(ids: string[], direction: "upstream" | "downstream", asOf: string | null) {
  return edgesFrom({direction, relation:"BAR_OF_LOT", fromType:"lot", toType:"material_bar",
    proof:"proven",source:"stock_material_bars.stock_batch_id → stock_batches.lot_id"},
    `SELECT b.lot_id::text AS from_id,bar.id::text AS to_id,bar.id::text AS evidence_ref,
       bar.created_at AS effective_at,bar.initial_length_mm::float8 AS qty,'mm'::text AS unit
     FROM public.stock_material_bars bar JOIN public.stock_batches b ON b.id=bar.stock_batch_id
     WHERE ${direction === "upstream" ? "bar.id" : "b.lot_id"}=ANY($1::uuid[])
       AND ($2::timestamptz IS NULL OR bar.created_at<=$2)
     ORDER BY bar.created_at DESC,bar.id LIMIT ${CAP}`, [ids,asOf]);
}

function barCutEdges(ids: string[], direction: "upstream" | "downstream", asOf: string | null) {
  return edgesFrom({direction, relation:"BAR_CUT_FOR", fromType:"material_bar", toType:"of",
    proof:"proven",source:"stock_material_bar_events.CUT → production_material_debits.command_key"},
    `SELECT ev.bar_id::text AS from_id,d.of_id::text AS to_id,ev.id::text AS evidence_ref,
       ev.created_at AS effective_at,ev.after_state->'sources' AS cut_sources,
       ((ev.before_state->>'remainingMm')::numeric-(ev.after_state->>'remainingMm')::numeric)::float8 AS qty,'mm'::text AS unit
     FROM public.stock_material_bar_events ev
     JOIN public.production_material_debits d ON d.command_key=ev.command_key
     WHERE ev.action='CUT' AND ${direction === "upstream" ? "d.of_id=ANY($1::bigint[])" : "ev.bar_id=ANY($1::uuid[])"}
       AND ($2::timestamptz IS NULL OR ev.created_at<=$2)
       AND NOT EXISTS (SELECT 1 FROM public.production_material_debits c WHERE c.compensates_id=d.id
         AND ($2::timestamptz IS NULL OR c.created_at<=$2))
     ORDER BY ev.created_at DESC,ev.id LIMIT ${CAP}`, [ids,asOf]);
}

function barMoveEdges(ids: string[], direction: "upstream" | "downstream", asOf: string | null) {
  return edgesFrom({direction, relation:"MOVED_BY", fromType:"material_bar", toType:"stock_movement",
    proof:"proven",source:"stock_material_bar_events.MOVE → stock_movements.id"},
    `SELECT ev.bar_id::text AS from_id,sm.id::text AS to_id,ev.id::text AS evidence_ref,
       ev.created_at AS effective_at,(ev.after_state->>'lengthMm')::float8 AS qty,'mm'::text AS unit
     FROM public.stock_material_bar_events ev
     JOIN public.stock_movements sm ON sm.id=ev.command_key AND sm.id=ev.stock_movement_id AND sm.status='POSTED'
     WHERE ev.action='MOVE' AND ${direction === "upstream" ? "ev.command_key" : "ev.bar_id"}=ANY($1::uuid[])
       AND ($2::timestamptz IS NULL OR ev.created_at<=$2)
     ORDER BY ev.created_at DESC,ev.id LIMIT ${CAP}`, [ids,asOf]);
}

const expandMaterialBar: Expander = async (rawIds, direction, {asOf}) => {
  const ids = uuids(rawIds);
  if (!ids.length) return [];
  const lineage = await edgesFrom({ direction,relation:"BAR_REMAINDER",fromType:"material_bar",toType:"material_bar",
    proof:"proven",source:"stock_material_bar_events.CUT · RECONCILE · INITIALIZE" },
    `SELECT parent.bar_id::text AS from_id,child.bar_id::text AS to_id,child.id::text AS evidence_ref,
       child.created_at AS effective_at,(child.after_state->>'returnedMm')::float8 AS qty,'mm'::text AS unit
     FROM public.stock_material_bar_events parent
     JOIN public.stock_material_bar_events child ON child.command_key=parent.command_key AND child.action='INITIALIZE'
       AND child.after_state->>'parentBarId'=parent.bar_id::text AND parent.after_state->>'childBarId'=child.bar_id::text
       AND child.after_state->>'cutEventId'=parent.after_state->>'cutEventId'
     JOIN public.stock_material_bar_events cut ON cut.bar_id=parent.bar_id AND cut.action='CUT'
       AND cut.id::text=parent.after_state->>'cutEventId'
     WHERE parent.action='RECONCILE' AND parent.after_state->>'source'='CUT_REMAINDER'
       AND child.after_state->>'source'='CUT_REMAINDER'
       AND ${direction === "upstream" ? "child.bar_id" : "parent.bar_id"}=ANY($1::uuid[])
       AND ($2::timestamptz IS NULL OR child.created_at<=$2)
     ORDER BY child.created_at DESC,child.id LIMIT ${CAP}`, [ids,asOf]);
  if (direction === "upstream") return [...lineage, ...await barLotEdges(ids,direction,asOf)];
  return [...lineage, ...await barCutEdges(ids,direction,asOf), ...await barMoveEdges(ids,direction,asOf)];
};

// Un mouvement d'entrée alimente le lot. Une sortie ou un transfert porte
// sur un lot existant. Les deux sens d'exploration utilisent la même arête.
function lotMovementEdges(ids: string[], anchor: "lot" | "stock_movement",
                          direction: "upstream" | "downstream", asOf: string | null) {
  const incoming = anchor === "lot" ? direction === "upstream" : direction === "downstream";
  return edgesFrom({
    direction, relation: "MOVED_BY", proof: "proven",
    fromType: incoming ? "stock_movement" : "lot",
    toType: incoming ? "lot" : "stock_movement",
    source: "stock_movement_lines.lot_id",
  }, `SELECT ${incoming ? "sm.id" : "sl.lot_id"}::text AS from_id,
            ${incoming ? "sl.lot_id" : "sm.id"}::text AS to_id,
            sl.qty::float8 AS qty, sl.unite AS unit,
            COALESCE(sm.posted_at, sm.effective_at) AS effective_at,
            sl.id::text AS evidence_ref, sm.status AS historical_status, sm.correlation_id::text AS correlation_id
       FROM public.stock_movement_lines sl
       JOIN public.stock_movements sm ON sm.id = sl.movement_id AND sm.status = 'POSTED'
      WHERE ${anchor === "lot" ? "sl.lot_id" : "sl.movement_id"} = ANY($1::uuid[]) AND sl.lot_id IS NOT NULL
        AND CASE WHEN sm.movement_type IN ('ADJUST','ADJUSTMENT') THEN sl.direction = 'IN'
                 ELSE sm.movement_type = 'IN' END = ${incoming ? "TRUE" : "FALSE"}
        AND ($2::timestamptz IS NULL OR COALESCE(sm.posted_at,sm.effective_at) <= $2::timestamptz)
      ORDER BY COALESCE(sm.posted_at,sm.effective_at) DESC, sl.id
      LIMIT ${CAP}`, [ids, asOf]);
}

const expandLot: Expander = async (rawIds, direction, ctx) => {
  const ids = uuids(rawIds);
  if (!ids.length) return [];
  const asOf = ctx.asOf;
  const out: NeighborEdge[] = [];

  if (direction === "upstream") {
    out.push(
      ...await lotMovementEdges(ids, "lot", direction, asOf),
      // Origine fournisseur : la ligne de réception qui a créé le lot.
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "CREATED_LOT",
          fromType: "reception_ligne",
          toType: "lot",
          proof: "proven",
          source: "reception_fournisseur_lignes.lot_id",
        },
        `SELECT rl.id::text AS from_id, rl.lot_id::text AS to_id,
                rl.qty_received::float8 AS qty, rl.unite AS unit,
                rl.created_at AS effective_at, rl.id::text AS evidence_ref,
                r.status AS historical_status
           FROM public.reception_fournisseur_lignes rl
           JOIN public.receptions_fournisseurs r ON r.id = rl.reception_id
          WHERE rl.lot_id = ANY($1::uuid[])
            AND ($2::timestamptz IS NULL OR rl.created_at <= $2::timestamptz)
          ORDER BY r.reception_date DESC
          LIMIT ${CAP}`,
        [ids, asOf]
      )),
      // Origine production : l'OF qui a déclaré ce lot en sortie.
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "PRODUCED_BY",
          fromType: "of",
          toType: "lot",
          proof: "proven",
          source: "of_output_lots.lot_id",
        },
        `SELECT ool.of_id::text AS from_id, ool.lot_id::text AS to_id,
                ool.qty_ok::float8 AS qty, 'pièce'::text AS unit,
                ool.created_at AS effective_at, ool.id::text AS evidence_ref,
                NULL::text AS historical_status
           FROM public.of_output_lots ool
          WHERE ool.lot_id = ANY($1::uuid[])
            AND ($2::timestamptz IS NULL OR ool.created_at <= $2::timestamptz)
          ORDER BY ool.created_at DESC
          LIMIT ${CAP}`,
        [ids, asOf]
      )),
      // Réception de production : la preuve d'entrée en stock du lot fabriqué.
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "ISSUED_FROM",
          fromType: "of_receipt",
          toType: "lot",
          proof: "proven",
          source: "of_receipts.lot_id",
        },
        `SELECT rc.id::text AS from_id, rc.lot_id::text AS to_id,
                rc.qty_ok::float8 AS qty, 'pièce'::text AS unit,
                rc.created_at AS effective_at, rc.id::text AS evidence_ref,
                rc.quality_status AS historical_status
           FROM public.of_receipts rc
          WHERE rc.lot_id = ANY($1::uuid[])
            AND ($2::timestamptz IS NULL OR rc.created_at <= $2::timestamptz)
          ORDER BY rc.created_at DESC
          LIMIT ${CAP}`,
        [ids, asOf]
      )),
      // Généalogie de lot : split / merge / transformation, déjà normalisée par #225.
      ...(await genealogyEdges(ids, "upstream", asOf)),
      // Article porteur : identité, pas flux — mais indispensable pour lire la chaîne.
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "ARTICLE_OF",
          fromType: "article",
          toType: "lot",
          proof: "proven",
          source: "lots.article_id",
        },
        `SELECT l.article_id::text AS from_id, l.id::text AS to_id,
                NULL::float8 AS qty, a.unite AS unit,
                l.created_at AS effective_at, l.id::text AS evidence_ref,
                l.lot_status AS historical_status
           FROM public.lots l
           JOIN public.articles a ON a.id = l.article_id
          WHERE l.id = ANY($1::uuid[])
          LIMIT ${CAP}`,
        [ids]
      ))
    );
  } else {
    out.push(
      // Consommation matière : le maillon qui manquait à la chaîne.
      ...(await consumptionEdges(ids, "byLot", asOf)),
      ...(await barLotEdges(ids, direction, asOf)),
      // Réservations : engagement du lot vers un OF, une commande ou un BL.
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "RESERVED_FOR",
          fromType: "lot",
          toType: "reservation",
          proof: "proven",
          source: "stock_reservations.lot_id",
        },
        `SELECT r.lot_id::text AS from_id, r.id::text AS to_id,
                r.qty_reserved::float8 AS qty, article.unite AS unit,
                r.created_at AS effective_at, r.id::text AS evidence_ref,
                r.status AS historical_status, r.correlation_id::text AS correlation_id
           FROM public.stock_reservations r
         LEFT JOIN public.articles article ON article.id=r.article_id
          WHERE r.lot_id = ANY($1::uuid[])
            AND ($2::timestamptz IS NULL OR r.created_at <= $2::timestamptz)
          ORDER BY r.created_at DESC
          LIMIT ${CAP}`,
        [ids, asOf]
      )),
      ...await lotMovementEdges(ids, "lot", direction, asOf),
      // Allocation sur une ligne de bon de livraison.
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "ALLOCATED_TO",
          fromType: "lot",
          toType: "bon_livraison_ligne",
          proof: "proven",
          source: "bon_livraison_ligne_allocations.lot_id",
        },
        `SELECT a.lot_id::text AS from_id, a.bon_livraison_ligne_id::text AS to_id,
                a.quantite::float8 AS qty, a.unite AS unit,
                a.created_at AS effective_at, a.id::text AS evidence_ref,
                NULL::text AS historical_status
           FROM public.bon_livraison_ligne_allocations a
          WHERE a.lot_id = ANY($1::uuid[])
            AND ($2::timestamptz IS NULL OR a.created_at <= $2::timestamptz)
          ORDER BY a.created_at DESC
          LIMIT ${CAP}`,
        [ids, asOf]
      )),
      ...(await genealogyEdges(ids, "downstream", asOf))
    );
  }

  if (direction === ctx.lateralOn) {
    out.push(...(await lateralEvidenceForLots(ids, asOf)));
  }

  return out;
};

async function genealogyEdges(
  ids: string[],
  direction: "upstream" | "downstream",
  asOf: string | null
): Promise<NeighborEdge[]> {
  // `stock_lot_genealogy_edges` (#225) est déjà la structure normalisée des
  // fractionnements, fusions et transformations : on la réutilise, on n'en
  // crée pas une seconde.
  const isUp = direction === "upstream";
  const rows = await safeQuery(
    `SELECT g.parent_lot_id::text AS from_id,
            g.child_lot_id::text AS to_id,
            g.operation_type, g.qty_contributed::float8 AS qty, g.unit_code AS unit,
            g.created_at AS effective_at, g.id::text AS evidence_ref,
            g.correlation_id::text AS correlation_id
       FROM public.stock_lot_genealogy_edges g
      WHERE ${isUp ? "g.child_lot_id" : "g.parent_lot_id"} = ANY($1::uuid[])
        AND ($2::timestamptz IS NULL OR g.created_at <= $2::timestamptz)
      ORDER BY g.created_at DESC
      LIMIT ${CAP}`,
    [ids, asOf]
  );

  const relationByOperation: Record<string, TraceabilityRelationType> = {
    SPLIT: "SPLIT_FROM",
    MERGE: "MERGED_FROM",
    TRANSFORM: "TRANSFORMED_FROM",
  };

  const out: NeighborEdge[] = [];
  for (const row of rows) {
    const op = str(row.operation_type) ?? "TRANSFORM";
    const edge = toEdge(
      {
        direction,
        relation: relationByOperation[op] ?? "TRANSFORMED_FROM",
        fromType: "lot",
        toType: "lot",
        proof: "proven",
        source: "stock_lot_genealogy_edges",
      },
      row
    );
    if (edge) {
      edge.correlation_id = str(row.correlation_id);
      edge.meta = { operation_type: op };
      out.push(edge);
    }
  }
  return out;
}

/**
 * Consommation matière — le maillon critique.
 *
 * Trois sources, par ordre décroissant de force de preuve :
 *  1. `of_material_consumptions` : l'enregistrement canonique écrit par
 *     l'automatisation à la comptabilisation d'une sortie (patch #142).
 *  2. `stock_reservations` consommées : FK `of_id` + `lot_id` +
 *     `consumed_stock_movement_id`. Preuve complète, antérieure au patch.
 *  3. Mouvements OUT comptabilisés déclarant `source_document_type = 'OF'` :
 *     référence documentaire libre, donc `declared` et jamais `proven`.
 *
 *  4. Consommation antérieure à la reprise, reliée à un lot physique.
 * Priorité à la consommation par ligne. Les deux autres sources ne justifient
 * que les anciennes sorties sans cette preuve. Une contrepassation reste au
 * journal, sans ajouter deux fois sa quantité au graphe des consommations.
 */
async function consumptionEdges(
  ids: string[],
  by: "byLot" | "byOf",
  asOf: string | null
): Promise<NeighborEdge[]> {
  const out: NeighborEdge[] = [];
  const anchorIsLot = by === "byLot";
  const direction: "upstream" | "downstream" = anchorIsLot ? "downstream" : "upstream";

  // 1) Enregistrement canonique
  out.push(
    ...(await edgesFrom(
      {
        direction,
        relation: "CONSUMED_BY",
        fromType: "lot",
        toType: "of",
        proof: "proven",
        source: "of_material_consumptions",
      },
      `SELECT c.lot_id::text AS from_id,
              c.of_id::text AS to_id,
              c.qty::float8 AS qty, c.unit_code AS unit,
              c.effective_at AS effective_at, c.id::text AS evidence_ref,
              'POSTED' AS historical_status, c.correlation_id::text AS correlation_id
         FROM public.of_material_consumptions c
         LEFT JOIN public.of_material_consumptions undo ON undo.id=c.compensated_by_id AND undo.compensates_id=c.id
        WHERE ${anchorIsLot ? "c.lot_id" : "c.of_id"} = ANY($1::${anchorIsLot ? "uuid" : "bigint"}[])
          AND c.compensates_id IS NULL AND c.source <> 'COMPENSATION'
          AND (c.status='POSTED' OR (c.status='COMPENSATED' AND undo.effective_at>$2::timestamptz))
          AND ($2::timestamptz IS NULL OR c.effective_at <= $2::timestamptz)
        ORDER BY c.effective_at DESC
        LIMIT ${CAP}`,
      [ids, asOf]
    ))
  );

  // 2) Réservation consommée : preuve par clés étrangères
  out.push(
    ...(await edgesFrom(
      {
        direction,
        relation: "CONSUMED_BY",
        fromType: "lot",
        toType: "of",
        proof: "proven",
        source: "stock_reservations.consumed_stock_movement_id",
      },
      `SELECT r.lot_id::text AS from_id,
              r.of_id::text AS to_id,
              COALESCE(NULLIF(r.qty_consumed, 0), r.qty_reserved)::float8 AS qty, article.unite AS unit,
              COALESCE(r.consumed_at, r.updated_at) AS effective_at,
              r.id::text AS evidence_ref, r.status AS historical_status,
              r.correlation_id::text AS correlation_id
         FROM public.stock_reservations r
         LEFT JOIN public.articles article ON article.id=r.article_id
        WHERE ${anchorIsLot ? "r.lot_id" : "r.of_id"} = ANY($1::${anchorIsLot ? "uuid" : "bigint"}[])
          AND r.of_id IS NOT NULL
          AND r.lot_id IS NOT NULL
          AND r.status = 'CONSUMED'
          AND r.consumed_stock_movement_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM public.of_material_consumptions c
             WHERE c.stock_movement_id=r.consumed_stock_movement_id
               AND c.of_id=r.of_id AND c.lot_id=r.lot_id AND c.article_id=r.article_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM public.stock_movements reversed
             WHERE reversed.reversal_of_id=r.consumed_stock_movement_id AND reversed.status='POSTED'
               AND ($2::timestamptz IS NULL OR COALESCE(reversed.posted_at,reversed.effective_at)<=$2::timestamptz)
          )
          AND ($2::timestamptz IS NULL OR COALESCE(r.consumed_at, r.updated_at) <= $2::timestamptz)
        ORDER BY COALESCE(r.consumed_at, r.updated_at) DESC
        LIMIT ${CAP}`,
      [ids, asOf]
    ))
  );

  // A cutover is evidence of earlier consumption, never a new stock posting.
  // Never infer a lot from a heat number, an article or a free-text reference.
  out.push(...await edgesFrom({
    direction, relation: "CONSUMED_BY", fromType: "lot", toType: "of", proof: "proven",
    source: "Reprise d’encours · consommation matière",
  }, `SELECT line.physical_lot_id::text AS from_id, binding.of_id::text AS to_id,
           binding.quantity_consumed::float8 AS qty, line.unit,
           GREATEST(binding.created_at, line.created_at, resume.created_at) AS effective_at,
           binding.id::text AS evidence_ref, 'CUTOVER_OPENING' AS historical_status
      FROM public.data_cutover_wip_material_opening_bindings binding
      JOIN public.data_cutover_wip_material_checkpoint_lines line ON line.checkpoint_id=binding.checkpoint_id
        AND line.technical_purchase_id=binding.technical_purchase_id AND binding.quantity_consumed=line.quantity_consumed
      JOIN public.data_cutover_wip_resumptions resume ON resume.of_id=binding.of_id
        AND resume.material_checkpoint_id=binding.checkpoint_id
      JOIN public.lots lot ON lot.id=line.physical_lot_id AND lot.article_id=line.article_id
     WHERE ${anchorIsLot ? "line.physical_lot_id = ANY($1::uuid[])" : "binding.of_id = ANY($1::bigint[])"}
       AND binding.quantity_consumed > 0
       AND ($2::timestamptz IS NULL OR GREATEST(binding.created_at, line.created_at, resume.created_at) <= $2::timestamptz)
     ORDER BY effective_at DESC, binding.id LIMIT ${CAP}`, [ids, asOf]));

  // 3) Sortie comptabilisée déclarant un OF : `declared`, jamais `proven`.
  out.push(
    ...(await edgesFrom(
      {
        direction,
        relation: "CONSUMED_BY",
        fromType: "lot",
        toType: "of",
        proof: "declared",
        source: "stock_movements.source_document_type='OF'",
      },
      `SELECT sl.lot_id::text AS from_id,
              sm.source_document_id AS to_id,
              sl.qty::float8 AS qty, sl.unite AS unit,
              COALESCE(sm.posted_at, sm.effective_at) AS effective_at,
              sl.id::text AS evidence_ref, sm.status AS historical_status,
              sm.correlation_id::text AS correlation_id
         FROM public.stock_movements sm
         JOIN public.stock_movement_lines sl ON sl.movement_id = sm.id
        WHERE sm.status = 'POSTED'
          AND sm.source_document_type = 'OF'
          AND sm.movement_type = 'OUT' AND sm.reversal_of_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM public.stock_movements reversed
             WHERE reversed.reversal_of_id=sm.id AND reversed.status='POSTED'
               AND ($2::timestamptz IS NULL OR COALESCE(reversed.posted_at, reversed.effective_at)<=$2::timestamptz)
          )
          AND sm.source_document_id ~ '^[0-9]{1,18}$'
          AND sl.lot_id IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM public.of_material_consumptions c WHERE c.stock_movement_line_id=sl.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM public.stock_reservations r
             WHERE r.consumed_stock_movement_id=sm.id AND r.status='CONSUMED' AND r.lot_id=sl.lot_id
               AND r.article_id=sl.article_id AND r.of_id IS NOT NULL
          )
          AND ${anchorIsLot ? "sl.lot_id = ANY($1::uuid[])" : "sm.source_document_id = ANY($1::text[])"}
          AND ($2::timestamptz IS NULL OR COALESCE(sm.posted_at, sm.effective_at) <= $2::timestamptz)
        ORDER BY COALESCE(sm.posted_at, sm.effective_at) DESC
        LIMIT ${CAP}`,
      [ids, asOf]
    ))
  );

  return out;
}

async function lateralEvidenceForLots(ids: string[], asOf: string | null): Promise<NeighborEdge[]> {
  const out: NeighborEdge[] = [];
  out.push(
    ...(await edgesFrom(
      {
        direction: "lateral",
        relation: "CONTROLLED_BY",
        fromType: "lot",
        toType: "quality_control",
        proof: "proven",
        source: "quality_control.lot_id",
      },
      `SELECT qc.lot_id::text AS from_id, qc.id::text AS to_id,
              qc.qty_controlled::float8 AS qty, qc.unite AS unit,
              qc.control_date AS effective_at, qc.id::text AS evidence_ref,
              qc.status::text AS historical_status, qc.correlation_id::text AS correlation_id
         FROM public.quality_control qc
        WHERE qc.lot_id = ANY($1::uuid[])
          AND ($2::timestamptz IS NULL OR qc.control_date <= $2::timestamptz)
        ORDER BY qc.control_date DESC
        LIMIT ${CAP}`,
      [ids, asOf]
    )),
    ...(await edgesFrom(
      {
        direction: "lateral",
        relation: "AFFECTED_BY_NC",
        fromType: "lot",
        toType: "non_conformity",
        proof: "proven",
        source: "non_conformity.lot_id",
      },
      `SELECT nc.lot_id::text AS from_id, nc.id::text AS to_id,
              nc.qty::float8 AS qty, nc.unite AS unit,
              nc.detection_date AS effective_at, nc.id::text AS evidence_ref,
              nc.status::text AS historical_status, nc.correlation_id::text AS correlation_id
         FROM public.non_conformity nc
        WHERE nc.lot_id = ANY($1::uuid[])
          AND ($2::timestamptz IS NULL OR nc.detection_date <= $2::timestamptz)
        ORDER BY nc.detection_date DESC
        LIMIT ${CAP}`,
      [ids, asOf]
    )),
    ...(await edgesFrom(
      {
        direction: "lateral",
        relation: "COVERED_BY_DEROGATION",
        fromType: "lot",
        toType: "derogation",
        proof: "proven",
        source: "quality_derogation.lot_id",
      },
      `SELECT d.lot_id::text AS from_id, d.id::text AS to_id,
              d.max_qty::float8 AS qty, d.unite AS unit,
              d.approved_at AS effective_at, d.id::text AS evidence_ref,
              d.status AS historical_status, d.correlation_id::text AS correlation_id
         FROM public.quality_derogation d
        WHERE d.lot_id = ANY($1::uuid[])
        ORDER BY d.created_at DESC
        LIMIT ${CAP}`,
      [ids]
    )),
    ...(await edgesFrom(
      {
        direction: "lateral",
        relation: "DOCUMENTED_BY",
        fromType: "lot",
        toType: "asbuilt_pack",
        proof: "proven",
        source: "asbuilt_pack_versions.lot_fg_id",
      },
      `SELECT p.lot_fg_id::text AS from_id, p.id::text AS to_id,
              NULL::float8 AS qty, NULL::text AS unit,
              p.generated_at AS effective_at, p.id::text AS evidence_ref,
              p.status AS historical_status
         FROM public.asbuilt_pack_versions p
        WHERE p.lot_fg_id = ANY($1::uuid[])
          AND ($2::timestamptz IS NULL OR p.generated_at <= $2::timestamptz)
        ORDER BY p.version DESC
        LIMIT ${CAP}`,
      [ids, asOf]
    ))
  );
  return out;
}

/* -------------------------------- OF -------------------------------------- */

// A pair is a scheduling relationship until an operator confirms separation.
// Give each side a stable direction, and expose physical quantity only from
// the immutable release. Never infer a common OF from similar part codes.
async function symmetricFinishingEdges(ids: string[], direction: "upstream" | "downstream", asOf: string | null) {
  const selector = direction === "upstream" ? "finish.of_id" : "common.of_id";
  const rows = await safeQuery(
    `SELECT common.of_id::text AS from_id, finish.of_id::text AS to_id, finish.member_role,
            pair.id::text AS evidence_ref, COALESCE(release.created_at,pair.created_at) AS effective_at,
            release.quantity AS qty, CASE WHEN release.quantity IS NOT NULL THEN 'pièce' END AS unit
       FROM public.of_symmetric_split_members common
       JOIN public.of_symmetric_splits pair ON pair.id=common.split_id
       JOIN public.of_symmetric_split_members finish ON finish.split_id=pair.id AND finish.member_role IN ('LEFT','RIGHT')
       LEFT JOIN public.of_symmetric_split_releases release ON release.split_id=pair.id
         AND ($2::timestamptz IS NULL OR release.created_at <= $2)
      WHERE common.member_role='COMMON' AND ${selector}=ANY($1::bigint[])
        AND ($2::timestamptz IS NULL OR pair.created_at <= $2)
      ORDER BY common.of_id, finish.member_role
      LIMIT ${CAP}`,
    [ids,asOf],
  );
  const out: NeighborEdge[]=[];
  for (const row of rows) {
    const left = row.member_role === "LEFT";
    const separated = Number(row.qty) > 0;
    const edge = toEdge({
      direction, fromType:"of", toType:"of", proof:"proven",
      relation: separated ? (left ? "SEPARATED_LEFT" : "SEPARATED_RIGHT") : (left ? "PAIRED_LEFT" : "PAIRED_RIGHT"),
      source: separated ? "of_symmetric_split_releases.split_id" : "of_symmetric_split_members.split_id",
    },row);
    if(edge) out.push(edge);
  }
  return out;
}

/** The association alone is a preparation decision. Only net releases from
 * the actual debit prove a physical origin, including for a historical view. */
async function sharedBlankEdges(ids: string[], direction: "upstream" | "downstream", asOf: string | null) {
  const selector = direction === "upstream" ? "g.additional_of_id" : "g.base_of_id";
  const rows = await safeQuery(
    `SELECT g.base_of_id::text AS from_id, g.additional_of_id::text AS to_id,
            g.id::text AS evidence_ref, COALESCE(net.effective_at,g.created_at) AS effective_at,
            CASE WHEN net.qty>0 THEN net.qty END AS qty,
            CASE WHEN net.qty>0 THEN 'brut' END AS unit
       FROM public.production_machining_groups g
       LEFT JOIN LATERAL (
         SELECT SUM(CASE e.action WHEN 'RELEASE' THEN e.quantity WHEN 'RETURN' THEN -e.quantity ELSE 0 END) AS qty,
                MAX(e.created_at) AS effective_at
           FROM public.production_transfer_batches t
           JOIN public.production_material_debits d ON d.id=t.material_debit_id AND d.of_id=g.base_of_id
             AND d.operation_id=t.operation_id AND d.compensates_id IS NULL
           JOIN public.production_material_transfer_events e ON e.transfer_id=t.id
          WHERE t.operation_id=(g.evidence #>> '{shared_blank,source_cut}')::uuid
            AND t.successor_operation_id=(g.evidence #>> '{shared_blank,source_operation}')::uuid
            AND ($2::timestamptz IS NULL OR e.created_at<=$2)
            AND NOT EXISTS(SELECT 1 FROM public.production_material_debits undo
              WHERE undo.compensates_id=d.id AND ($2::timestamptz IS NULL OR undo.created_at<=$2))
       ) net ON true
      WHERE ${selector}=ANY($1::bigint[]) AND g.evidence->>'mode' IN ('SHARED_CYCLE','SEPARATE_RUNS')
        AND ($2::timestamptz IS NULL OR g.created_at<=$2)
        AND (g.unlinked_at IS NULL OR g.unlinked_at>$2)
      ORDER BY g.base_of_id,g.additional_of_id
      LIMIT ${CAP}`,
    [ids,asOf],
  );
  const out: NeighborEdge[] = [];
  for (const row of rows) {
    const released = Number(row.qty) > 0;
    const edge = toEdge({
      direction, fromType: "of", toType: "of", proof: "proven",
      relation: released ? "SHARED_BLANK_TRANSFER" : "SHARED_BLANK_PLANNED",
      source: released ? "production_material_transfer_events.transfer_id" : "production_machining_groups.id",
    }, row);
    if (edge) out.push(edge);
  }
  return out;
}

const expandOf: Expander = async (rawIds, direction, ctx) => {
  const ids = bigints(rawIds);
  if (!ids.length) return [];
  const asOf = ctx.asOf;
  const out: NeighborEdge[] = await symmetricFinishingEdges(ids, direction, asOf);
  out.push(...await sharedBlankEdges(ids, direction, asOf));

  if (direction === "upstream") {
    out.push(
      ...(await consumptionEdges(ids, "byOf", asOf)),
      ...(await consumableEdges(ids,"of",direction,asOf)),
      ...(await barCutEdges(ids, direction, asOf)),
      ...(await plannedSupplyEdges(ids, direction, ctx)),
      // OF parent : arborescence récursive (#170).
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "CHILD_OF",
          fromType: "of",
          toType: "of",
          proof: "proven",
          source: "ordres_fabrication.parent_of_id",
        },
        `SELECT o.parent_of_id::text AS from_id, o.id::text AS to_id,
                o.quantity_per_parent::float8 AS qty, 'pièce par ensemble'::text AS unit,
                o.created_at AS effective_at, o.id::text AS evidence_ref,
                o.statut::text AS historical_status
           FROM public.ordres_fabrication o
          WHERE o.id = ANY($1::bigint[]) AND o.parent_of_id IS NOT NULL
          LIMIT ${CAP}`,
        [ids]
      )),
      // Version technique FIGÉE sur l'OF (pas la version courante de la pièce).
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "USES_VERSION",
          fromType: "piece_version",
          toType: "of",
          proof: "proven",
          source: "of_technical_snapshots.piece_technique_version_id",
        },
        `SELECT s.piece_technique_version_id::text AS from_id, s.of_id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                s.created_at AS effective_at, s.snapshot_sha256 AS evidence_ref,
                NULL::text AS historical_status
           FROM public.of_technical_snapshots s
          WHERE s.of_id = ANY($1::bigint[])
            AND ($2::timestamptz IS NULL OR s.created_at <= $2::timestamptz)
          LIMIT ${CAP}`,
        [ids, asOf]
      )),
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "BELONGS_TO_AFFAIRE",
          fromType: "affaire",
          toType: "of",
          proof: "proven",
          source: "ordres_fabrication.affaire_id",
        },
        `SELECT o.affaire_id::text AS from_id, o.id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                o.created_at AS effective_at, o.id::text AS evidence_ref,
                o.statut::text AS historical_status
           FROM public.ordres_fabrication o
          WHERE o.id = ANY($1::bigint[]) AND o.affaire_id IS NOT NULL
          LIMIT ${CAP}`,
        [ids]
      )),
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "ORDER_LINE_OF",
          fromType: "commande",
          toType: "of",
          proof: "proven",
          source: "ordres_fabrication.commande_id",
        },
        `SELECT o.commande_id::text AS from_id, o.id::text AS to_id,
                o.quantite_lancee::float8 AS qty, 'pièce'::text AS unit,
                o.created_at AS effective_at, o.id::text AS evidence_ref,
                o.statut::text AS historical_status
           FROM public.ordres_fabrication o
          WHERE o.id = ANY($1::bigint[]) AND o.commande_id IS NOT NULL
          LIMIT ${CAP}`,
        [ids]
      ))
    );
  } else {
    out.push(
      // Lots fabriqués.
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "PRODUCED_BY",
          fromType: "of",
          toType: "lot",
          proof: "proven",
          source: "of_output_lots.of_id",
        },
        `SELECT ool.of_id::text AS from_id, ool.lot_id::text AS to_id,
                ool.qty_ok::float8 AS qty, 'pièce'::text AS unit,
                ool.created_at AS effective_at, ool.id::text AS evidence_ref,
                NULL::text AS historical_status
           FROM public.of_output_lots ool
          WHERE ool.of_id = ANY($1::bigint[])
            AND ($2::timestamptz IS NULL OR ool.created_at <= $2::timestamptz)
          ORDER BY ool.created_at DESC
          LIMIT ${CAP}`,
        [ids, asOf]
      )),
      // Réceptions de production.
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "ISSUED_FROM",
          fromType: "of",
          toType: "of_receipt",
          proof: "proven",
          source: "of_receipts.of_id",
        },
        `SELECT rc.of_id::text AS from_id, rc.id::text AS to_id,
                rc.qty_ok::float8 AS qty, 'pièce'::text AS unit,
                rc.created_at AS effective_at, rc.id::text AS evidence_ref,
                rc.quality_status AS historical_status
           FROM public.of_receipts rc
          WHERE rc.of_id = ANY($1::bigint[])
            AND ($2::timestamptz IS NULL OR rc.created_at <= $2::timestamptz)
          ORDER BY rc.created_at DESC
          LIMIT ${CAP}`,
        [ids, asOf]
      )),
      // OF enfants.
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "CHILD_OF",
          fromType: "of",
          toType: "of",
          proof: "proven",
          source: "ordres_fabrication.parent_of_id",
        },
        `SELECT o.parent_of_id::text AS from_id, o.id::text AS to_id,
                o.quantity_per_parent::float8 AS qty, 'pièce par ensemble'::text AS unit,
                o.created_at AS effective_at, o.id::text AS evidence_ref,
                o.statut::text AS historical_status
           FROM public.ordres_fabrication o
          WHERE o.parent_of_id = ANY($1::bigint[])
          ORDER BY o.id ASC
          LIMIT ${CAP}`,
        [ids]
      )),
      // op.qte est un facteur de calcul de gamme, pas un nombre de pièces produites.
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "OF_OPERATION_OF",
          fromType: "of",
          toType: "of_operation",
          proof: "proven",
          source: "of_operations.of_id",
        },
        `SELECT op.of_id::text AS from_id, op.id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                COALESCE(op.started_at, op.created_at) AS effective_at,
                op.id::text AS evidence_ref, op.status::text AS historical_status
           FROM public.of_operations op
          WHERE op.of_id = ANY($1::bigint[])
          ORDER BY op.phase ASC
          LIMIT ${CAP}`,
        [ids]
      ))
    );
  }

  if (direction === ctx.lateralOn) {
    out.push(
      ...(await edgesFrom(
        {
          direction: "lateral",
          relation: "CONTROLLED_BY",
          fromType: "of",
          toType: "quality_control",
          proof: "proven",
          source: "quality_control.of_id",
        },
        `SELECT qc.of_id::text AS from_id, qc.id::text AS to_id,
                qc.qty_controlled::float8 AS qty, qc.unite AS unit,
                qc.control_date AS effective_at, qc.id::text AS evidence_ref,
                qc.status::text AS historical_status
           FROM public.quality_control qc
          WHERE qc.of_id = ANY($1::bigint[])
            AND ($2::timestamptz IS NULL OR qc.control_date <= $2::timestamptz)
          ORDER BY qc.control_date DESC
          LIMIT ${CAP}`,
        [ids, asOf]
      )),
      ...(await edgesFrom(
        {
          direction: "lateral",
          relation: "AFFECTED_BY_NC",
          fromType: "of",
          toType: "non_conformity",
          proof: "proven",
          source: "non_conformity.of_id",
        },
        `SELECT nc.of_id::text AS from_id, nc.id::text AS to_id,
                nc.qty::float8 AS qty, nc.unite AS unit,
                nc.detection_date AS effective_at, nc.id::text AS evidence_ref,
                nc.status::text AS historical_status
           FROM public.non_conformity nc
          WHERE nc.of_id = ANY($1::bigint[])
            AND ($2::timestamptz IS NULL OR nc.detection_date <= $2::timestamptz)
          ORDER BY nc.detection_date DESC
          LIMIT ${CAP}`,
        [ids, asOf]
      )),
      ...(await edgesFrom(
        {
          direction: "lateral",
          relation: "COVERED_BY_DEROGATION",
          fromType: "of",
          toType: "derogation",
          proof: "proven",
          source: "quality_derogation.of_id",
        },
        `SELECT d.of_id::text AS from_id, d.id::text AS to_id,
                d.max_qty::float8 AS qty, d.unite AS unit,
                d.approved_at AS effective_at, d.id::text AS evidence_ref,
                d.status AS historical_status
           FROM public.quality_derogation d
          WHERE d.of_id = ANY($1::bigint[])
          ORDER BY d.created_at DESC
          LIMIT ${CAP}`,
        [ids]
      ))
    );
  }

  return out;
};

/* --------------------------- OF OPERATION --------------------------------- */

const expandOfOperation: Expander = async (rawIds, direction, ctx) => {
  const ids = uuids(rawIds);
  if (!ids.length) return [];
  const out: NeighborEdge[] = [];

  if (direction === "upstream") {
    out.push(
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "OF_OPERATION_OF",
          fromType: "of",
          toType: "of_operation",
          proof: "proven",
          source: "of_operations.of_id",
        },
        `SELECT op.of_id::text AS from_id, op.id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                COALESCE(op.started_at, op.created_at) AS effective_at,
                op.id::text AS evidence_ref, op.status::text AS historical_status
           FROM public.of_operations op
          WHERE op.id = ANY($1::uuid[])
          LIMIT ${CAP}`,
        [ids]
      ))
    );
  } else {
    out.push(
      // Machine réellement affectée à l'opération.
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "ASSIGNED_TO",
          fromType: "of_operation",
          toType: "machine",
          proof: "proven",
          source: "of_operations.machine_id",
        },
        `SELECT op.id::text AS from_id, op.machine_id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                COALESCE(op.started_at, op.created_at) AS effective_at,
                op.id::text AS evidence_ref, op.status::text AS historical_status
           FROM public.of_operations op
          WHERE op.id = ANY($1::uuid[]) AND op.machine_id IS NOT NULL
          LIMIT ${CAP}`,
        [ids]
      )),
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "ASSIGNED_TO",
          fromType: "of_operation",
          toType: "poste",
          proof: "proven",
          source: "of_operations.poste_id",
        },
        `SELECT op.id::text AS from_id, op.poste_id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                COALESCE(op.started_at, op.created_at) AS effective_at,
                op.id::text AS evidence_ref, op.status::text AS historical_status
           FROM public.of_operations op
          WHERE op.id = ANY($1::uuid[]) AND op.poste_id IS NOT NULL
          LIMIT ${CAP}`,
        [ids]
      )),
      // Pointages rattachés à l'opération.
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "CLOCKED_IN",
          fromType: "of_operation",
          toType: "pointage",
          proof: "proven",
          source: "production_pointages.operation_id",
        },
        `SELECT p.operation_id::text AS from_id, p.id::text AS to_id,
                p.duration_minutes::float8 AS qty, 'min'::text AS unit,
                p.start_ts AS effective_at, p.id::text AS evidence_ref,
                p.status::text AS historical_status
           FROM public.production_pointages p
          WHERE p.operation_id = ANY($1::uuid[])
            AND p.status <> 'CANCELLED'
            AND ($2::timestamptz IS NULL OR p.start_ts <= $2::timestamptz)
          ORDER BY p.start_ts DESC
          LIMIT ${CAP}`,
        [ids, ctx.asOf]
      ))
    );
  }

  if (direction === ctx.lateralOn) {
    out.push(
      ...(await edgesFrom(
        {
          direction: "lateral",
          relation: "CONTROLLED_BY",
          fromType: "of_operation",
          toType: "quality_control",
          proof: "proven",
          source: "quality_control.operation_id",
        },
        `SELECT qc.operation_id::text AS from_id, qc.id::text AS to_id,
                qc.qty_controlled::float8 AS qty, qc.unite AS unit,
                qc.control_date AS effective_at, qc.id::text AS evidence_ref,
                qc.status::text AS historical_status
           FROM public.quality_control qc
          WHERE qc.operation_id = ANY($1::uuid[])
          ORDER BY qc.control_date DESC
          LIMIT ${CAP}`,
        [ids]
      )),
      ...(await edgesFrom(
        {
          direction: "lateral",
          relation: "AFFECTED_BY_NC",
          fromType: "of_operation",
          toType: "non_conformity",
          proof: "proven",
          source: "non_conformity.of_operation_id",
        },
        `SELECT nc.of_operation_id::text AS from_id, nc.id::text AS to_id,
                nc.qty::float8 AS qty, nc.unite AS unit,
                nc.detection_date AS effective_at, nc.id::text AS evidence_ref,
                nc.status::text AS historical_status
           FROM public.non_conformity nc
          WHERE nc.of_operation_id = ANY($1::uuid[])
          ORDER BY nc.detection_date DESC
          LIMIT ${CAP}`,
        [ids]
      ))
    );
  }

  return out;
};

/* ------------------------------ POINTAGE ---------------------------------- */

const expandPointage: Expander = async (rawIds, direction) => {
  const ids = uuids(rawIds);
  if (!ids.length || direction !== "downstream") return [];
  // La machine réellement utilisée pour CE pointage peut différer de celle
  // planifiée sur l'opération : c'est le pointage qui fait foi.
  return edgesFrom(
    {
      direction: "downstream",
      relation: "EXECUTED_ON",
      fromType: "pointage",
      toType: "machine",
      proof: "proven",
      source: "production_pointages.machine_id",
    },
    `SELECT p.id::text AS from_id, p.machine_id::text AS to_id,
            p.duration_minutes::float8 AS qty, 'min'::text AS unit,
            p.start_ts AS effective_at, p.id::text AS evidence_ref,
            p.status::text AS historical_status
       FROM public.production_pointages p
      WHERE p.id = ANY($1::uuid[]) AND p.machine_id IS NOT NULL
      LIMIT ${CAP}`,
    [ids]
  );
};

/* ---------------------------- OF RECEIPT ---------------------------------- */

const expandOfReceipt: Expander = async (rawIds, direction) => {
  const ids = uuids(rawIds);
  if (!ids.length) return [];

  if (direction === "downstream") {
    return [
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "MOVED_BY",
          fromType: "of_receipt",
          toType: "stock_movement",
          proof: "proven",
          source: "of_receipts.stock_movement_id",
        },
        `SELECT rc.id::text AS from_id, rc.stock_movement_id::text AS to_id,
                rc.qty_ok::float8 AS qty, 'pièce'::text AS unit,
                rc.created_at AS effective_at, rc.id::text AS evidence_ref,
                rc.quality_status AS historical_status
           FROM public.of_receipts rc
          WHERE rc.id = ANY($1::uuid[])
          LIMIT ${CAP}`,
        [ids]
      )),
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "CREATED_LOT",
          fromType: "of_receipt",
          toType: "lot",
          proof: "proven",
          source: "of_receipts.lot_id",
        },
        `SELECT rc.id::text AS from_id, rc.lot_id::text AS to_id,
                rc.qty_ok::float8 AS qty, 'pièce'::text AS unit,
                rc.created_at AS effective_at, rc.id::text AS evidence_ref,
                rc.quality_status AS historical_status
           FROM public.of_receipts rc
          WHERE rc.id = ANY($1::uuid[])
          LIMIT ${CAP}`,
        [ids]
      )),
    ];
  }

  return edgesFrom(
    {
      direction: "upstream",
      relation: "ISSUED_FROM",
      fromType: "of",
      toType: "of_receipt",
      proof: "proven",
      source: "of_receipts.of_id",
    },
    `SELECT rc.of_id::text AS from_id, rc.id::text AS to_id,
            rc.qty_ok::float8 AS qty, 'pièce'::text AS unit,
            rc.created_at AS effective_at, rc.id::text AS evidence_ref,
            rc.quality_status AS historical_status
       FROM public.of_receipts rc
      WHERE rc.id = ANY($1::uuid[])
      LIMIT ${CAP}`,
    [ids]
  );
};

/* --------------------------- STOCK MOVEMENT -------------------------------- */

// The last-movement pointer is overwritten on every partial withdrawal. The
// signed-in actor, stock command and immutable withdrawal response identify
// the exact posted line even for a consumable without a lot. Resolve by the
// existing reservation/resource, movement and command indexes, never by date.
function consumableEdges(ids:string[], anchor:"of"|"stock_movement"|"reservation",
                         direction:"upstream"|"downstream", asOf:string|null) {
  const reservation = anchor==="reservation" || (anchor==="stock_movement" && direction==="upstream");
  const spec:EdgeSpec = {
    direction, relation:reservation ? "MOVED_BY" : "CONSUMED_BY",
    fromType:reservation ? "reservation" : "stock_movement",
    toType:reservation ? "stock_movement" : "of", proof:"proven",
    source:"Prélèvement de consommable · réservation et sortie de stock",
  };
  const filter = anchor==="of" ? "r.of_id=ANY($1::bigint[])" :
    anchor==="reservation" ? "r.id=ANY($1::uuid[])" : "m.id=ANY($1::uuid[])";
  const uuid = "'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$'";
  return edgesFrom(spec,
    `WITH matches AS MATERIALIZED (
       SELECT r.id AS reservation_id, r.of_id, r.lot_id, r.article_id, r.qty_consumed,
              m.id AS movement_id, m.posted_at, m.correlation_id,
              receipt.actor_user_id, receipt.idempotency_key,
              receipt.result_payload->'quantity' AS quantity, n.unit
         FROM public.stock_reservations r
         JOIN public.of_material_needs n ON n.id=r.material_need_id AND n.need_kind='CONSOMMABLE' AND n.consumption_mode='UNIT'
         JOIN public.stock_command_receipts receipt ON receipt.resource_type='stock_reservation'
           AND receipt.resource_id=r.id::text AND receipt.command_type='RESERVATION_CONSUME'
           AND receipt.result_payload->>'reservationId'=r.id::text
         JOIN public.stock_movements m ON m.id=CASE WHEN receipt.result_payload->>'stockMovementId' ~* ${uuid}
                THEN (receipt.result_payload->>'stockMovementId')::uuid END
           AND m.source_document_type='OF' AND m.source_document_id=r.of_id::text
           AND m.reason_code='PRELEVEMENT_CONSOMMABLE' AND m.status='POSTED' AND m.movement_type='OUT'
           AND m.reversal_of_id IS NULL AND m.created_by=receipt.actor_user_id
           AND receipt.idempotency_key=concat(split_part(m.idempotency_key,':',2),':withdraw')
           AND m.idempotency_key=concat(receipt.actor_user_id,':',receipt.idempotency_key,':movement')
        WHERE ${filter} AND ($2::timestamptz IS NULL OR m.posted_at<=$2::timestamptz)
          AND NOT EXISTS (SELECT 1 FROM public.stock_movements reversal
            WHERE reversal.reversal_of_id=m.id AND reversal.status='POSTED'
              AND ($2::timestamptz IS NULL OR COALESCE(reversal.posted_at,reversal.effective_at)<=$2::timestamptz))
     )
     SELECT ${reservation ? "p.reservation_id::text" : "p.movement_id::text"} AS from_id,
            ${reservation ? "p.movement_id::text" : "p.of_id::text"} AS to_id,
            l.qty::float8 AS qty, l.unite AS unit, p.posted_at AS effective_at,
            l.id::text AS evidence_ref, 'POSTED' AS historical_status, p.correlation_id::text AS correlation_id
       FROM matches p
       JOIN public.consumable_commands c ON c.idempotency_key=CASE WHEN split_part(p.idempotency_key,':',1) ~* ${uuid}
              THEN split_part(p.idempotency_key,':',1)::uuid END
         AND lower(p.idempotency_key)=concat(c.idempotency_key,':withdraw')
         AND c.of_id=p.of_id AND c.actor_id=p.actor_user_id AND c.command_type='WITHDRAW'
         AND c.response->>'reservationId'=p.reservation_id::text AND c.response->>'stockMovementId'=p.movement_id::text
         AND c.response->'quantity'=p.quantity
       JOIN public.stock_movement_lines l ON l.movement_id=p.movement_id AND l.article_id=p.article_id
         AND l.lot_id IS NOT DISTINCT FROM p.lot_id AND upper(trim(l.unite))=upper(trim(p.unit))
         AND l.qty>0 AND l.qty<=p.qty_consumed AND to_jsonb(l.qty)=p.quantity
      WHERE NOT EXISTS (SELECT 1 FROM public.stock_movement_lines other WHERE other.movement_id=p.movement_id AND other.id<>l.id)
      ORDER BY p.posted_at DESC, p.movement_id LIMIT ${CAP}`,[ids,asOf]);
}

// The direction describes the business event. Starting from the movement
// or from the quality record yields exactly the same edge and evidence.
function isolatedReturnEdges(ids: string[], direction: "upstream"|"downstream", asOf: string | null) {
  const stamp = "GREATEST(q.created_at, nc.created_at, COALESCE(m.posted_at,m.effective_at))";
  return edgesFrom({
    direction, relation:"AFFECTED_BY_NC", fromType:"stock_movement", toType:"non_conformity", proof:"proven",
    source:"reception_processing_events.SUBCONTRACT_QUARANTINE_STOCK",
  }, `SELECT m.id::text AS from_id, nc.id::text AS to_id, nc.qty::float8 AS qty, nc.unite AS unit,
           ${stamp} AS effective_at, q.id::text AS evidence_ref, m.status AS historical_status
      FROM public.non_conformity nc
      ${SUPPLIER_NC_RECEIPT_JOINS}
     WHERE ${direction==="upstream" ? "nc.id":"m.id"}=ANY($1::uuid[]) AND nc.status::text<>'CANCELLED'
       AND ($2::timestamptz IS NULL OR ${stamp}<=$2::timestamptz)
       AND NOT EXISTS(SELECT 1 FROM public.stock_movements rev WHERE rev.reversal_of_id=m.id AND rev.status='POSTED'
         AND ($2::timestamptz IS NULL OR COALESCE(rev.posted_at,rev.effective_at)<=$2::timestamptz))
     ORDER BY effective_at DESC, nc.id LIMIT ${CAP}`, [ids, asOf]);
}

function dispositionEdges(ids: string[], direction: "upstream"|"downstream", asOf: string | null) {
  const stamp = "GREATEST(disp.decided_at,disp.created_at,COALESCE(sent.posted_at,sent.effective_at))";
  return edgesFrom({
    direction, relation:"MOVED_BY", fromType:"non_conformity", toType:"stock_movement", proof:"proven",
    source:"non_conformity_dispositions.stock_movement_id",
  }, `SELECT nc.id::text AS from_id, sent.id::text AS to_id, disp.qty::float8 AS qty, nc.unite AS unit,
           ${stamp} AS effective_at, disp.id::text AS evidence_ref, sent.status AS historical_status
      FROM public.non_conformity nc
      ${NC_EXIT_JOINS}
     WHERE ${direction==="downstream" ? "nc.id":"sent.id"}=ANY($1::uuid[]) AND ${NC_EXIT_MATCH}
       AND ($2::timestamptz IS NULL OR ${stamp}<=$2::timestamptz)
       AND NOT EXISTS(SELECT 1 FROM public.stock_movements rev WHERE rev.reversal_of_id=sent.id AND rev.status='POSTED'
         AND ($2::timestamptz IS NULL OR COALESCE(rev.posted_at,rev.effective_at)<=$2::timestamptz))
     ORDER BY effective_at DESC, disp.id LIMIT ${CAP}`, [ids, asOf]);
}

const expandStockMovement: Expander = async (rawIds, direction, ctx) => {
  const ids = uuids(rawIds);
  if (!ids.length) return [];

  if (direction === "upstream") {
    return [
      ...await dispositionEdges(ids,direction,ctx.asOf),
      ...await lotMovementEdges(ids, "stock_movement", direction, ctx.asOf),
      ...(await barMoveEdges(ids, direction, ctx.asOf)),
      ...(await consumableEdges(ids,"stock_movement",direction,ctx.asOf)),
      // Un mouvement compensatoire pointe explicitement le mouvement qu'il annule.
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "COMPENSATES",
          fromType: "stock_movement",
          toType: "stock_movement",
          proof: "proven",
          source: "stock_movements.reversal_of_id",
        },
        `SELECT sm.reversal_of_id::text AS from_id, sm.id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                COALESCE(sm.posted_at, sm.effective_at) AS effective_at,
                sm.id::text AS evidence_ref, sm.status AS historical_status,
                sm.correlation_id::text AS correlation_id
           FROM public.stock_movements sm
          WHERE sm.id = ANY($1::uuid[]) AND sm.reversal_of_id IS NOT NULL AND sm.status='POSTED'
            AND ($2::timestamptz IS NULL OR COALESCE(sm.posted_at,sm.effective_at)<=$2::timestamptz)
          LIMIT ${CAP}`,
        [ids,ctx.asOf]
      )),
      // Origine réception fournisseur (FK explicite, pas une référence texte).
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "RECEIVED_IN",
          fromType: "reception_ligne",
          toType: "stock_movement",
          proof: "proven",
          source: "reception_fournisseur_stock_receipts.stock_movement_id",
        },
        `SELECT sr.reception_line_id::text AS from_id, sr.stock_movement_id::text AS to_id,
                sr.qty::float8 AS qty, line.unite AS unit,
                sr.created_at AS effective_at, sr.id::text AS evidence_ref,
                NULL::text AS historical_status
           FROM public.reception_fournisseur_stock_receipts sr
         LEFT JOIN public.reception_fournisseur_lignes line ON line.id=sr.reception_line_id
          WHERE sr.stock_movement_id = ANY($1::uuid[])
            AND ($2::timestamptz IS NULL OR sr.created_at<=$2::timestamptz)
          LIMIT ${CAP}`,
        [ids,ctx.asOf]
      )),
    ];
  }

  return [
    ...(await consumableEdges(ids,"stock_movement",direction,ctx.asOf)),
    ...(await edgesFrom(
      {
        direction: "downstream",
        relation: "COMPENSATES",
        fromType: "stock_movement",
        toType: "stock_movement",
        proof: "proven",
        source: "stock_movements.reversal_of_id",
      },
      `SELECT sm.reversal_of_id::text AS from_id, sm.id::text AS to_id,
              NULL::float8 AS qty, NULL::text AS unit,
              COALESCE(sm.posted_at, sm.effective_at) AS effective_at,
              sm.id::text AS evidence_ref, sm.status AS historical_status
         FROM public.stock_movements sm
        WHERE sm.reversal_of_id = ANY($1::uuid[]) AND sm.status='POSTED'
          AND ($2::timestamptz IS NULL OR COALESCE(sm.posted_at,sm.effective_at)<=$2::timestamptz)
        LIMIT ${CAP}`,
      [ids,ctx.asOf]
    )),
    ...await isolatedReturnEdges(ids,direction,ctx.asOf),
    ...await lotMovementEdges(ids, "stock_movement", direction, ctx.asOf),
  ];
};

/* ---------------------------- RESERVATION --------------------------------- */

const expandReservation: Expander = async (rawIds, direction, ctx) => {
  const ids = uuids(rawIds);
  if (!ids.length || direction !== "downstream") return [];

  return [
    ...(await consumableEdges(ids,"reservation",direction,ctx.asOf)),
    ...(await edgesFrom(
      {
        direction: "downstream",
        relation: "RESERVED_FOR",
        fromType: "reservation",
        toType: "of",
        proof: "proven",
        source: "stock_reservations.of_id",
      },
      `SELECT r.id::text AS from_id, r.of_id::text AS to_id,
              r.qty_reserved::float8 AS qty, article.unite AS unit,
              r.created_at AS effective_at, r.id::text AS evidence_ref,
              r.status AS historical_status
         FROM public.stock_reservations r
         LEFT JOIN public.articles article ON article.id=r.article_id
        WHERE r.id = ANY($1::uuid[]) AND r.of_id IS NOT NULL
        LIMIT ${CAP}`,
      [ids]
    )),
    ...(await edgesFrom(
      {
        direction: "downstream",
        relation: "RESERVED_FOR",
        fromType: "reservation",
        toType: "bon_livraison_ligne",
        proof: "proven",
        source: "stock_reservations.bon_livraison_ligne_id",
      },
      `SELECT r.id::text AS from_id, r.bon_livraison_ligne_id::text AS to_id,
              r.qty_reserved::float8 AS qty, article.unite AS unit,
              r.created_at AS effective_at, r.id::text AS evidence_ref,
              r.status AS historical_status
         FROM public.stock_reservations r
         LEFT JOIN public.articles article ON article.id=r.article_id
        WHERE r.id = ANY($1::uuid[]) AND r.bon_livraison_ligne_id IS NOT NULL
        LIMIT ${CAP}`,
      [ids]
    )),
    ...(await edgesFrom(
      {
        direction: "downstream",
        relation: "MOVED_BY",
        fromType: "reservation",
        toType: "stock_movement",
        proof: "proven",
        source: "stock_reservations.consumed_stock_movement_id",
      },
      `SELECT r.id::text AS from_id, r.consumed_stock_movement_id::text AS to_id,
              r.qty_reserved::float8 AS qty, article.unite AS unit,
              r.consumed_at AS effective_at, r.id::text AS evidence_ref,
              r.status AS historical_status
         FROM public.stock_reservations r
         LEFT JOIN public.articles article ON article.id=r.article_id
         JOIN public.stock_movements m ON m.id=r.consumed_stock_movement_id
        WHERE r.id = ANY($1::uuid[]) AND m.reason_code IS DISTINCT FROM 'PRELEVEMENT_CONSOMMABLE'
          AND ($2::timestamptz IS NULL OR COALESCE(m.posted_at, r.consumed_at)<=$2::timestamptz)
        LIMIT ${CAP}`,
      [ids,ctx.asOf]
    )),
  ];
};

/* --------------------------- RECEPTION CHAIN ------------------------------- */

// Une réception groupée peut réunir plusieurs commandes. Le lien fiable est
// celui de chaque ligne, même quand l'en-tête ne désigne aucune commande.
function orderReceiptLineEdges(ids: string[], direction: "upstream" | "downstream", ctx: NeighborContext) {
  return edgesFrom({
    direction, relation: "RECEIVED_IN", fromType: "commande_fournisseur", toType: "reception_ligne",
    proof: "proven", source: "commande_fournisseur_ligne.commande_id",
  }, `SELECT cfl.commande_id::text AS from_id, rl.id::text AS to_id,
            rl.qty_received::float8 AS qty, rl.unite AS unit,
            rl.created_at AS effective_at, rl.id::text AS evidence_ref,
            cfl.statut_ligne AS historical_status
       FROM public.reception_fournisseur_lignes rl
       JOIN public.commande_fournisseur_ligne cfl ON cfl.id = rl.commande_fournisseur_ligne_id
      WHERE ${direction === "upstream" ? "rl.id" : "cfl.commande_id"} = ANY($1::uuid[])
        AND ($2::timestamptz IS NULL OR rl.created_at <= $2::timestamptz)
      ORDER BY rl.created_at DESC, rl.id LIMIT ${CAP}`, [ids, ctx.asOf]);
}

const expandReceptionLigne: Expander = async (rawIds, direction, ctx) => {
  const ids = uuids(rawIds);
  if (!ids.length) return [];

  if (direction === "upstream") {
    return [
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "RECEPTION_LINE_OF",
          fromType: "reception_fournisseur",
          toType: "reception_ligne",
          proof: "proven",
          source: "reception_fournisseur_lignes.reception_id",
        },
        `SELECT rl.reception_id::text AS from_id, rl.id::text AS to_id,
                rl.qty_received::float8 AS qty, rl.unite AS unit,
                rl.created_at AS effective_at, rl.id::text AS evidence_ref,
                NULL::text AS historical_status
           FROM public.reception_fournisseur_lignes rl
          WHERE rl.id = ANY($1::uuid[])
            AND ($2::timestamptz IS NULL OR rl.created_at <= $2::timestamptz)
          LIMIT ${CAP}`,
        [ids, ctx.asOf]
      )),
      ...await orderReceiptLineEdges(ids, direction, ctx),
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "ARTICLE_OF",
          fromType: "article",
          toType: "reception_ligne",
          proof: "proven",
          source: "reception_fournisseur_lignes.article_id",
        },
        `SELECT rl.article_id::text AS from_id, rl.id::text AS to_id,
                rl.qty_received::float8 AS qty, rl.unite AS unit,
                rl.created_at AS effective_at, rl.id::text AS evidence_ref,
                NULL::text AS historical_status
           FROM public.reception_fournisseur_lignes rl
          WHERE rl.id = ANY($1::uuid[])
            AND ($2::timestamptz IS NULL OR rl.created_at <= $2::timestamptz)
          LIMIT ${CAP}`,
        [ids, ctx.asOf]
      )),
    ];
  }

  const out: NeighborEdge[] = [
    ...(await edgesFrom(
      {
        direction: "downstream",
        relation: "CREATED_LOT",
        fromType: "reception_ligne",
        toType: "lot",
        proof: "proven",
        source: "reception_fournisseur_lignes.lot_id",
      },
      `SELECT rl.id::text AS from_id, rl.lot_id::text AS to_id,
              rl.qty_received::float8 AS qty, rl.unite AS unit,
              rl.created_at AS effective_at, rl.id::text AS evidence_ref,
              NULL::text AS historical_status
         FROM public.reception_fournisseur_lignes rl
        WHERE rl.id = ANY($1::uuid[]) AND rl.lot_id IS NOT NULL
          AND ($2::timestamptz IS NULL OR rl.created_at <= $2::timestamptz)
        LIMIT ${CAP}`,
      [ids, ctx.asOf]
    )),
    ...(await edgesFrom(
      {
        direction: "downstream",
        relation: "RECEIVED_IN",
        fromType: "reception_ligne",
        toType: "stock_movement",
        proof: "proven",
        source: "reception_fournisseur_stock_receipts.reception_line_id",
      },
      `SELECT sr.reception_line_id::text AS from_id, sr.stock_movement_id::text AS to_id,
              sr.qty::float8 AS qty, line.unite AS unit,
              sr.created_at AS effective_at, sr.id::text AS evidence_ref,
              NULL::text AS historical_status
         FROM public.reception_fournisseur_stock_receipts sr
         LEFT JOIN public.reception_fournisseur_lignes line ON line.id=sr.reception_line_id
        WHERE sr.reception_line_id = ANY($1::uuid[])
          AND ($2::timestamptz IS NULL OR sr.created_at <= $2::timestamptz)
        LIMIT ${CAP}`,
      [ids, ctx.asOf]
    )),
  ];

  if (direction === ctx.lateralOn) {
    out.push(
      ...(await edgesFrom(
        {
          direction: "lateral",
          relation: "INSPECTED_BY",
          fromType: "reception_ligne",
          toType: "reception_inspection",
          proof: "proven",
          source: "reception_incoming_inspections.reception_line_id",
        },
        `SELECT i.reception_line_id::text AS from_id, i.id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                COALESCE(i.decided_at, i.started_at) AS effective_at,
                i.id::text AS evidence_ref, i.status AS historical_status
           FROM public.reception_incoming_inspections i
          WHERE i.reception_line_id = ANY($1::uuid[])
          LIMIT ${CAP}`,
        [ids]
      ))
    );
  }

  return out;
};

const expandReceptionFournisseur: Expander = async (rawIds, direction, ctx) => {
  const ids = uuids(rawIds);
  if (!ids.length) return [];

  if (direction === "upstream") {
    return [
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "SUPPLIER_RECEIPT",
          fromType: "fournisseur",
          toType: "reception_fournisseur",
          proof: "proven",
          source: "receptions_fournisseurs.fournisseur_id",
        },
        `SELECT r.fournisseur_id::text AS from_id, r.id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                r.reception_date::text AS effective_at, r.id::text AS evidence_ref,
                r.status AS historical_status
           FROM public.receptions_fournisseurs r
          WHERE r.id = ANY($1::uuid[])
            AND ($2::timestamptz IS NULL OR r.created_at <= $2::timestamptz)
          LIMIT ${CAP}`,
        [ids, ctx.asOf]
      )),
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "RECEIVED_IN",
          fromType: "commande_fournisseur",
          toType: "reception_fournisseur",
          proof: "proven",
          source: "receptions_fournisseurs.commande_fournisseur_id",
        },
        `SELECT r.commande_fournisseur_id::text AS from_id, r.id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                r.reception_date::text AS effective_at, r.id::text AS evidence_ref,
                r.status AS historical_status
           FROM public.receptions_fournisseurs r
          WHERE r.id = ANY($1::uuid[]) AND r.commande_fournisseur_id IS NOT NULL
            AND ($2::timestamptz IS NULL OR r.created_at <= $2::timestamptz)
          LIMIT ${CAP}`,
        [ids, ctx.asOf]
      )),
    ];
  }

  return edgesFrom(
    {
      direction: "downstream",
      relation: "RECEPTION_LINE_OF",
      fromType: "reception_fournisseur",
      toType: "reception_ligne",
      proof: "proven",
      source: "reception_fournisseur_lignes.reception_id",
    },
    `SELECT rl.reception_id::text AS from_id, rl.id::text AS to_id,
            rl.qty_received::float8 AS qty, rl.unite AS unit,
            rl.created_at AS effective_at, rl.id::text AS evidence_ref,
            NULL::text AS historical_status
       FROM public.reception_fournisseur_lignes rl
      WHERE rl.reception_id = ANY($1::uuid[])
        AND ($2::timestamptz IS NULL OR rl.created_at <= $2::timestamptz)
      ORDER BY rl.line_no ASC
      LIMIT ${CAP}`,
    [ids, ctx.asOf]
  );
};

const expandReceptionInspection: Expander = async (rawIds, direction) => {
  const ids = uuids(rawIds);
  if (!ids.length || direction !== "downstream") return [];
  return edgesFrom(
    {
      direction: "downstream",
      relation: "MEASURED_IN",
      fromType: "reception_inspection",
      toType: "quality_measurement",
      proof: "proven",
      source: "reception_incoming_measurements.inspection_id",
    },
    `SELECT m.inspection_id::text AS from_id, m.id::text AS to_id,
            m.measured_value::float8 AS qty, m.unit AS unit,
            m.created_at AS effective_at, m.id::text AS evidence_ref,
            m.result AS historical_status
       FROM public.reception_incoming_measurements m
      WHERE m.inspection_id = ANY($1::uuid[])
      LIMIT ${CAP}`,
    [ids]
  );
};

// A supplier order proves an allocation of expected material, never physical
// receipt or consumption. OF_MATERIAL allocations are already in stock units.
async function plannedSupplyEdges(ids: string[], direction: "upstream" | "downstream", ctx: NeighborContext) {
  return edgesFrom(
    {
      direction, relation: "PLANNED_SUPPLY", fromType: "commande_fournisseur", toType: "of",
      proof: "proven", source: "commande_fournisseur_ligne_besoin.besoin_of_id",
    },
    `SELECT cf.id::text AS from_id, need.besoin_of_id::text AS to_id,
            need.quantite_couverte::float8 AS qty, COALESCE(line.unite_stock, line.unite) AS unit,
            need.created_at AS effective_at, need.id::text AS evidence_ref,
            cf.statut AS historical_status
       FROM public.commande_fournisseur_ligne_besoin need
       JOIN public.commande_fournisseur_ligne line ON line.id = need.ligne_id
       JOIN public.commande_fournisseur cf ON cf.id = line.commande_id
      WHERE need.besoin_type = 'OF_MATERIAL' AND NOT need.annule AND need.besoin_of_id IS NOT NULL
        AND cf.statut <> 'ANNULEE' AND line.statut_ligne <> 'ANNULEE'
        AND ${direction === "upstream" ? "need.besoin_of_id = ANY($1::bigint[])" : "line.commande_id = ANY($1::uuid[])"}
        AND ($2::timestamptz IS NULL OR need.created_at <= $2)
      ORDER BY need.created_at DESC, need.id
      LIMIT ${CAP}`,
    [ids, ctx.asOf]
  );
}

async function supplierOrderEdges(ids: string[], direction: "upstream" | "downstream", ctx: NeighborContext) {
  const rows = await safeQuery(
    `SELECT cf.fournisseur_id::text AS from_id, cf.id::text AS to_id, cf.created_at,
            CASE WHEN $2::timestamptz IS NULL OR cf.date_envoi <= $2 THEN cf.date_envoi END AS sent_at,
            CASE WHEN $2::timestamptz IS NULL OR cf.date_accuse <= $2 THEN cf.date_accuse END AS acknowledged_at,
            cf.id::text AS evidence_ref, cf.statut AS historical_status
       FROM public.commande_fournisseur cf
      WHERE ${direction === "upstream" ? "cf.id" : "cf.fournisseur_id"} = ANY($1::uuid[])
        AND ($2::timestamptz IS NULL OR cf.created_at <= $2)
      ORDER BY cf.created_at DESC, cf.id
      LIMIT ${CAP}`,
    [ids, ctx.asOf]
  );
  return rows.flatMap(row => {
    const evidence = row.acknowledged_at ? "date_accuse" : row.sent_at ? "date_envoi" : "fournisseur_id";
    const edge = toEdge({
      direction, fromType: "fournisseur", toType: "commande_fournisseur", proof: "proven",
      relation: row.acknowledged_at ? "ORDER_ACKNOWLEDGED" : row.sent_at ? "ORDER_SENT" : "ORDERED_FROM",
      source: `commande_fournisseur.${evidence}`,
    }, { ...row, effective_at: row.acknowledged_at ?? row.sent_at ?? row.created_at });
    return edge ? [edge] : [];
  });
}

const expandCommandeFournisseur: Expander = async (rawIds, direction, ctx) => {
  const ids = uuids(rawIds);
  if (!ids.length) return [];

  if (direction === "upstream") return supplierOrderEdges(ids, direction, ctx);

  // Un achat peut concerner plusieurs lots ou OF. Afficher tous les postes
  // depuis la commande ou son fournisseur, sans les attribuer à un lot voisin.
  if (ctx.root && ctx.root.type !== "commande_fournisseur" && ctx.root.type !== "fournisseur") return [];
  const receipts = await edgesFrom(
    {
      direction: "downstream",
      relation: "RECEIVED_IN",
      fromType: "commande_fournisseur",
      toType: "reception_fournisseur",
      proof: "proven",
      source: "receptions_fournisseurs.commande_fournisseur_id",
    },
    `SELECT r.commande_fournisseur_id::text AS from_id, r.id::text AS to_id,
            NULL::float8 AS qty, NULL::text AS unit,
            r.reception_date::text AS effective_at, r.id::text AS evidence_ref,
            r.status AS historical_status
       FROM public.receptions_fournisseurs r
      WHERE r.commande_fournisseur_id = ANY($1::uuid[])
        AND ($2::timestamptz IS NULL OR r.created_at <= $2::timestamptz)
      ORDER BY r.reception_date DESC
      LIMIT ${CAP}`,
    [ids, ctx.asOf]
  );
  return [...receipts, ...await orderReceiptLineEdges(ids, direction, ctx), ...await plannedSupplyEdges(ids, direction, ctx)];
};

const expandFournisseur: Expander = async (rawIds, direction, ctx) => {
  // Les autres achats du fournisseur sont accessibles depuis sa propre fiche.
  if (ctx.root && ctx.root.type !== "fournisseur") return [];
  const ids = uuids(rawIds);
  if (!ids.length || direction !== "downstream") return [];
  return supplierOrderEdges(ids, direction, ctx);
};

/* ------------------------- QUALITÉ / MÉTROLOGIE ---------------------------- */

const expandQualityControl: Expander = async (rawIds, direction) => {
  const ids = uuids(rawIds);
  if (!ids.length) return [];

  if (direction === "downstream") {
    return [
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "MEASURED_IN",
          fromType: "quality_control",
          toType: "quality_measurement",
          proof: "proven",
          source: "quality_control_points.quality_control_id",
        },
        `SELECT p.quality_control_id::text AS from_id, p.id::text AS to_id,
                p.measured_value::float8 AS qty, p.unit AS unit,
                COALESCE(p.measured_at, p.created_at) AS effective_at,
                p.id::text AS evidence_ref, p.result::text AS historical_status
           FROM public.quality_control_points p
          WHERE p.quality_control_id = ANY($1::uuid[])
          ORDER BY p.created_at ASC
          LIMIT ${CAP}`,
        [ids]
      )),
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "RELEASED_BY",
          fromType: "quality_control",
          toType: "release_decision",
          proof: "proven",
          source: "quality_release_decision.quality_control_id",
        },
        `SELECT d.quality_control_id::text AS from_id, d.id::text AS to_id,
                d.qty::float8 AS qty, d.unite AS unit,
                d.decided_at AS effective_at, d.id::text AS evidence_ref,
                d.decision AS historical_status, d.correlation_id::text AS correlation_id
           FROM public.quality_release_decision d
          WHERE d.quality_control_id = ANY($1::uuid[])
          ORDER BY d.decided_at DESC
          LIMIT ${CAP}`,
        [ids]
      )),
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "AFFECTED_BY_NC",
          fromType: "quality_control",
          toType: "non_conformity",
          proof: "proven",
          source: "non_conformity.control_id",
        },
        `SELECT nc.control_id::text AS from_id, nc.id::text AS to_id,
                nc.qty::float8 AS qty, nc.unite AS unit,
                nc.detection_date AS effective_at, nc.id::text AS evidence_ref,
                nc.status::text AS historical_status
           FROM public.non_conformity nc
          WHERE nc.control_id = ANY($1::uuid[])
          LIMIT ${CAP}`,
        [ids]
      )),
    ];
  }

  return [
    ...(await edgesFrom(
      {
        direction: "upstream",
        relation: "CONTROLLED_BY",
        fromType: "lot",
        toType: "quality_control",
        proof: "proven",
        source: "quality_control.lot_id",
      },
      `SELECT qc.lot_id::text AS from_id, qc.id::text AS to_id,
              qc.qty_controlled::float8 AS qty, qc.unite AS unit,
              qc.control_date AS effective_at, qc.id::text AS evidence_ref,
              qc.status::text AS historical_status
         FROM public.quality_control qc
        WHERE qc.id = ANY($1::uuid[]) AND qc.lot_id IS NOT NULL
        LIMIT ${CAP}`,
      [ids]
    )),
    ...(await edgesFrom(
      {
        direction: "upstream",
        relation: "CONTROLLED_BY",
        fromType: "of",
        toType: "quality_control",
        proof: "proven",
        source: "quality_control.of_id",
      },
      `SELECT qc.of_id::text AS from_id, qc.id::text AS to_id,
              qc.qty_controlled::float8 AS qty, qc.unite AS unit,
              qc.control_date AS effective_at, qc.id::text AS evidence_ref,
              qc.status::text AS historical_status
         FROM public.quality_control qc
        WHERE qc.id = ANY($1::uuid[]) AND qc.of_id IS NOT NULL
        LIMIT ${CAP}`,
      [ids]
    )),
  ];
};

const expandQualityMeasurement: Expander = async (rawIds, direction) => {
  const ids = uuids(rawIds);
  if (!ids.length || direction !== "downstream") return [];
  // L'instrument est la preuve métrologique de la mesure : sans lui, la mesure
  // n'est pas opposable. On expose le lien, jamais le chemin du certificat.
  return edgesFrom(
    {
      direction: "downstream",
      relation: "MEASURED_WITH",
      fromType: "quality_measurement",
      toType: "metrology_equipment",
      proof: "proven",
      source: "quality_control_points.instrument_id",
    },
    `SELECT p.id::text AS from_id, p.instrument_id::text AS to_id,
            p.measured_value::float8 AS qty, p.unit AS unit,
            COALESCE(p.measured_at, p.created_at) AS effective_at,
            p.id::text AS evidence_ref, p.result::text AS historical_status
       FROM public.quality_control_points p
      WHERE p.id = ANY($1::uuid[]) AND p.instrument_id IS NOT NULL
      LIMIT ${CAP}`,
    [ids]
  );
};

const expandMetrologyEquipment: Expander = async (rawIds, direction, ctx) => {
  const ids = uuids(rawIds);
  if (!ids.length) return [];
  const out: NeighborEdge[] = [];

  if (direction === "downstream") {
    out.push(
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "MEASURED_WITH",
          fromType: "metrology_equipment",
          toType: "quality_measurement",
          proof: "proven",
          source: "quality_control_points.instrument_id",
        },
        `SELECT p.instrument_id::text AS from_id, p.id::text AS to_id,
                p.measured_value::float8 AS qty, p.unit AS unit,
                COALESCE(p.measured_at, p.created_at) AS effective_at,
                p.id::text AS evidence_ref, p.result::text AS historical_status
           FROM public.quality_control_points p
          WHERE p.instrument_id = ANY($1::uuid[])
            AND ($2::timestamptz IS NULL OR COALESCE(p.measured_at, p.created_at) <= $2::timestamptz)
          ORDER BY COALESCE(p.measured_at, p.created_at) DESC
          LIMIT ${CAP}`,
        [ids, ctx.asOf]
      ))
    );
  }

  if (direction === ctx.lateralOn) {
    out.push(
      ...(await edgesFrom(
        {
          direction: "lateral",
          relation: "CERTIFIED_BY",
          fromType: "metrology_equipment",
          toType: "metrology_certificate",
          proof: "proven",
          source: "metrologie_certificats.equipement_id",
        },
        `SELECT c.equipement_id::text AS from_id, c.id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                c.date_etalonnage::text AS effective_at, c.id::text AS evidence_ref,
                c.resultat AS historical_status
           FROM public.metrologie_certificats c
          WHERE c.equipement_id = ANY($1::uuid[])
            AND c.deleted_at IS NULL
          ORDER BY c.date_etalonnage DESC
          LIMIT ${CAP}`,
        [ids]
      ))
    );
  }

  return out;
};

const expandNonConformity: Expander = async (rawIds, direction, ctx) => {
  const ids = uuids(rawIds);
  if (!ids.length) return [];

  if (direction === "downstream") {
    return [
      ...await dispositionEdges(ids,direction,ctx.asOf),
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "CORRECTED_BY",
          fromType: "non_conformity",
          toType: "quality_action",
          proof: "proven",
          source: "quality_action.non_conformity_id",
        },
        `SELECT a.non_conformity_id::text AS from_id, a.id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                a.created_at AS effective_at, a.id::text AS evidence_ref,
                a.status::text AS historical_status, a.correlation_id::text AS correlation_id
           FROM public.quality_action a
          WHERE a.non_conformity_id = ANY($1::uuid[])
          ORDER BY a.created_at ASC
          LIMIT ${CAP}`,
        [ids]
      )),
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "COVERED_BY_DEROGATION",
          fromType: "non_conformity",
          toType: "derogation",
          proof: "proven",
          source: "quality_derogation.non_conformity_id",
        },
        `SELECT d.non_conformity_id::text AS from_id, d.id::text AS to_id,
                d.max_qty::float8 AS qty, d.unite AS unit,
                d.approved_at AS effective_at, d.id::text AS evidence_ref,
                d.status AS historical_status
           FROM public.quality_derogation d
          WHERE d.non_conformity_id = ANY($1::uuid[])
          LIMIT ${CAP}`,
        [ids]
      )),
    ];
  }

  // Remonter d'une NC vers les objets qu'elle concerne : c'est la requête que
  // fait la Qualité quand elle instruit un impact.
  return [
    ...await isolatedReturnEdges(ids,direction,ctx.asOf),
    ...(await ncAnchor(ids, "control_id", "quality_control", "uuid")),
    ...(await ncAnchor(ids, "lot_id", "lot", "uuid")),
    ...(await ncAnchor(ids, "of_id", "of", "bigint")),
    ...(await ncAnchor(ids, "bon_livraison_id", "bon_livraison", "uuid")),
    ...(await ncAnchor(ids, "affaire_id", "affaire", "bigint")),
    ...(await ncAnchor(ids, "reception_ligne_id", "reception_ligne", "uuid")),
    ...(await ncAnchor(ids, "of_operation_id", "of_operation", "uuid")),
  ];
};

async function ncAnchor(
  ids: string[],
  column: string,
  type: TraceabilityNodeType,
  _cast: string
): Promise<NeighborEdge[]> {
  return edgesFrom(
    {
      direction: "upstream",
      relation: "AFFECTED_BY_NC",
      fromType: type,
      toType: "non_conformity",
      proof: "proven",
      source: `non_conformity.${column}`,
    },
    `SELECT nc.${column}::text AS from_id, nc.id::text AS to_id,
            nc.qty::float8 AS qty, nc.unite AS unit,
            nc.detection_date AS effective_at, nc.id::text AS evidence_ref,
            nc.status::text AS historical_status
       FROM public.non_conformity nc
      WHERE nc.id = ANY($1::uuid[]) AND nc.${column} IS NOT NULL
      LIMIT ${CAP}`,
    [ids]
  );
}

const expandDerogation: Expander = async (rawIds, direction) => {
  const ids = uuids(rawIds);
  if (!ids.length || direction !== "upstream") return [];
  return [
    ...(await edgesFrom(
      {
        direction: "upstream",
        relation: "COVERED_BY_DEROGATION",
        fromType: "lot",
        toType: "derogation",
        proof: "proven",
        source: "quality_derogation.lot_id",
      },
      `SELECT d.lot_id::text AS from_id, d.id::text AS to_id,
              d.max_qty::float8 AS qty, d.unite AS unit,
              d.approved_at AS effective_at, d.id::text AS evidence_ref,
              d.status AS historical_status
         FROM public.quality_derogation d
        WHERE d.id = ANY($1::uuid[]) AND d.lot_id IS NOT NULL
        LIMIT ${CAP}`,
      [ids]
    )),
  ];
};

const expandReleaseDecision: Expander = async (rawIds, direction) => {
  const ids = uuids(rawIds);
  if (!ids.length || direction !== "upstream") return [];
  return edgesFrom(
    {
      direction: "upstream",
      relation: "RELEASED_BY",
      fromType: "quality_control",
      toType: "release_decision",
      proof: "proven",
      source: "quality_release_decision.quality_control_id",
    },
    `SELECT d.quality_control_id::text AS from_id, d.id::text AS to_id,
            d.qty::float8 AS qty, d.unite AS unit,
            d.decided_at AS effective_at, d.id::text AS evidence_ref,
            d.decision AS historical_status
       FROM public.quality_release_decision d
      WHERE d.id = ANY($1::uuid[])
      LIMIT ${CAP}`,
    [ids]
  );
};

/* ------------------------------ LIVRAISON ---------------------------------- */

// Follow consumed allocations at line level. The order or the first BL of
// an invoice cannot stand in for all its source lines on a grouped invoice.
async function invoiceEdges(ids: string[], direction: "upstream" | "downstream", ctx: NeighborContext) {
  if (!ids.length || !ctx.includeInvoices) return [];
  return edgesFrom(
    {
      direction, relation: "INVOICED_ON", fromType: "bon_livraison_ligne", toType: "facture",
      proof: "proven", source: "facture_source_allocations.source_line_id",
    },
    `SELECT line.id::text AS from_id, f.id::text AS to_id,
            a.quantity_consumed::float8 AS qty, line.unite AS unit,
            a.consumed_at AS effective_at, a.id::text AS evidence_ref, f.document_status AS historical_status
       FROM public.facture_source_allocations a
       JOIN public.facture f ON f.id = a.facture_id
       JOIN public.bon_livraison_ligne line ON line.id = CASE
         WHEN a.source_line_id ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' THEN a.source_line_id::uuid END
       JOIN public.bon_livraison bl ON bl.id = line.bon_livraison_id AND bl.id::text = a.source_id
            AND bl.client_id = f.client_id
      WHERE a.source_type = 'DELIVERY_LINE' AND a.allocation_status = 'CONSUMED'
        AND a.quantity_consumed > 0 AND f.document_status = 'ISSUED' AND f.legal_number IS NOT NULL
        AND ${direction === "upstream" ? "a.facture_id = ANY($1::bigint[])" : "a.source_line_id = ANY($1::text[])"}
        AND ($2::timestamptz IS NULL OR a.consumed_at <= $2)
      ORDER BY a.facture_id, a.facture_ligne_id, a.id
      LIMIT ${CAP}`,
    [ids, ctx.asOf]
  );
}

const expandFacture: Expander = async (rawIds, direction, ctx) =>
  direction === "upstream" ? invoiceEdges(bigints(rawIds), direction, ctx) : [];

const expandBonLivraisonLigne: Expander = async (rawIds, direction, ctx) => {
  const ids = uuids(rawIds);
  if (!ids.length) return [];

  if (direction === "upstream") {
    return edgesFrom(
      {
        direction: "upstream",
        relation: "ALLOCATED_TO",
        fromType: "lot",
        toType: "bon_livraison_ligne",
        proof: "proven",
        source: "bon_livraison_ligne_allocations.lot_id",
      },
      `SELECT a.lot_id::text AS from_id, a.bon_livraison_ligne_id::text AS to_id,
              a.quantite::float8 AS qty, a.unite AS unit,
              a.created_at AS effective_at, a.id::text AS evidence_ref,
              NULL::text AS historical_status
         FROM public.bon_livraison_ligne_allocations a
        WHERE a.bon_livraison_ligne_id = ANY($1::uuid[]) AND a.lot_id IS NOT NULL
        LIMIT ${CAP}`,
      [ids]
    );
  }

  const delivery = await edgesFrom(
    {
      direction: "downstream",
      relation: "DELIVERY_LINE_OF",
      fromType: "bon_livraison_ligne",
      toType: "bon_livraison",
      proof: "proven",
      source: "bon_livraison_ligne.bon_livraison_id",
    },
    `SELECT bll.id::text AS from_id, bll.bon_livraison_id::text AS to_id,
            bll.quantite::float8 AS qty, bll.unite AS unit,
            bll.created_at AS effective_at, bll.id::text AS evidence_ref,
            NULL::text AS historical_status
       FROM public.bon_livraison_ligne bll
      WHERE bll.id = ANY($1::uuid[])
      LIMIT ${CAP}`,
    [ids]
  );
  return [...delivery, ...await invoiceEdges(ids, direction, ctx)];
};

const expandBonLivraison: Expander = async (rawIds, direction, ctx) => {
  const ids = uuids(rawIds);
  if (!ids.length) return [];
  const out: NeighborEdge[] = [];

  if (direction === "upstream") {
    out.push(
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "DELIVERY_LINE_OF",
          fromType: "bon_livraison_ligne",
          toType: "bon_livraison",
          proof: "proven",
          source: "bon_livraison_ligne.bon_livraison_id",
        },
        `SELECT bll.id::text AS from_id, bll.bon_livraison_id::text AS to_id,
                bll.quantite::float8 AS qty, bll.unite AS unit,
                bll.created_at AS effective_at, bll.id::text AS evidence_ref,
                NULL::text AS historical_status
           FROM public.bon_livraison_ligne bll
          WHERE bll.bon_livraison_id = ANY($1::uuid[])
          ORDER BY bll.ordre ASC
          LIMIT ${CAP}`,
        [ids]
      )),
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "ORDERED_BY",
          fromType: "commande",
          toType: "bon_livraison",
          proof: "proven",
          source: "bon_livraison.commande_id",
        },
        `SELECT bl.commande_id::text AS from_id, bl.id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                bl.date_creation::text AS effective_at, bl.id::text AS evidence_ref,
                bl.statut AS historical_status
           FROM public.bon_livraison bl
          WHERE bl.id = ANY($1::uuid[]) AND bl.commande_id IS NOT NULL
          LIMIT ${CAP}`,
        [ids]
      )),
      ...(await edgesFrom(
        {
          direction: "upstream",
          relation: "BELONGS_TO_AFFAIRE",
          fromType: "affaire",
          toType: "bon_livraison",
          proof: "proven",
          source: "bon_livraison.affaire_id",
        },
        `SELECT bl.affaire_id::text AS from_id, bl.id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                bl.date_creation::text AS effective_at, bl.id::text AS evidence_ref,
                bl.statut AS historical_status
           FROM public.bon_livraison bl
          WHERE bl.id = ANY($1::uuid[]) AND bl.affaire_id IS NOT NULL
          LIMIT ${CAP}`,
        [ids]
      ))
    );
  } else {
    out.push(
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "DELIVERED_TO",
          fromType: "bon_livraison",
          toType: "client",
          proof: "proven",
          source: "bon_livraison.client_id",
        },
        `SELECT bl.id::text AS from_id, bl.client_id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                COALESCE(bl.date_livraison::text, bl.date_expedition::text) AS effective_at,
                bl.id::text AS evidence_ref, bl.statut AS historical_status
           FROM public.bon_livraison bl
          WHERE bl.id = ANY($1::uuid[]) AND bl.client_id IS NOT NULL
          LIMIT ${CAP}`,
        [ids]
      ))
    );
  }

  if (direction === ctx.lateralOn) {
    out.push(
      ...(await edgesFrom(
        {
          direction: "lateral",
          relation: "PROVEN_BY",
          fromType: "bon_livraison",
          toType: "delivery_proof",
          proof: "proven",
          source: "bon_livraison_delivery_proofs.bon_livraison_id",
        },
        `SELECT p.bon_livraison_id::text AS from_id, p.id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                p.delivered_at AS effective_at, p.id::text AS evidence_ref,
                p.proof_type AS historical_status, p.correlation_id::text AS correlation_id
           FROM public.bon_livraison_delivery_proofs p
          WHERE p.bon_livraison_id = ANY($1::uuid[])
          ORDER BY p.delivered_at DESC
          LIMIT ${CAP}`,
        [ids]
      ))
    );
  }

  return out;
};

/* ------------------------------ COMMERCE ----------------------------------- */

const expandAffaire: Expander = async (rawIds, direction) => {
  const ids = bigints(rawIds);
  if (!ids.length) return [];

  if (direction === "downstream") {
    return [
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "BELONGS_TO_AFFAIRE",
          fromType: "affaire",
          toType: "of",
          proof: "proven",
          source: "ordres_fabrication.affaire_id",
        },
        `SELECT o.affaire_id::text AS from_id, o.id::text AS to_id,
                o.quantite_lancee::float8 AS qty, 'pièce'::text AS unit,
                o.created_at AS effective_at, o.id::text AS evidence_ref,
                o.statut::text AS historical_status
           FROM public.ordres_fabrication o
          WHERE o.affaire_id = ANY($1::bigint[])
          ORDER BY o.id DESC
          LIMIT ${CAP}`,
        [ids]
      )),
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "BELONGS_TO_AFFAIRE",
          fromType: "affaire",
          toType: "bon_livraison",
          proof: "proven",
          source: "bon_livraison.affaire_id",
        },
        `SELECT bl.affaire_id::text AS from_id, bl.id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                bl.date_creation::text AS effective_at, bl.id::text AS evidence_ref,
                bl.statut AS historical_status
           FROM public.bon_livraison bl
          WHERE bl.affaire_id = ANY($1::bigint[])
          ORDER BY bl.date_creation DESC
          LIMIT ${CAP}`,
        [ids]
      )),
    ];
  }

  return [
    ...(await edgesFrom(
      {
        direction: "upstream",
        relation: "ORDERED_BY",
        fromType: "commande",
        toType: "affaire",
        proof: "proven",
        source: "commande_to_affaire",
      },
      `SELECT cta.commande_id::text AS from_id, cta.affaire_id::text AS to_id,
              NULL::float8 AS qty, NULL::text AS unit,
              cta.date_conversion AS effective_at, cta.id::text AS evidence_ref,
              cta.role AS historical_status
         FROM public.commande_to_affaire cta
        WHERE cta.affaire_id = ANY($1::bigint[])
        LIMIT ${CAP}`,
      [ids]
    )),
    ...(await edgesFrom(
      {
        direction: "upstream",
        relation: "QUOTED_BY",
        fromType: "devis",
        toType: "affaire",
        proof: "proven",
        source: "affaire.devis_id",
      },
      `SELECT a.devis_id::text AS from_id, a.id::text AS to_id,
              NULL::float8 AS qty, NULL::text AS unit,
              a.date_ouverture::text AS effective_at, a.id::text AS evidence_ref,
              a.statut AS historical_status
         FROM public.affaire a
        WHERE a.id = ANY($1::bigint[]) AND a.devis_id IS NOT NULL
        LIMIT ${CAP}`,
      [ids]
    )),
  ];
};

const expandCommande: Expander = async (rawIds, direction) => {
  const ids = bigints(rawIds);
  if (!ids.length) return [];

  if (direction === "downstream") {
    return [
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "ORDER_LINE_OF",
          fromType: "commande",
          toType: "commande_ligne",
          proof: "proven",
          source: "commande_ligne.commande_id",
        },
        `SELECT cl.commande_id::text AS from_id, cl.id::text AS to_id,
                cl.quantite::float8 AS qty, cl.unite AS unit,
                NULL::timestamptz AS effective_at, cl.id::text AS evidence_ref,
                NULL::text AS historical_status
           FROM public.commande_ligne cl
          WHERE cl.commande_id = ANY($1::bigint[])
          ORDER BY cl.id ASC
          LIMIT ${CAP}`,
        [ids]
      )),
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "ORDERED_BY",
          fromType: "commande",
          toType: "bon_livraison",
          proof: "proven",
          source: "bon_livraison.commande_id",
        },
        `SELECT bl.commande_id::text AS from_id, bl.id::text AS to_id,
                NULL::float8 AS qty, NULL::text AS unit,
                bl.date_creation::text AS effective_at, bl.id::text AS evidence_ref,
                bl.statut AS historical_status
           FROM public.bon_livraison bl
          WHERE bl.commande_id = ANY($1::bigint[])
          ORDER BY bl.date_creation DESC
          LIMIT ${CAP}`,
        [ids]
      )),
      ...(await edgesFrom(
        {
          direction: "downstream",
          relation: "ORDER_LINE_OF",
          fromType: "commande",
          toType: "of",
          proof: "proven",
          source: "ordres_fabrication.commande_id",
        },
        `SELECT o.commande_id::text AS from_id, o.id::text AS to_id,
                o.quantite_lancee::float8 AS qty, 'pièce'::text AS unit,
                o.created_at AS effective_at, o.id::text AS evidence_ref,
                o.statut::text AS historical_status
           FROM public.ordres_fabrication o
          WHERE o.commande_id = ANY($1::bigint[])
          ORDER BY o.id DESC
          LIMIT ${CAP}`,
        [ids]
      )),
    ];
  }

  return [
    ...(await edgesFrom(
      {
        direction: "upstream",
        relation: "ORDERED_BY",
        fromType: "client",
        toType: "commande",
        proof: "proven",
        source: "commande_client.client_id",
      },
      `SELECT cc.client_id::text AS from_id, cc.id::text AS to_id,
              NULL::float8 AS qty, NULL::text AS unit,
              cc.date_commande::text AS effective_at, cc.id::text AS evidence_ref,
              cc.order_type AS historical_status
         FROM public.commande_client cc
        WHERE cc.id = ANY($1::bigint[]) AND cc.client_id IS NOT NULL
        LIMIT ${CAP}`,
      [ids]
    )),
    ...(await edgesFrom(
      {
        direction: "upstream",
        relation: "QUOTED_BY",
        fromType: "devis",
        toType: "commande",
        proof: "proven",
        source: "commande_client.devis_id",
      },
      `SELECT cc.devis_id::text AS from_id, cc.id::text AS to_id,
              NULL::float8 AS qty, NULL::text AS unit,
              cc.date_commande::text AS effective_at, cc.id::text AS evidence_ref,
              NULL::text AS historical_status
         FROM public.commande_client cc
        WHERE cc.id = ANY($1::bigint[]) AND cc.devis_id IS NOT NULL
        LIMIT ${CAP}`,
      [ids]
    )),
  ];
};

const expandDevis: Expander = async (rawIds, direction) => {
  const ids = bigints(rawIds);
  if (!ids.length || direction !== "downstream") return [];
  return [
    ...(await edgesFrom(
      {
        direction: "downstream",
        relation: "QUOTED_BY",
        fromType: "devis",
        toType: "commande",
        proof: "proven",
        source: "commande_client.devis_id",
      },
      `SELECT cc.devis_id::text AS from_id, cc.id::text AS to_id,
              NULL::float8 AS qty, NULL::text AS unit,
              cc.date_commande::text AS effective_at, cc.id::text AS evidence_ref,
              NULL::text AS historical_status
         FROM public.commande_client cc
        WHERE cc.devis_id = ANY($1::bigint[])
        LIMIT ${CAP}`,
      [ids]
    )),
    ...(await edgesFrom(
      {
        direction: "downstream",
        relation: "QUOTED_BY",
        fromType: "devis",
        toType: "affaire",
        proof: "proven",
        source: "affaire.devis_id",
      },
      `SELECT a.devis_id::text AS from_id, a.id::text AS to_id,
              NULL::float8 AS qty, NULL::text AS unit,
              a.date_ouverture::text AS effective_at, a.id::text AS evidence_ref,
              a.statut AS historical_status
         FROM public.affaire a
        WHERE a.devis_id = ANY($1::bigint[])
        LIMIT ${CAP}`,
      [ids]
    )),
  ];
};

const expandArticle: Expander = async (rawIds, direction) => {
  const ids = uuids(rawIds);
  if (!ids.length) return [];
  if (direction === "upstream") {
    return edgesFrom(
      {
        direction: "upstream",
        relation: "ARTICLE_OF",
        fromType: "piece_technique",
        toType: "article",
        proof: "proven",
        source: "articles.piece_technique_id",
      },
      `SELECT a.piece_technique_id::text AS from_id, a.id::text AS to_id,
              NULL::float8 AS qty, a.unite AS unit,
              a.created_at AS effective_at, a.id::text AS evidence_ref,
              a.status AS historical_status
         FROM public.articles a
        WHERE a.id = ANY($1::uuid[]) AND a.piece_technique_id IS NOT NULL
        LIMIT ${CAP}`,
      [ids]
    );
  }
  // Aval d'un article : on ne déplie PAS tous ses lots (volume non borné et
  // sans valeur de preuve). L'opérateur part d'un lot, d'un OF ou d'un BL.
  return [];
};

const expandPieceVersion: Expander = async (rawIds, direction, ctx) => {
  const ids = uuids(rawIds);
  if (!ids.length) return [];
  if (direction === "upstream") {
    return edgesFrom(
      {
        direction: "upstream",
        relation: "USES_VERSION",
        fromType: "piece_technique",
        toType: "piece_version",
        proof: "proven",
        source: "piece_technique_versions.piece_technique_id",
      },
      `SELECT v.piece_technique_id::text AS from_id, v.id::text AS to_id,
              NULL::float8 AS qty, NULL::text AS unit,
              COALESCE(v.date_effet::text, v.created_at::text) AS effective_at,
              v.id::text AS evidence_ref, v.statut AS historical_status
         FROM public.piece_technique_versions v
        WHERE v.id = ANY($1::uuid[])
        LIMIT ${CAP}`,
      [ids]
    );
  }
  // Partager un indice ne rattache pas les autres OF à la matière recherchée.
  // Le dépliage explicite d'une version conserve la liste de ses utilisations.
  if (ctx.root && (ctx.root.type !== "piece_version" || !ids.includes(ctx.root.id))) return [];
  return edgesFrom(
    {
      direction: "downstream",
      relation: "USES_VERSION",
      fromType: "piece_version",
      toType: "of",
      proof: "proven",
      source: "of_technical_snapshots.piece_technique_version_id",
    },
    `SELECT s.piece_technique_version_id::text AS from_id, s.of_id::text AS to_id,
            NULL::float8 AS qty, NULL::text AS unit,
            s.created_at AS effective_at, s.snapshot_sha256 AS evidence_ref,
            NULL::text AS historical_status
       FROM public.of_technical_snapshots s
      WHERE s.piece_technique_version_id = ANY($1::uuid[])
        AND ($2::timestamptz IS NULL OR s.created_at <= $2::timestamptz)
      ORDER BY s.created_at DESC, s.of_id
      LIMIT ${CAP}`,
    [ctx.root ? [ctx.root.id] : ids, ctx.asOf]
  );
};

/* -------------------------------------------------------------------------- */
/* Documents applicables et liens historiques                                 */
/* -------------------------------------------------------------------------- */

/** Applicable versions only. Resolve the parent and document together so
 * stale links, drafts, quarantined files and cross-module documents stay hidden.
 * A plan can be reused by several revisions of the same technical part. */
async function documentEdges(
  refs: TraceabilityNodeRef[], ctx: NeighborContext,
): Promise<NeighborEdge[]> {
  const { documentParents: parents, documents } = ctx;
  if (!parents?.size || !documents) return [];
  const anchors = refs.flatMap(ref => Array.from(parents, ([key, type]) =>
    ref.type === type ? { key, id: ref.id } : null).filter(x => x !== null));
  const direct = uuids(refs.filter(ref => ref.type === "document" && !documents.has(ref.id)).map(ref => ref.id));
  if (!anchors.length && !direct.length) return [];

  const rows = await safeQuery(
    `WITH linked AS (
       SELECT l.*, scope.kind,
              CASE WHEN l.entity_id ~* '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' THEN l.entity_id::uuid END AS parent_uuid
         FROM public.ged_document_links l
         JOIN unnest($1::text[], $2::text[]) AS scope(key, kind) ON scope.key = upper(l.entity_type)
        WHERE (upper(l.entity_type), l.entity_id) IN (SELECT * FROM unnest($3::text[], $4::text[]))
           OR l.document_id = ANY($5::uuid[])
     )
     SELECT l.kind, l.entity_id AS from_id, d.id::text AS to_id, d.code, c.label, d.class_key, l.link_role,
            v.id::text AS evidence_ref, v.version_number, v.status AS historical_status,
            GREATEST(l.created_at, v.created_at, v.published_at) AS effective_at
       FROM linked l
       JOIN public.ged_documents d ON d.id = l.document_id AND d.archived_at IS NULL
       JOIN public.ged_document_classes c ON c.class_key = d.class_key
       JOIN public.ged_document_versions v ON v.document_id = d.id AND v.id = d.current_version_id AND v.status = 'APPLICABLE'
       LEFT JOIN public.ged_upload_sessions upload ON upload.id = v.upload_session_id
       LEFT JOIN public.piece_technique_versions rev ON l.kind = 'piece_version' AND rev.id = l.parent_uuid
      WHERE ((upload.scan_status = 'clean' AND upload.quarantine_status = 'released')
             OR (v.upload_session_id IS NULL AND d.class_key IN ('CERP_AUTHORITATIVE_PDF', 'CERP_SYSTEM_SNAPSHOT')))
        AND ($6::timestamptz IS NULL OR GREATEST(l.created_at, v.created_at, v.published_at) <= $6)
        AND CASE l.kind
          WHEN 'of' THEN EXISTS (SELECT 1 FROM public.ordres_fabrication o
            WHERE o.id = CASE WHEN l.entity_id ~ '^[1-9][0-9]{0,17}$' THEN l.entity_id::bigint END)
          WHEN 'bon_livraison' THEN EXISTS (SELECT 1 FROM public.bon_livraison b WHERE b.id=l.parent_uuid)
          WHEN 'facture' THEN EXISTS (SELECT 1 FROM public.facture f WHERE f.document_status='ISSUED' AND f.legal_number IS NOT NULL
            AND f.id=CASE WHEN l.entity_id ~ '^[1-9][0-9]{0,17}$' THEN l.entity_id::bigint END)
          WHEN 'commande' THEN EXISTS (SELECT 1 FROM public.commande_client c
            WHERE c.id=CASE WHEN l.entity_id ~ '^[1-9][0-9]{0,17}$' THEN l.entity_id::bigint END)
          WHEN 'affaire' THEN EXISTS (SELECT 1 FROM public.affaire a
            WHERE a.id=CASE WHEN l.entity_id ~ '^[1-9][0-9]{0,17}$' THEN l.entity_id::bigint END)
          WHEN 'commande_fournisseur' THEN EXISTS (SELECT 1 FROM public.commande_fournisseur cf WHERE cf.id = l.parent_uuid)
          WHEN 'piece_version' THEN rev.id IS NOT NULL AND EXISTS (SELECT 1 FROM public.pieces_techniques p WHERE p.id = rev.piece_technique_id)
          WHEN 'piece_technique' THEN EXISTS (SELECT 1 FROM public.pieces_techniques p WHERE p.id = l.parent_uuid)
          ELSE false END
        AND NOT EXISTS (
          SELECT 1 FROM public.ged_document_links other
           WHERE other.document_id = d.id AND other.id <> l.id AND NOT (
             l.kind = 'piece_version' AND other.entity_type = 'PIECE_TECHNIQUE_VERSION' AND EXISTS (
               SELECT 1 FROM public.piece_technique_versions sibling
                WHERE sibling.piece_technique_id = rev.piece_technique_id AND sibling.id::text = other.entity_id
             )
           )
        )
      ORDER BY l.entity_type, l.entity_id, l.created_at DESC, l.id
      LIMIT ${CAP}`,
    [[...parents.keys()], [...parents.values()], anchors.map(x => x.key), anchors.map(x => x.id), direct, ctx.asOf]
  );
  // Match a split only against already authorised, applicable scan versions.
  // Never infer that the latest PDF is the one used for separation.
  const scanOrders = bigints(rows
    .filter(row=>row.kind==="of" && row.link_role==="RELEVE_CONTROLE_REALISE")
    .map(row=>String(row.from_id)));
  const confirmed = new Set(scanOrders.length ? (await safeQuery(
    `SELECT source.of_id::text AS common_id, proof.inspection_version_id::text AS version_id
       FROM public.of_symmetric_split_members source
       JOIN public.of_symmetric_split_releases proof ON proof.split_id = source.split_id
      WHERE source.member_role='COMMON' AND source.of_id = ANY($1::bigint[])
        AND ($2::timestamptz IS NULL OR proof.created_at <= $2)`,
    [scanOrders,ctx.asOf],
  )).map(row=>String(row.common_id)+":"+String(row.version_id)) : []);
  const out: NeighborEdge[] = [];
  for (const row of rows) {
    const id = str(row.to_id);
    const code = str(row.code);
    const splitProof = row.kind==="of" && row.class_key==="RELEVE_CONTROLE" && row.link_role==="RELEVE_CONTROLE_REALISE"
      && confirmed.has(String(row.from_id)+":"+String(row.evidence_ref));
    if (!id || !code) continue;
    const edge = toEdge({
      direction: direct.includes(id) ? "upstream" : "lateral",
      relation: "DOCUMENTED_BY", fromType: row.kind as TraceabilityNodeType, toType: "document",
      proof: "proven", source: "ged_document_links.document_id",
    }, row);
    if (!edge) continue;
    // Do not put titles supplied by users, filenames, download links, blobs,
    // paths or storage keys in the graph or its export.
    documents.set(id, {
      node_id: `document:${id}`, type: "document", type_label: "Document", family: "preuve",
      id, code, label: `${documentLabel(row, str(row.label), splitProof)} · v${row.version_number}`,
      status: edge.historical_status, date: edge.effective_at, qty: null, unit: null,
      route: `/ged?recherche=${encodeURIComponent(code)}`, masked: false, meta: { link_role: str(row.link_role), ...(splitProof ? {split_proof:true} : {}) },
    });
    out.push(edge);
  }
  return out;
}

/** Same eligibility and parent checks as expansion. Search by document
 * number only, without looking through filenames or private content. */
export async function visibleDocumentByCode(code: string, documentParents: DocumentParents) {
  const documents = new Map<string,TraceabilityNodeDTO>();
  if (!documentParents.size || !/^[\p{L}\p{N}._-]{2,100}$/u.test(code)) return [];
  const matches = await safeQuery(`SELECT id::text AS id FROM public.ged_documents
    WHERE code IN ($1,upper($1)) AND archived_at IS NULL ORDER BY code LIMIT 2`,[code]);
  const refs = matches.flatMap(row=> {
    const id = str(row.id);
    return id ? [{type:"document" as const,id}] : [];
  });
  await documentEdges(refs, {documentParents,documents,lateralOn:"downstream",asOf:null});
  return [...documents.values()];
}

/**
 * `public.traceability_links` (patch 20260228) n'a JAMAIS eu d'écrivain
 * applicatif : l'audit de #142 confirme qu'aucun service n'y insère. Elle reste
 * lue pour ne rien perdre d'un éventuel import, mais elle n'est PAS une source
 * de vérité : ses arêtes sortent en `declared` et jamais en `proven`.
 * Cf. ADR-0028.
 */
async function legacyLinkEdges(
  refs: TraceabilityNodeRef[],
  direction: "upstream" | "downstream"
): Promise<NeighborEdge[]> {
  if (!refs.length) return [];
  const types = refs.map((r) => r.type);
  const idsList = refs.map((r) => r.id);
  // Le nœud d'ancrage est la SOURCE du lien quand on descend, la CIBLE quand on
  // remonte. Les colonnes restituées gardent toujours le sens réel du lien.
  const anchorIsSource = direction === "downstream";

  const rows = await safeQuery(
    `SELECT tl.source_id AS from_id,
            tl.target_id AS to_id,
            tl.source_type AS from_type,
            tl.target_type AS to_type,
            tl.link_type, tl.created_at AS effective_at, tl.id::text AS evidence_ref
       FROM public.traceability_links tl
       JOIN unnest($1::text[], $2::text[]) AS seed(t, i)
         ON seed.t = ${anchorIsSource ? "tl.source_type" : "tl.target_type"}
        AND seed.i = ${anchorIsSource ? "tl.source_id" : "tl.target_id"}
      ORDER BY tl.created_at DESC
      LIMIT ${CAP}`,
    [types, idsList]
  );

  const out: NeighborEdge[] = [];
  for (const row of rows) {
    const fromId = str(row.from_id);
    const toId = str(row.to_id);
    const fromType = str(row.from_type) as TraceabilityNodeType | null;
    const toType = str(row.to_type) as TraceabilityNodeType | null;
    if (!fromId || !toId || !fromType || !toType) continue;
    if (!NODE_TYPE_SET.has(fromType) || !NODE_TYPE_SET.has(toType)) continue;
    // Unscoped legacy links cannot substitute for an issued invoice allocation
    // or an authorised, applicable GED version.
    if ([fromType, toType].some(type => type === "document" || type === "facture")) continue;
    out.push({
      direction,
      relation: "LEGACY_LINK",
      from: { type: fromType, id: fromId },
      to: { type: toType, id: toId },
      proof_level: "declared",
      proof_source: "traceability_links (table historique, sans écrivain applicatif)",
      effective_at: iso(row.effective_at),
      qty: null,
      unit: null,
      correlation_id: null,
      evidence_ref: str(row.evidence_ref),
      historical_status: null,
      meta: { link_type: str(row.link_type) },
    });
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Point d'entrée                                                             */
/* -------------------------------------------------------------------------- */

const expandAsbuilt: Expander = async (rawIds, direction, ctx) => {
  const ids = uuids(rawIds);
  if (!ids.length || direction !== "upstream") return [];
  return edgesFrom({
    direction, relation:"DOCUMENTED_BY", fromType:"lot", toType:"asbuilt_pack",
    proof:"proven", source:"asbuilt_pack_versions.lot_fg_id",
  }, `SELECT p.lot_fg_id::text AS from_id, p.id::text AS to_id,
             NULL::float8 AS qty, NULL::text AS unit, p.generated_at AS effective_at,
             p.id::text AS evidence_ref, p.status AS historical_status
        FROM public.asbuilt_pack_versions p
       WHERE p.id=ANY($1::uuid[]) AND ($2::timestamptz IS NULL OR p.generated_at<=$2::timestamptz)
       LIMIT ${CAP}`,[ids,ctx.asOf]);
};

const EXPANDERS: Partial<Record<TraceabilityNodeType, Expander>> = {
  lot: expandLot,
  asbuilt_pack: expandAsbuilt,
  material_bar: expandMaterialBar,
  of: expandOf,
  of_operation: expandOfOperation,
  pointage: expandPointage,
  of_receipt: expandOfReceipt,
  stock_movement: expandStockMovement,
  reservation: expandReservation,
  reception_ligne: expandReceptionLigne,
  reception_fournisseur: expandReceptionFournisseur,
  reception_inspection: expandReceptionInspection,
  commande_fournisseur: expandCommandeFournisseur,
  fournisseur: expandFournisseur,
  quality_control: expandQualityControl,
  quality_measurement: expandQualityMeasurement,
  metrology_equipment: expandMetrologyEquipment,
  non_conformity: expandNonConformity,
  derogation: expandDerogation,
  release_decision: expandReleaseDecision,
  facture: expandFacture,
  bon_livraison: expandBonLivraison,
  bon_livraison_ligne: expandBonLivraisonLigne,
  affaire: expandAffaire,
  commande: expandCommande,
  devis: expandDevis,
  article: expandArticle,
  piece_version: expandPieceVersion,
};

/**
 * Voisinage d'une FRONTIÈRE complète : un aller-retour par type présent, pas
 * par nœud. C'est le contrat qui rend le moteur linéaire en profondeur.
 */
export async function repoFetchNeighborsBatched(
  refs: TraceabilityNodeRef[],
  direction: "upstream" | "downstream",
  ctx: NeighborContext
): Promise<NeighborEdge[]> {
  if (!refs.length) return [];

  const byType = new Map<TraceabilityNodeType, string[]>();
  for (const ref of refs) {
    const arr = byType.get(ref.type);
    if (arr) arr.push(ref.id);
    else byType.set(ref.type, [ref.id]);
  }

  const jobs: Array<Promise<NeighborEdge[]>> = [];
  for (const [type, ids] of byType) {
    const expander = EXPANDERS[type];
    if (!expander) continue;
    jobs.push(expander(ids, direction, ctx));
  }
  if (direction === ctx.lateralOn) jobs.push(documentEdges(refs, ctx));
  jobs.push(legacyLinkEdges(refs, direction));

  const results = await Promise.all(jobs);
  const out: NeighborEdge[] = [];
  for (const chunk of results) out.push(...chunk);
  return out;
}
