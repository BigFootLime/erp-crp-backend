import { generatedPrioritySql } from "../domain/order-workshop-priority";
import type { PoolClient } from "pg";
import { EXISTING_ASSEMBLY_REQUIREMENTS_SQL } from "../../commande-client/domain/assembly-purchased-requirements.sql";
import { applicableBomScopeSql } from "../../pieces-techniques/repository/bom-version-scope.sql";
import { effectivePreparationVersionSql } from "./effective-preparation-version.sql";
import { HttpError } from "../../../utils/httpError";
import { generateTransactionalBusinessCode } from "../../../shared/codes/code-generator.service";
import { PREPARATION_RULES_VERSION } from "../domain/preparation-rules";
type Db = Pick<PoolClient, "query">;
type Order = {
  id: number;
  piece_technique_id: string;
  version_id: string | null;
  client_id: string | null;
  commande_id: number | null;
  commande_ligne_id: number | null;
  affaire_id: number | null;
  root_of_id: number;
  generation_level: number;
  structure_path: string | null;
  index_rework: boolean;
  quantity_cumulative: number;
  quantite_lancee: number;
  statut: string;
  technical_snapshot_sha256: string | null;
  technical_readiness: string | null;
};
type Line = {
  id: string;
  child_piece_technique_id: string | null;
  child_piece_technique_version_id: string | null;
  child_article_id: string | null;
  quantite: number;
  designation: string | null;
};

/** Reconcile by parent and BOM occurrence. Unchanged prepared children retain
 * their evidence; no engaged child, reservation or receipt is overwritten. */
export async function synchronizeDraftChildrenTx(
  tx: Db,
  id: number,
  userId: number,
) {
  const affected: number[] = [];
  const walk = async (ofId: number, ancestors: string[]): Promise<void> => {
    const o = (
      await tx.query<Order>(
        `SELECT id::bigint::int,piece_technique_id::text,${effectivePreparationVersionSql("ordres_fabrication")}::text AS version_id,
      client_id,commande_id::bigint::int,commande_ligne_id::bigint::int,affaire_id::bigint::int,COALESCE(root_of_id,id)::bigint::int AS root_of_id,generation_level,structure_path,quantity_cumulative::float8,quantite_lancee::float8,statut::text,technical_snapshot_sha256,technical_readiness,
        (source_bom_line_id IS NULL AND structure_path ~ ('^index-rework/' || parent_of_id::text || '/[a-f0-9-]{36}$')) AS index_rework
      FROM public.ordres_fabrication WHERE id=$1 FOR UPDATE`,
        [ofId],
      )
    ).rows[0];
    if (!o) throw new HttpError(404, "OF_NOT_FOUND", "OF introuvable.");
    if (ancestors.includes(o.piece_technique_id) || ancestors.length >= 50)
      throw new HttpError(
        422,
        "BOM_CYCLE_DETECTED",
        "La structure contient un cycle ou dépasse 50 niveaux.",
      );
    // A rework consumes finished lots. It must not order the components again.
    if (o.index_rework || !o.version_id) return;
    if (o.technical_snapshot_sha256) return;
    if (o.technical_readiness === "VALIDATED") return;
    if (o.statut !== "BROUILLON")
      throw new HttpError(409, "CHILD_OF_ENGAGED", "Un OF est déjà engagé.");
    await tx.query(
      "SELECT id FROM public.piece_technique_versions WHERE id=$1::uuid FOR SHARE",
      [o.version_id],
    );
    const policy = (
      await tx.query<{ assembly_supply_strategy: string; assembly: boolean; includes_purchases: boolean }>(
        `SELECT assembly_supply_strategy,manufacturing_mode='ASSEMBLY' AS assembly,
           (manufacturing_mode='ASSEMBLY' OR EXISTS(
             SELECT 1 FROM public.of_component_requirements WHERE consuming_of_id=$2
               AND component_kind='PURCHASED' AND status<>'CANCELLED')) AS includes_purchases
           FROM public.piece_technique_versions WHERE id=$1::uuid`,
        [o.version_id, ofId],
      )
    ).rows[0];
    if (policy?.assembly_supply_strategy === "INTERNAL_CONTRACT") return;
    const lines = (
      await tx.query<Line>(
        `SELECT id::text,child_piece_technique_id::text,child_piece_technique_version_id::text,child_article_id::text,quantite::float8,designation FROM public.pieces_techniques_nomenclature b WHERE ${applicableBomScopeSql('b', '$2::uuid', '$1::uuid')} ORDER BY rang,id`,
        [o.version_id, o.piece_technique_id],
      )
    ).rows;
    // Generation also creates requirements from the PT purchase list. Use the
    // same version and legacy fallback as the launch calculation, exactly once
    // per source. A raw-material line on a regular OF stays in material planning.
    if (policy?.includes_purchases) {
      const purchases = (await tx.query<Line>(
        `WITH selected AS (${EXISTING_ASSEMBLY_REQUIREMENTS_SQL})
         SELECT s.source_line_id AS id,NULL::text AS child_piece_technique_id,
                NULL::text AS child_piece_technique_version_id,s.article_id AS child_article_id,
                s.quantity_per_parent AS quantite,s.designation
           FROM selected s JOIN public.pieces_techniques_achats a ON a.id=s.source_line_id::uuid
          WHERE s.source_kind='PURCHASE' AND s.quantity_per_parent>0
            AND (($3::boolean AND a.type_achat IN ('COMPOSANT_CATALOGUE','VISSERIE')) OR EXISTS(
              SELECT 1 FROM public.of_component_requirements r
               WHERE r.consuming_of_id=$4 AND r.component_kind='PURCHASED' AND r.status<>'CANCELLED'
                 AND r.structure_path IN ($5::text||'/purchase:'||s.source_line_id,
                   'workbench/'||$4::bigint::text||'/'||s.source_line_id)))
          ORDER BY s.source_line_id`,
        [[o.piece_technique_id], [o.version_id], policy.assembly, ofId, o.structure_path],
      )).rows;
      lines.push(...purchases);
    }
    const retained: number[] = [];
    const requirements: string[] = [];
    for (const line of lines) {
      // Generated child slots use the piece path. An OF created later at the
      // workbench instead uses a local BOM occurrence. Never merge by article.
      const localPath = `workbench/${ofId}/${line.id}`;
      const generatedPath = o.structure_path
        ? `${o.structure_path}/${line.child_piece_technique_id ?? "purchase:" + line.id}`
        : null;
      const paths = generatedPath ? [localPath, generatedPath] : [localPath];
      const qty = Number((o.quantite_lancee * line.quantite).toFixed(6));
      if (qty <= 0)
        throw new HttpError(
          422,
          "COMPONENT_QUANTITY_TOO_SMALL",
          "Une quantité de composant est inférieure à la précision de fabrication.",
        );
      let childId: number | null = null;
      let fullyReserved = false;
      let childVersion = line.child_piece_technique_version_id;
      let article = line.child_article_id;
      if (line.child_piece_technique_id) {
        const piece = (
          await tx.query<{
            article_id: string | null;
            version_id: string | null;
          }>(
            `SELECT p.article_id::text,(SELECT v.id::text FROM public.piece_technique_versions v WHERE v.piece_technique_id=p.id AND v.statut<>'OBSOLETE' AND ($2::uuid IS NULL OR v.id=$2::uuid) ORDER BY v.is_current DESC,v.created_at DESC,v.id LIMIT 1) AS version_id FROM public.pieces_techniques p WHERE p.id=$1::uuid AND p.deleted_at IS NULL`,
            [line.child_piece_technique_id, childVersion],
          )
        ).rows[0];
        if (!piece)
          throw new HttpError(
            422,
            "COMPONENT_MISSING",
            "Une sous-pièce n’est plus disponible.",
          );
        childVersion = piece.version_id;
        article = article ?? piece.article_id;
        const external = (
          await tx.query<{ quantity: number }>(
            `SELECT COALESCE(sum(sr.qty_reserved),0)::float8 AS quantity FROM public.of_component_requirements r
          JOIN public.stock_reservations sr ON sr.of_component_requirement_id=r.id AND sr.status IN ('ACTIVE','CONSUMED')
          WHERE r.consuming_of_id=$1 AND r.status<>'CANCELLED'
            AND (r.structure_path=ANY($2::text[]) OR r.component_of_id IN(SELECT id FROM public.ordres_fabrication WHERE parent_of_id=$1 AND source_bom_line_id=$3::uuid))
            AND NOT EXISTS(SELECT 1 FROM public.of_receipts receipt WHERE receipt.of_id=r.component_of_id AND receipt.lot_id=sr.lot_id)`,
            [ofId, paths, line.id],
          )
        ).rows[0];
        const manufactureQty = Math.max(
          0,
          Math.round((qty - (external?.quantity ?? 0)) * 1000) / 1000,
        );
        fullyReserved = Math.abs(qty - (external?.quantity ?? 0)) <= 1e-9;
        if (manufactureQty > 0) {
          const existing = (
            await tx.query<{
              id: number;
              version_id: string | null;
              quantite_lancee: number;
              statut: string;
              technical_snapshot_sha256: string | null;
              technical_preparation: { version_selection_mode?: "AUTO" | "MANUAL" } | null;
            }>(
              `SELECT id::bigint::int,${effectivePreparationVersionSql("ordres_fabrication")}::text AS version_id,quantite_lancee::float8,statut::text,technical_snapshot_sha256,technical_preparation FROM public.ordres_fabrication WHERE parent_of_id=$1 AND source_bom_line_id=$2::uuid AND statut<>'ANNULE' ORDER BY id FOR UPDATE`,
              [ofId, line.id],
            )
          ).rows;
          if (existing.length > 1)
            throw new HttpError(
              409,
              "COMPONENT_DUPLICATE_OF",
              "Plusieurs sous-OF couvrent la même ligne. Vérifiez leur affectation.",
            );
          const child = existing[0];
          if (child) {
            childId = child.id;
            if (
              child.version_id !== childVersion ||
              Math.abs(child.quantite_lancee - manufactureQty) > 0.000001
            ) {
              if (
                child.statut !== "BROUILLON" ||
                child.technical_snapshot_sha256
              )
                throw new HttpError(
                  409,
                  "CHILD_OF_ENGAGED",
                  "Une modification touche un sous-OF déjà préparé. Révisez ce sous-OF avant de synchroniser.",
                );
              if (child.version_id !== childVersion && child.technical_preparation?.version_selection_mode === "MANUAL")
                throw new HttpError(
                  409,
                  "CHILD_OF_MANUAL_VERSION",
                  "La révision du sous-OF a été choisie manuellement. Révisez ce choix avant de synchroniser.",
                );
              if (
                (
                  await tx.query(
                    `SELECT 1 FROM public.stock_reservations WHERE of_id=$1 AND status IN ('ACTIVE','CONSUMED') LIMIT 1`,
                    [child.id],
                  )
                ).rows[0]
              )
                throw new HttpError(
                  409,
                  "CHILD_STOCK_RESERVED",
                  "Un sous-OF possède des réservations à réviser.",
                );
              await tx.query(
                `UPDATE public.ordres_fabrication SET quantite_lancee=$2,technical_preparation=technical_preparation||CASE WHEN technical_preparation->>'version_selection_mode'='MANUAL' THEN '{}'::jsonb ELSE jsonb_build_object('selected_version_id',$3::text,'version_selection_mode','AUTO') END,technical_readiness='INCOMPLETE',technical_submitted_at=NULL,technical_submitted_by=NULL,updated_at=now(),updated_by=$4 WHERE id=$1`,
                [child.id, manufactureQty, childVersion, userId],
              );
              affected.push(child.id);
            }
          } else {
            childId = Number(
              (
                await tx.query(
                  `SELECT nextval(pg_get_serial_sequence('public.ordres_fabrication','id')) AS id`,
                )
              ).rows[0].id,
            );
            const numero = await generateTransactionalBusinessCode(tx, {
              prefix: "OF",
            });
            await tx.query(
              `INSERT INTO public.ordres_fabrication(id,numero,client_id,article_id,piece_technique_id,commande_id,commande_ligne_id,affaire_id,parent_of_id,root_of_id,generation_level,source_bom_line_id,structure_path,quantity_per_parent,quantity_cumulative,quantite_lancee,statut,priority,priority_origin,technical_preparation,preparation_rules_version,created_by,updated_by)
            VALUES($1,$2,$3,$4::uuid,$5::uuid,$6,$7,$8,$9,$10,$11,$12::uuid,$13,$14,$18,$15,'BROUILLON',${generatedPrioritySql("$6")},'ORDER',jsonb_build_object('selected_version_id',$16::text,'version_selection_mode','AUTO'),$19,$17,$17)`,
              [
                childId,
                numero,
                o.client_id,
                article,
                line.child_piece_technique_id,
                o.commande_id,
                o.commande_ligne_id,
                o.affaire_id,
                ofId,
                o.root_of_id,
                o.generation_level + 1,
                line.id,
                `workbench/${ofId}/${line.id}`,
                line.quantite,
                manufactureQty,
                childVersion,
                userId,
                line.quantite * o.quantity_cumulative,
                PREPARATION_RULES_VERSION,
              ],
            );
            affected.push(childId);
          }
          retained.push(childId);
          await walk(childId, [...ancestors, o.piece_technique_id]);
        }
      }
      const prior = (
        await tx.query<{
          id: string; required_qty: number; component_article_id: string | null;
          component_of_id: number | null; component_piece_technique_id: string | null;
          component_piece_technique_version_id: string | null; quantity_per_parent: number;
          covered_reuse: boolean;
        }>(
          `SELECT id::text,required_qty::float8,component_article_id::text,component_of_id::int,
             component_piece_technique_id::text,component_piece_technique_version_id::text,quantity_per_parent::float8,
             (r.status='COVERED' AND r.component_kind='FABRICATED' AND EXISTS (
               SELECT 1 FROM public.ordres_fabrication child
               WHERE child.id=r.component_of_id AND child.parent_of_id=$1
                 AND child.source_bom_line_id=$4::uuid AND child.statut='ANNULE'
                 AND r.required_qty=(
                   SELECT sum(d.quantity) FROM public.of_stock_reuse_decisions d
                   JOIN public.stock_reservations sr ON sr.id=d.reservation_id
                     AND sr.of_component_requirement_id=r.id AND sr.status IN ('ACTIVE','CONSUMED')
                   WHERE d.of_id=child.id AND d.disposition='REUSE'
                 )
             )) AS covered_reuse
             FROM public.of_component_requirements r WHERE consuming_of_id=$1 AND status<>'CANCELLED' AND (structure_path=ANY($2::text[]) OR ($3::bigint IS NOT NULL AND component_of_id=$3) OR component_of_id IN(SELECT id FROM public.ordres_fabrication WHERE parent_of_id=$1 AND source_bom_line_id=$4::uuid)) ORDER BY id FOR UPDATE`,
          [ofId, paths, childId, line.id],
        )
      ).rows;
      if (prior.length > 1 || (prior[0] && requirements.includes(prior[0].id)))
        throw new HttpError(
          409,
          "COMPONENT_DUPLICATE_REQUIREMENT",
          "Le composant possède plusieurs besoins actifs.",
        );
      const action = childId ? (article ? "CREATE_CHILD_OF" : "WAIT_TECHNICAL") : "PURCHASE";
      if (prior[0]) {
        const previous = prior[0];
        requirements.push(previous.id);
        // Full stock reuse cancels the draft child. Preserve its audit link only
        // while the same requirement is backed by all of its reuse decisions.
        const retainCancelledChild = childId === null && fullyReserved && previous.covered_reuse;
        if (Math.abs(previous.required_qty - qty) > 1e-9 ||
            Math.abs(previous.quantity_per_parent - line.quantite) > 1e-9 ||
            (previous.component_of_id !== childId && !retainCancelledChild) ||
            previous.component_article_id !== article ||
            previous.component_piece_technique_id !== line.child_piece_technique_id ||
            previous.component_piece_technique_version_id !== childVersion) {
          if (
            (
              await tx.query(
                `SELECT 1 FROM public.stock_reservations WHERE of_component_requirement_id=$1::uuid AND status IN ('ACTIVE','CONSUMED') LIMIT 1`,
                [prior[0].id],
              )
            ).rows[0]
          )
            throw new HttpError(
              409,
              "COMPONENT_STOCK_RESERVED",
              "Une modification touche un composant réservé. Révisez sa réservation avant de synchroniser.",
            );
          await tx.query(
            `UPDATE public.of_component_requirements SET required_qty=$2,shortage_qty=$2,old_reserved_qty=0,new_reserved_qty=0,
              quantity_per_parent=$3,parent_piece_technique_version_id=$4::uuid,
              component_article_id=$5::uuid,component_piece_technique_id=$6::uuid,
              component_piece_technique_version_id=$7::uuid,component_of_id=$8,
              action=$9,status='OPEN',purchase_requirement=CASE WHEN $9='PURCHASE' THEN
                jsonb_build_object('article_id',$5::uuid,'quantity',$2::numeric,'designation',$10::text) END,
              updated_at=now() WHERE id=$1::uuid`,
            [previous.id, qty, line.quantite, o.version_id, article, line.child_piece_technique_id,
              childVersion, childId, action, line.designation],
          );
        }
      } else {
        const req = (
          await tx.query<{ id: string }>(
            `INSERT INTO public.of_component_requirements(consuming_of_id,component_of_id,parent_piece_technique_id,parent_piece_technique_version_id,component_kind,component_article_id,component_piece_technique_id,component_piece_technique_version_id,structure_path,quantity_per_parent,required_qty,shortage_qty,action,created_by,purchase_requirement)
          VALUES($1,$2,$3::uuid,$4::uuid,$5,$6::uuid,$7::uuid,$8::uuid,$9,$10,$11::numeric,$11::numeric,$12,$13,
            CASE WHEN $12='PURCHASE' THEN jsonb_build_object('article_id',$6::uuid,'quantity',$11::numeric,'designation',$14::text) END) RETURNING id::text`,
            [
              ofId,
              childId,
              o.piece_technique_id,
              o.version_id,
              line.child_piece_technique_id ? "FABRICATED" : "PURCHASED",
              article,
              line.child_piece_technique_id,
              childVersion,
              `workbench/${ofId}/${line.id}`,
              line.quantite,
              qty,
              action,
              userId,
              line.designation,
            ],
          )
        ).rows[0];
        requirements.push(req.id);
      }
    }
    const obsolete = (
      await tx.query<{
        id: number;
        statut: string;
        technical_snapshot_sha256: string | null;
        structure_path: string | null;
      }>(
        `WITH RECURSIVE removed AS(SELECT id FROM public.ordres_fabrication WHERE parent_of_id=$1 AND statut<>'ANNULE'
        AND NOT (source_bom_line_id IS NULL AND COALESCE(structure_path,'') ~ ('^index-rework/' || parent_of_id::text || '/[a-f0-9-]{36}$'))
        AND NOT(id=ANY($2::bigint[])) UNION ALL SELECT o.id FROM public.ordres_fabrication o JOIN removed r ON o.parent_of_id=r.id WHERE o.statut<>'ANNULE') SELECT o.id::bigint::int,o.statut::text,o.technical_snapshot_sha256,o.structure_path FROM public.ordres_fabrication o JOIN removed r ON r.id=o.id ORDER BY o.id FOR UPDATE OF o`,
        [ofId, retained],
      )
    ).rows;
    if (
      obsolete.some(
        (c) => c.statut !== "BROUILLON" || c.technical_snapshot_sha256 || c.structure_path?.startsWith("index-rework/"),
      )
    )
      throw new HttpError(
        409,
        "CHILD_OF_ENGAGED",
        "Une sous-pièce retirée a déjà été préparée.",
      );
    const obsoleteIds = obsolete.map((c) => c.id);
    if (
      (
        await tx.query(
          `SELECT 1 FROM public.stock_reservations WHERE status IN ('ACTIVE','CONSUMED') AND (of_id=ANY($1::bigint[]) OR of_component_requirement_id IN(SELECT id FROM public.of_component_requirements WHERE consuming_of_id=$2 AND NOT(id=ANY($3::uuid[])))) LIMIT 1`,
          [obsoleteIds, ofId, requirements],
        )
      ).rows[0]
    )
      throw new HttpError(
        409,
        "COMPONENT_STOCK_RESERVED",
        "Un composant retiré possède une réservation.",
      );
    await tx.query(
      `UPDATE public.of_component_requirements SET status='CANCELLED',updated_at=now() WHERE consuming_of_id=ANY($1::bigint[]) OR (consuming_of_id=$2 AND NOT(id=ANY($3::uuid[])))`,
      [obsoleteIds, ofId, requirements],
    );
    await tx.query(
      `UPDATE public.ordres_fabrication SET statut='ANNULE',updated_at=now(),updated_by=$2 WHERE id=ANY($1::bigint[])`,
      [obsoleteIds, userId],
    );
    affected.push(...obsoleteIds);
  };
  await walk(id, []);
  return [...new Set(affected)];
}
