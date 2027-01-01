import { readIssuerParty } from "../../../shared/documents/issuer-identity.repository"
import { documentFont } from "../../../shared/pdf/document-fonts"
import { CONTENT_WIDTH, renderCerpDocument, type CerpLineRow } from "../../../shared/pdf/cerp-document"
import { issuerIdentityLine, issuerLegalMentions, pickMention } from "../../../shared/pdf/legal-mentions"

import { clean, deliveryOrderLabel, deliveryShipped, formatDateFR, lotCodesOf, renderBonLivraisonDocument, toUtcMidnightFromIso } from "./bon-livraison-document"

import type { DeliveryDocumentOrder } from "../repository/delivery-document-orders.repository"
import type { LivraisonPackLine, LivraisonPackPreview } from "../types/pack.types"

type DocumentPreview = Omit<LivraisonPackPreview, "lignes"> & {
  lignes: Array<LivraisonPackLine & { document_order?: DeliveryDocumentOrder | null }>
}

/**
 * Pack d'expedition : bon de livraison et certificat de conformite.
 *
 * Rendus sur le socle `shared/pdf/cerp-document`, qui porte cote serveur la grammaire arretee
 * par ADR-0039 et ADR-0040 : logo officiel, accent unique, bandeau d'identifiants, sections
 * titrees, cartes d'adresse, table paginee, pied de page « Page X / Y ».
 *
 * Ces deux documents **partent chez le client** et sont **figes** : le pack les hache
 * (SHA-256), les archive dans la GED et permet de les revoquer. Ils ne portent donc que de la
 * donnee opposable, et aucun vocabulaire interne.
 */

// L'emetteur n'est plus reduit a sa raison sociale : ces documents partent chez le client,
// ils doivent porter l'identite legale complete (art. R123-237 C. com.).

/**
 * Vocabulaire interne des mouvements de stock, traduit pour un lecteur externe.
 *
 * Un certificat qui part chez le client ne doit pas afficher `OUT` ni `POSTED`. Un code
 * inconnu est rendu tel quel : mieux vaut un libelle brut qu'une traduction inventee.
 */
const MOVEMENT_TYPE_LABELS: Record<string, string> = {
  IN: "Entrée",
  OUT: "Sortie",
  TRANSFER: "Transfert",
  ADJUST: "Ajustement",
  ADJUSTMENT: "Ajustement",
  RESERVE: "Réservation",
  UNRESERVE: "Levée de réservation",
  DEPRECIATE: "Dépréciation",
  SCRAP: "Rebut",
}

const MOVEMENT_STATUS_LABELS: Record<string, string> = {
  DRAFT: "Brouillon",
  POSTED: "Comptabilisé",
  CANCELLED: "Annulé",
}

function labelOf(dictionary: Record<string, string>, code: string | null | undefined): string {
  const raw = clean(code)
  if (!raw) return "-"
  return dictionary[raw.toUpperCase()] ?? raw
}

export async function svcRenderPackBonLivraisonPdf(args: { preview: DocumentPreview; version: number }): Promise<Buffer> {
  const bl = args.preview.bon_livraison
  const issuer = await readIssuerParty({ at: (deliveryShipped(bl) && bl.date_expedition) || bl.date_creation })
  return renderBonLivraisonDocument({
    header: bl,
    lignes: args.preview.lignes,
    version: args.version,
    company: pickMention(issuer, "company_name"),
    issuer,
  })
}

export async function svcRenderPackCofcPdf(args: {
  preview: DocumentPreview
  version: number
  signataireLabel: string
  commentairePack: string | null
  includeDocuments: boolean
}): Promise<Buffer> {
  const p = args.preview
  const bl = p.bon_livraison
  const shipped = deliveryShipped(bl)
  const documentDate = (shipped && bl.date_expedition) || bl.date_creation
  const issuer = await readIssuerParty({ at: documentDate })
  const company = pickMention(issuer, "company_name")
  const clientName = clean(bl.client.company_name) ?? "Client"
  const quality = p.quality_release
  const underDerogation = quality.state === "DEROGATED"

  const rows: CerpLineRow[] = p.lignes.map((line) => {
    const lots = lotCodesOf(line.allocations)
    return {
      cells: {
        designation: line.designation,
        code_piece: clean(line.code_piece) ?? "-",
        quantite: String(line.quantite ?? 0),
        unite: clean(line.unite) ?? "-",
        lots: lots.length ? lots.join(", ") : "-",
      },
      metaColumn: "designation",
      meta: deliveryOrderLabel(line.document_order, bl),
    }
  })

  return renderCerpDocument(
    {
      module: "commerce",
      documentType: "Certificat de conformité",
      name: bl.numero,
      code: `Version ${args.version}`,
      subtitle: clientName,
      status: underDerogation ? "Conformité sous dérogation" : "Conforme",
      monogramName: clientName,
      generatedAt: formatDateFR(documentDate),
      generatedBy: clean(args.signataireLabel),
      title: `Certificat de conformité ${bl.numero}`,
      subject: "Certificat de conformité CERP",
      legalIdentity: issuerIdentityLine(issuer),
      legalMentions: issuerLegalMentions(issuer),
      creationDate: toUtcMidnightFromIso(documentDate),
    },
    (ctx) => {
      ctx.legalStrip([
        { label: "Bon de livraison", value: bl.numero },
        { label: "Date", value: formatDateFR(documentDate) },
        { label: (bl.commande_numeros?.length ?? 0) > 1 ? "Commandes" : "Commande",
          value: bl.commande_numeros?.join(" · ") || clean(bl.commande?.numero) },
        { label: (bl.affaire_references?.length ?? 0) > 1 ? "Affaires" : "Affaire",
          value: bl.affaire_references?.join(" · ") || clean(bl.affaire?.reference) },
      ])

      ctx.section("Attestation", { cohesion: 70 })
      const parts = shipped ? "pièces expédiées au titre du" : "pièces désignées sur le"
      ctx.notes(
        underDerogation
          ? `${company ?? "Croix Rousse Precision"} certifie que les ${parts} bon de livraison ` +
              `${bl.numero} sont acceptées sous la ou les dérogations approuvées référencées ci-dessous.`
          : quality.policy
            ? `${company ?? "Croix Rousse Precision"} certifie que les ${parts} bon de livraison ` +
              `${bl.numero} sont conformes aux exigences contractuelles et aux contrôles réalisés.`
            : `${company ?? "Croix Rousse Precision"} atteste que les preuves de libération des lots ` +
              `du bon de livraison ${bl.numero} ont été vérifiées.`
      )

      ctx.section("Décision Qualité", { cohesion: 70 })
      ctx.legalStrip([
        { label: "État", value: underDerogation ? "Sous dérogation" : "Libéré" },
        ...(quality.policy ? [
          { label: "Politique signée", value: `${quality.policy.code} v${quality.policy.version}` },
          { label: "Référence de signature", value: quality.policy.signature_reference },
        ] : [{ label: "Mode de libération", value: "Preuves de lot enregistrées" }]),
      ])

      if (quality.derogation_ids.length) {
        ctx.notes(`Dérogation(s) approuvée(s) : ${quality.derogation_ids.join(", ")}`)
      }

      if (quality.required_evidence.length) {
        ctx.section("Preuves Qualité incluses")
        ctx.linesTable({
          columns: [
            { key: "nom", label: "Document", flex: 4 },
            { key: "type", label: "Type", flex: 2 },
            { key: "revision", label: "Révision", flex: 1.3 },
          ],
          rows: quality.required_evidence.map((document) => ({
            cells: {
              nom: document.original_name,
              type: document.document_type,
              revision: document.revision ?? `v${document.version}`,
              sha: document.sha256,
            },
          })),
          emptyLabel: "Aucune preuve Qualité requise par la politique signée.",
        })
      }

      if (clean(args.commentairePack)) {
        ctx.section("Observations")
        ctx.notes(args.commentairePack as string)
      }

      // Keep the visa with the final row, including a wrapped signatory.
      const signatory = clean(args.signataireLabel)
      const half = CONTENT_WIDTH / 2 - 12
      const nameHeight = ctx.doc.font(documentFont(ctx.doc, true)).fontSize(11).heightOfString(signatory ?? "", { width: half })
      const signerHeight = Math.max(40, nameHeight + 24)
      const keepVisa = 48 + signerHeight
      ctx.section(shipped ? "Pièces et lots expédiés" : "Pièces et lots avant expédition", { cohesion: 104 })
      ctx.linesTable({
        columns: [
          { key: "designation", label: "Désignation", flex: 4.3 },
          { key: "code_piece", label: "Code pièce", flex: 1.8 },
          { key: "quantite", label: "Quantité", flex: 1.35, align: "right" },
          { key: "unite", label: "Unité", flex: 1, align: "right" },
          { key: "lots", label: shipped ? "Lots expédiés" : "Lots du BL", flex: 2.55 },
        ],
        rows,
        emptyLabel: "Aucune pièce sur ce certificat.",
        keepAfterLastRow: !p.stock_movements.length && !args.includeDocuments ? keepVisa : 0,
      })

      // La tracabilite est ce qui rend le certificat opposable : elle reste au document.
      if (p.stock_movements.length) {
        ctx.section("Traçabilité des mouvements")
        ctx.linesTable({
          columns: [
            { key: "movement", label: "Mouvement", flex: 3 },
            { key: "type", label: "Type", flex: 3 },
            { key: "statut", label: "Statut", flex: 2.5 },
            { key: "date", label: "Date", flex: 2 },
          ],
          rows: p.stock_movements.map((movement) => ({
            // Le numero de mouvement est ce qui permet de remonter la piste : c'est lui qu'on
            // met en avant, pas son type.
            metaColumn: "movement",
            cells: {
              movement: clean(movement.movement_no) ?? movement.id,
              type: labelOf(MOVEMENT_TYPE_LABELS, movement.movement_type),
              statut: labelOf(MOVEMENT_STATUS_LABELS, movement.status),
              date: formatDateFR(movement.posted_at),
            },
          })),
          emptyLabel: "Aucun mouvement de stock rattaché.",
          keepAfterLastRow: !args.includeDocuments ? keepVisa : 0,
        })
      }

      if (args.includeDocuments) {
        ctx.section("Documents joints")
        ctx.linesTable({
          columns: [{ key: "nom", label: "Document", flex: 1 }],
          rows: p.documents_attached.map((document) => ({
            cells: { nom: clean(document.document_name) ?? document.document_id },
          })),
          emptyLabel: "Aucun document joint.",
          keepAfterLastRow: keepVisa,
        })
      }

      ctx.section("Établi par", { cohesion: signerHeight })
      ctx.fieldsGrid([
        { label: "Signataire", value: signatory },
        { label: "Date", value: formatDateFR(documentDate) },
      ], 2)
    }
  )
}
