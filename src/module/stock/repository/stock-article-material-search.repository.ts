import db from "../../../config/database";

// Keep the values shown in the grid, exact filters and distinct options in sync.
export const materialColumns = {
  nuance_id: "article_material.nuance_id",
  etat_id: "article_material.etat_id",
  sous_etat_id: "article_material.sous_etat_id",
  largeur_mm: "COALESCE(article_material.largeur_mm, article_material.largeur_plat_mm)",
  epaisseur_mm: "article_material.epaisseur_mm",
  longueur_mm: `COALESCE(article_material.longueur_brut_mm, article_material.longueur_coupe_mm,
    article_material.longueur_mm, article_material.longueur_barre_source_mm, article_material.longueur_unitaire_mm)`,
  hauteur_mm: "article_material.hauteur_mm",
  diametre_mm: "article_material.diametre_mm",
};

export const materialKeys = Object.keys(materialColumns) as (keyof typeof materialColumns)[];

const referenceJoins = `
    LEFT JOIN public.stock_nuances material_nuance ON material_nuance.id = article_material.nuance_id
    LEFT JOIN public.stock_etats material_etat ON material_etat.id = article_material.etat_id
    LEFT JOIN public.stock_sous_etats material_sous_etat ON material_sous_etat.id = article_material.sous_etat_id`;

export const articleMaterialJoins = `
    LEFT JOIN public.articles_matiere article_material ON article_material.article_id = a.id
    ${referenceJoins}`;

export function materialSearchTerms(input: string): string[] {
  return input.normalize("NFD").replace(/\p{M}/gu, "").toUpperCase()
    .replace(/[Ø⌀]\s*(?=\d)/g, "")
    .replace(/(\d)\s*[X×*]\s*(?=\d)/g, "$1 ")
    .replace(/(\d)\s*MM\b/g, "$1")
    .trim().split(/\s+/).filter(Boolean)
    .map(term => /^\d{1,10}[.,]\d{1,3}$/.test(term) ? String(Number(term.replace(",", "."))) : term);
}

// A numeric term must match a whole dimension. Keep grades such as 6082 searchable as text.
export function materialSearchSql(terms: string): string {
  return `(article_material.article_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM unnest(${terms}::text[]) AS search(term)
    WHERE strpos(translate(upper(concat_ws(' ',
      material_nuance.code, material_nuance.designation,
      material_nuance.norme_fr, material_nuance.norme_en, material_nuance.norme_werkstoff, material_nuance.norme_usa,
      material_etat.code, material_etat.designation, material_sous_etat.code, material_sous_etat.designation
    )), 'ÀÂÄÁÃÅÇÈÉÊËÌÍÎÏÑÒÓÔÖÕÙÚÛÜÝŸ', 'AAAAAACEEEEIIIINOOOOOUUUUYY'), search.term) = 0
    AND NOT COALESCE((CASE WHEN search.term ~ '^[0-9]{1,10}([.][0-9]{1,3})?$' THEN search.term::numeric END) = ANY(ARRAY[
      article_material.largeur_mm, article_material.largeur_plat_mm, article_material.epaisseur_mm,
      article_material.hauteur_mm, article_material.diametre_mm, article_material.longueur_mm,
      article_material.longueur_brut_mm, article_material.longueur_coupe_mm,
      article_material.longueur_barre_source_mm, article_material.longueur_unitaire_mm
    ]::numeric[]), false)
  ))`;
}

type Option = { value: string; label: string };
type Facets = Record<keyof typeof materialColumns, Option[]>;

export async function repoGetArticleMaterialFacets(): Promise<Facets> {
  const facets: Facets = {
    nuance_id: [], etat_id: [], sous_etat_id: [], largeur_mm: [], epaisseur_mm: [],
    longueur_mm: [], hauteur_mm: [], diametre_mm: [],
  };
  const labels: Partial<Record<keyof Facets, string>> = {
    nuance_id: "concat_ws(' · ', material_nuance.code, material_nuance.designation)",
    etat_id: "concat_ws(' · ', material_etat.code, material_etat.designation)",
    sous_etat_id: "concat_ws(' · ', material_sous_etat.code, material_sous_etat.designation)",
  };
  // Only actual catalogue values, including those outside the current page.
  const options = materialKeys.map(key =>
    `('${key}', ${materialColumns[key]}, ${labels[key] ?? "NULL"})`
  );
  const { rows } = await db.query<{ field: keyof Facets; value: string; label: string | null }>(`
    SELECT DISTINCT facet.field, facet.value, facet.label
    FROM public.articles_matiere article_material
    ${referenceJoins}
    CROSS JOIN LATERAL (VALUES ${options.join(", ")}) AS facet(field, value, label)
    WHERE facet.value > 0
    ORDER BY facet.field, facet.label, facet.value
  `);
  for (const { field, value, label } of rows) {
    const canonical = field.endsWith("_mm") ? String(Number(value)) : String(value);
    facets[field].push({ value: canonical, label: label || canonical.replace(".", ",") });
  }
  return facets;
}
