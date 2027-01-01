import type { PoolClient } from 'pg';
import { HttpError } from '../../../utils/httpError';
import type { StockMovementDetail } from '../types/stock.types';
import type { MaterialBarMovementCommand } from '../domain/material-bar-movement';
import { lockMaterialBarReceiptLotTx } from './material-bar-receipt.repository';
import { prepareMaterialBarMovementTx, applyMaterialBarMovementTx } from './material-bar-movement.repository';
import { prepareMaterialBarCompensationTx, applyMaterialBarCompensationTx } from './material-bar-compensation.repository';
import { consumeMaterialBarPostingOwner, type MaterialBarPostingOwner } from './material-bar-posting-owner';

import { prepareMaterialBarQualityTx, applyMaterialBarQualityTx } from './material-bar-quality.repository';

type Db = Pick<PoolClient, 'query'>;
export type MaterialBarPostingScope = { enabled: boolean; required: boolean };

/** Resolve the material scope from the article's canonical unit. */
export async function readMaterialBarPostingScope(tx: Db, input: {
  articleId: string; explicit: boolean;
}): Promise<MaterialBarPostingScope> {
  const article = (await tx.query<{ millimetres: boolean; required: boolean }>(`SELECT lower(trim(a.unite))='mm' AS millimetres,
    COALESCE(am.barre_a_decouper,false) AS required FROM public.articles a
    LEFT JOIN public.articles_matiere am ON am.article_id=a.id WHERE a.id=$1::uuid`, [input.articleId])).rows[0];
  if (!article) throw new HttpError(404, 'ARTICLE_NOT_FOUND', 'Article introuvable.');
  if (!article.millimetres) {
    if (input.explicit) throw new HttpError(422, 'MATERIAL_BAR_UNIT_REQUIRED', 'Le suivi des barres concerne les matières gérées en millimètres.');
    return { enabled: false, required: false };
  }
  const schema = (await tx.query<{ installed: boolean; ready: boolean }>(`SELECT
    to_regclass('public.stock_material_bar_inventories') IS NOT NULL AS installed,
    to_regprocedure('public.check_material_bar_stock_1246()') IS NOT NULL
    AND to_regprocedure('public.check_material_bar_quality_1246()') IS NOT NULL AS ready`)).rows[0];
  if ((!schema?.ready || !schema?.installed) && (schema?.installed || article.required || input.explicit))
    throw new HttpError(409, 'MATERIAL_BARS_NOT_INSTALLED', 'La mise à jour du suivi des barres doit précéder les mouvements de cette matière.');
  if (!schema?.installed) return { enabled: false, required: false };
  return { enabled: true, required: article.required };
}

/** Take material lot/reservation locks before movement posting locks stock. */
export async function lockMaterialBarPostingScopeTx(tx: Db, input: {
  articleId: string; lotIds: string[]; explicit: boolean;
}): Promise<MaterialBarPostingScope> {
  const scope = await readMaterialBarPostingScope(tx, input);
  if (scope.enabled) {
    for (const lotId of [...new Set(input.lotIds)].sort()) await lockMaterialBarReceiptLotTx(tx, lotId);
  }
  return scope;
}

export async function readMaterialBarTracking(tx: Db, batches: string[]): Promise<boolean> {
  return (await tx.query<{ tracked: boolean }>(`SELECT EXISTS(SELECT 1 FROM public.stock_material_bar_inventories
    WHERE stock_batch_id=ANY($1::uuid[])) AS tracked`, [batches])).rows[0]?.tracked === true;
}

export async function requiresMaterialBarSelection(tx: Db, articleId: string, batches: string[]) {
  const scope = await readMaterialBarPostingScope(tx, { articleId, explicit: false });
  return scope.enabled && (scope.required || (batches.length > 0 && await readMaterialBarTracking(tx, batches)));
}

/** Hints for a manual draft only. A reversal derives its selection from the
 * original events. Neither reading this hint nor creating a draft moves stock. */
export async function barSelectionForDraft(tx: Db, movement: StockMovementDetail["movement"], first?: StockMovementDetail["lines"][number]): Promise<StockMovementDetail["bar_selection"]> {
  const batchId = movement.stock_batch_id;
  if (!batchId || movement.status !== "DRAFT" || movement.reversal_of_id || !first?.lot_id ||
      movement.source_document_type === "MATERIAL_BAR_ISOLATION") return;
  const type = movement.movement_type;
  const kind = type === "TRANSFER" ? "TRANSFER" :
    type === "DEPRECIATE" || type === "SCRAP" ? "DEPRECIATE" :
    type === "OUT" ? "ISSUE" :
    type === "ADJUSTMENT" || type === "ADJUST" ? (movement.qty < 0 ? "ISSUE" : "RECEIVE") : null;
  if (!kind) return;
  const destination = kind === "TRANSFER" ? (await tx.query<{ id: string }>(
    `SELECT b.id::text FROM public.emplacements e
      JOIN public.stock_levels s ON s.location_id=e.location_id AND s.article_id=$3::uuid
      JOIN public.stock_batches b ON b.stock_level_id=s.id AND b.lot_id=$4::uuid
      WHERE e.id=$1::bigint AND e.magasin_id=$2::uuid`,
    [first.dst_emplacement_id, first.dst_magasin_id, movement.article_id, first.lot_id],
  )).rows[0]?.id ?? null : null;
  if (!await requiresMaterialBarSelection(tx, movement.article_id, destination ? [batchId, destination] : [batchId])) return;
  return { kind, batch_id: batchId, destination_batch_id: destination, quantity_mm: Math.abs(movement.qty) };
}

export function assertMaterialBarPostingInputs(input: { hasLotAtLocations: boolean; hasGeometry: boolean }) {
  if (!input.hasLotAtLocations)
    throw new HttpError(422, 'MATERIAL_BAR_BATCH_REQUIRED', 'Sélectionnez le lot et son emplacement avant de confirmer les barres.');
  if (!input.hasGeometry)
    throw new HttpError(422, 'MATERIAL_BAR_MOVEMENT_REQUIRED', 'Sélectionnez les barres et leurs longueurs avant de comptabiliser ce mouvement.');
}

export async function prepareMaterialBarPostingTx(tx: Db, input: {
  scope: MaterialBarPostingScope; movement: { id: string; batchId: string | null; type: string; quantity: number; reversalOf: string | null };
  destinationBatchId?: string | null; command?: MaterialBarMovementCommand; owner?: MaterialBarPostingOwner; externalTransaction: boolean;
}) {
  const { scope, movement, command, owner } = input;
  if (owner) {
    if (!scope.enabled || command || !input.externalTransaction)
      throw new HttpError(409, 'MATERIAL_BAR_POST_OWNER_INVALID', 'Le parcours matière doit terminer son mouvement dans une transaction unique.');
    consumeMaterialBarPostingOwner(tx, owner, movement);
    return null;
  }
  if (!scope.enabled) {
    if (command) throw new HttpError(422, 'MATERIAL_BAR_UNIT_REQUIRED', 'Ce mouvement ne permet pas le suivi des barres.');
    return null;
  }
  const batches = [movement.batchId, input.destinationBatchId].filter((id): id is string => !!id);
  const tracked = await readMaterialBarTracking(tx, batches);
  if (!scope.required && !tracked && !command) return null;
  const hasLotAtLocations = Boolean(movement.batchId && (movement.type !== 'TRANSFER' || input.destinationBatchId));
  assertMaterialBarPostingInputs({ hasLotAtLocations, hasGeometry: Boolean(command || movement.reversalOf) });
  if (movement.reversalOf) {
    if (command) throw new HttpError(422, 'MATERIAL_BAR_COMPENSATION_AUTOMATIC', 'Les barres à restituer sont reprises automatiquement du mouvement d’origine.');
    return prepareMaterialBarCompensationTx(tx, { movementId: movement.id, destinationBatchId: input.destinationBatchId ?? undefined });
  }
  // The shared input check above requires both values for non-compensating movements.
  if (!command || !movement.batchId) throw new Error('Missing validated material bar posting inputs');
  if (command.kind === 'DEPRECIATE') {
    if (input.destinationBatchId) throw new HttpError(422, 'MATERIAL_BAR_QUALITY_INVALID', 'Une dépréciation ne déplace pas la barre.');
    return prepareMaterialBarQualityTx(tx, { movementId: movement.id, batchId: movement.batchId, command });
  }
  return prepareMaterialBarMovementTx(tx, { movementId: movement.id, sourceBatchId: movement.batchId,
    destinationBatchId: input.destinationBatchId ?? undefined, command });
}

export async function applyMaterialBarPostingTx(tx: Db, prepared: NonNullable<Awaited<ReturnType<typeof prepareMaterialBarPostingTx>>>, actor: number) {
  if ('kind' in prepared && prepared.kind === 'QUALITY') return applyMaterialBarQualityTx(tx, prepared, actor);
  if ('plan' in prepared) return applyMaterialBarMovementTx(tx, prepared, actor);
  return applyMaterialBarCompensationTx(tx, prepared, actor);
}
