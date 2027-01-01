import { createHash } from "node:crypto"
import { canonicalJson, sha256Text } from "../../../shared/authoritative-documents/authoritative-document.service"
import { renderFrozenShipmentCopy } from "./delivery-authoritative-document"
import { mkdirSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { describe, expect, it, vi } from "vitest"

import { pdfPageTexts } from "../../../__tests__/helpers/pdf-text"
import type { AuthoritativePdfArchiveRecord } from "../../../shared/authoritative-documents/authoritative-document.types"
import { withArchivePdfPresentation } from "../../../shared/pdf/document-theme"
import { withDeliveryDocumentOrders } from "../repository/delivery-document-orders.repository"
import type { LivraisonPackPreview } from "../types/pack.types"
import { buildShippedDeliveryArtifactInput, renderShippedDeliveryOfficialPdf } from "./delivery-authoritative-document"
import { svcRenderPackBonLivraisonPdf, svcRenderPackCofcPdf } from "./pack-pdf.service"

const issuer = vi.hoisted(() => ({ company_name: "Atelier de démonstration", city: "Lyon" }))
vi.mock("../../../shared/documents/issuer-identity.repository", () => ({ readIssuerParty: async () => issuer }))

const deliveryId = "22222222-2222-4222-8222-222222222222"
const orders = [
  { line_id: "L2", order_line_id: "27", order_number: "CMD-2026-0027", customer_reference: "RC1412C01-VUI01", prix: "PRIX-MASQUE" },
  { line_id: "L1", order_line_id: "23", order_number: "CMD-2026-0023", customer_reference: "PO-ESSAI-A" },
]
const lines = [
  { id: "L1", ordre: 1, commande_ligne_id: 23, designation: "Bague usinée", code_piece: "B02", quantite: 7, unite: "u", allocations: [{ lot_code: "LOT-A" }] },
  { id: "L2", ordre: 2, commande_ligne_id: 27, designation: "Profilé anodisé", code_piece: "P01", quantite: 248, unite: "mm", allocations: [{ lot_code: "LOT-B" }] },
]
const sign = { version: 1, signataireLabel: "Visa de recette", commentairePack: null, includeDocuments: false }

function keep(name: string, pdf: Buffer) {
  const dir = process.env.CERP_PDF_PREVIEW_DIR
  if (process.env.CERP_PDF_PREVIEW !== "1" || !dir) return
  mkdirSync(dir, { recursive: true })
  writeFileSync(resolve(dir, name + ".pdf"), pdf)
}

async function prepared() {
  const withOrders = await withDeliveryDocumentOrders({ query: async () => ({ rows: orders }) } as never, deliveryId, "ID-INTERNE", lines)
  return {
    bon_livraison: {
      id: deliveryId, numero: "BL-RECETTE-75", statut: "READY",
      commande: null, commande_numeros: ["CMD-2026-0023", "CMD-2026-0027"],
      affaire: null, affaire_references: ["AFF-0040", "AFF-0053"],
      date_creation: "2026-12-15", date_expedition: null,
      client: { client_id: "ID-INTERNE", company_name: "Client fictif" },
      adresse_livraison: { label: "Magasin de démonstration\n69001 Lyon" },
      commentaire_interne: "PRIX-MASQUE",
    },
    lignes: withOrders,
    quality_release: {
      state: "READY", policy: { code: "Q-RECETTE", version: 1, signature_reference: "VISA-Q-01" },
      required_evidence: [], derogation_ids: [],
    },
    stock_movements: [],
  } as unknown as LivraisonPackPreview
}

function checkLines(pdf: Buffer) {
  const text = pdfPageTexts(pdf).join("\n")
  expect(text).not.toMatch(/PRIX-MASQUE|ID-INTERNE/)
  const first = text.slice(text.indexOf("Bague usinée"), text.indexOf("Profilé anodisé"))
  const last = text.slice(text.indexOf("Profilé anodisé"))
  for (const token of ["Bague usinée", "B02", "7u", "LOT-A", "CMD-2026-0023", "PO-ESSAI-A"]) expect(first).toContain(token)
  for (const token of ["Profilé anodisé", "P01", "248mm", "LOT-B", "CMD-2026-0027", "RC1412C01-VUI01"]) expect(last).toContain(token)
  expect(first).not.toMatch(/LOT-B|CMD-2026-0027|RC1412C01-VUI01/)
  expect(last).not.toMatch(/LOT-A|CMD-2026-0023|PO-ESSAI-A/)
}

describe("BL et certificat de conformité — références par ligne", () => {
  it("sélectionne uniquement la ligne et le client du bon, sans prix ni référence de secours", async () => {
    const query = vi.fn(async (_sql: string, _values: unknown[]) => ({ rows: orders }))
    const result = await withDeliveryDocumentOrders({ query } as never, deliveryId, "ID-INTERNE", [
      ...lines, { ...lines[0], id: "L3" }, { ...lines[0], commande_ligne_id: 27 }, { ...lines[0], commande_ligne_id: null },
    ])
    expect(query).toHaveBeenCalledOnce()
    const [sql, values] = query.mock.calls[0]!
    expect(values).toEqual([deliveryId, "ID-INTERNE"])
    for (const clause of [
      "line.bon_livraison_id = $1::uuid", "bl.client_id = $2", "cl.id = line.commande_ligne_id", "cc.id = cl.commande_id",
      "cc.client_id = bl.client_id", "bl.intercompany_request_id IS NULL", "request.supplier_sales_order_id = cc.id",
      "source.commande_ligne_id IS DISTINCT FROM cl.id", "source.commande_id IS DISTINCT FROM cc.id",
    ]) expect(sql).toContain(clause)
    expect(sql).not.toMatch(/\bprix|montant|tva|commentaire|SELECT \*/i)
    expect(result.map((line) => line.document_order)).toEqual([
      { order_number: "CMD-2026-0023", customer_reference: "PO-ESSAI-A" },
      { order_number: "CMD-2026-0027", customer_reference: "RC1412C01-VUI01" },
      null, null, null,
    ])
  })

  it("fige le plan de chaque lot client, y compris sans périmètre commercial explicite", async () => {
    const rows = orders.map((o, index) => ({
      ...o,
      shipment: { ordered: "600", remaining: "0", lots: [
        { lot: "LOT-" + o.line_id, affair: null, plan: "PLAN-" + o.line_id, revision: index ? "A" : "B" },
      ] },
    }))
    const query = vi.fn(async (_sql: string, _values: unknown[]) => ({ rows }))
    const result = await withDeliveryDocumentOrders({ query } as never, deliveryId, "ID-INTERNE", lines, true)
    const sql = query.mock.calls[0]![0].replace(/\s+/g, " ")
    expect(sql).toContain("part.commercial_scope IS NULL AND part.client_id = bl.client_id")
    expect(sql).toContain("part.commercial_scope = 'CLIENTS' AND (part.client_id IS NULL OR part.client_id = bl.client_id)")
    expect(sql).toContain("cl.piece_technique_id = revision.piece_technique_id")
    expect(sql).toContain("COALESCE(stock.piece_technique_version_id, cl.piece_technique_version_id)")
    expect(result.map(item => item.document_order?.shipment?.lots[0])).toEqual([
      { lot: "LOT-L1", affair: null, plan: "PLAN-L1", revision: "A" },
      { lot: "LOT-L2", affair: null, plan: "PLAN-L2", revision: "B" },
    ])
  })

  it("ne crédite pas de départ au pack préparé, même si une date est déjà saisie", async () => {
    const preview = await prepared()
    preview.bon_livraison.date_expedition = "2027-01-19"
    const bl = await svcRenderPackBonLivraisonPdf({ preview, version: 1 })
    const certificate = await svcRenderPackCofcPdf({ preview, ...sign })
    keep("75-bl-prepare", bl)
    keep("75-cofc-prepare", certificate)
    for (const pdf of [bl, certificate]) {
      checkLines(pdf)
      const text = pdfPageTexts(pdf).join("")
      expect(text).toMatch(pdf === bl ? /à expédier/i : /avant expédition/i)
      expect(text).not.toMatch(/expédié|livrées|19\/01\/2027/i)
      expect(text).toContain("UNITÉ")
    }
    expect(pdfPageTexts(bl).join("")).toContain("Signature")
    expect(pdfPageTexts(certificate).join("")).not.toMatch(/à expédier/i)
    for (const value of ["VISA-Q-01", "Visa de recette", "Conforme"]) expect(pdfPageTexts(certificate).join("")).toContain(value)
  })

  it("n'invente ni référence pour la ligne voisine ni unité pour une ligne libre", async () => {
    const preview = await prepared()
    preview.bon_livraison.commande = { id: 27, numero: "CMD-2026-0027" }
    preview.bon_livraison.commande_numeros = ["CMD-2026-0027"]
    preview.bon_livraison.affaire_references = ["AFF-0053"]
    preview.lignes = [preview.lignes[1]!, { ...preview.lignes[0]!, designation: "Ligne libre",
      commande_ligne_id: null, document_order: null, unite: null } as typeof preview.lignes[number]]
    const bl = await svcRenderPackBonLivraisonPdf({ preview, version: 1 })
    const certificate = await svcRenderPackCofcPdf({ preview, ...sign })
    for (const pdf of [bl, certificate]) {
      const text = pdfPageTexts(pdf).join("")
      expect(text.match(/Votre référence RC1412C01-VUI01/g)).toHaveLength(1)
      expect(text.slice(text.indexOf("Ligne libre"))).toContain("B027-")
      expect(text.slice(text.indexOf("Ligne libre"))).not.toMatch(/PO-ESSAI-A|Votre référence/)
    }
  })

  it("préserve les lots, la dérogation et le visa après repli des longues références", async () => {
    const preview = await prepared()
    const longRef = "ACHAT-" + "0123456789".repeat(12) + "-FIN"
    const long = { ...preview.lignes[0]!, designation: "Ensemble " + "de précision ".repeat(22),
      document_order: { order_number: "CMD-2026-0023", customer_reference: longRef } }
    preview.lignes = [long, preview.lignes[1]!]
    preview.quality_release.state = "DEROGATED"
    preview.quality_release.derogation_ids = ["DER-001"]
    const certificate = await svcRenderPackCofcPdf({ preview, ...sign, signataireLabel: "Responsable du contrôle " + "qualité ".repeat(12) + "VISA-FINAL" })
    const bl = await svcRenderPackBonLivraisonPdf({ preview, version: 1 })
    keep("75-cofc-long", certificate)
    keep("75-bl-long", bl)
    for (const doc of [bl, certificate]) {
      const pages = pdfPageTexts(doc)
      const text = pages.join("")
      expect(text).toContain(longRef)
      expect(text.indexOf(longRef)).toBeLessThan(text.indexOf("Profilé anodisé"))
      expect(text).toContain("LOT-A")
      expect(text).toContain("LOT-B")
    }
    const text = pdfPageTexts(certificate).join("")
    expect(text).toContain("DER-001")
    expect(text).toContain("Conformité sous dérogation")
    expect(pdfPageTexts(certificate).at(-1)).toContain("VISA-FINAL")
    expect(pdfPageTexts(certificate).at(-1)).toContain("Profilé anodisé")
  })

  it("fige les références à l'expédition et ne les ajoute jamais aux anciennes éditions ni au destinataire tiers", async () => {
    const query = async (sql: string) => {
      if (sql.includes("AS order_line_id")) return { rows: orders }
      if (sql.includes("FROM public.bon_livraison bl")) return { rows: [{
        numero: "BL-RECETTE-75", statut: "SHIPPED", delivery_client_id: "ID-INTERNE", client_name: "Client fictif",
        date_creation: "2026-12-15", date_expedition: "2026-12-16", address_label: "Magasin de démonstration\n69001 Lyon",
        commande_numeros: ["CMD-2026-0023", "CMD-2026-0027"], affaire_references: ["AFF-0040", "AFF-0053"],
      }] }
      if (sql.includes("FROM public.bon_livraison_ligne line")) return { rows: lines.map(({ allocations, ...line }) => ({
        ...line, lot_codes: allocations.map((allocation) => allocation.lot_code),
      })) }
      if (sql.includes("to_regprocedure")) return { rows: [{ function_name: "issuer" }] }
      if (sql.includes("fn_finance_issuer_snapshot")) return { rows: [{ party: issuer }] }
      throw new Error("Lecture inattendue")
    }
    const input = await buildShippedDeliveryArtifactInput({ query } as never, { deliveryId, actorUserId: 7, sourceRevision: "livraison" })
    expect(input.renderVersion).toBe("delivery-note-shipped-v5")
    expect(JSON.stringify(input.sourceSnapshot)).not.toMatch(/PRIX-MASQUE|commande_ligne_id|order_line_id|ID-INTERNE/)
    const archive = JSON.parse(JSON.stringify(input)) as AuthoritativePdfArchiveRecord
    const render = (version: string, dropship = false) => withArchivePdfPresentation("bon-livraison", version + "+module-v2", () =>
      renderShippedDeliveryOfficialPdf({ archive: {
        ...archive, renderVersion: version, sourceSnapshot: { ...archive.sourceSnapshot, is_intercompany_dropship: dropship },
      } }))
    const pdf = await render(input.renderVersion)
    const previous = pdfPageTexts(await render("delivery-note-shipped-v4")).join("")
    expect(previous).toContain("PO-ESSAI-A")
    expect(previous).not.toContain("Plan non renseigné")
    expect(pdfPageTexts(pdf).join("")).toContain("Plan non renseigné")
    expect(input.exactPdfBytes?.equals(pdf)).toBe(true)
    const frozen = {
      exact_pdf_bytes: input.exactPdfBytes, exact_pdf_size_bytes: input.exactPdfBytes?.length,
      exact_pdf_sha256: createHash("sha256").update(pdf).digest("hex"),
      document_version: 1, entity_type: "bon-livraison", entity_id: deliveryId,
      render_version: input.renderVersion + "+module-v2", source_snapshot: archive.sourceSnapshot,
      snapshot_sha256: sha256Text(canonicalJson(archive.sourceSnapshot)),
      pdf_sha256: createHash("sha256").update(pdf).digest("hex"),
    }
    const tx = { query: vi.fn().mockResolvedValue({ rows: [frozen] }) }
    expect(await renderFrozenShipmentCopy(tx, deliveryId, "READY")).toBeNull()
    expect(tx.query).not.toHaveBeenCalled()
    for (const status of ["SHIPPED", "DELIVERED"]) {
      expect((await renderFrozenShipmentCopy(tx, deliveryId, status))?.equals(pdf)).toBe(true)
    }
    frozen.exact_pdf_size_bytes = 1
    await expect(renderFrozenShipmentCopy(tx, deliveryId, "SHIPPED")).rejects.toThrow("DELIVERY_FROZEN_COPY_INTEGRITY")
    frozen.snapshot_sha256 = "wrong"
    await expect(renderFrozenShipmentCopy(tx, deliveryId, "SHIPPED")).rejects.toThrow("DELIVERY_FROZEN_SNAPSHOT_INTEGRITY")
    keep("75-bl-expedie", pdf)
    checkLines(pdf)
    for (const value of ["Expédié", "16/12/2026", "Lot(s) expédié(s)", "Signature"]) expect(pdfPageTexts(pdf).join("")).toContain(value)
    for (const version of ["delivery-note-shipped-v1", "delivery-note-shipped-v2", "delivery-note-shipped-v3"]) {
      expect(pdfPageTexts(await render(version)).join("")).not.toMatch(/PO-ESSAI-A|RC1412C01-VUI01/)
    }
    expect(pdfPageTexts(await render(input.renderVersion, true)).join("")).not.toMatch(/PO-ESSAI-A|RC1412C01-VUI01/)
  })
})
