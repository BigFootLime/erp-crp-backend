import type { CerpDocumentHeader } from "./cerp-document"
import { documentFont } from "./document-fonts"
import { PDF_MODULE_ACCENTS, PDF_MODULE_TINTS, type PdfModule } from "./document-theme"
import { readableRaster } from "./editorial-document-blocks"

/** Papier blanc, encre soutenue et fonds légers. Mêmes valeurs que le kit React PDF. */
export const MODULE_PAPER = {
  ink: "#152E3D", graphite: "#314B59", steel: "#435D73",
  hairline: "#B9C8D3", hairlineSoft: "#DCE5EB", wash: "#EFF3F6",
  table: "#193449", row: "#F5F8FB", paper: "#FFFFFF", danger: "#B90101",
} as const

type Document = PDFKit.PDFDocument
type Geometry = { x: number; y: number; width: number }
type Safe = (value: string) => string

/** La hauteur dépend de la référence, du libellé et de l'émetteur réellement imprimés. */
export function drawModuleHeader(
  doc: Document,
  header: CerpDocumentHeader,
  { x, y, width }: Geometry,
  issuerLogo: Buffer | null,
  initials: string | null,
  safe: Safe,
): number {
  const module = header.module ?? "commerce"
  const color = PDF_MODULE_ACCENTS[module]
  const tint = PDF_MODULE_TINTS[module]
  const left = x + 120
  const available = width - 240
  const center = { width: available, align: "center" as const }
  const type = safe(header.documentType.toUpperCase())
  const name = safe(header.name)
  const state = safe([header.code !== header.name ? header.code : null, header.status].filter(Boolean).join("  |  "))
  const flag = safe(header.flag?.trim() ?? "")
  const subtitle = safe(header.subtitle?.trim() ?? "")
  const issuer = safe(header.branding?.name.trim() || "Émetteur")
  const entity = readableRaster(header.entityImage)

  doc.font(documentFont(doc, true)).fontSize(9.5)
  const badgeWidth = Math.min(available, Math.ceil(doc.widthOfString(type, { characterSpacing: 1.1 })) + 22)
  const badgeText = { width: badgeWidth - 20, align: "center" as const, characterSpacing: 1.1 }
  const badgeHeight = doc.heightOfString(type, badgeText) + 8
  const badgeLeft = left + (available - badgeWidth) / 2
  doc.roundedRect(badgeLeft, y, badgeWidth, badgeHeight, 9).fill(tint)
  doc.fillColor(color).text(type, badgeLeft + 10, y + 4, badgeText)
  doc.fontSize(18).fillColor(MODULE_PAPER.ink).text(name, left, y + badgeHeight + 5, center)
  if (state) doc.font(documentFont(doc)).fontSize(8.5).fillColor(MODULE_PAPER.graphite).text(state, left, doc.y + 4, center)
  if (flag) doc.font(documentFont(doc, true)).fontSize(8.5).fillColor(MODULE_PAPER.danger).text(flag, left, doc.y + 4, center)
  if (subtitle) doc.font(documentFont(doc)).fontSize(9).fillColor(MODULE_PAPER.steel).text(subtitle, left, doc.y + 4, center)

  const centerHeight = doc.y - y
  doc.font(documentFont(doc, true)).fontSize(11)
  const issuerHeight = issuerLogo ? 65 : doc.heightOfString(issuer, { width: 105 })
  const height = Math.max(65, issuerHeight, centerHeight)
  const middle = y + height / 2
  if (issuerLogo) {
    doc.image(issuerLogo, x, middle - 32.5, { fit: [105, 65], align: "center", valign: "center" })
  } else {
    // Une entité sans logo conserve sa propre identité légale.
    doc.fillColor(MODULE_PAPER.ink).text(issuer, x, middle - issuerHeight / 2, { width: 105 })
  }
  if (entity) {
    doc.image(entity, x + width - 105, middle - 32, { fit: [105, 64], align: "center", valign: "center" })
  } else if (initials) {
    const cx = x + width - 46
    doc.circle(cx, middle, 26).fill(tint)
    doc.fontSize(17).fillColor(color)
    doc.text(safe(initials), cx - 25, middle - doc.currentLineHeight() / 2, { width: 50, align: "center" })
  }
  const rule = y + height + 12
  doc.save().lineWidth(0.8).strokeColor(MODULE_PAPER.hairline).moveTo(x, rule).lineTo(x + width, rule).stroke().restore()
  doc.fillColor(MODULE_PAPER.ink)
  return rule + 13
}

/** Le numéro reste solidaire de son titre. Les libellés longs ont toute la largeur utile. */
export function drawModuleSection(
  doc: Document, title: string, index: number, { x, y, width }: Geometry, color: string, tint: string,
): number {
  const number = String(index).padStart(2, "0")
  doc.font(documentFont(doc, true)).fontSize(8.5)
  const numberWidth = Math.max(21, doc.widthOfString(number) + 10)
  doc.roundedRect(x, y, numberWidth, 18, 6).fill(tint)
  doc.fillColor(color).text(number, x, y + 4, { width: numberWidth, align: "center" })
  const left = x + numberWidth + 8
  doc.fontSize(11.5).fillColor(MODULE_PAPER.ink)
  doc.text(title, left, y + 2, { width: width - numberWidth - 8 })
  const end = left + doc.widthOfString(title) + 10
  if (end < x + width - 10) {
    doc.save().lineWidth(0.7).strokeColor(MODULE_PAPER.hairline).moveTo(end, y + 9).lineTo(x + width, y + 9).stroke().restore()
  }
  return Math.max(y + 18, doc.y) + 10
}

function drawModulePageNumber(
  doc: Document, text: string, right: number, y: number, module: PdfModule,
): void {
  doc.font(documentFont(doc, true)).fontSize(7)
  const width = doc.widthOfString(text) + 14
  doc.roundedRect(right - width, y - 3, width, doc.currentLineHeight() + 6, 6).fill(PDF_MODULE_TINTS[module])
  doc.fillColor(MODULE_PAPER.ink).text(text, right - width + 7, y, { lineBreak: false })
}

/** Le bloc passe à deux lignes si le montant et sa devise ne tiennent pas à côté du libellé. */
export function moduleTotalLayout(doc: Document, label: string, value: string, width: number, final = true) {
  const inner = width - 18
  doc.font(documentFont(doc, true)).fontSize(8.5)
  const labelWidth = Math.ceil(doc.widthOfString(label)) + 1
  const labelHeight = doc.heightOfString(label, { width: inner })
  doc.fontSize(11.5)
  const stacked = labelWidth + 10 + doc.widthOfString(value) > inner
  const amountHeight = doc.heightOfString(value, { width: inner })
  const height = 12 + amountHeight + (stacked ? labelHeight + 3 : 0)
  return {
    height,
    draw(x: number, y: number) {
      doc.roundedRect(x, y, width, height, 6).fill(final ? MODULE_PAPER.table : MODULE_PAPER.wash)
      doc.font(documentFont(doc, true)).fontSize(8.5).fillColor(final ? MODULE_PAPER.paper : MODULE_PAPER.ink)
      doc.text(label, x + 9, y + 6 + (stacked ? 0 : (amountHeight - labelHeight) / 2), { width: inner })
      doc.fontSize(11.5).text(value, x + 9, y + height - amountHeight - 6, { width: inner, align: "right" })
      doc.fillColor(MODULE_PAPER.ink)
    },
  }
}

/** Les mentions légales, l'émetteur et la génération sont mesurés avec les fontes du tirage. */
export function moduleFooterLayout(
  ruler: Document, header: CerpDocumentHeader, { x, y, width }: Geometry,
  brand: string, identity: string | null, mentions: string | null, safe: Safe,
) {
  const pageHeight = ruler.page.height
  const author = header.generatedBy?.trim()
  const stamp = safe(`Généré le ${header.generatedAt}${author ? " par " + author : ""}`)
  const brandOptions = { width: width * 0.30, characterSpacing: 0.35 }
  const stampOptions = { width: width * 0.46, align: "center" as const }
  const brandHeight = ruler.font(documentFont(ruler, true)).fontSize(7).heightOfString(brand, brandOptions)
  const stampHeight = ruler.font(documentFont(ruler)).fontSize(7).heightOfString(stamp, stampOptions)
  const rowY = y - Math.max(0, Math.max(brandHeight, stampHeight) - 9)
  const blocks: Array<{ value: string; top: number; size: number; color: string; options: PDFKit.Mixins.TextOptions }> = []
  let top = rowY - 10
  function reserveBlock(value: string | null, size: number, color: string, align: "left" | "center") {
    if (!value) return
    const options = { width, align, lineGap: 0.45 }
    top -= ruler.fontSize(size).heightOfString(value, options)
    blocks.push({ value, top, size, color, options })
    top -= 3
  }
  reserveBlock(identity, 6.7, MODULE_PAPER.graphite, "center")
  reserveBlock(mentions, 6.3, MODULE_PAPER.steel, "left")
  reserveBlock(header.footerNote?.trim() ? safe(header.footerNote.trim()) : null, 6.5, MODULE_PAPER.steel, "center")

  return {
    reserve: Math.max(54, pageHeight - top + 8),
    draw(doc: Document, current: number, pages: number) {
      // PDFKit ne doit pas créer une nouvelle page pendant cette seconde passe.
      const bottom = doc.page.margins.bottom
      doc.page.margins.bottom = 0
      try {
        doc.font(documentFont(doc))
        for (const block of blocks) {
          doc.fontSize(block.size).fillColor(block.color).text(block.value, x, block.top, block.options)
        }
        doc.save().lineWidth(0.8).strokeColor(MODULE_PAPER.hairline)
          .moveTo(x, rowY - 6).lineTo(x + width, rowY - 6).stroke().restore()
        doc.font(documentFont(doc, true)).fontSize(7).fillColor(MODULE_PAPER.ink).text(brand, x, rowY, brandOptions)
        doc.font(documentFont(doc)).fontSize(7).fillColor(MODULE_PAPER.steel)
          .text(stamp, x + width * 0.31, rowY, stampOptions)
        drawModulePageNumber(doc, `Page ${current} / ${pages}`, x + width, rowY, header.module ?? "commerce")
      } finally {
        doc.page.margins.bottom = bottom
      }
    },
  }
}
