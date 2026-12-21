import { archiveDocumentCategory } from "../../../shared/pdf/document-appearance";
import { renderCerpDocument, type CerpLineRow } from "../../../shared/pdf/cerp-document";
import { formatDateFR, money, percent, quantity, unitPrice } from "../../../shared/pdf/format-fr";
import { issuerIdentityLine, issuerLegalMentions, type LegalParty } from "../../../shared/pdf/legal-mentions";
import type { AuthoritativePdfArchiveRecord } from "../../../shared/authoritative-documents/authoritative-document.types";
import { generalTermsReference, type GeneralTermsSnapshot } from "../../../shared/commercial-terms/commercial-terms.domain";
import type { PurchaseQualification } from "../../fournisseurs/domain/purchase-qualification";
import type { SubcontractServiceProof } from "../../subcontract/subcontract-purchase-evidence.repository";
import { computeLigneTotaux, roundMoney } from '../domain/commande-fournisseur-totaux';

export type SupplierPurchaseOrderSnapshot = {
  type: "SUPPLIER_PURCHASE_ORDER";
  code: string;
  status: string;
  issued_at: string;
  supplier: {
    code: string | null; name: string | null;
    address?: { street: string | null; house_number: string | null; postal_code: string | null; city: string | null; country: string | null } | null;
  };
  currency: string;
  need_date: string | null;
  incoterm: string | null;
  payment_terms: string | null;
  transport_mode: string | null;
  public_comment: string | null;
  delivery_address: string | null;
  lines: Array<{
    position: number; reference: string | null; designation: string; unit: string | null;
    quantity: string; unit_price_ht: string | null; discount_pct: string | null;
    vat_pct: string | null; net_ht: string | null; need_date: string | null;
    stock_unit?: string | null; conversion_factor?: string | null; lead_days?: number | null;
    required_certificate?: "CERTIFICAT_MATIERE" | "CERTIFICAT_TRAITEMENT" | null;
    quality_requirements?: { type: string; valeur?: string; obligatoire?: boolean }[];
    expected_documents?: string[];
    internal_source?: { article: string | null; order: string | null };
  }>;
  totals: { total_ht: string; total_discount: string; total_vat: string; freight_ht: string; total_ttc: string };
  issuer: LegalParty;
  general_terms?: GeneralTermsSnapshot | null;
  supplier_qualification?: PurchaseQualification;
  subcontract_services?: SubcontractServiceProof[];
  supplier_open_contract?: {reference:string;revision:number;call_id:string;documents:Array<{title:string;original_name:string;sha256:string}>;technical_sources:Array<{plan_reference:string|null;external_index:string|null;plan_version?:string|null;internal_version?:number|null;piece_code:string|null;required_documents:Array<{label:string}>}>}|null;
};

function snapshotOf(record: AuthoritativePdfArchiveRecord): SupplierPurchaseOrderSnapshot {
  const source = record.sourceSnapshot as Partial<SupplierPurchaseOrderSnapshot>;
  if (source.type !== "SUPPLIER_PURCHASE_ORDER" || !source.code || !Array.isArray(source.lines) || !source.totals || !source.issuer) {
    throw new Error("SUPPLIER_PO_SNAPSHOT_INVALID");
  }
  return source as SupplierPurchaseOrderSnapshot;
}

function businessAddressLines(address: SupplierPurchaseOrderSnapshot["supplier"]["address"]): string[] {
  if (!address) return [];
  return [
    [address.house_number, address.street].filter(Boolean).join(" ").trim(),
    [address.postal_code, address.city].filter(Boolean).join(" ").trim(),
    address.country ?? "",
  ].filter((line) => line.length > 0);
}

function archiveCreationDate(record: AuthoritativePdfArchiveRecord): Date {
  const value = new Date(record.createdAt);
  if (Number.isNaN(value.getTime())) throw new Error("SUPPLIER_PO_ARCHIVE_CREATED_AT_INVALID");
  return value;
}

/** Explain the frozen net amount beyond quantity × price, without guessing
 * whether an older source used a flat fee or a minimum billing rule. */
export function supplierPoPriceSupplement(line: SupplierPurchaseOrderSnapshot['lines'][number]): number | null {
  if (line.unit_price_ht == null || line.net_ht == null) return null;
  const values=[Number(line.quantity),Number(line.unit_price_ht),Number(line.discount_pct??0),Number(line.net_ht)];
  if(!values.every(Number.isFinite)) return null;
  const base=computeLigneTotaux({quantite:values[0],prix_unitaire_ht:values[1],remise_pct:values[2],tva_pct:0,frais_ht:0}).net_ht;
  const supplement=roundMoney(values[3]-base);
  return supplement===0 ? null : supplement;
}

const qualityLabels: Record<string, string> = {
  BON_LIVRAISON: "Bon de livraison", CERTIFICAT_MATIERE: "Certificat matière (CCPU)", CERTIFICAT_TRAITEMENT: "Certificat de traitement",
  CERTIFICAT_CONFORMITE: "Certificat de conformité", LOT: "Lot", COULEE: "Coulée",
  PLAN_INDICE: "Plan et indice", CONTROLE_RECEPTION: "Contrôle à réception",
  SPECIFICATION: "Spécification", AUTRE: "Autre exigence",
}

type SupplierLine = SupplierPurchaseOrderSnapshot["lines"][number]

export function supplierPoLineDetails(line: SupplierLine, draft = false, currency = "EUR"): string | null {
  const bar = /^barres?$/i.test(line.unit?.trim() ?? "")
  const stockUnit = line.stock_unit?.trim()
  const details: string[] = []
  if (draft && line.internal_source) {
    const {article, order} = line.internal_source
    if (article) details.push(`Article CRP · ${article}`)
    if (order) details.push(`Besoin de l’OF · ${order}`)
  }
  if (bar && stockUnit && /^(mm|m|cm)$/i.test(stockUnit) && Number(line.conversion_factor) > 0) {
    details.push(`Longueur commandée · ${quantity(line.conversion_factor!)} ${stockUnit} par barre`)
  }
  if (line.need_date) details.push(`Date demandée · ${formatDateFR(line.need_date)}`)
  if (line.lead_days != null) details.push(`Délai indicatif · ${line.lead_days} jour${line.lead_days > 1 ? "s" : ""}`)
  const mandatory = new Set<string>()
  const optional = new Set<string>()
  for (const item of line.quality_requirements ?? []) {
    const label = qualityLabels[item.type] ?? "Exigence"
    const value = item.valeur?.trim()
      .replace(/^diametre_mm\s*:/, "Diamètre ·")
      .replace(/^longueur_mm\s*:/, bar ? "Longueur de brut ·" : "Longueur ·")
      .replace(/^largeur_mm\s*:/, "Largeur ·")
      .replace(/^(?:hauteur|epaisseur)_mm\s*:/, key => key.startsWith("hauteur") ? "Hauteur ·" : "Épaisseur ·")
    const text = !value ? label : item.type === "SPECIFICATION" ? value : `${label} · ${value}`
    ;(item.obligatoire === false ? optional : mandatory).add(text)
  }
  if (mandatory.size) details.push(mandatory.size > 2 ? "Exigences obligatoires\n" + [...mandatory].join("\n") : "Exigences obligatoires · " + [...mandatory].join(" / "))
  if (optional.size) details.push("À titre facultatif · " + [...optional].join(" / "))
  const documents = new Set<string>()
  if (line.required_certificate) documents.add(qualityLabels[line.required_certificate])
  for (const name of line.expected_documents ?? []) {
    if (name?.trim()) documents.add(qualityLabels[name] ?? name.trim())
  }
  if (documents.size) details.push("À joindre à la livraison · " + [...documents].join(" / "))
  if (line.discount_pct != null && Number(line.discount_pct) > 0) details.push(`Remise · ${percent(line.discount_pct)}`)
  const extra = supplierPoPriceSupplement(line)
  if (extra != null) details.push(`Complément HT · ${money(extra, currency)}`)
  return details.join("\n") || null
}

/** Renders only data frozen in the archive snapshot — never a live PO row. */
export async function renderSupplierPurchaseOrderOfficialPdf(input: { archive: AuthoritativePdfArchiveRecord }): Promise<Buffer> {
  const source = snapshotOf(input.archive);
  const supplierName = source.supplier.name?.trim() || "Fournisseur";
  const supplierAddress = businessAddressLines(source.supplier.address);
  const draft = source.status.trim().toUpperCase() === "BROUILLON";
  const archivedAt = archiveCreationDate(input.archive);
  const specifications: Array<{position: number; details: string}> = []
  const rows: CerpLineRow[] = source.lines.map((line) => {
    const details = supplierPoLineDetails(line, draft, source.currency)
    // A table row cannot span pages. Keep long technical requirements together
    // under their line number in a section that can flow onto the next page.
    const separate = details && (details.length > 150 || details.split("\n").length > 3)
    if (details && separate) specifications.push({position:line.position, details})
    return {
    cells: {
      pos: String(line.position), reference: line.reference ?? "—", designation: line.designation,
      quantity: quantity(line.quantity), unit: line.unit ?? "—", price: line.unit_price_ht != null ? unitPrice(line.unit_price_ht, source.currency) : "—",
      vat: line.vat_pct ? percent(line.vat_pct) : "—", total: line.net_ht ? money(line.net_ht, source.currency) : "—",
    },
    meta: separate ? `Voir les précisions de la ligne ${line.position}` : details,
    metaColumn: "designation",
    }
  });
  return renderCerpDocument({
      module: "commerce",
    documentType: "Bon de commande fournisseur", name: source.code, code: source.code,
    subtitle: `Version ${input.archive.documentVersion} · ${draft ? "Instantané de création" : `Émis le ${formatDateFR(source.issued_at)}`}`,
    status: source.status, monogramName: supplierName, generatedAt: formatDateFR(archivedAt.toISOString()),
    flag: draft ? "INTERNE / BROUILLON" : null,
    watermark: draft ? "INTERNE / BROUILLON" : null,
    footerNote: draft ? "Instantané interne GED — non opposable" : "Original GED",
    legalIdentity: issuerIdentityLine(source.issuer), legalMentions: issuerLegalMentions(source.issuer),
    title: `Bon de commande fournisseur ${source.code}`, subject: draft ? "Instantané interne CERP — brouillon" : "Bon de commande fournisseur CERP",
    creationDate: archivedAt,
  }, (ctx) => {
    ctx.legalStrip([
      { label: "Fournisseur", value: supplierName }, { label: "Code fournisseur", value: source.supplier.code },
      { label: "Date demandée", value: source.need_date ? formatDateFR(source.need_date) :
        source.lines.some(line => line.need_date) ? "Voir lignes" : "À convenir" },
      { label: "Devise", value: source.currency },
    ]);
    if (supplierAddress.length) ctx.addressCards([{ caption: "Adresse fournisseur", lines: supplierAddress, accent: true }]);
    ctx.section("Conditions");
    const top = ctx.y;
    const middle = 38 + 260;
    const right = 38 + 410;
    const bottom = Math.max(
      ctx.field("Incoterm", source.incoterm, 38, 115),
      ctx.field("Règlement", source.payment_terms, middle, 145),
      ctx.field("Transport", source.transport_mode, right, 145)
    );
    ctx.y = Math.max(top + 34, bottom + 7);
    if (source.delivery_address) ctx.notesSection("Livraison", source.delivery_address);
    ctx.section("Lignes commandées");
    ctx.linesTable({
      columns: [
        { key: "pos", label: "N°", flex: 0.35, align: "right" }, { key: "reference", label: "Référence", flex: 1.05 },
        { key: "designation", label: "Désignation", flex: 2.5 }, { key: "quantity", label: "Qté", flex: 0.7, align: "right" },
        { key: "unit", label: "U", flex: ctx.moduleTint ? 0.6 : 0.45 }, { key: "price", label: "PU HT", flex: 1, align: "right" },
        { key: "vat", label: "TVA", flex: ctx.moduleTint ? 0.85 : 0.7, align: "right" }, { key: "total", label: "Total HT", flex: 1.1, align: "right" },
      ], rows, emptyLabel: "Aucune ligne active.",
    });
    for (const item of specifications) ctx.notesSection(`Précisions de la ligne ${item.position}`, item.details)
    ctx.section("Totaux", ctx.moduleTint ? { cohesion: 98 } : undefined);
    const totalTop = ctx.y;
    const subtotalBottom = Math.max(
      ctx.field("Total HT", money(source.totals.total_ht, source.currency), 38, 140),
      ctx.field("Remises", money(source.totals.total_discount, source.currency), 215, 140),
      ctx.field("Frais de port HT", money(source.totals.freight_ht, source.currency), 392, 127)
    );
    ctx.y = Math.max(totalTop + 34, subtotalBottom + 8);
    const totalBottom = Math.max(
      ctx.field("TVA", money(source.totals.total_vat, source.currency), 38, 190),
      ctx.total("Total TTC", money(source.totals.total_ttc, source.currency), 275, 244)
    );
    ctx.y = Math.max(ctx.y, totalBottom + 7);
    if (source.public_comment) ctx.notesSection("Instructions", source.public_comment);
    if (source.supplier_open_contract) {
      const contract=source.supplier_open_contract;
      ctx.notesSection("Appel de commande ouverte",`${contract.reference} · avenant / révision ${contract.revision}\nRéférence d’appel : ${contract.call_id}`);
      const dossiers=[...new Set(contract.technical_sources.map(piece=>`${piece.piece_code??'Pièce'} · plan ${piece.plan_reference??'à compléter'} · indice ${piece.external_index??'à compléter'} · version ${piece.plan_version??'à compléter'}${piece.required_documents.length?'\nDocuments exigés : '+piece.required_documents.map(doc=>doc.label).join(', '):''}`))];
      if(dossiers.length)ctx.notesSection("Dossiers techniques de l’appel",dossiers.join('\n'));
      if(contract.documents?.length)ctx.notesSection("Documents de référence de l’appel",contract.documents.map(doc=>`${doc.title} · ${doc.original_name}`).join('\n'));
    }
    if (source.subcontract_services?.length) {
      const instructions = source.subcontract_services.map(service => {
        const proofs = service.materialProvider === "SUPPLIER"
          ? "BL, certificat de conformité des pièces et certificat de la matière utilisée"
          : "BL et certificat de conformité des pièces";
        return ["Ligne " + service.position, "Plan joint : " + service.plan.filename, "À fournir : " + proofs].join(" · ");
      });
      ctx.notesSection("Dossier de sous-traitance", instructions.join("\n"));
    }
    const terms = generalTermsReference(source.general_terms);
    if (terms) ctx.notesSection("Conditions générales d’achat jointes", terms);
  });
}
