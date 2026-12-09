import type { PoolClient } from "pg";

import { canonicalizeStockUnitCode } from "../../../shared/stock-unit";
import { findCanonicalStockUnit } from "../../../shared/stock-unit.repository";
import { HttpError } from "../../../utils/httpError";

type ReceiptOf = { article_id: string | null; piece_technique_id: string };
type Article = { id: string; unite: string | null; manufactured_piece: boolean };

/** Same source for the form and the transaction. Never convert a physical quantity. */
export async function resolveReceiptArticle(
  client: Pick<PoolClient, "query">,
  of: ReceiptOf,
  submittedUnit?: string | null,
) {
  const article = (await client.query<Article>(`
    SELECT id::text, unite, (article_type = 'PIECE_TECHNIQUE' AND piece_technique_id = $2::uuid) AS manufactured_piece
    FROM public.articles
    WHERE id = $1::uuid OR ($1::uuid IS NULL AND piece_technique_id = $2::uuid
      AND article_type = 'PIECE_TECHNIQUE' AND is_active)
    ORDER BY updated_at DESC, created_at DESC, id
    LIMIT 1`, [of.article_id, of.piece_technique_id])).rows[0];
  if (!article) {
    throw new HttpError(409, "STOCK_ARTICLE_NOT_FOUND", "Aucun article de stock n’est configuré pour cette pièce technique.");
  }

  let code = canonicalizeStockUnitCode(article.unite);
  if (!code) {
    const history = (await client.query<{ code: string | null }>(`
      SELECT u.code::text FROM public.stock_levels sl
      JOIN public.units u ON u.id = sl.unit_id WHERE sl.article_id = $1::uuid
      UNION
      SELECT line.unite::text FROM public.stock_movement_lines line
      JOIN public.stock_movements m ON m.id = line.movement_id
      WHERE line.article_id = $1::uuid AND m.status = 'POSTED'`, [article.id])).rows;
    const codes = new Set(history.map(row => canonicalizeStockUnitCode(row.code)));
    codes.delete(null);
    if (codes.size > 1) {
      throw new HttpError(409, "STOCK_UNIT_AMBIGUOUS", "Plusieurs unités de stock existent pour cet article. Vérifiez son unité avant la mise au stock.");
    }
    code = codes.values().next().value ?? (article.manufactured_piece && history.length === 0 ? "u" : null);
  }
  if (!code) throw new HttpError(422, "UNIT_REQUIRED", "Renseignez l’unité de l’article avant la mise au stock.");
  const submitted = canonicalizeStockUnitCode(submittedUnit);
  if (submitted && submitted !== code) {
    throw new HttpError(409, "STOCK_UNIT_CHANGED", "L’unité ne correspond plus à celle de l’article. Rechargez la mise au stock.");
  }
  const unit = await findCanonicalStockUnit(client, code);
  if (!unit?.id) throw new HttpError(422, "UNIT_NOT_FOUND", "L’unité de l’article n’existe pas dans les unités de stock.");
  return { id: article.id, unite: unit.code, unit_id: unit.id };
}
