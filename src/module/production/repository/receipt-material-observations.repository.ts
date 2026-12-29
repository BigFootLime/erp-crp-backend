import { operatorDimensionKey } from '../../receptions/domain/operator-control-dimensions';
import type { MaterialLot } from '../domain/of-material';
import type { DossierDb } from './of-dossier.repository';

type Lot = Pick<MaterialLot, 'id' | 'grade' | 'condition' | 'dimensions'> & { qualityControlId: string | null };
type Point = { lot_id: string; characteristic: string; key: string; measured: number | null; observed: string | null; unit: string | null };

/** Freeze the nominal cross-section at admission. A later catalogue change cannot
 * change stock. Measurements prevail and distinct bars never add up to a length. */
export function applyReceivedBarProfile(
  lot: Pick<Lot, 'grade' | 'condition' | 'dimensions'>,
  profile: Record<string, unknown>,
  bars: ReadonlyArray<{ lengthMm: number; depreciatedMm?: number }>,
) {
  if (typeof profile.grade === 'string') lot.grade ??= profile.grade;
  if (typeof profile.condition === 'string') lot.condition ??= profile.condition;
  const dimensions = { ...lot.dimensions };
  for (const key of ['diametre_mm', 'largeur_mm', 'epaisseur_mm'] as const) {
    const value = profile[key];
    if (!(key in dimensions) && typeof value === 'number' && Number.isFinite(value) && value > 0) dimensions[key] = value;
  }
  const longest = bars.reduce((max, bar) => Math.max(max, bar.lengthMm - (bar.depreciatedMm ?? 0)), 0);
  if (longest > 0) dimensions.longueur_mm = Math.min(dimensions.longueur_mm ?? longest, longest);
  lot.dimensions = dimensions;
}

/** Project the current receipt inspection onto its physical stock lots. Keep the
 * original measurements in Quality and explicit stock properties on the lot. */
export async function applyReceiptMaterialObservationsTx(tx: DossierDb, lots: Lot[]) {
  const current = new Map<string, string>();
  for (const lot of lots) if (lot.qualityControlId) current.set(lot.id, lot.qualityControlId);
  if (!current.size) return;

  const { rows } = await tx.query<Point>(`
    SELECT target.id::text AS lot_id, p.characteristic, min(p.characteristic_key) AS key,
           min(p.measured_value)::float8 AS measured, min(p.value_text) AS observed, min(p.unit) AS unit
      FROM unnest($1::uuid[], $2::uuid[]) AS active(lot_id, control_id)
      JOIN public.lots target ON target.id = active.lot_id
      JOIN public.quality_control q ON q.id = active.control_id AND q.article_id = target.article_id
      JOIN public.reception_fournisseur_lignes line ON line.id = q.reception_ligne_id
        AND line.lot_id = q.lot_id AND line.article_id = q.article_id
      JOIN public.receptions_fournisseurs receipt ON receipt.id = line.reception_id AND receipt.status <> 'CANCELLED'
      JOIN public.quality_control_points p ON p.quality_control_id = q.id
      JOIN LATERAL (
        SELECT d.decision, d.verdict, d.qty FROM public.quality_release_decision d
        WHERE d.quality_control_id = q.id AND d.object_type = 'LOT' AND d.object_id = q.lot_id::text
        ORDER BY d.decided_at DESC, d.id DESC LIMIT 1
      ) release ON release.decision = 'FULL' AND release.verdict = 'CONFORME' AND release.qty = q.qty_released
     WHERE q.operator_receipt_control AND q.trigger_type = 'RECEPTION' AND q.control_type = 'RECEPTION'
       AND q.status = 'VALIDATED' AND q.result = 'OK' AND q.verdict = 'CONFORME' AND q.validation_date IS NOT NULL
       AND q.qty_released > 0 AND q.qty_released = q.qty_population AND q.qty_held = 0
       AND NOT EXISTS (SELECT 1 FROM public.quality_control_points bad WHERE bad.quality_control_id = q.id AND bad.result = 'NOK')
       AND EXISTS (
         SELECT 1 FROM public.reception_fournisseur_stock_receipts posted
         JOIN public.stock_movements m ON m.id = posted.stock_movement_id AND m.status = 'POSTED' AND m.movement_type = 'IN'
         JOIN public.stock_movement_lines ml ON ml.movement_id = m.id AND ml.lot_id = target.id AND ml.article_id = target.article_id
         WHERE posted.reception_line_id = line.id AND posted.reception_id = receipt.id
           AND (target.id = q.lot_id OR EXISTS (
             SELECT 1 FROM public.reception_stock_portions part
             JOIN public.reception_packaging pack ON pack.id = part.packaging_id AND pack.voided_at IS NULL
             WHERE part.receipt_line_id = line.id AND part.stock_movement_id = m.id
               AND part.source_lot_id = q.lot_id AND part.stock_lot_id = target.id
           ))
       )
     GROUP BY target.id, p.characteristic
    HAVING count(*) = 1 AND bool_and(p.result IS NOT DISTINCT FROM 'OK')
  `, [[...current.keys()], [...current.values()]]);

  const observations = new Map<string, Point[]>();
  for (const point of rows) {
    const points = observations.get(point.lot_id);
    if (points) points.push(point);
    else observations.set(point.lot_id, [point]);
  }
  for (const lot of lots) {
    for (const point of observations.get(lot.id) ?? []) {
      if (point.key === 'RECEPTION-NUANCE' && point.characteristic === 'Nuance' && point.observed?.trim()) {
        lot.grade ??= point.observed;
      } else if (point.key === 'RECEPTION-ETAT' && point.characteristic === 'État matière' && point.observed?.trim()) {
        lot.condition ??= point.observed;
      } else if (/^RECEPTION-COTE-[1-9]\d*$/.test(point.key) && point.unit === 'mm' &&
                 point.measured !== null && Number.isFinite(point.measured) && point.measured > 0) {
        const key = operatorDimensionKey(point.characteristic);
        if (key && !(key in lot.dimensions)) lot.dimensions = { ...lot.dimensions, [key]: point.measured };
      }
    }
  }
}
