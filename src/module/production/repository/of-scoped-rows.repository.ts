import type { QueryResultRow } from 'pg';
import type { DossierDb } from './of-dossier.repository';

/**
 * One parameterized SELECT for a page of OFs. Each lateral branch keeps its
 * own ORDER BY, LIMIT and aggregates. The caller supplies only static SQL;
 * ids stay bound parameters. Keep pg's native row types for version hashes.
 */
export async function readOrderRows<T extends QueryResultRow = QueryResultRow>(
  tx: DossierDb, ids: readonly number[], select: (id: '$1' | 'requested.of_id') => string,
) {
  const groups = new Map<number, T[]>(ids.map(id => [id, []]));
  if (groups.size === 1) {
    groups.set(ids[0], (await tx.query<T>(select('$1'), [ids[0]])).rows);
  } else if (groups.size) {
    const { rows } = await tx.query<T & { __order_id: number }>(`
      SELECT requested.of_id::int AS __order_id, facts.*
      FROM unnest($1::bigint[]) AS requested(of_id)
      CROSS JOIN LATERAL (
        ${select('requested.of_id')}
      ) AS facts`, [[...groups.keys()]]);
    for (const row of rows) {
      const group = groups.get(row.__order_id)!;
      Reflect.deleteProperty(row, '__order_id');
      group.push(row);
    }
  }
  return (id: number) => {
    const rows = groups.get(id);
    if (!rows) throw new RangeError('OF absent de la lecture groupée.');
    return rows;
  };
}
