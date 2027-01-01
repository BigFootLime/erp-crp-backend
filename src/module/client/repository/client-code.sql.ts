export const CLIENT_CODE_SQL = `COALESCE(
  NULLIF(btrim(to_jsonb(c)->>'client_code'), ''),
  NULLIF(btrim(to_jsonb(c)->>'code_client'), '')
)`;

export const CLIENT_CODE_ORDER_SQL = `
  CASE WHEN ${CLIENT_CODE_SQL} ~* '^(CLI[- ]?)?[0-9]+$'
       THEN substring(${CLIENT_CODE_SQL} FROM '[0-9]+$')::numeric END ASC NULLS LAST,
  lower(${CLIENT_CODE_SQL}) ASC NULLS LAST,
  lower(c.company_name) ASC,
  c.client_id ASC
`;

// A short number can be a displayed client id or a normalized legacy code.
// Never match unrelated SIRETs or truncate longer codes with lpad.
export function exactClientCodeQuery(q: string): string | null {
  const match = q.trim().match(/^(?:CLI[-\s]?)?(\d{1,3})$/i);
  if (!match) return null;

  return `CLI-${match[1].padStart(3, "0")}`;
}

export const CLIENT_EXACT_KEY_SQL = `(
  LOWER(c.client_id::text) = LOWER($1)
  OR LOWER(${CLIENT_CODE_SQL}) = LOWER($1)
  OR ($3::text IS NOT NULL AND ${CLIENT_CODE_SQL} ~* '^(CLI[- ]?)?[0-9]{1,3}$'
      AND 'CLI-' || LPAD(substring(${CLIENT_CODE_SQL} FROM '[0-9]+$'), 3, '0') = $3)
)`;

export const CLIENT_SEARCH_ORDER_SQL = `
  CASE WHEN LOWER(${CLIENT_CODE_SQL}) = LOWER($1) THEN 0
       WHEN LOWER(c.client_id::text) = LOWER($1) THEN 1 ELSE 2 END,
  ${CLIENT_CODE_ORDER_SQL}
`;
