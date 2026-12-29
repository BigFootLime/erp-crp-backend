/** Reference is the CERP business code. Some imports also have a legacy
 * numero column, absent on existing installations. Only return the optional
 * identifier. The SQL alias is always a constant of the calling repository. */
export function affaireIdentitySql(alias: "a" | "af") {
  const alternate = `NULLIF(trim(to_jsonb(${alias})->>'numero'),'')`;
  const code = `COALESCE(NULLIF(trim(${alias}.reference),''),${alternate})`;
  return { code, alternate, extra: `NULLIF(${alternate},${code})` };
}
