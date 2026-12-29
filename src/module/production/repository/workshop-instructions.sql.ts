// Use the OF copy and its explicit corrections, never a later PT correction.
// Older orders did not copy the work instruction into of_operations.notes.
export const WORKSHOP_INSTRUCTION_VALUES = `
  CROSS JOIN LATERAL (
    SELECT COALESCE(ow.settings->'programmes_complementaires',s->'programmes_complementaires','[]'::jsonb) AS extra_programs,
      CASE WHEN ow.settings ? 'origine_temps' THEN ow.settings->>'origine_temps'
        WHEN s->>'id'=op.source_piece_operation_id::text AND s->'tp'=to_jsonb(op.tp) AND s->'tf_unit'=to_jsonb(op.tf_unit)
        THEN s->>'origine_temps' END AS time_origin,
      COALESCE(op.programme_ponctuel,s->>'programme_ponctuel') AS ponctuel,
      COALESCE(s->>'type_operation',source.type_operation::text) AS kind,
      CASE WHEN (ow.settings->'values') ? 'consignes' THEN ow.settings#>>'{values,consignes}'
        ELSE COALESCE(NULLIF(BTRIM(op.notes),''),NULLIF(s->>'consignes',''),s->>'designation_2',
          CASE WHEN s IS NULL THEN COALESCE(NULLIF(source.consignes,''),source.designation_2) END) END AS instruction,
      CASE WHEN (ow.settings->'values') ? 'numero_programme' THEN op.numero_programme
        ELSE COALESCE(op.numero_programme,s->>'numero_programme') END AS program
  ) workshop`

export const WORKSHOP_INSTRUCTION_JOINS = `
  LEFT JOIN public.workshop_operation_settings ow ON ow.of_operation_id = op.id
  LEFT JOIN LATERAL (
    SELECT s FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o.technical_snapshot->'operations')='array'
      THEN o.technical_snapshot->'operations' ELSE '[]'::jsonb END) s
    WHERE s->>'id'=op.source_piece_operation_id::text OR s->>'phase'=op.phase::text
    ORDER BY (s->>'id'=op.source_piece_operation_id::text) DESC NULLS LAST LIMIT 1
  ) frozen_instruction ON TRUE
  ${WORKSHOP_INSTRUCTION_VALUES}`
