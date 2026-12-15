import { describe, expect, it } from 'vitest';
import { LOT_PRODUCTION_SOURCES_SQL, stockLotTraceReferenceValuesSql } from './stock-lot-trace.sql';

describe('static trace SQL boundary', () => {
  it.each(['r.lot_id','allocation.lot_id','l.id'])('accepts the existing static lot expression %s', expression => {
    expect(() => stockLotTraceReferenceValuesSql(expression,'MP_LOT')).not.toThrow();
  });
  it.each(["r.lot_id; DELETE FROM lots", "'user-value'", 'lot_id', '$1', 'r.lot_id OR true', 'r.lot_id--'])('refuses input that can escape the static expression: %s', expression => {
    expect(() => stockLotTraceReferenceValuesSql(expression,'MP_LOT')).toThrow('Invalid static lot trace expression');
  });
  it('does not let an unchecked kind become SQL', () => {
    expect(() => stockLotTraceReferenceValuesSql('r.lot_id', 'UNKNOWN' as never)).toThrow('Invalid static lot trace expression');
  });
});

it('ne confond pas les références manuelles, les mouvements annulés et les sources d’une réception de fabrication',()=>{
  expect(LOT_PRODUCTION_SOURCES_SQL).not.toContain('stock_lot_trace_references')
  for(const field of ['trace_correction.compensates_id = trace_debit.id','reversed.reversal_of_id=trace_movement.id',
    'trace_output.of_id','trace_origin.receipt_line_id','trace_operation.phase','trace_return.value->>\'released\'',
    "entry.status='POSTED'","rev.reversal_of_id=entry.id","observed.source_lot_id<>finished.id"])
    expect(LOT_PRODUCTION_SOURCES_SQL).toContain(field)
})
