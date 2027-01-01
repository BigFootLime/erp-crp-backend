import { COMMANDE_DELIVERY_PROGRESS_SQL } from "./commande-delivery-progress.sql";
import type { Pool } from "pg";
import type { CommandeListItem, ClientLite } from "../types/commande-client.types";
import type { ListCommandesQueryDTO } from "../validators/commande-client.validators";
import { COMMANDE_LINE_SUMMARY_JOIN_SQL, type CommercialLineSummary } from "./commercial-line-summary.sql";

function sortColumn(sortBy: ListCommandesQueryDTO["sortBy"]) {
  switch (sortBy) {
    case "numero":
      return "cc.numero";
    case "date_commande":
      return "cc.date_commande";
    case "updated_at":
      return "cc.updated_at";
    case "total_ttc":
      return "cc.total_ttc";
    default:
      return "cc.updated_at";
  }
}

function sortDirection(sortDir: ListCommandesQueryDTO["sortDir"]) {
  return sortDir === "asc" ? "ASC" : "DESC";
}

type ListWhere = { whereSql: string; values: unknown[] };


export function createCommandeListReadRepository(deps: {
  pool: Pool;
  normalizedCommandeStatusSql: (column: string) => string;
  toInt: (value: string | number, label?: string) => number;
}) {
  const { pool, normalizedCommandeStatusSql, toInt } = deps;

  function buildListWhere(filters: ListCommandesQueryDTO): ListWhere {
    const where: string[] = [];
    const values: unknown[] = [];
    const push = (v: unknown) => {
      values.push(v);
      return `$${values.length}`;
    };

    if (filters.q && filters.q.trim().length > 0) {
      const p = push(`%${filters.q.trim()}%`);
      where.push(`(cc.numero ILIKE ${p} OR c.company_name ILIKE ${p} OR cc.code_client ILIKE ${p} OR c.client_code ILIKE ${p})`);
    }

    if (filters.client_id && filters.client_id.trim().length > 0) {
      const p = push(filters.client_id.trim());
      where.push(`cc.client_id = ${p}`);
    }

    if (filters.statut && filters.statut.trim().length > 0) {
      const p = push(filters.statut.trim());
      where.push(`(${normalizedCommandeStatusSql("st.nouveau_statut")}) = ${p}`);
    }

    if (filters.statuts?.length) {
      const p = push(filters.statuts);
      where.push(`(${normalizedCommandeStatusSql("st.nouveau_statut")}) = ANY(${p}::text[])`);
    }

    if (filters.order_type) {
      const p = push(filters.order_type);
      where.push(`cc.order_type = ${p}`);
    }

    if (filters.from && filters.from.trim().length > 0) {
      const p = push(filters.from.trim());
      where.push(`cc.date_commande >= ${p}::date`);
    }

    if (filters.to && filters.to.trim().length > 0) {
      const p = push(filters.to.trim());
      where.push(`cc.date_commande <= ${p}::date`);
    }

    if (typeof filters.min_total_ttc === "number" && Number.isFinite(filters.min_total_ttc)) {
      const p = push(filters.min_total_ttc);
      where.push(`cc.total_ttc >= ${p}`);
    }

    if (typeof filters.max_total_ttc === "number" && Number.isFinite(filters.max_total_ttc)) {
      const p = push(filters.max_total_ttc);
      where.push(`cc.total_ttc <= ${p}`);
    }

    if (filters.mine_recent) {
      where.push(`cc.updated_at >= (now() - interval '30 days')`);
    }

    return {
      whereSql: where.length ? `WHERE ${where.join(" AND ")}` : "",
      values,
    };
  }

  async function repoListCommandes(filters: ListCommandesQueryDTO) {
    const page = filters.page ?? 1;
    const pageSize = filters.pageSize ?? 20;
    const offset = (page - 1) * pageSize;

    const { whereSql, values } = buildListWhere(filters);
    const orderBy = sortColumn(filters.sortBy);
    const orderDir = sortDirection(filters.sortDir);

    // The client dashboard needs all commercial orders, even outside the page.
    // Delivered but unbilled orders remain open. Collection is tracked separately.
    const open = `COALESCE(st.nouveau_statut::text, 'BROUILLON') NOT IN ('FACTURE','MIS_EN_STOCK','ARCHIVE','ANNULE')
      AND lower(COALESCE(st.nouveau_statut::text, '')) NOT IN ('facturée','facturee','clôturée','cloturee','annulée','annulee','archivée','archivee')`;
    const withSummary = Boolean(filters.client_id?.trim());
    const countSql = `
      SELECT COUNT(*)::int AS total${withSummary ? `,
        COUNT(*) FILTER (WHERE ${open})::int AS open_count,
        COALESCE(SUM(cc.total_ttc) FILTER (WHERE ${open}),0)::float8 AS open_ttc` : ""}
      FROM commande_client cc
      LEFT JOIN clients c ON c.client_id = cc.client_id
      LEFT JOIN LATERAL (
        SELECT ch.nouveau_statut
        FROM commande_historique ch
        WHERE ch.commande_id = cc.id
        ORDER BY ch.date_action DESC, ch.id DESC
        LIMIT 1
      ) st ON TRUE
      ${whereSql}
    `;
    const countRes = await pool.query<{ total: number; open_count?: number; open_ttc?: number }>(countSql, values);
    const total = countRes.rows[0]?.total ?? 0;

    const dataSql = `
      WITH page AS (
      SELECT
        cc.id::text AS id,
        cc.numero,
        cc.client_id,
        cc.order_type,
        EXISTS(SELECT 1 FROM public.client_contract_calls call WHERE call.commande_id=cc.id) AS has_contract_call,
        cc.date_commande::text AS date_commande,
        cc.created_at::text AS created_at,
        COALESCE(cc.ar_sent_at,cc.arc_date_envoi)::text AS arc_date_envoi,
        cc.total_ht::float8 AS total_ht,
        cc.total_ttc::float8 AS total_ttc,
        cc.updated_at::text AS updated_at,
        ${normalizedCommandeStatusSql("st.nouveau_statut")} AS statut,
        CASE WHEN c.client_id IS NULL THEN NULL ELSE jsonb_build_object(
          'client_id', c.client_id,
          'client_code', c.client_code,
          'company_name', c.company_name,
          'email', c.email,
          'phone', c.phone,
          'delivery_address_id', c.delivery_address_id::text,
          'bill_address_id', c.bill_address_id::text
        ) END AS client,
        ${orderBy} AS list_order
      FROM commande_client cc
      LEFT JOIN clients c ON c.client_id = cc.client_id
      LEFT JOIN LATERAL (
        SELECT ch.nouveau_statut
        FROM commande_historique ch
        WHERE ch.commande_id = cc.id
        ORDER BY ch.date_action DESC, ch.id DESC
        LIMIT 1
      ) st ON TRUE
      ${whereSql}
      ORDER BY ${orderBy} ${orderDir}, cc.id ${orderDir}
      LIMIT $${values.length + 1}
      OFFSET $${values.length + 2}
      )
      SELECT page.*, commercial_lines.line_summary,
        ${filters.with_delivery_progress ? "delivery_balance.delivery_progress," : ""}
        ARRAY(SELECT DISTINCT d.besoin::date::text
              FROM public.commande_ligne l
              CROSS JOIN LATERAL (VALUES (CASE WHEN page.order_type = 'INTERNE' THEN l.delai_interne ELSE l.delai_client END)) d(besoin)
              WHERE l.commande_id=page.id::bigint AND d.besoin IS NOT NULL ORDER BY 1) AS dates_besoin,
        ARRAY(SELECT DISTINCT bl.date_livraison::date::text
              FROM (
                SELECT b.id FROM public.bon_livraison b WHERE b.commande_id=page.id::bigint
                UNION
                SELECT ligne.bon_livraison_id FROM public.commande_ligne_affaire_allocation a
                JOIN public.bon_livraison_ligne_allocations x ON x.commande_ligne_affaire_allocation_id=a.id
                JOIN public.bon_livraison_ligne ligne ON ligne.id=x.bon_livraison_ligne_id
                WHERE a.commande_id=page.id::bigint
                UNION
                SELECT ligne.bon_livraison_id FROM public.commande_ligne l
                JOIN public.bon_livraison_ligne ligne ON ligne.commande_ligne_id=l.id
                WHERE l.commande_id=page.id::bigint
              ) refs JOIN public.bon_livraison bl ON bl.id=refs.id
              WHERE bl.client_id=page.client_id AND bl.statut='DELIVERED'
                AND bl.date_livraison IS NOT NULL ORDER BY 1) AS dates_livraison
      FROM page
      ${COMMANDE_LINE_SUMMARY_JOIN_SQL}
      ${filters.with_delivery_progress ? COMMANDE_DELIVERY_PROGRESS_SQL : ""}
      ORDER BY page.list_order ${orderDir}, page.id::bigint ${orderDir}
    `;
    const dataValues = [...values, pageSize, offset];
    type CommandeListRow = Omit<CommandeListItem, "id"> & {
      id: string;
      client: ClientLite | null;
      list_order: unknown;
      line_summary: CommercialLineSummary;
    };

    const dataRes = await pool.query<CommandeListRow>(dataSql, dataValues);

    const items = dataRes.rows.map(({ list_order: _order, ...row }) => ({
      ...row,
      id: toInt(row.id, "id"),
    }));

    if (withSummary && typeof countRes.rows[0]?.open_count === "number") {
      return { items, total, commercial_open: { count: countRes.rows[0].open_count, total_ttc: countRes.rows[0].open_ttc ?? 0 } };
    }
    return { items, total };
  }


  return { repoListCommandes };
}
