// src/module/clients/repository/clients.read.repository.ts
import pool from "../../../config/database";
import { maskIban } from "../client.permissions";
import { CLIENT_CODE_SQL, CLIENT_EXACT_KEY_SQL, CLIENT_SEARCH_ORDER_SQL, exactClientCodeQuery } from "./client-code.sql";

export type ClientReadOptions = {
  /**
   * true uniquement pour les rôles finance/gestion clients (CLIENT_FINANCE_ROLES) :
   * IBAN/BIC en clair et téléphone personnel du contact. Sinon IBAN masqué
   * (4 derniers caractères), BIC et phone_personal à null — matrice données
   * sensibles (#162).
   */
  includeSensitiveFinance?: boolean;
};

type ClientAddressKind = "billing" | "delivery";

type AddressValue = {
  name?: string | null;
  street?: string | null;
  house_number?: string | null;
  address_complement?: string | null;
  postal_code?: string | null;
  city?: string | null;
  country?: string | null;
};

function buildStreetLine(address: AddressValue): string {
  const house = (address.house_number ?? "").trim();
  const street = (address.street ?? "").trim();
  const complement = (address.address_complement ?? "").trim();
  const base = [house, street].filter(Boolean).join(" ").trim();
  return [base, complement].filter(Boolean).join(" - ").trim();
}

function buildCityLine(address: AddressValue): string {
  const postal = (address.postal_code ?? "").trim();
  const city = (address.city ?? "").trim();
  return [postal, city].filter(Boolean).join(" ").trim();
}

function formatAddressInline(address: AddressValue): string {
  const name = (address.name ?? "").trim();
  const streetLine = buildStreetLine(address);
  const cityLine = buildCityLine(address);
  const country = (address.country ?? "").trim();
  return [name, streetLine, cityLine, country].filter(Boolean).join(" - ");
}

/**
 * Shape returned by GET /clients/:id — perfect for creating a commande client.
 * {
 *   client: {...},
 *   bill_address: {...},
 *   delivery_address: {...},
 *   bank: {...},
 *   biller: {...} | null,
 *   primary_contact: {...} | null,
 *   payment_modes: [{ id, code, type }]
 * }
 */
export async function repoGetClientById(clientId: string, options: ClientReadOptions = {}) {
  const { rows } = await pool.query(
    `
    SELECT
      c.client_id,
      COALESCE(
        NULLIF(btrim(to_jsonb(c)->>'client_code'), ''),
        NULLIF(btrim(to_jsonb(c)->>'code_client'), '')
      ) AS client_code,
      c.company_name,
      COALESCE(NULLIF(btrim(to_jsonb(c)->>'customer_type'), ''), 'PROFESSIONAL') AS customer_type,
      CASE WHEN COALESCE(NULLIF(btrim(to_jsonb(c)->>'customer_type'), ''), 'PROFESSIONAL') = 'INDIVIDUAL'
        THEN NULLIF(btrim(to_jsonb(c)->>'individual_first_name'), '') END AS individual_first_name,
      CASE WHEN COALESCE(NULLIF(btrim(to_jsonb(c)->>'customer_type'), ''), 'PROFESSIONAL') = 'INDIVIDUAL'
        THEN NULLIF(btrim(to_jsonb(c)->>'individual_last_name'), '') END AS individual_last_name,
      c.email, c.phone, c.website_url,
      CASE WHEN COALESCE(NULLIF(btrim(to_jsonb(c)->>'customer_type'), ''), 'PROFESSIONAL') = 'INDIVIDUAL' THEN NULL ELSE c.siret END AS siret,
      CASE WHEN COALESCE(NULLIF(btrim(to_jsonb(c)->>'customer_type'), ''), 'PROFESSIONAL') = 'INDIVIDUAL' THEN NULL ELSE c.siren END AS siren,
      CASE WHEN COALESCE(NULLIF(btrim(to_jsonb(c)->>'customer_type'), ''), 'PROFESSIONAL') = 'INDIVIDUAL' THEN NULL ELSE c.vat_number END AS vat_number,
      CASE WHEN COALESCE(NULLIF(btrim(to_jsonb(c)->>'customer_type'), ''), 'PROFESSIONAL') = 'INDIVIDUAL' THEN NULL ELSE c.naf_code END AS naf_code,
      c.electronic_address_scheme, c.electronic_address_value,
      c.electronic_address_directory_entry_id,
      c.electronic_address_verified_at::text AS electronic_address_verified_at,
      c.status, c.blocked, c.reason, c.creation_date, c.archived_at::text AS archived_at,
      c.updated_at::text AS updated_at,
      c.observations, c.provided_documents_id,
      to_jsonb(c)->'quality_levels' AS quality_levels,
      (to_jsonb(c)->>'planning_dependency_current_pct')::float8 AS planning_dependency_current_pct,
      (to_jsonb(c)->>'planning_dependency_target_pct')::float8 AS planning_dependency_target_pct,
      concat(c.updated_at::text, ':', COALESCE(logo.version_id, 'no-image')) AS source_revision,
      NULLIF(btrim(to_jsonb(c)->>'devise'), '') AS devise,
      NULLIF(btrim(to_jsonb(c)->>'encours_max'), '')::numeric AS encours_max,
      NULLIF(btrim(to_jsonb(c)->>'incoterm'), '') AS incoterm,
      NULLIF(btrim(to_jsonb(c)->>'langue'), '') AS langue,
      -- Champs compta — lecture défensive : n'échoue pas si le patch
      -- 20260721_clients_compta_fields n'est pas encore appliqué.
      NULLIF(btrim(to_jsonb(c)->>'compte_tiers'), '') AS compte_tiers,
      NULLIF(btrim(to_jsonb(c)->>'groupe_financier'), '') AS groupe_financier,

      -- biller
      f.biller_id, f.biller_name,

      -- addresses
      af.bill_address_id, af.name AS bill_name, af.street AS bill_street, af.house_number AS bill_house_number,
      af.address_complement AS bill_address_complement,
      af.postal_code AS bill_postal_code, af.city AS bill_city, af.country AS bill_country,

      al.delivery_address_id, al.name AS deliv_name, al.street AS deliv_street, al.house_number AS deliv_house_number,
      al.address_complement AS deliv_address_complement,
      al.postal_code AS deliv_postal_code, al.city AS deliv_city, al.country AS deliv_country,

      -- bank
      ib.bank_info_id, ib.name AS bank_name, ib.iban, ib.bic,

      -- primary contact
      ct.contact_id, ct.first_name, ct.last_name, ct.civility, ct.role, ct.phone_direct, ct.phone_personal, ct.email AS contact_email
    FROM clients c
    LEFT JOIN factureur f ON f.biller_id = c.biller_id
    LEFT JOIN adresse_facturation af ON af.bill_address_id = c.bill_address_id
    LEFT JOIN adresse_livraison  al ON al.delivery_address_id = c.delivery_address_id
    LEFT JOIN informations_bancaires ib ON ib.bank_info_id = c.bank_info_id
    LEFT JOIN contacts ct ON ct.contact_id = c.contact_id
    LEFT JOIN LATERAL (
      SELECT v.id::text AS version_id
        FROM public.ged_document_links l
        JOIN public.ged_documents d ON d.id = l.document_id
        JOIN public.ged_document_versions v ON v.id = d.current_version_id
        JOIN public.ged_blobs b ON b.id = v.blob_id
        JOIN public.ged_upload_sessions s ON s.id = v.upload_session_id
       WHERE l.entity_type = 'CLIENT'
         AND l.entity_id = c.client_id::text
         AND d.class_key = 'IMAGE_ENTITE'
         AND d.archived_at IS NULL
         AND s.scan_status = 'clean'
         AND b.mime_type IN ('image/png', 'image/jpeg')
       ORDER BY d.updated_at DESC, d.id DESC
       LIMIT 1
    ) logo ON true
    WHERE c.client_id = $1
    `,
    [clientId]
  );

  if (rows.length === 0) return null;
  const r = rows[0];

  // payment modes (N:M)
  const pm = await pool.query(
    `
    SELECT mr.payment_id AS id, mr.payment_code AS code, mr.type
    FROM client_payment_modes cpm
  JOIN mode_reglement mr ON mr.payment_id = cpm.payment_id
    WHERE cpm.client_id = $1
    ORDER BY mr.payment_code ASC
    `,
    [clientId]
  );

  return {
    client: {
      client_id: r.client_id,
      client_code: r.client_code ?? null,
      company_name: r.company_name,
      customer_type: r.customer_type,
      individual_first_name: r.individual_first_name ?? null,
      individual_last_name: r.individual_last_name ?? null,
      email: r.email ?? null,
      phone: r.phone ?? null,
      website_url: r.website_url ?? null,
      siret: r.siret ?? null,
      siren: r.siren ?? null,
      vat_number: r.vat_number ?? null,
      naf_code: r.naf_code ?? null,
      status: r.status,
      archived_at:r.archived_at??null,
      blocked: !!r.blocked,
      reason: r.reason ?? null,
      creation_date: r.creation_date,
      updated_at: r.updated_at,
      observations: r.observations ?? null,
      quality_levels: Array.isArray(r.quality_levels) ? r.quality_levels : [],
      planning_dependency_current_pct: r.planning_dependency_current_pct ?? null,
      planning_dependency_target_pct: r.planning_dependency_target_pct ?? null,
      provided_documents_id: r.provided_documents_id ?? null,
      source_revision: r.source_revision,
      devise: r.devise ?? null,
      encours_max: r.encours_max === null || typeof r.encours_max === "undefined" ? null : Number(r.encours_max),
      incoterm: r.incoterm ?? null,
      langue: r.langue ?? null,
      compte_tiers: r.compte_tiers ?? null,
      groupe_financier: r.groupe_financier ?? null,
      electronic_address: r.electronic_address_scheme && r.electronic_address_value
        ? {
            scheme: r.electronic_address_scheme,
            value: r.electronic_address_value,
            directory_entry_id: r.electronic_address_directory_entry_id ?? null,
            verified_at: r.electronic_address_verified_at ?? null,
          }
        : null,
    },
    biller: r.biller_id
      ? { id: r.biller_id, name: r.biller_name }
      : null,
    bill_address: {
      id: r.bill_address_id,
      name: r.bill_name,
      street: r.bill_street,
      house_number: r.bill_house_number,
      address_complement: r.bill_address_complement ?? null,
      postal_code: r.bill_postal_code,
      city: r.bill_city,
      country: r.bill_country,
    },
    delivery_address: {
      id: r.delivery_address_id,
      name: r.deliv_name,
      street: r.deliv_street,
      house_number: r.deliv_house_number,
      address_complement: r.deliv_address_complement ?? null,
      postal_code: r.deliv_postal_code,
      city: r.deliv_city,
      country: r.deliv_country,
    },
    bank: {
      id: r.bank_info_id ?? null,
      bank_name: r.bank_name ?? null,
      iban: options.includeSensitiveFinance ? (r.iban ?? null) : maskIban(r.iban),
      bic: options.includeSensitiveFinance ? (r.bic ?? null) : null,
      iban_masked: !options.includeSensitiveFinance,
    },
    primary_contact: r.contact_id
      ? {
          contact_id: r.contact_id,
          first_name: r.first_name,
          last_name: r.last_name,
          civility: r.civility,
          role: r.role,
          phone_direct: r.phone_direct ?? null,
          phone_personal: options.includeSensitiveFinance ? r.phone_personal : null,
          email: r.contact_email,
        }
      : null,
    payment_modes: pm.rows.map((x) => ({ id: x.id, code: x.code, type: x.type })),
  };
}

export async function repoListClientAddresses(clientId: string) {
  const { rows } = await pool.query(
    `
    SELECT
      'billing'::text AS kind,
      af.bill_address_id::text AS id,
      af.name,
      af.street,
      af.house_number,
      af.address_complement,
      af.postal_code,
      af.city,
      af.country
    FROM clients c
    JOIN adresse_facturation af ON af.bill_address_id = c.bill_address_id
    WHERE c.client_id = $1

    UNION ALL

    SELECT
      'delivery'::text AS kind,
      al.delivery_address_id::text AS id,
      al.name,
      al.street,
      al.house_number,
      al.address_complement,
      al.postal_code,
      al.city,
      al.country
    FROM clients c
    JOIN adresse_livraison al ON al.delivery_address_id = c.delivery_address_id
    WHERE c.client_id = $1
    `,
    [clientId]
  );

  return rows.map((r) => {
    const kind = r.kind === "delivery" ? "delivery" : "billing";
    const name = typeof r.name === "string" ? r.name : null;
    const street = typeof r.street === "string" ? r.street : null;
    const house_number = typeof r.house_number === "string" ? r.house_number : null;
    const address_complement = typeof r.address_complement === "string" ? r.address_complement : null;
    const postal_code = typeof r.postal_code === "string" ? r.postal_code : null;
    const city = typeof r.city === "string" ? r.city : null;
    const country = typeof r.country === "string" ? r.country : null;

    const address: AddressValue = { name, street, house_number, address_complement, postal_code, city, country };
    const label = formatAddressInline(address) || (kind === "billing" ? "Adresse de facturation" : "Adresse de livraison");

    return {
      kind: kind as ClientAddressKind,
      id: String(r.id),
      label,
      name,
      street,
      house_number,
      address_complement,
      postal_code,
      city,
      country,
    };
  });
}

/**
 * Lightweight list for selectors/search.
 * Supports ?q= and ?limit=
 */
export async function repoListClients(q: string, limit = 25) {
  const search = q.trim();

  const { rows } = await pool.query(
    `
    SELECT
      c.client_id,
      ${CLIENT_CODE_SQL} AS client_code,
      c.company_name, c.email, c.phone, c.website_url,
      c.siret, c.siren, c.vat_number, c.naf_code,
      c.electronic_address_scheme, c.electronic_address_value,
      c.electronic_address_directory_entry_id,
      c.electronic_address_verified_at::text AS electronic_address_verified_at,
      c.status, c.blocked, c.reason, c.creation_date, c.archived_at::text AS archived_at,
      c.observations, c.provided_documents_id,
      -- Champs compta — lecture défensive (PK client_id → dépendance fonctionnelle OK sous GROUP BY).
      NULLIF(btrim(to_jsonb(c)->>'compte_tiers'), '') AS compte_tiers,
      NULLIF(btrim(to_jsonb(c)->>'groupe_financier'), '') AS groupe_financier,

      -- Adresse de facturation (aplaties)
      af.name  AS bill_name,
      af.street AS bill_street,
      af.house_number AS bill_house_number,
      af.postal_code AS bill_postal_code,
      af.city  AS bill_city,
      af.country AS bill_country,

      -- Adresse de livraison (aplaties)
      al.name  AS deliv_name,
      al.street AS deliv_street,
      al.house_number AS deliv_house_number,
      al.postal_code AS deliv_postal_code,
      al.city  AS deliv_city,
      al.country AS deliv_country,

      -- Banque : nom seul (IBAN/BIC jamais en liste — PII critique)
      ib.name AS bank_name,

      -- Contact principal (aplaties) — sans phone_personal (PII élevée)
      ct.first_name AS contact_first_name,
      ct.last_name  AS contact_last_name,
      ct.email      AS contact_email,
      ct.role       AS contact_role,
      ct.civility   AS contact_civility,

      -- Modes de règlement (liste d’UUID)
      COALESCE(
        ARRAY_AGG(cpm.payment_id) FILTER (WHERE cpm.payment_id IS NOT NULL),
        '{}'
      ) AS payment_mode_ids

    FROM clients c
    LEFT JOIN adresse_facturation af ON af.bill_address_id = c.bill_address_id
    LEFT JOIN adresse_livraison  al ON al.delivery_address_id = c.delivery_address_id
    LEFT JOIN informations_bancaires ib ON ib.bank_info_id = c.bank_info_id
    LEFT JOIN contacts ct ON ct.contact_id = c.contact_id
    LEFT JOIN client_payment_modes cpm ON cpm.client_id = c.client_id

    WHERE
      $1 = '' OR ${CLIENT_EXACT_KEY_SQL} OR ($3::text IS NULL AND (
          LOWER(c.company_name) LIKE $4
          OR LOWER(${CLIENT_CODE_SQL}) LIKE $4
          OR LOWER(COALESCE(c.email,'')) LIKE $4
          OR COALESCE(c.siret,'') LIKE replace($4,'%','')))

    GROUP BY
      c.client_id, af.bill_address_id, al.delivery_address_id, ib.bank_info_id, ct.contact_id

    ORDER BY ${CLIENT_SEARCH_ORDER_SQL}
    LIMIT $2
    `,
    [search, limit, exactClientCodeQuery(search), `%${search.toLowerCase()}%`]
  );

  return rows as Array<{
    client_id: string;
    client_code: string | null;
    company_name: string;
    email: string | null;
    phone: string | null;
    website_url: string | null;
    siret: string | null;
    siren: string | null;
    vat_number: string | null;
    naf_code: string | null;
    status: string;
    blocked: boolean | null;
    archived_at: string | null;
    reason: string | null;
    creation_date: string;
    observations: string | null;
    provided_documents_id: string | null;
    compte_tiers: string | null; groupe_financier: string | null;
    electronic_address_scheme: string | null; electronic_address_value: string | null;
    electronic_address_directory_entry_id: string | null; electronic_address_verified_at: string | null;

    bill_name: string | null; bill_street: string | null; bill_house_number: string | null;
    bill_postal_code: string | null; bill_city: string | null; bill_country: string | null;

    deliv_name: string | null; deliv_street: string | null; deliv_house_number: string | null;
    deliv_postal_code: string | null; deliv_city: string | null; deliv_country: string | null;

    bank_name: string | null;

    contact_first_name: string | null; contact_last_name: string | null; contact_email: string | null;
    contact_role: string | null; contact_civility: string | null;

    payment_mode_ids: string[];
     payment_mode_labels: string[]  
  }>;
}
