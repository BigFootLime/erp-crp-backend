import { generatedPrioritySql } from "./order-workshop-priority";
import { pieceOperationSource, operationPackagingSql, operationProgramsSql, operationTimeOriginSql } from "../../gammes/repository/workshop-settings.sql";
import {createPreparationDraftTree} from './preparation-generation';
import { assignGeneratedWorkstationDefaults } from '../repository/workstation-defaults.repository';
import {synchronizeDraftChildrenTx} from '../repository/preparation-children.repository';
import { PREPARATION_RULES_VERSION } from './preparation-rules';
// Moteur unique de génération récursive des OF (#55/#141/#170).
//
// Ce module de domaine est LE service partagé exigé par #170 : le lancement de
// commande (commande-client), l'action contrôlée depuis l'affaire et
// l'endpoint manuel autorisé passent tous par createRecursiveOrdresFabrication.
// Il a été déplacé depuis commande-client.repository.ts (#55/#168) sans créer
// de second moteur ; les durcissements #170 sont :
//   - cycle de nomenclature détecté explicitement avec chemin complet (422),
//   - profondeur bornée avec refus explicite au-delà (422),
//   - lignes de nomenclature filtrées par la version applicable du parent
//     (cohérence arbre généré ↔ snapshot figé),
//   - snapshot enrichi (achats, documents avec hash) pour la preuve industrielle,
//   - hash source + clé d'idempotence + résultat persistés sur le batch.
//
// Un composant présent dans plusieurs branches produit UN OF PAR OCCURRENCE
// (clé = chemin technique complet). Aucun regroupement implicite.

import { applicableBomScopeSql } from "../../pieces-techniques/repository/bom-version-scope.sql";
import crypto from "node:crypto";
import type { PoolClient } from "pg";
import { HttpError } from "../../../utils/httpError";
import { generateTransactionalBusinessCode } from "../../../shared/codes/code-generator.service";
import { usesPreparationRules } from '../repository/production-preparation.repository';

export type Queryable = Pick<PoolClient, "query">;

/** A resumed physical cohort is already the native root OF for its commercial
 * line. A later generic launch must stop explicitly rather than create a
 * second root or rewrite the opening checkpoints. */
async function assertNoWipResumptionForCommercialLine(tx: Queryable, params: {
  commande_id: number | null;
  commande_ligne_id: number | null;
  livraison_affaire_id: number | null;
}) {
  if (params.commande_id == null || params.commande_ligne_id == null) return;
  const installed = (await tx.query<{ installed: boolean }>(
    "SELECT to_regclass('public.data_cutover_wip_resumptions') IS NOT NULL AS installed",
  )).rows[0]?.installed === true;
  if (!installed) return;
  const resumed = await tx.query<{ id: string; numero: string }>(
    `SELECT resume.id::text AS id,ordre.numero
       FROM public.data_cutover_wip_resumptions resume
       JOIN public.ordres_fabrication ordre ON ordre.id=resume.of_id
      WHERE ordre.commande_id=$1::bigint
        AND ordre.commande_ligne_id=$2::bigint
        AND ordre.affaire_id IS NOT DISTINCT FROM $3::bigint
      ORDER BY ordre.id FOR KEY SHARE OF ordre`,
    [params.commande_id, params.commande_ligne_id, params.livraison_affaire_id],
  );
  if (resumed.rows.length) {
    throw new HttpError(409, "CUTOVER_WIP_RESUMPTION_EXISTS", "Un encours repris est déjà rattaché à cette ligne. Terminez ou corrigez cet OF avant de relancer une fabrication.", {
      resumed_of_references: resumed.rows.map((row) => row.numero),
    });
  }
}

function toInt(value: unknown, label = "id"): number {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number.parseInt(value, 10);
  throw new Error(`Invalid ${label}: ${String(value)}`);
}

export const HARD_MAX_GENERATION_DEPTH = 50;

export type FabricationGenerationNode = {
  key: string;
  parent_key: string | null;
  bom_line_id: string | null;
  parent_piece_technique_id: string | null;
  piece_technique_id: string;
  article_id: string | null;
  code_piece: string;
  designation: string;
  version_number: number;
  level: number;
  ordre_affichage: number;
  quantite_par_parent: number;
  quantite_cumulee: number;
};

type RawTreeRow = FabricationGenerationNode & { is_cycle?: boolean | null };

/**
 * Charge l'arbre de fabrication (sous-pièces fabriquées uniquement) depuis la
 * nomenclature versionnée. Les lignes de nomenclature rattachées à une version
 * précise ne sont suivies que lorsque cette version est la version APPLICABLE
 * du parent ; les lignes historiques sans version restent suivies (compat).
 *
 * Refus explicites (#170 §6) :
 *  - cycle direct ou indirect → 422 BOM_CYCLE_DETECTED avec le chemin complet ;
 *  - profondeur au-delà de HARD_MAX_GENERATION_DEPTH → 422 OF_MAX_DEPTH_EXCEEDED.
 */
export async function loadFabricationGenerationTree(
  tx: Queryable,
  pieceTechniqueId: string,
  maxDepth = HARD_MAX_GENERATION_DEPTH
): Promise<FabricationGenerationNode[]> {
  const depth = Math.max(1, Math.min(HARD_MAX_GENERATION_DEPTH, Math.trunc(maxDepth)));
  const res = await tx.query<RawTreeRow>(
    `
      WITH RECURSIVE tree AS (
        SELECT
          NULL::uuid AS bom_line_id,
          NULL::uuid AS parent_piece_technique_id,
          p.id AS piece_technique_id,
          p.article_id,
          p.code_piece,
          p.designation,
          p.version_number,
          0::int AS level,
          ARRAY[p.id]::uuid[] AS path_ids,
          ARRAY[0]::int[] AS order_path,
          0::int AS ordre_affichage,
          1::numeric AS quantite_par_parent,
          1::numeric AS quantite_cumulee,
          false AS is_cycle
        FROM public.pieces_techniques p
        WHERE p.id = $1::uuid
          AND p.deleted_at IS NULL

        UNION ALL

        SELECT
          n.id AS bom_line_id,
          n.parent_piece_technique_id,
          child.id AS piece_technique_id,
          child.article_id,
          child.code_piece,
          child.designation,
          child.version_number,
          tree.level + 1 AS level,
          tree.path_ids || child.id AS path_ids,
          tree.order_path || n.rang AS order_path,
          n.rang::int AS ordre_affichage,
          n.quantite AS quantite_par_parent,
          tree.quantite_cumulee * n.quantite AS quantite_cumulee,
          child.id = ANY(tree.path_ids) AS is_cycle
        FROM tree
        JOIN public.pieces_techniques_nomenclature n
          ON n.parent_piece_technique_id = tree.piece_technique_id
        JOIN public.pieces_techniques child
          ON child.id = n.child_piece_technique_id
         AND child.deleted_at IS NULL
        LEFT JOIN LATERAL (
          SELECT pv.id
          FROM public.piece_technique_versions pv
          WHERE pv.piece_technique_id = tree.piece_technique_id
            AND pv.statut = 'APPLICABLE'
            AND (pv.date_effet IS NULL OR pv.date_effet <= CURRENT_DATE)
          ORDER BY pv.date_effet DESC NULLS LAST, pv.created_at DESC
          LIMIT 1
        ) av ON true
        WHERE tree.level < $2::int
          AND NOT tree.is_cycle
          AND ${applicableBomScopeSql('n', 'tree.piece_technique_id', 'av.id')}
      )
      SELECT
        array_to_string(path_ids::text[], '/') AS key,
        CASE
          WHEN array_length(path_ids, 1) > 1
            THEN array_to_string(path_ids[1:(array_length(path_ids, 1) - 1)]::text[], '/')
          ELSE NULL
        END AS parent_key,
        bom_line_id::text AS bom_line_id,
        parent_piece_technique_id::text AS parent_piece_technique_id,
        piece_technique_id::text AS piece_technique_id,
        article_id::text AS article_id,
        code_piece,
        designation,
        version_number::int AS version_number,
        level,
        ordre_affichage,
        quantite_par_parent::float8 AS quantite_par_parent,
        quantite_cumulee::float8 AS quantite_cumulee,
        is_cycle
      FROM tree
      ORDER BY order_path ASC, piece_technique_id ASC
    `,
    [pieceTechniqueId, depth + 1]
  );

  const cycleRow = res.rows.find((row) => row.is_cycle === true);
  if (cycleRow) {
    throw new HttpError(
      422,
      "BOM_CYCLE_DETECTED",
      `Cycle de nomenclature détecté sur la pièce ${cycleRow.code_piece} (chemin: ${cycleRow.key})`,
      { piece_technique_id: cycleRow.piece_technique_id, code_piece: cycleRow.code_piece, structure_path: cycleRow.key }
    );
  }

  const tooDeep = res.rows.find((row) => Number(row.level) > depth);
  if (tooDeep) {
    throw new HttpError(
      422,
      "OF_MAX_DEPTH_EXCEEDED",
      `L'arborescence de fabrication dépasse la profondeur maximale autorisée (${depth}).`,
      { max_depth: depth, structure_path: tooDeep.key }
    );
  }

  return res.rows
    .filter((row) => row.is_cycle !== true && Number(row.level) <= depth)
    .map((row) => ({
      key: row.key,
      parent_key: row.parent_key,
      bom_line_id: row.bom_line_id,
      parent_piece_technique_id: row.parent_piece_technique_id,
      piece_technique_id: row.piece_technique_id,
      article_id: row.article_id,
      code_piece: row.code_piece,
      designation: row.designation,
      version_number: Number(row.version_number),
      level: Number(row.level),
      ordre_affichage: Number(row.ordre_affichage),
      quantite_par_parent: Number(row.quantite_par_parent),
      quantite_cumulee: Number(row.quantite_cumulee),
    }));
}

export async function allocateOrdreFabricationId(tx: Queryable): Promise<number> {
  const idRes = await tx.query<{ of_id: string }>(
    `SELECT nextval(pg_get_serial_sequence('public.ordres_fabrication','id'))::text AS of_id`
  );
  return toInt(idRes.rows[0]?.of_id, "ordres_fabrication.id");
}

/**
 * Recopie les opérations de la gamme applicable dans l'OF (#384).
 *
 * SNAPSHOT, PAS RÉFÉRENCE. Chaque valeur de gamme est FIGÉE dans la ligne d'OF :
 * famille machine, machine, numéro de programme, centre de frais (id ET code
 * lisible), tarif retenu (`cf_rate_id`), provenance et date d'effet du taux.
 * Le code du centre de frais est recopié en clair (`cf_code_snapshot`) pour que
 * l'archivage ultérieur d'un centre n'efface pas la trace.
 *
 * LE TAUX N'EST PAS RÉSOLU À NOUVEAU AU LANCEMENT : on recopie celui que la
 * gamme porte déjà (gelé à la saisie depuis `production_cost_center_rates`).
 * Re-résoudre ferait diverger le coût de l'OF de la gamme publiée que les
 * Méthodes ont validée, sans que personne ne l'ait décidé. Un tarif posé APRÈS
 * le lancement ne touche donc rien — c'est l'invariant demandé.
 *
 * FORMULE ALIGNÉE SUR `methodes-policy.computeOperationTimes` :
 *   temps_fabrication = tf_unit × qte × coef
 *   temps_final       = tp + temps_fabrication
 * L'implémentation précédente calculait `(tp + tf_unit × qte) × coef`, ce qui
 * appliquait le coefficient AUSSI au temps de préparation : l'OF affichait alors
 * un temps différent de la gamme dès que `coef ≠ 1` et `tp ≠ 0`.
 *
 * `qte` est la QUANTITÉ DE BASE de la gamme, jamais la quantité de l'OF : la
 * multiplication par la quantité lancée appartient au calcul de charge, pas au
 * temps unitaire figé. Aucune double multiplication ici.
 */
export async function copyPieceOperationsToOf(tx: Queryable, params: {
  of_id: number;
  piece_technique_id: string;
  gamme_id: string | null;
  excluded_operations?: readonly string[];
}): Promise<number> {
  // RÉVISION R00 — créée AVANT les opérations (#370).
  //
  // `of_operations.revision_id` est NOT NULL depuis le versioning d'OF : toute
  // opération appartient à une révision. Sans cette R00, la génération d'OF
  // échouerait en 23502 sur la première insertion d'opération.
  //
  // `WHERE NOT EXISTS` plutôt que `ON CONFLICT` : l'unicité d'une révision ACTIVE
  // est portée par un index PARTIEL (`of_revisions_active_uq … WHERE statut =
  // 'ACTIVE'`), sur lequel `ON CONFLICT` ne peut pas s'appuyer. La garde rend la
  // fonction rejouable sans créer de seconde R00.
  await tx.query(
    `
      INSERT INTO public.of_revisions (
        of_id, revision_rank, revision_code, statut, snapshot, snapshot_sha256, activated_at
      )
      SELECT $1::bigint, 0, 'R00', 'ACTIVE',
             jsonb_build_object('origin', 'GENERATION', 'of_id', $1::bigint),
             encode(digest(('generation:' || $1::text), 'sha256'), 'hex'),
             now()
       WHERE NOT EXISTS (
         SELECT 1 FROM public.of_revisions WHERE of_id = $1::bigint
       )
    `,
    [params.of_id]
  );

  const operationsInsert = await tx.query(
    `
      INSERT INTO public.of_operations (
        of_id,
        revision_id,
        phase,
        designation,
        cf_id,
        cf_code_snapshot,
        cf_rate_id,
        poste_id,
        machine_id,
        machine_family_code,
        numero_programme,
        programme_ponctuel,
        hourly_rate_applied,
        hourly_rate_source,
        hourly_rate_effective_at,
        tp,
        tf_unit,
        qte,
        coef,
        temps_fabrication_planned,
        temps_total_planned,
        status,
        notes,
        source_piece_operation_id,
        conversion_input_qty,
        conversion_output_qty
      )
      SELECT
        $1::bigint AS of_id,
        -- Révision ACTIVE de cet OF, résolue en SQL : pas de valeur remontée puis
        -- réinjectée, donc pas de fenêtre où l'une des deux écritures manquerait.
        (SELECT r.id FROM public.of_revisions r
          WHERE r.of_id = $1::bigint AND r.statut = 'ACTIVE') AS revision_id,
        pto.phase,
        pto.designation,
        pto.cf_id,
        cf.code AS cf_code_snapshot,
        pto.cf_rate_id,
        NULLIF(to_jsonb(pto)->>'poste_id','')::uuid AS poste_id,
        pto.machine_id,
        pto.machine_family_code,
        pto.numero_programme,
        pto.programme_ponctuel,
        COALESCE(pto.taux_horaire, 0)::numeric AS hourly_rate_applied,
        pto.taux_horaire_source AS hourly_rate_source,
        pto.taux_horaire_effective_at AS hourly_rate_effective_at,
        COALESCE(pto.tp, 0)::numeric(16,6) AS tp,
        COALESCE(pto.tf_unit, 0)::numeric(16,6) AS tf_unit,
        COALESCE(pto.qte, 1)::numeric(12,3) AS qte,
        COALESCE(pto.coef, 1)::numeric(10,3) AS coef,
        ROUND(COALESCE(pto.tf_unit,0) * COALESCE(pto.qte,1) * COALESCE(pto.coef,1), 4)::numeric(12,4)
          AS temps_fabrication_planned,
        -- Preserve the routing precision. The 4-decimal display subtotal
        -- above must not become the input of the scheduling calculation.
        (COALESCE(pto.tp,0) + COALESCE(pto.tf_unit,0) * COALESCE(pto.qte,1)
          * COALESCE(pto.coef,1))::numeric(16,6) AS temps_total_planned,
        'TODO'::of_operation_status AS status,
        COALESCE(NULLIF(btrim(pto.consignes),''), pto.designation_2) AS notes,
        pto.id AS source_piece_operation_id,
        pto.conversion_input_qty,
        pto.conversion_output_qty
      FROM ${pieceOperationSource("pto")}
      LEFT JOIN public.centres_frais cf ON cf.id = pto.cf_id
      WHERE pto_source.piece_technique_id = $2::uuid
        AND (pto_source.gamme_id = $3::uuid OR ($3::uuid IS NULL AND pto_source.gamme_id IS NULL))
        AND NOT (pto.id = ANY($4::uuid[]))
      ORDER BY pto.phase ASC, pto.id ASC
    `,
    [params.of_id, params.piece_technique_id, params.gamme_id, params.excluded_operations ?? []]
  );

  await assignGeneratedWorkstationDefaults(tx,params.of_id);
  return operationsInsert.rowCount ?? 0;
}

export type ApplicableTechnicalSnapshot = {
  version_id: string;
  gamme_id: string | null;
  version_interne: number | null;
  snapshot: unknown;
  sha256: string;
  excluded_operations?: string[];
};

export type HistoricalTechnicalSnapshot = ApplicableTechnicalSnapshot & {
  /**
   * A cutover-only snapshot may be based on a version that was once
   * applicable and has since become obsolete.  Ordinary OF generation must
   * keep using the current applicable version.
   */
  historical_published: true;
};

type VersionNotApplicableDetails = {
  piece_technique_id: string;
  code_piece: string;
  designation: string;
  versions: Array<{
    id: string;
    indice: string;
    statut: string;
    date_effet: string | null;
    effective_now: boolean;
  }>;
};

async function loadVersionNotApplicableDetails(
  tx: Queryable,
  pieceTechniqueId: string
): Promise<VersionNotApplicableDetails | null> {
  const result = await tx.query<VersionNotApplicableDetails>(
    `
      SELECT pt.id::text AS piece_technique_id,
             pt.code_piece,
             pt.designation,
             COALESCE(
               jsonb_agg(
                 jsonb_build_object(
                   'id', v.id::text,
                   'indice', v.indice,
                   'statut', v.statut,
                   'date_effet', v.date_effet,
                   'effective_now', v.statut = 'APPLICABLE'
                     AND (v.date_effet IS NULL OR v.date_effet <= CURRENT_DATE)
                 )
                 ORDER BY v.date_effet DESC NULLS LAST, v.created_at DESC
               ) FILTER (WHERE v.id IS NOT NULL),
               '[]'::jsonb
             ) AS versions
        FROM public.pieces_techniques pt
        LEFT JOIN public.piece_technique_versions v ON v.piece_technique_id = pt.id
       WHERE pt.id = $1::uuid
       GROUP BY pt.id, pt.code_piece, pt.designation
    `,
    [pieceTechniqueId]
  );
  return result.rows[0] ?? null;
}

/**
 * Sélectionne la version applicable (ou valide une version épinglée) DANS la
 * transaction de génération, puis fige toutes les données de fabrication dans
 * un snapshot hashable : pièce, version, gamme, opérations, nomenclature,
 * achats/matières/sous-traitance et documents (nom + hash). Partagé par le
 * lancement de commande, la génération affaire/manuelle et l'OF direct : aucun
 * chemin ne contourne la même porte de version.
 */
export async function loadApplicableTechnicalSnapshot(
  tx: Queryable,
  pieceTechniqueId: string,
  opts?: { pinned_version_id?: string | null; pinned_gamme_id?: string | null; preparation_evidence?: unknown; allow_historical_published?: boolean }
): Promise<ApplicableTechnicalSnapshot> {
  const pinned = opts?.pinned_version_id ?? null;
  const allowHistoricalPublished = opts?.allow_historical_published === true;
  const versionRes = await tx.query<{
    version_id: string;
    gamme_id: string | null;
    version_interne: number | null;
  }>(
    `
      SELECT v.id::text AS version_id,
             g.id::text AS gamme_id,
             v.version_interne
      FROM public.piece_technique_versions v
      LEFT JOIN public.gammes g
        ON g.piece_technique_version_id = v.id
       AND CASE WHEN $4::uuid IS NULL THEN g.is_current ELSE g.id=$4::uuid END
      WHERE v.piece_technique_id = $1::uuid
        AND (
          ($3::boolean AND v.id=$2::uuid AND v.statut IN ('APPLICABLE','OBSOLETE'))
          OR (NOT $3::boolean AND (
            ($2::uuid IS NOT NULL AND v.id=$2::uuid AND v.statut <> 'OBSOLETE')
            OR ($2::uuid IS NULL AND v.statut = 'APPLICABLE')
          ) AND (v.date_effet IS NULL OR v.date_effet <= CURRENT_DATE))
        )
      ORDER BY v.date_effet DESC NULLS LAST, v.created_at DESC
      LIMIT 1
    `,
    [pieceTechniqueId, pinned, allowHistoricalPublished, opts?.pinned_gamme_id ?? null]
  );
  const version = versionRes.rows[0] ?? null;
  if (!version) {
    const details = await loadVersionNotApplicableDetails(tx, pieceTechniqueId);
    throw new HttpError(
      422,
      "VERSION_NOT_APPLICABLE",
      `La pièce technique ${pieceTechniqueId} ne possède pas d’indice et de révision disponibles pour générer un OF.`,
      details ?? { piece_technique_id: pieceTechniqueId, code_piece: null, designation: null, versions: [] }
    );
  }
  if (pinned && version.version_id !== pinned) {
    throw new HttpError(
      409,
      "OF_VERSION_CONFLICT",
      "La version technique épinglée n'est plus la version applicable de la pièce. Rechargez l'aperçu.",
      { pinned_version_id: pinned, applicable_version_id: version.version_id }
    );
  }

  const snapshotRes = await tx.query<{ snapshot: unknown }>(
    `
      SELECT jsonb_build_object(
        'snapshot_schema_version', 2,
        'piece', jsonb_build_object('id', pt.id::text, 'code', pt.code_piece, 'designation', pt.designation),
        'version', jsonb_build_object(
          'id', v.id::text,
          'indice_externe', v.indice,
          'plan_version',v.plan_version,'sans_version',v.sans_version,
          'plan_reference', v.plan_reference,
          'code_metier', v.code_metier,
          'date_effet', v.date_effet
          ,'manufacturing_mode', v.manufacturing_mode
        ),
        'gamme', CASE WHEN g.id IS NULL THEN NULL ELSE jsonb_build_object(
          'id', g.id::text, 'nom', g.nom, 'code', g.code, 'designation', g.designation,
          'statut', g.statut, 'is_current', g.is_current, 'updated_at', g.updated_at
        ) END,
        -- Preuve figée d'une opération (#384). Les référentiels sont recopiés en
        -- CLAIR (code famille, code et libellé du centre de frais, code et nom
        -- machine) : renommer ou archiver un référentiel plus tard ne doit pas
        -- rendre le snapshot illisible. La clé unite_temps est explicite pour
        -- qu'un lecteur futur n'ait pas à deviner l'unité (heures décimales).
        'operations', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', op.id::text, 'phase', op.phase, 'ordre', op.ordre,
            'designation', op.designation, 'type_operation', op.type_operation,
            'machine_family_code', op.machine_family_code,
            'machine_family_libelle', fam.libelle,
            'machine_id', op.machine_id::text,
            'machine_code', mac.code,
            'machine_nom', COALESCE(mac.display_name, mac.name),
            'numero_programme', op.numero_programme,
            'programme_ponctuel', op.programme_ponctuel,
            'cf_id', op.cf_id::text,
            'cf_code', ccf.code,
            'cf_designation', ccf.designation,
            'cf_rate_id', op.cf_rate_id::text,
            'taux_horaire', op.taux_horaire,
            'taux_horaire_source', op.taux_horaire_source,
            'taux_horaire_effective_at', op.taux_horaire_effective_at,
            'devise', COALESCE(ccf.devise, 'EUR'),
            'unite_temps', 'HEURES_DECIMALES',
            'tp', op.tp, 'tf_unit', op.tf_unit, 'qte', op.qte, 'coef', op.coef,
            'temps_fabrication', op.temps_fabrication, 'temps_total', op.temps_total,
            'cout_mo', op.cout_mo,
            'consignes', op.consignes
          ) || CASE
            -- Preserve fingerprints of previous routings. The standard labour
            -- centre is already unambiguous in cf_code.
            WHEN op.type_operation = 'REPRISE' AND ccf.type_cf='MAIN_OEUVRE'
              AND upper(btrim(COALESCE(ccf.code,'')))<>'CF-MAIN-OEUVRE'
              AND op.machine_family_code IS NULL AND op.machine_id IS NULL
            THEN jsonb_build_object('cf_type', ccf.type_cf)
            ELSE '{}'::jsonb END || ${operationPackagingSql("op")} || ${operationProgramsSql("op")} || ${operationTimeOriginSql("op")} || jsonb_strip_nulls(jsonb_build_object('machine_ids',op.machine_ids,'programmation_minutes',op.programmation_minutes))
            ORDER BY op.phase, op.id)
          FROM ${pieceOperationSource("op")}
          LEFT JOIN public.production_machine_families fam ON fam.code = op.machine_family_code
          LEFT JOIN public.machines mac ON mac.id = op.machine_id
          LEFT JOIN public.centres_frais ccf ON ccf.id = op.cf_id
          WHERE op_source.piece_technique_id = pt.id
            AND (op_source.gamme_id = g.id OR (g.id IS NULL AND op_source.gamme_id IS NULL))
        ), '[]'::jsonb),
        'nomenclature', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', bom.id::text,
            'child_piece_technique_id', bom.child_piece_technique_id::text,
            'child_piece_technique_version_id', bom.child_piece_technique_version_id::text,
            'child_article_id', bom.child_article_id::text,
            'quantite', bom.quantite,
            'repere', bom.repere,
            'reference', COALESCE(child_version.plan_reference,child.code_piece,article.code),
            'indice', child_version.indice,
            'designation', COALESCE(child.designation,article.designation),
            'unit', COALESCE(article.unite,CASE WHEN bom.child_piece_technique_id IS NOT NULL THEN 'pièce' END)
          ) ORDER BY bom.rang, bom.id)
          FROM public.pieces_techniques_nomenclature bom
          LEFT JOIN public.pieces_techniques child ON child.id=bom.child_piece_technique_id
          LEFT JOIN LATERAL (
            SELECT candidate.plan_reference,candidate.indice FROM public.piece_technique_versions candidate
            WHERE candidate.piece_technique_id=bom.child_piece_technique_id
              AND ((bom.child_piece_technique_version_id IS NOT NULL AND candidate.id=bom.child_piece_technique_version_id)
                OR (bom.child_piece_technique_version_id IS NULL AND candidate.statut='APPLICABLE'
                  AND (candidate.date_effet IS NULL OR candidate.date_effet<=CURRENT_DATE)))
            ORDER BY candidate.date_effet DESC NULLS LAST,candidate.created_at DESC LIMIT 1
          ) child_version ON true
          LEFT JOIN public.articles article ON article.id=bom.child_article_id
          WHERE ${applicableBomScopeSql('bom', 'pt.id', 'v.id')}
        ), '[]'::jsonb),
        'achats', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', pa.id::text,
            'phase', pa.phase,
            'nom', pa.nom,
            'designation', pa.designation,
            'article_id', pa.article_id::text,
            'fournisseur_id', pa.fournisseur_id::text,
            'fournisseur_nom', pa.fournisseur_nom,
            'quantite', pa.quantite,
            'quantite_pieces', pa.quantite_pieces,
            'longueur_mm', pa.longueur_mm,
            'quantite_brut_mm', pa.quantite_brut_mm,
            'coefficient_chute', pa.coefficient_chute,
            'planned_blank_count', pa.planned_blank_count,
            'usable_blank_count', pa.usable_blank_count,
            'pu_achat', pa.pu_achat,
            'unite_prix', pa.unite_prix,
            'type_achat', pa.type_achat
          ) ORDER BY pa.phase NULLS LAST, pa.id)
          FROM public.pieces_techniques_achats pa
          WHERE pa.piece_technique_id = pt.id
            AND (pa.piece_technique_version_id = v.id OR (pa.piece_technique_version_id IS NULL AND NOT EXISTS(
              SELECT 1 FROM public.pieces_techniques_achats scoped WHERE scoped.piece_technique_version_id=v.id)))
        ), '[]'::jsonb),
        'legacy_documents', COALESCE((
          SELECT jsonb_agg(jsonb_build_object(
            'id', doc.id::text, 'name', doc.original_name, 'mime_type', doc.mime_type, 'sha256', doc.sha256
          ) ORDER BY doc.created_at, doc.id)
          FROM public.pieces_techniques_documents doc
          WHERE doc.piece_technique_id = pt.id AND doc.removed_at IS NULL
        ), '[]'::jsonb),
        'documents', COALESCE((
          SELECT jsonb_agg(jsonb_build_object('id',d.id,'version_id',dv.id,'role',l.link_role,'sha256',b.sha256) ORDER BY d.id,l.link_role)
          FROM public.ged_document_links l JOIN public.ged_documents d ON d.id=l.document_id AND d.archived_at IS NULL
          JOIN public.ged_document_versions dv ON dv.id=d.current_version_id AND dv.status='APPLICABLE'
          JOIN public.ged_blobs b ON b.id=dv.blob_id
          JOIN public.ged_upload_sessions us ON us.id=dv.upload_session_id AND us.scan_status='clean' AND us.quarantine_status='released'
          WHERE l.entity_type='PIECE_TECHNIQUE_VERSION' AND l.entity_id=v.id::text AND l.link_role IS DISTINCT FROM 'PLAN_SOUS_TRAITANCE'
        ),'[]'::jsonb),
        'preparation_decisions', COALESCE((SELECT decisions FROM public.piece_version_preparation WHERE piece_technique_version_id=v.id),'{}'::jsonb)
      ) AS snapshot
      FROM public.pieces_techniques pt
      JOIN public.piece_technique_versions v ON v.id = $2::uuid
      LEFT JOIN public.gammes g ON g.id = $3::uuid
      WHERE pt.id = $1::uuid
    `,
    [pieceTechniqueId, version.version_id, version.gamme_id]
  );
  const rawSnapshot = snapshotRes.rows[0]?.snapshot as (Record<string,unknown> & {
    operations:Array<{id:string}>;achats:Array<{id:string}>;
  }) | undefined;
  const evidence = opts?.preparation_evidence as {supplier_manufacturing_exclusions?:{purchases:string[];operations:string[]}} | undefined;
  const exclusions = evidence?.supplier_manufacturing_exclusions;
  const projectedSnapshot = rawSnapshot && exclusions ? {
    ...rawSnapshot,
    operations: rawSnapshot.operations.filter((op: {id:string}) => !exclusions.operations.includes(op.id)),
    achats: rawSnapshot.achats.filter((purchase: {id:string}) => !exclusions.purchases.includes(purchase.id)),
  } : rawSnapshot;
  const snapshot = projectedSnapshot && evidence ? { ...projectedSnapshot, preparation_evidence:evidence } : projectedSnapshot;
  if (!snapshot) {
    throw new HttpError(422, "TECHNICAL_DATA_INCOMPLETE", "Impossible de figer les données techniques de l'OF.");
  }
  return {
    ...version,
    snapshot,
    sha256: crypto.createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"),
    ...(exclusions?.operations.length ? {excluded_operations: exclusions.operations} : {}),
  };
}

/**
 * Cutover-only resolver for a version explicitly evidenced as the version
 * used before CERP. It can retain a published obsolete version. The regular
 * OF path accepts an explicitly chosen non-obsolete definition and otherwise
 * falls back to an applicable version; it never gains this historical opt-in.
 */
export async function loadHistoricalPublishedTechnicalSnapshot(
  tx: Queryable,
  pieceTechniqueId: string,
  historicalVersionId: string,
  opts?: { preparation_evidence?: unknown }
): Promise<HistoricalTechnicalSnapshot> {
  const technical = await loadApplicableTechnicalSnapshot(tx, pieceTechniqueId, {
    pinned_version_id: historicalVersionId,
    preparation_evidence: opts?.preparation_evidence,
    allow_historical_published: true,
  });
  return { ...technical, historical_published: true };
}

/**
 * Hash déterministe de la définition source réellement retenue pour un arbre :
 * l'aperçu le publie, la confirmation le revalide (409 si la définition a
 * changé entre-temps), le batch le persiste.
 */
export function computeOfSourceHash(
  tree: readonly FabricationGenerationNode[],
  technicalByKey: ReadonlyMap<string, ApplicableTechnicalSnapshot>
): string {
  const entries = tree.map((node) => {
    const technical = technicalByKey.get(node.key);
    return {
      key: node.key,
      piece_technique_id: node.piece_technique_id,
      version_id: technical?.version_id ?? null,
      snapshot_sha256: technical?.sha256 ?? null,
      quantite_par_parent: node.quantite_par_parent,
      quantite_cumulee: node.quantite_cumulee,
    };
  });
  return crypto.createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

export type PurchaseRequirement = {
  of_id: number;
  structure_path: string;
  piece_technique_id: string;
  achat_id: string | null;
  article_id: string | null;
  fournisseur_id: string | null;
  nom: string | null;
  designation: string | null;
  type_achat: string | null;
  qty_per_piece: number;
  qty_required: number;
};

function extractPurchaseRequirements(params: {
  of_id: number;
  structure_path: string;
  piece_technique_id: string;
  qty_lancee: number;
  snapshot: unknown;
}): PurchaseRequirement[] {
  const snapshot = params.snapshot as { achats?: unknown } | null;
  const achats = Array.isArray(snapshot?.achats) ? (snapshot?.achats as Array<Record<string, unknown>>) : [];
  return achats.map((achat) => {
    const qtyPerPiece = Number(achat.quantite ?? 0);
    const safeQty = Number.isFinite(qtyPerPiece) ? qtyPerPiece : 0;
    return {
      of_id: params.of_id,
      structure_path: params.structure_path,
      piece_technique_id: params.piece_technique_id,
      achat_id: typeof achat.id === "string" ? achat.id : null,
      article_id: typeof achat.article_id === "string" ? achat.article_id : null,
      fournisseur_id: typeof achat.fournisseur_id === "string" ? achat.fournisseur_id : null,
      nom: typeof achat.nom === "string" ? achat.nom : null,
      designation: typeof achat.designation === "string" ? achat.designation : null,
      type_achat: typeof achat.type_achat === "string" ? achat.type_achat : null,
      qty_per_piece: safeQty,
      qty_required: Number((safeQty * params.qty_lancee).toFixed(3)),
    };
  });
}

export type GeneratedOfRef = {
  id: number;
  root_of_id: number;
  parent_of_id: number | null;
  generation_level: number;
  commande_ligne_id: number | null;
  operations_count: number;
  technical_readiness?: "INCOMPLETE" | "READY_FOR_REVIEW" | "VALIDATED" | "BLOCKED";
  structure_path?: string;
};

export type RecursiveOfGenerationResult = {
  batch_id: string;
  root_of_id: number;
  ofs: GeneratedOfRef[];
  source_hash: string;
  purchase_requirements: PurchaseRequirement[];
  warnings: string[];
};

/**
 * Creates the traceable root placeholder required by a validated commercial
 * order when its technical revision is not applicable yet. No operation,
 * structure or technical snapshot is invented. The same line/batch is reused
 * on retry; it becomes planifiable only through technical preparation.
 */
export async function createIncompleteDraftOrdreFabrication(tx: Queryable, params: {
  commande_id: number;
  commande_numero: string;
  commande_ligne_id: number;
  livraison_affaire_id: number | null;
  client_id: string | null;
  article_id: string | null;
  piece_technique_id: string;
  selected_version_id?: string | null;
  qty_to_produce: number;
  user_id: number;
  assembly_feature_enabled?: boolean;
}): Promise<GeneratedOfRef> {
  const existing = await tx.query<GeneratedOfRef>(
    `SELECT o.id::bigint::int AS id,
            COALESCE(o.root_of_id, o.id)::bigint::int AS root_of_id,
            o.parent_of_id::bigint::int AS parent_of_id,
            o.generation_level::int AS generation_level,
            o.commande_ligne_id::bigint::int AS commande_ligne_id,
            (SELECT count(*)::int FROM public.of_operations op WHERE op.of_id = o.id) AS operations_count
       FROM public.ordres_fabrication o
      WHERE o.commande_id = $1::bigint
        AND o.commande_ligne_id = $2::bigint
        AND o.statut::text <> 'ANNULE'
      ORDER BY o.id
      LIMIT 1`,
    [params.commande_id, params.commande_ligne_id]
  );
  if (existing.rows[0]) return existing.rows[0];

  const preparationEnabled = await usesPreparationRules(tx);
  const ofId = await allocateOrdreFabricationId(tx);
  const batchId = crypto.randomUUID();
  const numero = await generateTransactionalBusinessCode(tx, { prefix: "OF" });
  const sourceHash = crypto.createHash("sha256").update(JSON.stringify({
    commande_id: params.commande_id,
    commande_ligne_id: params.commande_ligne_id,
    piece_technique_id: params.piece_technique_id,
    selected_version_id: params.selected_version_id ?? null,
    qty: params.qty_to_produce,
    readiness: "INCOMPLETE",
  })).digest("hex");

  await tx.query(
    `INSERT INTO public.of_generation_batches (
       id, source_type, commande_id, commande_ligne_id, affaire_id,
       root_of_id, root_piece_technique_id, requested_qty, metadata,
       source_hash, created_by
     ) VALUES (
       $1::uuid, 'COMMANDE_CLIENT', $2::bigint, $3::bigint, $4::bigint,
       NULL, $5::uuid, $6, $7::jsonb, $8, $9
     )`,
    [
      batchId,
      params.commande_id,
      params.commande_ligne_id,
      params.livraison_affaire_id,
      params.piece_technique_id,
      params.qty_to_produce,
      JSON.stringify({
        commande_numero: params.commande_numero,
        technical_readiness: "INCOMPLETE",
        assembly_feature_enabled: params.assembly_feature_enabled === true,
        preparation_rules_version: preparationEnabled ? PREPARATION_RULES_VERSION : undefined,
      }),
      sourceHash,
      params.user_id,
    ]
  );

  await tx.query(
    `INSERT INTO public.ordres_fabrication (
       id, numero, affaire_id, commande_id, commande_ligne_id, article_id,
       client_id, piece_technique_id, parent_of_id, root_of_id,
       generation_batch_id, generation_level, structure_path,
       quantity_per_parent, quantity_cumulative, quantite_lancee,
       statut, priority, priority_origin, notes, technical_readiness, technical_preparation,
       created_by, updated_by
     ) VALUES (
       $1,$2,$3::bigint,$4::bigint,$5::bigint,$6::uuid,$7,$8::uuid,
       NULL,$1,$9::uuid,0,$10,1,1,$11,
       'BROUILLON'::of_status,${generatedPrioritySql("$4")},'ORDER',$12,'INCOMPLETE',$13::jsonb,$14,$14
     )`,
    [
      ofId,
      numero,
      params.livraison_affaire_id,
      params.commande_id,
      params.commande_ligne_id,
      params.article_id,
      params.client_id,
      params.piece_technique_id,
      batchId,
      String(ofId),
      params.qty_to_produce,
      `Commande ${params.commande_numero} — dossier technique à compléter avant planification`,
      JSON.stringify({
        source: "CUSTOMER_ORDER",
        selected_draft_version_id: params.selected_version_id ?? null,
        assembly_feature_enabled: params.assembly_feature_enabled === true,
        missing_sections: ["plan", "material", "structure", "routing", "quality"],
      }),
      params.user_id,
    ]
  );

  await tx.query(
    `UPDATE public.of_generation_batches
        SET root_of_id = $2::bigint,
            result = $3::jsonb
      WHERE id = $1::uuid`,
    [
      batchId,
      ofId,
      JSON.stringify({ root_of_id: ofId, of_ids: [ofId], source_hash: sourceHash, technical_readiness: "INCOMPLETE" }),
    ]
  );

  if(preparationEnabled){
    await tx.query('UPDATE public.ordres_fabrication SET preparation_rules_version=$2 WHERE id=$1',[ofId, PREPARATION_RULES_VERSION]);
    await synchronizeDraftChildrenTx(tx,ofId,params.user_id);
  }
  return {
    id: ofId,
    root_of_id: ofId,
    parent_of_id: null,
    generation_level: 0,
    commande_ligne_id: params.commande_ligne_id,
    operations_count: 0,
    technical_readiness: "INCOMPLETE",
  };
}

export type OfGenerationSourceType = "COMMANDE_CLIENT" | "AFFAIRE" | "MANUAL";

/**
 * Génère l'arbre complet d'OF (racine + enfants récursifs) dans la transaction
 * fournie : un OF par occurrence fabriquée, opérations copiées depuis la gamme
 * applicable, snapshots technique + structure immuables, batch persistant.
 * Les besoins d'achat sont figés dans le résultat du batch — aucune commande
 * fournisseur n'est émise ici.
 */
export async function createRecursiveOrdresFabrication(tx: Queryable, params: {
  source_type?: OfGenerationSourceType;
  commande_id: number | null;
  commande_numero: string | null;
  commande_ligne_id: number | null;
  livraison_affaire_id: number | null;
  client_id: string | null;
  root_article_id: string | null;
  root_piece_technique_id: string;
  root_pinned_version_id?: string | null;
  qty_to_produce: number;
  user_id: number;
  idempotency_key?: string | null;
  request_hash?: string | null;
  planned_quantities_by_path?: Record<string, number>;
  /**
   * Reuses the traceable root placeholder created from a customer order while
   * its technical file was incomplete. Children are still generated by this
   * unique recursive engine; the commercial order never gets a duplicate root
   * OF when the technical revision becomes applicable.
   */
  existing_root_of_id?: number | null;
  force_preparation?: boolean;
  root_preparation_evidence?: unknown;
  root_pinned_gamme_id?: string | null;
}): Promise<RecursiveOfGenerationResult> {
  const preparationEnabled = params.force_preparation === true || await usesPreparationRules(tx);
  await assertNoWipResumptionForCommercialLine(tx, params);
  if(preparationEnabled&&!params.existing_root_of_id&&!params.planned_quantities_by_path)return createPreparationDraftTree(tx,params);
  const sourceType: OfGenerationSourceType = params.source_type ?? "COMMANDE_CLIENT";
  const fullTree = await loadFabricationGenerationTree(tx, params.root_piece_technique_id);
  if (!fullTree.length) {
    throw new HttpError(
      422,
      "PIECE_TECHNIQUE_NOT_FOUND",
      `Cannot create OF: piece technique ${params.root_piece_technique_id} was not found`
    );
  }

  // Une seule sélection de version par pièce (déterministe) même quand la même
  // pièce apparaît dans plusieurs branches de l'arbre.
  const plannedQuantities = params.planned_quantities_by_path ?? null;
  const tree = plannedQuantities
    ? fullTree.filter((node) => Number(plannedQuantities[node.key] ?? 0) > 1e-9)
    : fullTree;
  if (tree.length === 0 || tree[0]?.level !== 0) {
    throw new HttpError(422, "OF_GENERATION_PLAN_EMPTY", "Le plan de fabrication ne contient aucun OF racine à créer.");
  }
  const activeKeys = new Set(tree.map((node) => node.key));
  const orphan = tree.find((node) => node.parent_key && !activeKeys.has(node.parent_key));
  if (orphan) {
    throw new HttpError(422, "OF_GENERATION_PLAN_ORPHAN", `Le sous-OF ${orphan.code_piece} n'a pas d'OF parent actif.`);
  }

  const technicalByPiece = new Map<string, ApplicableTechnicalSnapshot>();
  const technicalByKey = new Map<string, ApplicableTechnicalSnapshot>();
  for (const node of tree) {
    const pinned = node.level === 0 ? params.root_pinned_version_id ?? null : null;
    const cacheKey = `${node.piece_technique_id}:${pinned ?? ""}`;
    let technical = technicalByPiece.get(cacheKey);
    if (!technical) {
      technical = await loadApplicableTechnicalSnapshot(tx, node.piece_technique_id, {
        pinned_version_id: pinned,
        pinned_gamme_id: node.level === 0 ? params.root_pinned_gamme_id : undefined,
        preparation_evidence: node.level === 0 ? params.root_preparation_evidence : undefined,
      });
      technicalByPiece.set(cacheKey, technical);
    }
    technicalByKey.set(node.key, technical);
  }
  const technicalSourceHash = computeOfSourceHash(tree, technicalByKey);
  // Preserve the legacy SIMPLE/manual hash byte-for-byte.  An assembly plan
  // adds its exact net requirements to the source hash so stale stock/BOM
  // decisions cannot be confirmed after the preview.
  const sourceHash = plannedQuantities
    ? crypto.createHash("sha256").update(JSON.stringify({
        technical: technicalSourceHash,
        planned_quantities_by_path: plannedQuantities,
      })).digest("hex")
    : technicalSourceHash;

  const existingRoot = params.existing_root_of_id
    ? (await tx.query<{
        id: number;
        numero: string;
        generation_batch_id: string | null;
        statut: string;
        generation_level: number;
      }>(
        `SELECT id::bigint::int AS id, numero, generation_batch_id::text AS generation_batch_id,
                statut::text AS statut, generation_level::int AS generation_level
           FROM public.ordres_fabrication
          WHERE id = $1::bigint
          FOR UPDATE`,
        [params.existing_root_of_id]
      )).rows[0] ?? null
    : null;
  if (params.existing_root_of_id && !existingRoot) {
    throw new HttpError(404, "OF_NOT_FOUND", "L'OF brouillon à compléter n'existe plus.");
  }
  if (existingRoot && (existingRoot.statut !== "BROUILLON" || existingRoot.generation_level !== 0)) {
    throw new HttpError(409, "OF_ROOT_NOT_REUSABLE", "Seul un OF racine brouillon peut recevoir le dossier technique validé.");
  }

  const ofIdByKey = new Map<string, number>();
  for (const node of tree) {
    if (node.level === 0 && existingRoot) {
      ofIdByKey.set(node.key, existingRoot.id);
    } else {
      ofIdByKey.set(node.key, await allocateOrdreFabricationId(tx));
    }
  }

  const rootOfId = ofIdByKey.get(tree[0].key);
  if (!rootOfId) throw new Error("Failed to allocate root OF id");

  const batchId = existingRoot?.generation_batch_id ?? crypto.randomUUID();
  const batchMetadata = JSON.stringify({
    commande_numero: params.commande_numero,
    source_type: sourceType,
    completed_from_incomplete_root: existingRoot ? true : undefined,
    preparation_rules_version: preparationEnabled ? PREPARATION_RULES_VERSION : undefined,
  });
  if (existingRoot) {
    if (!existingRoot.generation_batch_id) {
      throw new HttpError(409, "OF_GENERATION_BATCH_MISSING", "Le lot de génération de l'OF brouillon est introuvable.");
    }
    await tx.query(
      `UPDATE public.of_generation_batches
          SET source_type = $2,
              commande_id = $3::bigint,
              commande_ligne_id = $4::bigint,
              affaire_id = $5::bigint,
              root_of_id = $6::bigint,
              root_piece_technique_id = $7::uuid,
              requested_qty = $8,
              metadata = COALESCE(metadata, '{}'::jsonb) || $9::jsonb,
              idempotency_key = COALESCE(idempotency_key, $10),
              request_hash = COALESCE(request_hash, $11),
              source_hash = $12
        WHERE id = $1::uuid`,
      [
        batchId,
        sourceType,
        params.commande_id,
        params.commande_ligne_id,
        params.livraison_affaire_id,
        rootOfId,
        params.root_piece_technique_id,
        params.qty_to_produce,
        batchMetadata,
        params.idempotency_key ?? null,
        params.request_hash ?? null,
        sourceHash,
      ]
    );
  } else {
    await tx.query(
      `
        INSERT INTO public.of_generation_batches (
          id,
          source_type,
          commande_id,
          commande_ligne_id,
          affaire_id,
          root_of_id,
          root_piece_technique_id,
          requested_qty,
          metadata,
          idempotency_key,
          request_hash,
          source_hash,
          created_by
        )
        VALUES ($1::uuid,$2,$3::bigint,$4::bigint,$5::bigint,NULL,$6::uuid,$7,$8::jsonb,$9,$10,$11,$12)
      `,
      [
        batchId,
        sourceType,
        params.commande_id,
        params.commande_ligne_id,
        params.livraison_affaire_id,
        params.root_piece_technique_id,
        params.qty_to_produce,
        batchMetadata,
        params.idempotency_key ?? null,
        params.request_hash ?? null,
        sourceHash,
        params.user_id,
      ]
    );
  }

  const generatedOfs: GeneratedOfRef[] = [];
  const purchaseRequirements: PurchaseRequirement[] = [];
  const warnings: string[] = [];

  for (const node of tree) {
    const ofId = ofIdByKey.get(node.key);
    if (!ofId) throw new Error(`Missing OF id for fabrication node ${node.key}`);

    const parentOfId = node.parent_key ? ofIdByKey.get(node.parent_key) ?? null : null;
    if (node.parent_key && !parentOfId) {
      throw new Error(`Missing parent OF id for fabrication node ${node.key}`);
    }

    const technical = technicalByKey.get(node.key);
    if (!technical) throw new Error(`Missing technical snapshot for fabrication node ${node.key}`);
    const reusesExistingRoot = node.level === 0 && existingRoot?.id === ofId;
    const deferPreparation = preparationEnabled && !reusesExistingRoot;
    const numero = reusesExistingRoot
      ? existingRoot.numero
      : await generateTransactionalBusinessCode(tx, { prefix: "OF" });
    const qtyLancee = Number((plannedQuantities
      ? Number(plannedQuantities[node.key] ?? 0)
      : params.qty_to_produce * node.quantite_cumulee).toFixed(3));
    const articleId = node.article_id ?? (node.level === 0 ? params.root_article_id : null);
    const notePrefix = node.level === 0 ? "piece mere" : "sous-piece";
    const noteSource =
      sourceType === "COMMANDE_CLIENT" && params.commande_numero
        ? `Generated from commande ${params.commande_numero} line ${params.commande_ligne_id ?? "?"}`
        : sourceType === "AFFAIRE"
          ? `Generated from affaire ${params.livraison_affaire_id ?? "?"}`
          : "Generated manually";

    if (reusesExistingRoot) {
      await tx.query(
        `UPDATE public.ordres_fabrication
            SET affaire_id = $2::bigint,
                commande_id = $3::bigint,
                commande_ligne_id = $4::bigint,
                article_id = $5::uuid,
                client_id = $6,
                piece_technique_id = $7::uuid,
                piece_technique_version_id = $8::uuid,
                technical_snapshot = $9::jsonb,
                technical_snapshot_sha256 = $10,
                technical_snapshot_at = now(),
                technical_readiness = 'VALIDATED',
                technical_validated_at = now(),
                technical_validated_by = $16,
                technical_preparation = COALESCE(technical_preparation, '{}'::jsonb)
                  || jsonb_build_object('completed_from_draft', true),
                parent_of_id = NULL,
                root_of_id = $1::bigint,
                generation_batch_id = $11::uuid,
                generation_level = 0,
                source_bom_line_id = NULL,
                structure_path = $12,
                quantity_per_parent = $13,
                quantity_cumulative = $14,
                quantite_lancee = $15,
                updated_at = now(),
                updated_by = $16
          WHERE id = $1::bigint`,
        [
          ofId,
          params.livraison_affaire_id,
          params.commande_id,
          params.commande_ligne_id,
          articleId,
          params.client_id,
          node.piece_technique_id,
          technical.version_id,
          JSON.stringify(technical.snapshot),
          technical.sha256,
          batchId,
          node.key,
          node.quantite_par_parent,
          node.quantite_cumulee,
          qtyLancee,
          params.user_id,
        ]
      );
    } else {
      await tx.query(
        `
          INSERT INTO public.ordres_fabrication (
          id,
          numero,
          affaire_id,
          commande_id,
          commande_ligne_id,
          article_id,
          client_id,
          piece_technique_id,
          piece_technique_version_id,
          technical_snapshot,
          technical_snapshot_sha256,
          technical_snapshot_at,
          technical_readiness,
          technical_preparation,
          parent_of_id,
          root_of_id,
          generation_batch_id,
          generation_level,
          source_bom_line_id,
          structure_path,
          quantity_per_parent,
          quantity_cumulative,
          quantite_lancee,
          statut,
          priority,
          priority_origin,
          notes,
          created_by,
          updated_by
        ) VALUES (
          $1,$2,$3::bigint,$4::bigint,$5::bigint,$6::uuid,$7,$8::uuid,
          $9::uuid,$10::jsonb,$11,CASE WHEN $23::boolean THEN NULL ELSE now() END,
          CASE WHEN $23::boolean THEN 'INCOMPLETE' ELSE 'VALIDATED' END,
          CASE WHEN $23::boolean THEN jsonb_build_object('selected_version_id',$24::text) ELSE '{}'::jsonb END,
          $12::bigint,$13::bigint,$14::uuid,$15,$16::uuid,$17,$18,$19,
          $20,'BROUILLON'::of_status,${generatedPrioritySql("$4")},'ORDER',$21,$22,$22
        )
        `,
        [
          ofId,
          numero,
          params.livraison_affaire_id,
          params.commande_id,
          params.commande_ligne_id,
          articleId,
          params.client_id,
          node.piece_technique_id,
          deferPreparation ? null : technical.version_id,
          deferPreparation ? null : JSON.stringify(technical.snapshot),
          deferPreparation ? null : technical.sha256,
          parentOfId,
          rootOfId,
          batchId,
          node.level,
          node.bom_line_id,
          node.key,
          node.quantite_par_parent,
          node.quantite_cumulee,
          qtyLancee,
          `${noteSource} (${notePrefix} ${node.code_piece})`,
          params.user_id,
          deferPreparation,
          technical.version_id,
        ]
      );
    }

    if (deferPreparation) await tx.query('UPDATE public.ordres_fabrication SET preparation_rules_version=$2 WHERE id=$1',[ofId, PREPARATION_RULES_VERSION]);
    const operationsCount = deferPreparation ? 0 : await copyPieceOperationsToOf(tx, {
      of_id: ofId,
      piece_technique_id: node.piece_technique_id,
      gamme_id: technical.gamme_id,
      excluded_operations: technical.excluded_operations,
    });
    if (operationsCount === 0 && !deferPreparation) {
      // A legitimate article may not require workshop operations yet. Keep a
      // traceable OF and its immutable technical snapshot, but let the order
      // workflow bypass the planning checkpoint that has nothing to schedule.
      warnings.push(`GAMME_WITHOUT_OPERATION:${node.code_piece}`);
    }

    if (!deferPreparation) await tx.query(
      `
        INSERT INTO public.of_technical_snapshots (
          of_id, piece_technique_version_id, snapshot, snapshot_sha256, created_by
        ) VALUES ($1::bigint, $2::uuid, $3::jsonb, $4, $5)
      `,
      [ofId, technical.version_id, JSON.stringify(technical.snapshot), technical.sha256, params.user_id]
    );

    await tx.query(
      `
        INSERT INTO public.of_structure_snapshot (
          generation_batch_id,
          root_of_id,
          parent_of_id,
          of_id,
          level,
          structure_path,
          source_bom_line_id,
          parent_piece_technique_id,
          piece_technique_id,
          piece_code,
          piece_designation,
          piece_version_number,
          quantite_par_parent,
          quantite_cumulee,
          quantite_lancee
        )
        VALUES (
          $1::uuid,$2::bigint,$3::bigint,$4::bigint,$5,$6,$7::uuid,$8::uuid,
          $9::uuid,$10,$11,$12,$13,$14,$15
        )
      `,
      [
        batchId,
        rootOfId,
        parentOfId,
        ofId,
        node.level,
        node.key,
        node.bom_line_id,
        node.parent_piece_technique_id,
        node.piece_technique_id,
        node.code_piece,
        node.designation,
        node.version_number,
        node.quantite_par_parent,
        node.quantite_cumulee,
        qtyLancee,
      ]
    );

    purchaseRequirements.push(
      ...extractPurchaseRequirements({
        of_id: ofId,
        structure_path: node.key,
        piece_technique_id: node.piece_technique_id,
        qty_lancee: qtyLancee,
        snapshot: technical.snapshot,
      })
    );

    generatedOfs.push({
      id: ofId,
      root_of_id: rootOfId,
      parent_of_id: parentOfId,
      generation_level: node.level,
      commande_ligne_id: params.commande_ligne_id,
      operations_count: operationsCount,
      technical_readiness: deferPreparation ? "INCOMPLETE" : "VALIDATED",
      structure_path: node.key,
    });
  }

  await tx.query(
    `UPDATE public.of_generation_batches SET root_of_id = $2::bigint WHERE id = $1::uuid`,
    [batchId, rootOfId]
  );

  await tx.query(
    `UPDATE public.of_generation_batches SET result = $2::jsonb WHERE id = $1::uuid`,
    [
      batchId,
      JSON.stringify({
        root_of_id: rootOfId,
        of_ids: generatedOfs.map((of) => of.id),
        root_of_ids: generatedOfs.filter((of) => of.parent_of_id === null).map((of) => of.id),
        child_of_ids: generatedOfs.filter((of) => of.parent_of_id !== null).map((of) => of.id),
        total_nodes: generatedOfs.length,
        max_level: generatedOfs.reduce((acc, of) => Math.max(acc, of.generation_level), 0),
        source_hash: sourceHash,
        purchase_requirements: purchaseRequirements,
        warnings,
      }),
    ]
  );

  return {
    batch_id: batchId,
    root_of_id: rootOfId,
    ofs: generatedOfs,
    source_hash: sourceHash,
    purchase_requirements: purchaseRequirements,
    warnings,
  };
}
