import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import pool from '../../../config/database';
import type { CentralTask } from '../types/planning-central.types';

type Proof = { id: string; ofId: number; phase: number; blanks: number; pieces: number | null; accepted: boolean };
export type CuttingSurplusIntent = { ofId: number; token: string; debitIds: string[]; expiresAt: string };

export async function readCuttingSurplusProofs(tx: Pick<PoolClient, 'query'>, ids: readonly number[]) {
  if (!ids.length) return [];
  return (await tx.query<Proof>(`
    SELECT d.id::text, d.of_id::int AS "ofId", op.phase::int,
      (c.response#>>'{surplus,good}')::float8 AS blanks,
      (c.response#>>'{surplus,finishedPieces}')::float8 AS pieces,
      EXISTS(SELECT 1 FROM public.planning_simulations s
        WHERE s.status='APPLIED' AND s.request#>>'{cuttingSurplus,ofId}'=d.of_id::text
          AND (s.request#>'{cuttingSurplus,debitIds}') ? d.id::text) AS accepted
    FROM public.production_material_debits d
    JOIN public.of_material_commands c ON c.idempotency_key=d.command_key AND c.of_id=d.of_id AND c.command_type='DEBIT'
    JOIN public.of_operations op ON op.id=d.operation_id AND op.of_id=d.of_id
    JOIN public.ordres_fabrication o ON o.id=d.of_id AND o.statut IN ('EN_COURS','EN_PAUSE')
    WHERE d.of_id=ANY($1::bigint[]) AND d.compensates_id IS NULL
      AND COALESCE((c.response#>>'{surplus,good}')::float8,0)>0
      AND (op.revision_id IS NULL OR EXISTS(SELECT 1 FROM public.of_revisions r WHERE r.id=op.revision_id AND r.statut='ACTIVE'))
      AND NOT EXISTS(SELECT 1 FROM public.production_material_debits correction WHERE correction.compensates_id=d.id)
      AND NOT EXISTS(SELECT 1 FROM public.production_quantity_declarations correction WHERE correction.compensates_id=d.declaration_id)
    ORDER BY d.of_id,d.id`, [ids])).rows;
}

export function summarizeCuttingSurplus(proofs: Proof[]) {
  const pending = proofs.filter(p => !p.accepted);
  const blanks = pending.reduce((sum, p) => sum + p.blanks, 0);
  const phases = new Set(proofs.map(p => p.phase));
  const pieces = phases.size === 1 && proofs.every(p => p.pieces !== null)
    ? pending.reduce((sum, p) => sum + p.pieces!, 0) : null;
  const token = createHash('sha256').update(JSON.stringify(proofs)).digest('hex');
  return { blanks, pieces, token, debitIds: pending.map(p => p.id) };
}

export async function readOfCuttingSurplus(ofId: number) {
  const { blanks, pieces, token } = summarizeCuttingSurplus(await readCuttingSurplusProofs(pool, [ofId]));
  return { blanks, pieces, token };
}

export function attachCuttingSurplus(tasks: CentralTask[], proofs: Proof[], proposed?: CuttingSurplusIntent) {
  const byOrder = new Map<number, Proof[]>();
  for (const proof of proofs) {
    const entries = byOrder.get(proof.ofId) ?? [];
    entries.push(proof);
    byOrder.set(proof.ofId, entries);
  }
  const selected = new Set(proposed?.debitIds);
  for (const task of tasks) {
    if (task.ofId === null || task.source !== 'OPERATION' || task.external || task.phase == null) continue;
    const entries = byOrder.get(task.ofId);
    if (!entries?.length) continue;
    if (task.view === 'cutting') {
      const blanks = entries.reduce((sum, proof) =>
        sum + (!proof.accepted && task.phase === proof.phase ? proof.blanks : 0), 0);
      if (blanks > 0) task.pendingCuttingSurplus = blanks;
    }
    if (new Set(entries.map(p => p.phase)).size !== 1) continue;
    task.cuttingSurplusPieces = entries.reduce((sum, proof) =>
      task.phase! > proof.phase && (proof.accepted || (task.ofId === proposed?.ofId && selected.has(proof.id)))
        ? sum + (proof.pieces ?? 0) : sum, 0);
  }
}
