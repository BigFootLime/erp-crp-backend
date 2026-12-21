import { renderCerpDocument, type CerpAddressCard, type CerpLineRow } from "../../../shared/pdf/cerp-document"
import { issuerIdentityLine, issuerLegalMentions, pickMention, type LegalParty } from "../../../shared/pdf/legal-mentions"

import type { DeliveryDocumentOrder } from "../repository/delivery-document-orders.repository"
import type { BonLivraisonHeader, BonLivraisonLigne, BonLivraisonLigneAllocation } from "../types/livraisons.types"

/**
 * Rendu unique du bon de livraison.
 *
 * Deux chemins produisent ce document : la generation simple
 * (`POST /livraisons/:id/pdf`, `pdf.service.ts`) et le pack fige et hache
 * (`pack-pdf.service.ts`). Ils dessinaient chacun leur propre mise en page ; le client
 * pouvait donc recevoir deux bons de livraison d'aspect different pour la meme expedition.
 * Le rendu vit desormais ici, une seule fois.
 */

export type BonLivraisonDocumentInput = {
  shippingDetails?: boolean
  packageCount?: number | null
  /** Server-side archive replay only. */
  legacyAppearance?: boolean
  /** Reproduce the original page breaks only for frozen editions v1 and v2. */
  legacyReceiptPlacement?: boolean
  /** The wording and totals of existing shipped editions v1–v3 are frozen. */
  legacyShipmentLabels?: boolean
  header: BonLivraisonHeader
  lignes: Array<Pick<BonLivraisonLigne, "ordre" | "designation" | "code_piece" | "quantite" | "unite" | "delai_client"> & {
    document_order?: DeliveryDocumentOrder | null
    allocations: Array<Pick<BonLivraisonLigneAllocation, "lot_code">>
  }>
  version: number
  /** Raison sociale de l'emetteur, lue en base. */
  company: string | null
  /**
   * Instantane de l'emetteur : identite legale et mentions obligatoires.
   *
   * Un bon de livraison est un document commercial : il doit porter l'identite legale de
   * celui qui l'emet (art. R123-237 C. com.), au meme titre qu'une facture. Il ne portait
   * jusqu'ici qu'une raison sociale.
   */
  issuer?: LegalParty
  /**
   * Explicit issuer-brand opt-in from an immutable external-company snapshot.
   * Ordinary CRP deliveries omit it and retain their established CRP presentation.
   */
  branding?: { name: string; logo?: Buffer | null } | null
}

export function formatDateFR(iso: string | null | undefined): string {
  if (!iso) return "-"
  const raw = String(iso)
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (m) return `${m[3]}/${m[2]}/${m[1]}`

  const d = new Date(raw)
  if (Number.isNaN(d.getTime())) return raw
  const dd = String(d.getDate()).padStart(2, "0")
  const mm = String(d.getMonth() + 1).padStart(2, "0")
  const yyyy = d.getFullYear()
  return `${dd}/${mm}/${yyyy}`
}

export function toUtcMidnightFromIso(iso: string | null | undefined): Date {
  const raw = typeof iso === "string" ? iso : ""
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (m) {
    const yyyy = Number(m[1])
    const mm = Number(m[2]) - 1
    const dd = Number(m[3])
    if (Number.isFinite(yyyy) && Number.isFinite(mm) && Number.isFinite(dd)) {
      return new Date(Date.UTC(yyyy, mm, dd, 0, 0, 0))
    }
  }

  const d = new Date(raw)
  if (!Number.isNaN(d.getTime())) return d
  return new Date("1970-01-01T00:00:00.000Z")
}

export function clean(value: string | null | undefined): string | null {
  const s = typeof value === "string" ? value.trim() : ""
  return s ? s : null
}

/** The source order belongs to this line. Do not copy a header reference to other lines. */
export function deliveryOrderLabel(order: DeliveryDocumentOrder | null | undefined, header: BonLivraisonHeader): string | null {
  const number = clean(order?.order_number)?.replace(/\s+/g, " ")
  if (!number) return null
  const buyer = clean(order?.customer_reference)?.replace(/[\r\n\t]+/g, " ")
  const singleOrder = number === clean(header.commande?.numero) && (header.commande_numeros?.length ?? 0) <= 1
  const reference = buyer ? `Votre référence ${buyer}` : null
  if (singleOrder) return reference
  return reference ? `${number}\n${reference}` : number
}

/** A date entered on a draft is not proof that the shipment has left. */
export function deliveryShipped(header: BonLivraisonHeader): boolean {
  return header.statut === "SHIPPED" || header.statut === "DELIVERED"
}

/** Lots reellement expedies sur une ligne, dedoublonnes. */
export function lotCodesOf(allocations: Array<{ lot_code?: string | null }> | undefined): string[] {
  return Array.from(
    new Set(
      (allocations ?? [])
        .map((allocation) => clean(allocation.lot_code))
        .filter((code): code is string => Boolean(code))
    )
  )
}

/**
 * Adresse de livraison en lignes. Le referentiel ne stocke qu'un libelle libre : on le decoupe
 * sur les retours a la ligne plutot que d'inventer une structure.
 */
export function addressLines(label: string | null | undefined): string[] | null {
  const lines = (label ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.length ? lines : null
}

function references(values: Array<string | null | undefined>): string[] {
  return Array.from(new Set(values.map((value) => clean(value)).filter((value): value is string => Boolean(value))))
}

export async function renderBonLivraisonDocument(input: BonLivraisonDocumentInput): Promise<Buffer> {
  const { header: bl, company, version } = input
  const detailed = input.shippingDetails === true && !input.branding && deliveryShipped(bl)
  const quantity = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 6 })
  const formatQty = (value: string | null | undefined) =>
    value?.trim() && Number.isFinite(Number(value)) ? quantity.format(Number(value)) : "—"
  const shipped = input.legacyShipmentLabels ? Boolean(clean(bl.date_expedition)) : deliveryShipped(bl)
  const shipmentDate = shipped || input.legacyShipmentLabels ? bl.date_expedition : null
  const issuer = input.issuer ?? {}
  const clientName = clean(bl.client.company_name) ?? "Client"
  const commandes = references([...(bl.commande_numeros ?? []), bl.commande?.numero])
  const affaires = references([...(bl.affaire_references ?? []), bl.affaire?.reference])

  // Le referentiel expose l'identifiant technique du client ; il n'a rien a faire sur un
  // document qui part chez lui. Seule la raison sociale est imprimee.
  const destinataire: CerpAddressCard[] = [
    { caption: "Destinataire", lines: [clientName], accent: true },
    {
      caption: "Adresse de livraison",
      lines: addressLines(bl.adresse_livraison?.label),
      emptyLabel: "Non renseignée",
    },
  ]
  if (company) destinataire.push({ caption: "Expéditeur", lines: [company] })

  const rows: CerpLineRow[] = input.lignes.map((line) => {
    const shipment = detailed ? line.document_order?.shipment : null
    const distinctSources = new Set(shipment?.lots.map(item => JSON.stringify([item.affair, item.plan, item.revision])))
    const planLines = detailed ? references((shipment?.lots.length ? shipment.lots : [null]).map(item => [
      "Affaire " + (clean(item?.affair) ?? "non renseignée"),
      "Plan " + (clean(item?.plan) ?? "non renseigné"),
      "Indice " + (clean(item?.revision) ?? "non renseigné"),
      distinctSources.size > 1 && item?.lot ? "Lot " + item.lot : null,
    ].filter(Boolean).join(" · "))) : []
    const lots = lotCodesOf(line.allocations)
    const lotLabel = shipped ? "Lot(s) expédié(s)" : "Lot(s) à expédier"
    const orderLabel = input.legacyShipmentLabels ? null : deliveryOrderLabel(line.document_order, bl)
    return {
      cells: {
        ordre: String(line.ordre ?? ""),
        ordered: formatQty(shipment?.ordered), remaining: formatQty(shipment?.remaining),
        designation: line.designation,
        code_piece: clean(line.code_piece) ?? "—",
        quantite: String(line.quantite ?? 0),
        unite: clean(line.unite) ?? "—",
        delai: clean(line.delai_client) ? formatDateFR(line.delai_client) : "—",
      },
      metaColumn: "designation",
      meta: [detailed && orderLabel ? orderLabel.replace("Votre référence ", "Votre commande ") : orderLabel, ...planLines, lots.length ? `${lotLabel} : ${lots.join(", ")}` : null].filter(Boolean).join("\n") || null,
    }
  })

  return renderCerpDocument(
    {
      module: "commerce",
      documentType: "Bon de livraison",
      deliveryHeading: detailed,
      name: bl.numero,
      code: `Version ${version}`,
      subtitle: clientName,
      status: shipped ? "Expédié" : "À expédier",
      monogramName: clientName,
      // Branding is never inferred merely from an issuer name: ordinary CRP deliveries keep
      // their published logo. Intercompany delivery snapshots opt in explicitly.
      branding: input.branding ?? null,
      generatedAt: formatDateFR(shipmentDate ?? bl.date_creation),
      generatedBy: null,
      title: `Bon de livraison ${bl.numero}`,
      subject: "Bon de livraison CERP",
      legalIdentity: issuerIdentityLine(issuer),
      // La reserve de propriete a ici sa portee la plus forte : c'est a la livraison que se
      // joue le transfert de possession, et la clause n'a d'effet que si l'acheteur en a eu
      // connaissance au plus tard a ce moment-la.
      legalMentions: issuerLegalMentions(issuer),
      creationDate: toUtcMidnightFromIso(shipmentDate ?? bl.date_creation),
    },
    (ctx) => {
      if (detailed) {
        const locality = [pickMention(issuer, "postal_code"), pickMention(issuer, "city")].filter(Boolean).join(" ")
        ctx.addressCards([
          { caption: "Expéditeur", accent: false, lines: references([
            company, pickMention(issuer, "address_line_1", "address"), pickMention(issuer, "address_line_2"),
            locality, pickMention(issuer, "country"), pickMention(issuer, "phone"), pickMention(issuer, "email"),
          ]) },
          { caption: "Destinataire · Adresse de livraison", accent: true,
            lines: [clientName, ...(addressLines(bl.adresse_livraison?.label) ?? ["Adresse non renseignée"])] },
        ])
      }
      ctx.legalStrip([
        { label: "Date du bon", value: formatDateFR(bl.date_creation) },
        { label: "Date d'expédition", value: clean(shipmentDate) ? formatDateFR(shipmentDate) : null },
        { label: "Transporteur", value: clean(bl.transporteur) },
        { label: "Numéro de suivi", value: clean(bl.tracking_number) },
        ...(detailed && input.packageCount && Number.isSafeInteger(input.packageCount) && input.packageCount > 0 ? [{ label: "Colis", value: String(input.packageCount) }] : []),
      ])

      if (!detailed) {
        ctx.section("Destinataire & expédition", { cohesion: 90 })
        ctx.addressCards(destinataire)
      }

      // La commande et l'affaire sont ce qui rattache le bon au contrat : elles etaient
      // absentes du bon de livraison alors que le certificat les portait deja.
      const rattachement = [
        { label: commandes.length > 1 ? "Commandes" : "Commande", value: commandes.join(" · ") || null },
        { label: affaires.length > 1 ? "Affaires" : "Affaire", value: affaires.join(" · ") || null },
      ].filter((cell) => cell.value)
      if (rattachement.length) ctx.legalStrip(rattachement)

      const keepReceipt = !input.legacyReceiptPlacement
      const signatureSpace = (ctx.moduleTint ? 8 : 14) + 26 + 3 * 22
      ctx.section(shipped ? "Pièces livrées" : "Pièces à expédier", { cohesion: 104 })
      ctx.linesTable({
        columns: detailed ? [
          { key: "ordre", label: "N°", flex: 0.55 },
          { key: "designation", label: "Désignation et traçabilité", flex: 4.8 },
          { key: "code_piece", label: "Code pièce", flex: 1.65 },
          { key: "ordered", label: "Commandé", flex: 1.5, align: "right" },
          { key: "quantite", label: "Livré", flex: 0.95, align: "right" },
          { key: "unite", label: "Unité", flex: 0.85, align: "right" },
          { key: "remaining", label: "Solde", flex: 1, align: "right" },
        ] : [
          { key: "ordre", label: "N°", flex: 0.55 },
          { key: "designation", label: "Désignation", flex: 4.6 },
          { key: "code_piece", label: "Code pièce", flex: 1.9 },
          { key: "quantite", label: "Quantité", flex: 1.1, align: "right" },
          { key: "unite", label: "Unité", flex: 0.9, align: "right" },
          { key: "delai", label: "Délai client", flex: 1.35, align: "right" },
        ],
        rows,
        emptyLabel: "Aucune ligne sur ce bon de livraison.",
        keepAfterLastRow: keepReceipt && !clean(bl.commentaire_client) ? signatureSpace : 0,
      })

      // Le commentaire destine au client etait saisi mais jamais imprime : sur un document
      // qui part chez lui, c'etait une donnee perdue.
      if (clean(bl.commentaire_client)) {
        ctx.section("Observations")
        ctx.notes(bl.commentaire_client as string)
      }

      // Le cadre de reception est la raison d'etre du document : il doit rester entier.
      if (keepReceipt && ctx.contentBottom - ctx.y < signatureSpace) {
        // A long note or a tall final row may use the remaining space. Repeat
        // the physical quantities per unit on the page that will be signed.
        const totals = new Map<string, number>()
        for (const line of input.lignes) {
          const sourceUnit = clean(line.unite) ?? "—"
          const unit = input.legacyShipmentLabels ? sourceUnit.toUpperCase() : sourceUnit
          totals.set(unit, (totals.get(unit) ?? 0) + Number(line.quantite ?? 0))
        }
        const number = new Intl.NumberFormat("fr-FR", { maximumFractionDigits: 6 })
        const quantities = Array.from(totals, ([unit, qty]) => number.format(qty) + " " + unit).join(" · ")
        ctx.newPage()
        ctx.legalStrip([
          { label: "Destinataire", value: clientName },
          { label: "Bon de livraison", value: bl.numero },
          { label: shipped ? "Total livré" : "Total à expédier", value: quantities || "—" },
        ])
      }
      ctx.signatureBox("Réception", ["Nom et qualité", "Date", "Signature"], { fit: keepReceipt })
    }
  )
}
