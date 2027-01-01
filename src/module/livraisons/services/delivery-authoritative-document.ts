import { hasModuleAppearance } from "../../../shared/pdf/document-appearance";
import type { PoolClient } from "pg";

import { authoritativePdfFilename } from "../../../shared/authoritative-documents/authoritative-document.filename";
import type { AuthoritativePdfArchiveRecord, AuthoritativePdfCreationInput } from "../../../shared/authoritative-documents/authoritative-document.types";
import { buildInternalCreationSnapshot } from "../../../shared/authoritative-documents/internal-creation-snapshot";
import { pickMention, type LegalParty } from "../../../shared/pdf/legal-mentions";
import { withDeliveryDocumentOrders, type DeliveryDocumentOrder } from "../repository/delivery-document-orders.repository";
import { renderBonLivraisonDocument } from "./bon-livraison-document";

import { createHash } from "node:crypto";
import { repoListAuthoritativePdfs } from "../../../shared/authoritative-documents/authoritative-document.repository";
import { canonicalJson, sha256Text } from "../../../shared/authoritative-documents/authoritative-document.service";
import { basePdfRenderVersion, modulePdfRenderVersion, withArchivePdfPresentation } from "../../../shared/pdf/document-theme";

type Queryable = Pick<PoolClient, "query">;

type DeliverySnapshot = {
  package_count?: number | null;
  numero: string; statut: string; client_name: string; commande_numero: string | null; affaire_reference: string | null;
  commande_numeros: string[]; affaire_references: string[];
  address_label: string | null; date_creation: string; date_expedition: string | null; transporteur: string | null;
  tracking_number: string | null; commentaire_client: string | null; updated_at: string;
  /** Issuer terms are source data too: a later legal-profile edit must not alter an issued BL. */
  issuer: LegalParty;
  /** For supplier dropshipments, these are the buyer company and final recipient
   * frozen when the intercompany request was accepted, never CRP's live client. */
  intercompany_buyer_legal_snapshot: Record<string, unknown> | null;
  intercompany_destination_snapshot: Record<string, unknown> | null;
  is_intercompany_dropship: boolean;
  lines: Array<{ document_order?: DeliveryDocumentOrder | null; ordre: number; designation: string; code_piece: string | null; quantite: number; unite: string | null; delai_client: string | null; lot_codes: string[] }>;
};

/**
 * Read the issuer through the caller's transaction so the legal identity belongs to
 * the same serializable snapshot as the delivery. The legacy fallback mirrors the
 * shared issuer adapter for installations where the versioned function is not yet
 * available, without allowing a later worker run to read live company data.
 */
async function loadIssuerSnapshot(tx: Queryable, at: string | null): Promise<LegalParty> {
  // Do not probe the function by calling it: an undefined function aborts the
  // surrounding CREATE/SHIP transaction in PostgreSQL, making a fallback
  // impossible. `to_regprocedure` is a non-throwing catalog lookup.
  const functionLookup = await tx.query<{ function_name: string | null }>(
    `SELECT to_regprocedure('public.fn_finance_issuer_snapshot(uuid,date)')::text AS function_name`
  );
  if (functionLookup.rows[0]?.function_name) {
    const result = await tx.query<{ party: LegalParty | null }>(
      `SELECT public.fn_finance_issuer_snapshot(f.biller_id, $1::date) AS party
         FROM public.factureur f
        ORDER BY f.biller_id ASC
        LIMIT 1`,
      [at ? at.slice(0, 10) : null]
    );
    return result.rows[0]?.party ?? {};
  }
  const fallback = await tx.query<{ party: LegalParty | null }>(
    `SELECT jsonb_strip_nulls(jsonb_build_object(
        'biller_id', f.biller_id, 'company_name', f.biller_name,
        'address_line_1', NULLIF(btrim(concat_ws(' ', f.house_number, f.street)), ''),
        'postal_code', f.postal_code, 'city', f.city, 'country', f.country,
        'phone', f.phone, 'email', f.email, 'bank_name', f.default_bank_name,
        'iban', f.default_iban, 'bic', f.default_bic
      )) AS party
       FROM public.factureur f
      ORDER BY f.biller_id ASC
      LIMIT 1`
  );
  return fallback.rows[0]?.party ?? {};
}

/** Reads only persisted delivery data while the business transaction still owns its lock. */
export async function loadDeliveryAuthoritativeSnapshot(tx: Queryable, deliveryId: string): Promise<DeliverySnapshot> {
  type HeaderRow = Omit<DeliverySnapshot, "lines" | "issuer" | "is_intercompany_dropship"> & { delivery_client_id: string };
  const header = await tx.query<HeaderRow>(`
    WITH draft_origins AS (
      -- Les lignes du BL manuel précèdent l’allocation des lots. Ne retenir que les origines non ambiguës du client.
      SELECT chosen.id, parent.commande_id, parent.affaire_id, command.numero,
        CASE WHEN count(DISTINCT affair.id) = 1 THEN min(affair.reference) END AS reference
      FROM public.bon_livraison parent
      JOIN public.bon_livraison_ligne chosen ON chosen.bon_livraison_id = parent.id
      JOIN public.commande_ligne line ON line.id = chosen.commande_ligne_id
      JOIN public.commande_client command ON command.id = line.commande_id AND command.client_id = parent.client_id
      JOIN public.commande_ligne_affaire_allocation source ON source.commande_ligne_id = line.id AND source.commande_id = command.id
      JOIN public.affaire affair ON affair.id = source.livraison_affaire_id
      WHERE parent.id = $1::uuid AND parent.statut = 'DRAFT' AND source.qty_ordered > 0
        AND command.order_type <> 'INTERNE' AND affair.statut::text NOT IN ('ANNULE', 'ANNULEE', 'CANCELLED')
        AND (parent.commande_id IS NULL OR parent.commande_id = command.id)
        AND (parent.affaire_id IS NULL OR parent.affaire_id = affair.id)
        AND NOT EXISTS (SELECT 1 FROM public.bon_livraison_ligne_allocations linked WHERE linked.bon_livraison_ligne_id = chosen.id)
      GROUP BY chosen.id, parent.commande_id, parent.affaire_id, command.numero
    )
    SELECT bl.numero, bl.statut::text, bl.client_id::text AS delivery_client_id, c.company_name AS client_name, cc.numero AS commande_numero,
      a.reference AS affaire_reference,
      ARRAY(
        SELECT reference
        FROM (
          SELECT DISTINCT scope_commande.numero AS reference
          FROM public.bon_livraison_ligne scope_line
          JOIN public.bon_livraison_ligne_allocations scope_bla
            ON scope_bla.bon_livraison_ligne_id = scope_line.id
          JOIN public.commande_ligne_affaire_allocation scope_allocation
            ON scope_allocation.id = scope_bla.commande_ligne_affaire_allocation_id
          JOIN public.commande_client scope_commande
            ON scope_commande.id = scope_allocation.commande_id
          WHERE scope_line.bon_livraison_id = bl.id
          UNION
          SELECT cc.numero WHERE cc.numero IS NOT NULL
          UNION
          SELECT numero FROM draft_origins WHERE commande_id IS NULL AND numero IS NOT NULL
        ) commande_scope
        ORDER BY reference
      ) AS commande_numeros,
      ARRAY(
        SELECT reference
        FROM (
          SELECT DISTINCT scope_affaire.reference
          FROM public.bon_livraison_ligne scope_line
          JOIN public.bon_livraison_ligne_allocations scope_bla
            ON scope_bla.bon_livraison_ligne_id = scope_line.id
          JOIN public.commande_ligne_affaire_allocation scope_allocation
            ON scope_allocation.id = scope_bla.commande_ligne_affaire_allocation_id
          JOIN public.affaire scope_affaire
            ON scope_affaire.id = scope_allocation.livraison_affaire_id
          WHERE scope_line.bon_livraison_id = bl.id
          UNION
          SELECT a.reference WHERE a.reference IS NOT NULL
          UNION
          SELECT reference FROM draft_origins WHERE affaire_id IS NULL AND reference IS NOT NULL
        ) affaire_scope
        ORDER BY reference
      ) AS affaire_references,
      concat_ws(E'\\n', al.name, concat_ws(' ', al.street, al.house_number), concat_ws(' ', al.postal_code, al.city), al.country) AS address_label,
      bl.date_creation::text, bl.date_expedition::text, bl.transporteur, bl.tracking_number, bl.commentaire_client, bl.updated_at::text,
      request.buyer_legal_snapshot AS intercompany_buyer_legal_snapshot,
      COALESCE(bl.intercompany_destination_snapshot, request.final_delivery_address_snapshot) AS intercompany_destination_snapshot
    FROM public.bon_livraison bl
    JOIN public.clients c ON c.client_id = bl.client_id
    LEFT JOIN public.commande_client cc ON cc.id = bl.commande_id
    LEFT JOIN public.affaire a ON a.id = bl.affaire_id
    LEFT JOIN public.adresse_livraison al ON al.delivery_address_id = bl.adresse_livraison_id
    LEFT JOIN LATERAL (
      SELECT buyer_legal_snapshot, final_delivery_address_snapshot
      FROM public.cerp_intercompany_requests
      WHERE supplier_sales_order_id = cc.id
        AND state IN ('ACCEPTED', 'PARTIALLY_FULFILLED', 'FULFILLED')
      ORDER BY created_at DESC
      LIMIT 1
    ) request ON TRUE
    WHERE bl.id = $1::uuid`, [deliveryId]);
  if (!header.rows[0]) throw new Error("DELIVERY_AUTHORITATIVE_SNAPSHOT_NOT_FOUND");
  const { delivery_client_id, ...row } = header.rows[0];
  type SnapshotLine = DeliverySnapshot["lines"][number] & { id: string; commande_ligne_id: string | null };
  const lines = await tx.query<SnapshotLine>(`
    SELECT line.id::text AS id, line.commande_ligne_id::text AS commande_ligne_id, line.ordre, line.designation, line.code_piece, line.quantite::float8 AS quantite, line.unite, line.delai_client::text,
      COALESCE(array_agg(DISTINCT CASE WHEN revision.id IS NULL THEN lot.lot_code ELSE
        concat_ws(' · ',lot.lot_code,revision.indice,'V'||revision.plan_version,
          concat_ws(' ',replace(trim_scale(allocation.quantite)::text,'.',','),NULLIF(btrim(line.unite),'')),
          CASE WHEN agreement.id IS NOT NULL THEN 'Ancien indice autorisé le '||to_char(agreement.authorized_on,'DD/MM/YYYY') END) END) FILTER (WHERE lot.lot_code IS NOT NULL), ARRAY[]::text[]) AS lot_codes
    FROM public.bon_livraison_ligne line
    LEFT JOIN public.bon_livraison_ligne_allocations allocation ON allocation.bon_livraison_ligne_id = line.id
    LEFT JOIN public.lots lot ON lot.id = allocation.lot_id
    LEFT JOIN public.piece_technique_versions revision ON revision.id=lot.piece_technique_version_id
    LEFT JOIN public.plan_reservations approval ON approval.reservation_id=allocation.reservation_id
    LEFT JOIN public.plan_agreements agreement ON agreement.id=approval.agreement_id
    WHERE line.bon_livraison_id = $1::uuid
    GROUP BY line.id, line.commande_ligne_id, line.ordre, line.designation, line.code_piece, line.quantite, line.unite, line.delai_client
    ORDER BY line.ordre, line.id`, [deliveryId]);
  const buyer = row.intercompany_buyer_legal_snapshot;
  const destination = row.intercompany_destination_snapshot;
  const isIntercompanyDropship = buyer != null || destination != null;
  if (isIntercompanyDropship && (!buyer || !destination || typeof buyer !== "object" || typeof destination !== "object")) {
    throw new Error("INTERCOMPANY_DELIVERY_SNAPSHOT_MISSING");
  }
  const issuer = isIntercompanyDropship
    ? intercompanyBuyerAsIssuer(buyer as Record<string, unknown>)
    : await loadIssuerSnapshot(tx, row.date_expedition ?? row.date_creation);
  const sourceLines = row.statut === "SHIPPED" && !isIntercompanyDropship
    ? await withDeliveryDocumentOrders(tx, deliveryId, delivery_client_id, lines.rows, true)
    : lines.rows;
  return {
    ...row,
    client_name: isIntercompanyDropship ? destinationRecipientName(destination as Record<string, unknown>) : row.client_name,
    address_label: isIntercompanyDropship ? destinationAddressLabel(destination as Record<string, unknown>) : row.address_label,
    issuer,
    is_intercompany_dropship: isIntercompanyDropship,
    lines: sourceLines.map(({ id: _lineId, commande_ligne_id: _orderLineId, ...line }) => ({
      ...line, lot_codes: Array.isArray(line.lot_codes) ? line.lot_codes : [],
    })),
  };
}

function requiredSnapshotString(snapshot: Record<string, unknown>, key: string): string {
  const value = snapshot[key];
  if (typeof value !== "string" || !value.trim()) throw new Error("INTERCOMPANY_DELIVERY_SNAPSHOT_INVALID");
  return value.trim();
}

function snapshotLines(snapshot: Record<string, unknown>): string[] {
  const lines = snapshot.address_lines;
  if (!Array.isArray(lines) || !lines.length || lines.some((line) => typeof line !== "string" || !line.trim())) {
    throw new Error("INTERCOMPANY_DELIVERY_SNAPSHOT_INVALID");
  }
  return lines.map((line) => String(line).trim());
}

function intercompanyBuyerAsIssuer(snapshot: Record<string, unknown>): LegalParty {
  const legalName = requiredSnapshotString(snapshot, "legal_name");
  const lines = snapshotLines(snapshot);
  const addressLine2 = lines.slice(1).join(", ");
  return {
    company_name: legalName, address_line_1: lines[0],
    ...(addressLine2 ? { address_line_2: addressLine2 } : {}),
    ...(typeof snapshot.country_code === "string" ? { country: snapshot.country_code } : {}),
    ...(typeof snapshot.registration_number === "string" ? { registration_number: snapshot.registration_number } : {}),
    ...(typeof snapshot.vat_number === "string" ? { vat_number: snapshot.vat_number } : {}),
  } as LegalParty;
}

function destinationRecipientName(snapshot: Record<string, unknown>): string {
  return requiredSnapshotString(snapshot, "recipient_name");
}

function destinationAddressLabel(snapshot: Record<string, unknown>): string {
  return snapshotLines(snapshot).concat(typeof snapshot.country_code === "string" ? [snapshot.country_code] : []).join("\n");
}

export async function buildDeliveryCreationSnapshotInput(tx: Queryable, input: { deliveryId: string; actorUserId: number | null }): Promise<AuthoritativePdfCreationInput> {
  const snapshot = await loadDeliveryAuthoritativeSnapshot(tx, input.deliveryId);
  const commandeNumeros = Array.isArray(snapshot.commande_numeros) ? snapshot.commande_numeros : [];
  const affaireReferences = Array.isArray(snapshot.affaire_references) ? snapshot.affaire_references : [];
  return {
    entityType: "bon-livraison", entityId: input.deliveryId, documentKind: "DELIVERY_NOTE_CREATION_SNAPSHOT", documentVersion: 1,
    renderVersion: "internal-creation-snapshot-v1+style-20261019", idempotencyKey: `delivery:${input.deliveryId}:creation:v1`,
    title: `Création du bon de livraison ${snapshot.numero}`,
    originalName: authoritativePdfFilename(["bon-livraison", snapshot.numero, "creation"]), sourceRevision: snapshot.updated_at,
    sourceSnapshot: buildInternalCreationSnapshot({
      entityLabel: "Bon de livraison", reference: snapshot.numero,
      summary: [{ label: "Numéro", value: snapshot.numero }, { label: "Client", value: snapshot.client_name }, { label: "Statut initial", value: snapshot.statut }],
      sections: [{ title: "Création", rows: [
        { label: commandeNumeros.length > 1 ? "Commandes" : "Commande", value: commandeNumeros.join(" · ") || snapshot.commande_numero },
        { label: affaireReferences.length > 1 ? "Affaires" : "Affaire", value: affaireReferences.join(" · ") || snapshot.affaire_reference },
        { label: "Date", value: snapshot.date_creation }, { label: "Nombre de lignes", value: snapshot.lines.length },
      ] }],
    }), actorUserId: input.actorUserId,
  };
}

export async function buildShippedDeliveryArtifactInput(tx: Queryable, input: { deliveryId: string; actorUserId: number; sourceRevision: string }): Promise<AuthoritativePdfCreationInput> {
  const snapshot = await loadDeliveryAuthoritativeSnapshot(tx, input.deliveryId);
  if (snapshot.statut !== "SHIPPED") throw new Error("DELIVERY_SHIPPED_ARTIFACT_INVALID_STATE");
  const artifact: AuthoritativePdfCreationInput = {
    entityType: "bon-livraison", entityId: input.deliveryId, documentKind: "DELIVERY_NOTE_SHIPPED", documentVersion: 1,
    renderVersion: snapshot.is_intercompany_dropship ? "delivery-note-shipped-v4" : "delivery-note-shipped-v5", idempotencyKey: `delivery:${input.deliveryId}:shipped:v1`,
    title: `Bon de livraison expédié · ${snapshot.numero}`,
    originalName: authoritativePdfFilename(["bon-livraison", snapshot.numero, "expedie"]), sourceRevision: input.sourceRevision,
    sourceSnapshot: { type: "DELIVERY_NOTE_SHIPPED_SNAPSHOT", ...snapshot }, actorUserId: input.actorUserId,
  };
  if (snapshot.is_intercompany_dropship) return artifact;
  // A worker from a previous release can file exact bytes without interpreting v5.
  const exactPdfBytes = await withArchivePdfPresentation(artifact.entityType, modulePdfRenderVersion(artifact.renderVersion),
    () => renderDeliverySnapshot(artifact));
  return { ...artifact, exactPdfBytes };
}

/** Simple copies and pack copies must retain the order balance at shipment.
 * Caller has already checked access and, for packs, the quality dossier. */
export async function renderFrozenShipmentCopy(tx: Queryable, deliveryId: string, status: string): Promise<Buffer | null> {
  if (status !== "SHIPPED" && status !== "DELIVERED") return null;
  const [archive] = await repoListAuthoritativePdfs(tx, "bon-livraison", deliveryId, "DELIVERY_NOTE_SHIPPED");
  if (!archive || basePdfRenderVersion(archive.renderVersion) !== "delivery-note-shipped-v5") return null;
  if (sha256Text(canonicalJson(archive.sourceSnapshot)) !== archive.snapshotSha256) {
    throw new Error("DELIVERY_FROZEN_SNAPSHOT_INTEGRITY");
  }
  const bytes = archive.exactPdfBytes;
  if (!bytes || bytes.byteLength !== archive.exactPdfSizeBytes ||
      createHash("sha256").update(bytes).digest("hex") !== archive.exactPdfSha256 ||
      (archive.pdfSha256 && archive.pdfSha256 !== archive.exactPdfSha256)) {
    throw new Error("DELIVERY_FROZEN_COPY_INTEGRITY");
  }
  return bytes;
}

/** Official renderer uses the exact persisted source snapshot, never current delivery rows. */
export async function renderShippedDeliveryOfficialPdf({ archive }: { archive: AuthoritativePdfArchiveRecord }): Promise<Buffer> {
  return renderDeliverySnapshot(archive);
}

async function renderDeliverySnapshot(archive: AuthoritativePdfCreationInput): Promise<Buffer> {
  const source = archive.sourceSnapshot as Partial<DeliverySnapshot> & { type?: string };
  if (source.type !== "DELIVERY_NOTE_SHIPPED_SNAPSHOT" || !source.numero || !source.client_name || !Array.isArray(source.lines)) {
    throw new Error("DELIVERY_SHIPPED_ARTIFACT_SNAPSHOT_INVALID");
  }
  const shippingDetails = archive.renderVersion === "delivery-note-shipped-v5" && !source.is_intercompany_dropship;
  const currentEdition = shippingDetails || archive.renderVersion === "delivery-note-shipped-v4";
  return renderBonLivraisonDocument({
    shippingDetails,
    packageCount: shippingDetails ? source.package_count : null,
    legacyShipmentLabels: !currentEdition,
    legacyAppearance: !hasModuleAppearance(archive.renderVersion),
    legacyReceiptPlacement: !currentEdition && archive.renderVersion !== "delivery-note-shipped-v3",
    version: archive.documentVersion, company: source.issuer && typeof source.issuer === "object" ? pickMention(source.issuer, "company_name") : null,
    issuer: source.issuer && typeof source.issuer === "object" ? source.issuer : {},
    // v1 archives deliberately retain their exact historical CRP presentation. Subsequent
    // intercompany snapshots are the only path that uses the buyer's frozen brand.
    branding: ["delivery-note-shipped-v2", "delivery-note-shipped-v3", "delivery-note-shipped-v4", "delivery-note-shipped-v5"].includes(archive.renderVersion) && source.is_intercompany_dropship === true && source.issuer && typeof source.issuer === "object"
      ? (() => { const name = pickMention(source.issuer, "company_name"); return name ? { name } : null })()
      : null,
    header: {
      id: archive.entityId, numero: source.numero, statut: "SHIPPED", client: { client_id: "", company_name: source.client_name },
      commande: source.commande_numero ? { id: 0, numero: source.commande_numero } : null,
      commande_numeros: Array.isArray(source.commande_numeros) ? source.commande_numeros : source.commande_numero ? [source.commande_numero] : [],
      affaire: source.affaire_reference ? { id: 0, reference: source.affaire_reference } : null,
      affaire_references: Array.isArray(source.affaire_references) ? source.affaire_references : source.affaire_reference ? [source.affaire_reference] : [],
      adresse_livraison: source.address_label ? { id: "", label: source.address_label, name: null, street: null, house_number: null, postal_code: null, city: null, country: null } : null,
      date_creation: source.date_creation ?? "", date_expedition: source.date_expedition ?? null, date_livraison: null,
      transporteur: source.transporteur ?? null, tracking_number: source.tracking_number ?? null,
      commentaire_interne: null, commentaire_client: source.commentaire_client ?? null, reception_nom_signataire: null, reception_date_signature: null,
      row_version: 1, created_at: source.date_creation ?? "", updated_at: source.updated_at ?? "", created_by: null, updated_by: null,
    },
    lignes: source.lines.map((line) => ({
      ordre: Number(line.ordre), designation: String(line.designation), code_piece: line.code_piece ?? null,
      quantite: Number(line.quantite), unite: line.unite ?? null, delai_client: line.delai_client ?? null,
      document_order: currentEdition && !source.is_intercompany_dropship ? line.document_order : null,
      allocations: (line.lot_codes ?? []).map((lot_code) => ({ lot_code })),
    })),
  });
}
