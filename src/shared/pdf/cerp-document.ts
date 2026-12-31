import PDFDocument from "pdfkit"
import type { DocumentCategory } from "./document-appearance"
import { currentPdfPresentation, PDF_MODULE_ACCENTS, PDF_MODULE_TINTS, type PdfCharter, type PdfModule } from "./document-theme"
import { drawModuleHeader, drawModuleSection, moduleFooterLayout, moduleTotalLayout, MODULE_PAPER } from "./module-document-layout"
import { documentFont, registerInterDocumentFonts } from "./document-fonts"

import { CERP_LOGO_PNG, CERP_LOGO_RATIO } from "./cerp-logo"
import { trimEntityImageForRender } from "./trim-entity-image"
import { drawWorkshopDocumentHeader } from "./workshop-document-header"
import { DOCUMENT_DESIGNS, drawEditorialDocumentHeader, drawEditorialRunningHead, editorialPageTop, type CerpDocumentDesign } from "./editorial-document-header"
import { drawOperationHeading, drawSectionBand, drawVisualPanel, operationHeadingHeight, readableRaster, sectionHeight, visualPanelHeight, type DocumentRaster } from "./editorial-document-blocks"

/**
 * Socle des documents PDF sortants CERP, cote serveur.
 *
 * Porte en pdfkit la grammaire arretee par ADR-0039 et ADR-0040 pour les documents rendus dans
 * le navigateur (fiche client, fiche fournisseur, devis, commande, bon de commande). Le rendu
 * navigateur repose sur React ; pdfkit dessine imperativement : le code ne peut pas etre
 * partage, la **grammaire** l'est — geometrie, palette, en-tete, bandeau, sections, table,
 * pied de page pagine.
 *
 * Un module metier n'apporte que ses sections.
 */

/** Palette : identique a `crpDocumentPdfTokens` cote frontend. */
export const CERP_DOC_COLORS = {
  /** Rouge officiel preleve sur le logo, unique accent du document. */
  brand: "#B90101",
  ink: "#101418",
  graphite: "#3D444C",
  steel: "#6E7681",
  hairline: "#D5DAE0",
  hairlineSoft: "#E7EAEE",
  wash: "#F5F6F8",
  paper: "#FFFFFF",
} as const

type DocumentColors = { [K in keyof typeof CERP_DOC_COLORS]: string }
const CLIENT_DOCUMENT_COLORS: DocumentColors = {
  brand: "#2563eb", ink: "#152e3d", graphite: "#314b59", steel: "#435d73",
  hairline: "#b9c8d3", hairlineSoft: "#dce5eb", wash: "#eff3f6", paper: "#FFFFFF",
}

function configureFonts(doc: PDFKit.PDFDocument, header: CerpDocumentHeader): void {
  if (header.appearance !== "clients-v3" && header.appearance !== "module-v1" && header.appearance !== "module-v2") return
  // Aliases are registered on this document only. Historic jobs retain their metrics.
  registerInterDocumentFonts(doc)
}

const MARGIN_X = 38
const MARGIN_TOP = 34
/** Bande reservee au pied de page fixe. */
const MARGIN_BOTTOM = 54

/**
 * Geometrie du pied de page, mesuree pour un document donne.
 *
 * ## Pourquoi les mentions vivent dans le pied et non dans le flux
 *
 * Placees a la suite du contenu, elles poussaient un bon de livraison de deux lignes sur une
 * seconde page qui ne portait qu'elles : le cadre de reception occupe deja le bas de la
 * page. Une mention obligatoire ne doit jamais couter une page, et elle a d'autant plus de
 * valeur qu'elle figure sur **chaque** page — une page detachee reste opposable.
 *
 * C'est aussi la disposition de la facture papier de l'entreprise : penalites, escompte et
 * reserve de propriete en petit corps au-dessus du filet, identite legale en dessous.
 *
 * ## Reserve
 *
 * La bande n'a pas de hauteur fixe : elle est **mesuree** sur le texte reel. Une reserve
 * forfaitaire ferait chevaucher les mentions et la derniere ligne du contenu des que la
 * clause de reserve de propriete depasse une ligne — et une mention illisible est une
 * mention absente.
 */
type FooterGeometry = {
  reserve: number
  identity: string | null
  mentions: string | null
  mentionsHeight: number
  mentionsY: number
  noteY: number
}

type PrintFooter = FooterGeometry | ReturnType<typeof moduleFooterLayout>

function measureFooter(header: CerpDocumentHeader): PrintFooter {
  const identity = header.legalIdentity && header.legalIdentity.trim() ? toPdfSafeText(header.legalIdentity.trim()) : null
  const usable = (header.legalMentions ?? []).map((line) => line.trim()).filter(Boolean)
  // Les mentions sont fondues en un seul paragraphe separe par des points medians : sur une
  // bande de pied, un paragraphe par mention gaspillerait la moitie de la hauteur en
  // interlignes.
  const mentions = usable.length ? toPdfSafeText(usable.join("  ·  ")) : null

  if (header.appearance === "module-v2") {
    const ruler = new PDFDocument({ size: "A4" })
    configureFonts(ruler, header)
    const layout = moduleFooterLayout(ruler, header, { x: MARGIN_X, y: FOOTER_BASELINE, width: CONTENT_WIDTH },
      toPdfSafeText(documentBrandName(header)), identity, mentions, toPdfSafeText)
    ruler.end()
    return layout
  }

  if (!identity && !mentions) {
    // Aucun contenu legal : on conserve exactement la geometrie anterieure.
    return {
      reserve: MARGIN_BOTTOM,
      identity: null,
      mentions: null,
      mentionsHeight: 0,
      mentionsY: 0,
      noteY: FOOTER_BASELINE - 17,
    }
  }

  let mentionsHeight = 0
  if (mentions) {
    // Instance jetable : `heightOfString` ne depend que de la police, du corps et de la
    // largeur, et le document reel doit connaitre sa marge basse des sa construction.
    const ruler = new PDFDocument({ size: "A4" })
    configureFonts(ruler, header)
    ruler.font(documentFont(ruler)).fontSize(LEGAL_MENTIONS_SIZE)
    mentionsHeight = ruler.heightOfString(mentions, { width: CONTENT_WIDTH, lineGap: 0.3 })
    ruler.end()
  }

  // Interlignes serres : chaque point rendu a la bande est un point rendu au contenu, et
  // ces trois elements sont du petit corps qui n'a pas besoin de respirer.
  const identityY = FOOTER_BASELINE - 16
  const mentionsY = identityY - 2 - mentionsHeight
  const noteY = (mentions ? mentionsY : identityY) - 8
  const contentBottom = (header.footerNote && header.footerNote.trim() ? noteY : mentionsY) - 5

  return {
    reserve: Math.max(MARGIN_BOTTOM, PAGE_HEIGHT - contentBottom),
    identity,
    mentions,
    mentionsHeight,
    mentionsY,
    noteY,
  }
}

const PAGE_WIDTH = 595.28
const PAGE_HEIGHT = 841.89
export const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2

const LOGO_WIDTH = 148

/** Ligne de base du pied : « CROIX ROUSSE PRECISION — Genere le … — Page X / Y ». */
const FOOTER_BASELINE = PAGE_HEIGHT - 30
const LEGAL_IDENTITY_SIZE = 6.2
const LEGAL_MENTIONS_SIZE = 5.8

/**
 * Caracteres absents de WinAnsi, seul encodage des polices standard PDF.
 *
 * pdfkit les remplace silencieusement ou leve : dans les deux cas la donnee est perdue. Un
 * signe moins typographique dans un montant, un signe de diametre dans une cotation.
 */
const WINANSI_SUBSTITUTIONS: Array<[RegExp, string]> = [
  [/[−‒–‑‐]/g, "-"],
  [/⌀/g, "Ø"],
  [/≤/g, "<="],
  [/≥/g, ">="],
  [/≠/g, "!="],
  [/≈/g, "~"],
  [/[→⟶]/g, "->"],
  [/[←⟵]/g, "<-"],
  [/✓/g, "OK"],
  [/✗/g, "X"],
  [/[  ]/g, " "],
  [/​/g, ""],
  [/‌/g, ""],
  [/‍/g, ""],
  [/﻿/g, ""],
]

/** Rend une chaine sure pour les polices standard du PDF. */
export function toPdfSafeText(value: string): string {
  let out = value
  for (const [pattern, replacement] of WINANSI_SUBSTITUTIONS) out = out.replace(pattern, replacement)
  return out
}

/**
 * PDFKit's automatic page breaking cannot keep a shaded note background and
 * the reserved legal footer in sync. Wrap deterministic display lines first so
 * `notes()` can paint page-bounded chunks itself.
 */
function wrapTextLines(doc: PDFKit.PDFDocument, value: string, width: number): string[] {
  const out: string[] = []
  const splitLongWord = (word: string): string[] => {
    const chunks: string[] = []
    let chunk = ""
    for (const character of word) {
      const candidate = `${chunk}${character}`
      if (chunk && doc.widthOfString(candidate) > width) {
        chunks.push(chunk)
        chunk = character
      } else chunk = candidate
    }
    if (chunk) chunks.push(chunk)
    return chunks
  }

  for (const paragraph of value.split(/\r?\n/)) {
    const words = paragraph.trim().split(/\s+/).filter(Boolean)
    if (!words.length) {
      out.push("")
      continue
    }
    let line = ""
    for (const word of words) {
      const candidate = line ? `${line} ${word}` : word
      if (doc.widthOfString(candidate) <= width) {
        line = candidate
        continue
      }
      if (line) out.push(line)
      if (doc.widthOfString(word) <= width) {
        line = word
        continue
      }
      const chunks = splitLongWord(word)
      out.push(...chunks.slice(0, -1))
      line = chunks[chunks.length - 1] ?? ""
    }
    if (line) out.push(line)
  }
  return out.length ? out : [""]
}

/** Monogramme de repli : 1 a 2 lettres, jamais vide. */
export function monogramFromName(name: string | null | undefined): string {
  const cleaned = typeof name === "string" ? name.trim() : ""
  if (!cleaned) return "CL"

  const noise = new Set(["sa", "sas", "sasu", "sarl", "eurl", "sci", "snc", "gmbh", "ltd", "inc", "spa", "srl", "bv", "nv"])
  const words = cleaned
    .split(/[\s\-_/&.]+/)
    .map((word) => word.trim())
    .filter(Boolean)
    .filter((word) => !noise.has(word.toLowerCase()))

  const source = words.length ? words : [cleaned]
  if (source.length === 1) {
    const letters = [...source[0]].filter((char) => /[\p{L}\p{N}]/u.test(char))
    return letters.length ? letters.slice(0, 2).join("").toUpperCase() : "CL"
  }

  const first = [...source[0]].find((char) => /[\p{L}\p{N}]/u.test(char)) ?? ""
  const second = [...source[1]].find((char) => /[\p{L}\p{N}]/u.test(char)) ?? ""
  return `${first}${second}`.toUpperCase() || "CL"
}

export type CerpDocumentHeader = {
  /** Replay the exact separators of a previously issued template when recovering its PDF. */
  legacyTypography?: boolean
  deliveryHeading?: boolean
  /** Explicit renderer opt-in; never restyles an already-issued historical PDF. */
  appearance?: "clients-v3" | PdfCharter | "legacy-v1"
  module?: PdfModule
  /** Earlier explicit category contracts map to the current scoped charter. */
  category?: DocumentCategory
  /** Explicit visual contract. Legacy/pending archives keep the classic renderer by default. */
  designVersion?: CerpDocumentDesign
  /** Type de document, en capitales dans l'en-tete et le rappel d'identite. */
  documentType: string
  /** Titre principal : raison sociale pour une fiche, numero pour un document transactionnel. */
  name: string
  /** Code, indice ou version. `null` affiche « Non attribue ». */
  code: string | null
  /** Complement d'identite sous la ligne de code. */
  subtitle?: string | null
  status: string
  /** Etat exceptionnel mis en evidence en rouge plein. */
  flag?: string | null
  /** Nom servant au monogramme, si different du titre. */
  monogramName?: string | null
  /** Image GED PNG/JPEG exacte de l'entite. Le monogramme reste le repli sûr. */
  entityImage?: Buffer | null
  /**
   * Marque de l'emetteur figee avec le document commercial.
   *
   * Son absence conserve strictement la charte CERP historique. Lorsqu'elle est renseignee,
   * son nom remplace toute occurrence de CRP et son logo est utilise seulement s'il a deja
   * ete resolu par l'appelant autorise. Sans logo, le nom est imprime : un document EC ne
   * doit jamais reprendre le logo CRP par defaut.
   */
  branding?: { name: string; logo?: Buffer | null } | null
  generatedAt: string
  generatedBy?: string | null
  /**
   * Mention de tracabilite portee par **toutes** les pages, juste au-dessus du pied de page.
   *
   * Elle vit dans la bande reservee au pied, jamais dans le flux : une note de 7 pt placee a
   * la suite du contenu suffit a ouvrir une page entiere presque vide. Et sur un document
   * detachable, une page isolee doit pouvoir etre rattachee a son exemplaire d'origine.
   */
  footerNote?: string | null
  /**
   * Identite legale de l'emetteur, portee par **toutes** les pages : forme juridique,
   * capital social, RCS et ville d'immatriculation, SIRET, numero de TVA.
   *
   * Mention **obligatoire** (art. R123-237 C. com.) sur tout document commercial — facture,
   * avoir, bon de livraison, accuse de reception. Elle vit dans le pied et non dans le flux,
   * comme sur la facture papier de l'entreprise : le bloc « Emetteur » en tete porte
   * l'adresse, le pied porte l'identite legale.
   *
   * Construite par `issuerIdentityLine()` (`shared/pdf/legal-mentions.ts`) a partir de
   * l'instantane fige — jamais recomposee par un appelant.
   */
  legalIdentity?: string | null
  /**
   * Mentions legales de reglement et clauses, portees par **toutes** les pages.
   *
   * Penalites de retard (art. L441-10 C. com.), indemnite forfaitaire de recouvrement
   * (art. D441-5), escompte (art. L441-9, obligatoire meme en son absence), regime de TVA
   * et reserve de propriete.
   *
   * Construites par `issuerLegalMentions()` a partir de l'instantane fige. Elles vivent dans
   * la bande de pied et non dans le flux : voir `measureFooter`.
   */
  legalMentions?: string[] | null
  /**
   * Filigrane porte par **toutes** les pages : « BROUILLON », « OBSOLETE ».
   *
   * Il n'est pas decoratif. Un document de travail ou une revision perimee qui
   * ressemblerait a l'exemplaire officiel ferait fabriquer d'apres la mauvaise
   * definition. Le filigrane est la garantie de lecture, pas un ornement.
   */
  watermark?: string | null
  /** Metadonnees PDF. */
  title: string
  subject: string
  creationDate: Date
}

function documentBrandName(header: CerpDocumentHeader): string {
  return header.branding?.name.trim() || "CROIX ROUSSE PRECISION"
}

/** Preserve historic PDF metadata casing when no explicit issuer brand is supplied. */
function documentBrandMetadataName(header: CerpDocumentHeader): string {
  return header.branding?.name.trim() || "Croix Rousse Precision"
}

function documentBrandLogo(header: CerpDocumentHeader): Buffer | null {
  return header.branding ? readableRaster(header.branding.logo) : CERP_LOGO_PNG
}

/** Opt-in for new delivery notes only. Prior editions keep their original geometry. */
function drawDeliveryHeading(doc: PDFKit.PDFDocument, header: CerpDocumentHeader, ink: string, accent: string) {
  const x = MARGIN_X + 135
  const width = CONTENT_WIDTH - 135
  const top = MARGIN_TOP
  doc.image(CERP_LOGO_PNG, MARGIN_X, top, { fit: [114, 52], valign: "center" })
  const right = { width, align: "right" as const }
  doc.font(documentFont(doc, true)).fontSize(9).fillColor(accent)
    .text("BON DE LIVRAISON", x, top, right)
  doc.fontSize(20).fillColor(ink).text(toPdfSafeText(header.name), x, doc.y + 2, right)
  doc.font(documentFont(doc)).fontSize(9)
    .text(toPdfSafeText([header.code, header.status, header.generatedAt].filter(Boolean).join(" · ")), x, doc.y + 2, right)
  return Math.max(doc.y, top + 52) + 13
}

export type CerpLineColumn = {
  key: string
  label: string
  /** Part de largeur, comme un `flex`. */
  flex: number
  align?: "left" | "right"
}

export type CerpLineRow = {
  cells: Record<string, string>
  /** Ligne secondaire discrete sous la premiere colonne de texte. */
  meta?: string | null
  /** Colonne portant `meta` ; par defaut la premiere colonne alignee a gauche apres la 1re. */
  metaColumn?: string
}

export type CerpAddressCard = {
  caption: string
  lines: string[] | null
  accent?: boolean
  emptyLabel?: string
}

/**
 * Contexte de rendu passe au module metier. Le curseur vertical est tenu par le socle : un
 * appelant n'a pas a savoir ou commence la page ni quand elle deborde.
 */
export class CerpDocumentContext {
  readonly doc: PDFKit.PDFDocument
  private cursor: number
  /** Bande reservee au pied, variable selon les mentions qu'il porte. */
  private readonly reserve: number
  private readonly design: (typeof DOCUMENT_DESIGNS)[CerpDocumentDesign]
  private readonly editorial: boolean
  private sectionIndex = 0
  private get labelSize(): number { return this.editorial ? 8 : 6.9 }
  private get fieldOffset(): number { return this.editorial ? 14 : 11 }
  private fieldValueOffset(label: string, width: number): number {
    if (!this.editorial) return this.fieldOffset
    this.doc.font(documentFont(this.doc)).fontSize(this.labelSize)
    return Math.max(this.fieldOffset, this.doc.heightOfString(toPdfSafeText(label.toUpperCase()), { width, characterSpacing: 0.75 }) + 4)
  }

  constructor(doc: PDFKit.PDFDocument, startY: number, reserve: number = MARGIN_BOTTOM, designVersion: CerpDocumentDesign = "classic-v1", private readonly pageTop = MARGIN_TOP, readonly colors: DocumentColors = CERP_DOC_COLORS, readonly moduleTint: string | null = null, private readonly emptyLabel = "-") {
    this.doc = doc
    this.cursor = startY
    this.reserve = reserve
    this.design = DOCUMENT_DESIGNS[designVersion]
    this.editorial = designVersion !== "classic-v1"
  }

  get y(): number {
    return this.cursor
  }
  get usesEditorialLayout(): boolean { return this.editorial }

  set y(value: number) {
    this.cursor = value
  }

  /** Explicit page boundaries let workshop tables repeat their headings without clipping rows. */
  newPage(): void {
    this.doc.addPage()
    this.cursor = this.pageTop
  }

  get contentBottom(): number { return this.bottomLimit }
  get pageContentTop(): number { return this.pageTop }

  private get bottomLimit(): number {
    return PAGE_HEIGHT - this.reserve
  }

  /** Ouvre une page si `height` ne tient pas dans ce qui reste. */
  ensureSpace(height: number): void {
    if (this.cursor + height <= this.bottomLimit) return
    this.doc.addPage()
    this.cursor = this.pageTop
  }

  text(value: string, x: number, y: number, options: PDFKit.Mixins.TextOptions = {}): void {
    this.doc.text(toPdfSafeText(value), x, y, { lineBreak: false, ...options })
  }

  private rule(y: number, color: string, width = 0.8): void {
    this.doc.save()
    this.doc.lineWidth(width).strokeColor(color)
    this.doc.moveTo(MARGIN_X, y).lineTo(MARGIN_X + CONTENT_WIDTH, y).stroke()
    this.doc.restore()
  }

  /** Bandeau d'identifiants : ce qu'un lecteur cherche en premier. */
  legalStrip(cells: Array<{ label: string; value: string | null }>, options: { compact?: boolean } = {}): void {
    if (!cells.length) return
    if (this.editorial && cells.length > (this.colors === CLIENT_DOCUMENT_COLORS || this.moduleTint ? 4 : 3)) {
      for (let offset = 0; offset < cells.length; offset += 3) {
        this.legalStrip(cells.slice(offset, offset + 3), { compact: offset > 0 || options.compact })
      }
      return
    }
    const paddingV = 9
    const paddingH = 12
    const cellWidth = (CONTENT_WIDTH - paddingH * 2) / cells.length

    const valueHeights = cells.map((cell) =>
      this.doc.fontSize(this.design.body).font(documentFont(this.doc, true)).heightOfString(toPdfSafeText(cell.value ?? "Non renseigné"), {
        width: cellWidth - 12,
      })
    )
    const labelHeights = cells.map((cell) =>
      this.doc.font(documentFont(this.doc)).fontSize(this.labelSize).heightOfString(toPdfSafeText(cell.label.toUpperCase()), {
        width: cellWidth - 12,
        characterSpacing: 0.75,
      })
    )
    // Keep the existing one-line offset; wrapped labels must end before every value starts.
    const valueOffset = Math.max(11, Math.max(...labelHeights) + 3)
    const height = paddingV * 2 + valueOffset + Math.max(...valueHeights)

    if (!options.compact && !this.moduleTint) this.cursor += 16
    this.ensureSpace(height)

    if (this.moduleTint) {
      this.doc.save().roundedRect(MARGIN_X, this.cursor, CONTENT_WIDTH, height, 8).fill(this.colors.wash).restore()
    } else {
      this.doc.save()
      this.doc.rect(MARGIN_X, this.cursor, CONTENT_WIDTH, height).fill(this.colors.wash)
      this.doc.restore()
      this.rule(this.cursor, this.colors.hairline)
      this.rule(this.cursor + height, this.colors.hairline)
    }

    cells.forEach((cell, index) => {
      const x = MARGIN_X + paddingH + cellWidth * index
      if (index > 0) {
        this.doc.save()
        this.doc.lineWidth(0.8).strokeColor(this.colors.hairline)
        this.doc.moveTo(x - 6, this.cursor + 6).lineTo(x - 6, this.cursor + height - 6).stroke()
        this.doc.restore()
      }

      this.doc.font(documentFont(this.doc)).fontSize(this.labelSize).fillColor(this.colors.steel)
      this.text(cell.label.toUpperCase(), x, this.cursor + paddingV, { width: cellWidth - 12, characterSpacing: 0.75 })

      const filled = Boolean(cell.value && cell.value.trim())
      this.doc
        .font(documentFont(this.doc, filled))
        .fontSize(this.design.body)
        .fillColor(filled ? this.colors.ink : this.colors.steel)
      this.doc.text(toPdfSafeText(filled ? (cell.value as string) : "Non renseigné"), x, this.cursor + paddingV + valueOffset, {
        width: cellWidth - 12,
      })
    })

    this.cursor += height + (this.moduleTint ? 5 : 0)
    this.doc.fillColor(this.colors.ink)
  }

  /** Titre de section : capitales espacees suivies d'un filet. */
  section(title: string, options: { cohesion?: number } = {}): void {
    const cohesion = options.cohesion ?? 52
    if (this.moduleTint) {
      const label = toPdfSafeText(title)
      this.cursor += 16
      this.doc.font(documentFont(this.doc, true)).fontSize(11.5)
      const height = Math.max(18, this.doc.heightOfString(label, { width: CONTENT_WIDTH - 36 }) + 2)
      this.ensureSpace(height + 10 + cohesion)
      this.cursor = drawModuleSection(this.doc, label, ++this.sectionIndex, { x: MARGIN_X, y: this.cursor, width: CONTENT_WIDTH }, this.colors.brand, this.moduleTint)
      return
    }
    if (this.editorial) {
      this.cursor += 16
      const height = sectionHeight(this.doc, title, CONTENT_WIDTH, toPdfSafeText)
      this.ensureSpace(height + 10 + cohesion)
      this.cursor = drawSectionBand(this.doc, title, ++this.sectionIndex, this.cursor, { x: MARGIN_X, width: CONTENT_WIDTH, colors: this.colors }, toPdfSafeText)
      return
    }
    this.cursor += 17
    this.ensureSpace(20 + cohesion)

    this.doc.font(documentFont(this.doc, true)).fontSize(8.5).fillColor(this.colors.ink)
    const label = toPdfSafeText(title.toUpperCase())
    const width = this.doc.widthOfString(label, { characterSpacing: 1.3 })
    this.doc.text(label, MARGIN_X, this.cursor, { lineBreak: false, characterSpacing: 1.3 })

    this.doc.save()
    this.doc.lineWidth(0.8).strokeColor(this.colors.hairline)
    this.doc
      .moveTo(MARGIN_X + width + 10, this.cursor + 5)
      .lineTo(MARGIN_X + CONTENT_WIDTH, this.cursor + 5)
      .stroke()
    this.doc.restore()

    this.cursor += 20
  }

  /** Prominent workshop operation with measured fields and optional instructions. */
  operationCard(operation: {
    number: string
    title: string
    fields: ReadonlyArray<{ label: string; value: string | null }>
    instructions?: string | null
    visuals?: DocumentRaster[]
  }): void {
    this.cursor += 10
    const headingHeight = operationHeadingHeight(this.doc, operation.title, CONTENT_WIDTH, toPdfSafeText, operation.number)
    const width = (CONTENT_WIDTH - 40) / 3
    let fieldsHeight = 0
    for (let i = 0; i < operation.fields.length; i += 3) {
      const heights = operation.fields.slice(i, i + 3).map((field) => {
        const offset = this.fieldValueOffset(field.label, width)
        this.doc.font(documentFont(this.doc, Boolean(field.value?.trim()))).fontSize(this.design.body)
        return offset + this.doc.heightOfString(toPdfSafeText(field.value?.trim() || "Non renseigné"), { width })
      })
      fieldsHeight += Math.max(24, ...heights) + 8
    }
    const keepTogether = headingHeight + 9 + fieldsHeight + (operation.instructions?.trim() ? 36 : 0)
    this.ensureSpace(keepTogether <= this.bottomLimit - this.pageTop ? keepTogether : headingHeight + 60)
    this.cursor = drawOperationHeading(this.doc, operation, this.cursor, { x: MARGIN_X, width: CONTENT_WIDTH, colors: this.colors }, toPdfSafeText)
    this.fieldsGrid(operation.fields)
    if (operation.instructions?.trim()) this.notes(operation.instructions)
    if (operation.visuals?.length) this.visuals(operation.visuals, { imageHeight: 96 })
  }

  /** Optional raster-only plan/tool media; preserve the full image and its edition reference. */
  visuals(input: ReadonlyArray<DocumentRaster>, options: { imageHeight?: number; columns?: 1 | 2 } = {}): void {
    const visuals = input.flatMap((visual) => {
      const bytes = readableRaster(visual.bytes)
      return bytes ? [{ ...visual, bytes }] : []
    })
    if (!visuals.length) return
    const count = options.columns ?? 1
    const imageHeight = Math.min(220, Math.max(60, options.imageHeight ?? 160))
    const gap = 12
    const width = (CONTENT_WIDTH - gap * (count - 1)) / count
    for (let offset = 0; offset < visuals.length; offset += count) {
      const chunk = visuals.slice(offset, offset + count)
      const height = Math.max(...chunk.map((visual) => visualPanelHeight(this.doc, visual, width, imageHeight, toPdfSafeText)))
      this.ensureSpace(height + 10)
      chunk.forEach((visual, index) => drawVisualPanel(this.doc, visual, this.cursor, { x: MARGIN_X + index * (width + gap), width, colors: this.colors }, imageHeight, toPdfSafeText))
      this.cursor += height + 10
    }
  }

  /** Cartes d'adresse : la premiere est mise en avant par un filet rouge, les autres en contour. */
  addressCards(cards: CerpAddressCard[]): void {
    if (!cards.length) return
    const gap = 14
    const cardWidth = (CONTENT_WIDTH - gap * (cards.length - 1)) / cards.length
    const inner = cardWidth - 22

    const heights = cards.map((card) => {
      const lines = card.lines?.length ? card.lines : [card.emptyLabel ?? "Non renseignée"]
      return lines.reduce((sum, line, index) => {
        this.doc.font(documentFont(this.doc, Boolean(index === 0 && card.lines?.length))).fontSize(this.design.body)
        return sum + this.doc.heightOfString(toPdfSafeText(line), { width: inner })
      }, 0)
    })
    let captionHeight = 16
    if (this.moduleTint) {
      this.doc.font(documentFont(this.doc, true)).fontSize(this.labelSize)
      captionHeight = Math.max(16, ...cards.map((card) =>
        this.doc.heightOfString(toPdfSafeText(card.caption.toUpperCase()), { width: inner, characterSpacing: 0.9 }) + 5))
      this.cursor += 3
    }
    const height = Math.max(78, 11 + captionHeight + Math.max(...heights) + 11)

    this.ensureSpace(height)
    const top = this.cursor

    cards.forEach((card, index) => {
      const x = MARGIN_X + (cardWidth + gap) * index
      const accent = card.accent ?? index === 0

      this.doc.save()
      if (this.moduleTint) {
        this.doc.roundedRect(x, top, cardWidth, height, 6)
        if (accent) this.doc.fill(this.moduleTint)
        else this.doc.lineWidth(0.8).strokeColor(this.colors.hairlineSoft).stroke()
      } else if (accent) {
        this.doc.rect(x, top, cardWidth, height).fill(this.colors.wash)
        this.doc.rect(x, top, 1.6, height).fill(this.colors.brand)
      } else {
        this.doc.lineWidth(0.8).strokeColor(this.colors.hairline)
        this.doc.rect(x, top, cardWidth, height).stroke()
      }
      this.doc.restore()

      this.doc
        .font(documentFont(this.doc, true))
          .fontSize(this.labelSize)
        .fillColor(accent ? this.colors.brand : this.colors.steel)
      this.text(card.caption.toUpperCase(), x + 11, top + 11, { width: inner, characterSpacing: 0.9 })

      let lineY = top + 11 + captionHeight
      const lines = card.lines?.length ? card.lines : [card.emptyLabel ?? "Non renseignée"]
      lines.forEach((line, lineIndex) => {
        const isFirst = lineIndex === 0 && Boolean(card.lines?.length)
        this.doc
          .font(documentFont(this.doc, isFirst))
          .fontSize(this.design.body)
          .fillColor(card.lines?.length ? this.colors.ink : this.colors.steel)
        this.doc.text(toPdfSafeText(line), x + 11, lineY, { width: inner })
        lineY = this.doc.y
      })
    })

    this.cursor = top + height + (this.moduleTint ? 6 : 0)
    this.doc.fillColor(this.colors.ink)
  }

  /**
   * Table de lignes. L'en-tete de colonnes est reemis sur chaque page traversee, et une ligne
   * n'est jamais coupee en deux.
   */
  linesTable(args: { columns: CerpLineColumn[]; rows: CerpLineRow[]; emptyLabel: string; keepAfterLastRow?: number }): void {
    const { columns, rows, emptyLabel } = args

    if (!rows.length) {
      this.ensureSpace(16)
      this.doc.font(documentFont(this.doc)).fontSize(this.design.body).fillColor(this.colors.steel)
      this.doc.text(toPdfSafeText(emptyLabel), MARGIN_X, this.cursor, { width: CONTENT_WIDTH })
      this.cursor = this.doc.y
      this.doc.fillColor(this.colors.ink)
      return
    }

    const flexTotal = columns.reduce((sum, column) => sum + column.flex, 0)
    const widthOf = (column: CerpLineColumn) => (CONTENT_WIDTH * column.flex) / flexTotal - 8
    const xOf = (index: number) =>
      MARGIN_X + (this.moduleTint ? 4 : 0) + columns.slice(0, index).reduce((sum, column) => sum + (CONTENT_WIDTH * column.flex) / flexTotal, 0)

    this.doc.font(documentFont(this.doc, true)).fontSize(this.design.tableHeading)
    const headerHeight = this.editorial ? Math.max(this.design.tableHeadHeight, ...columns.map((column) =>
      Math.ceil(this.doc.heightOfString(toPdfSafeText(column.label.toUpperCase()), { width: widthOf(column), characterSpacing: 0.25 })) + 10
    )) : this.design.tableHeadHeight

    const drawHead = () => {
      if (this.moduleTint) {
        this.doc.save().roundedRect(MARGIN_X, this.cursor - 5, CONTENT_WIDTH, headerHeight, 5).fill(MODULE_PAPER.table).restore()
      } else if (this.editorial) this.doc.save().rect(MARGIN_X - 5, this.cursor - 5, CONTENT_WIDTH + 10, headerHeight).fill(this.colors.wash).restore()
      this.doc.font(documentFont(this.doc, this.editorial)).fontSize(this.design.tableHeading).fillColor(this.moduleTint ? this.colors.paper : this.editorial ? this.colors.graphite : this.colors.steel)
      columns.forEach((column, index) => {
        this.doc.text(toPdfSafeText(column.label.toUpperCase()), xOf(index), this.cursor, {
          width: widthOf(column),
          align: column.align ?? "left",
          characterSpacing: this.editorial ? 0.25 : 0.75,
          lineBreak: this.editorial,
        })
      })
      if (!this.moduleTint) this.rule(this.cursor + headerHeight - 5, this.editorial ? this.colors.hairline : this.colors.ink)
      this.cursor += headerHeight
    }

    const metaColumn =
      rows.find((row) => row.metaColumn)?.metaColumn ??
      columns.find((column, index) => index > 0 && (column.align ?? "left") === "left")?.key ??
      columns[0].key

    const measureRow = (row: CerpLineRow) => {
      const heights = columns.map((column) => {
        this.doc.font(documentFont(this.doc, column.key === metaColumn)).fontSize(this.design.body)
        return this.doc.heightOfString(toPdfSafeText(row.cells[column.key] ?? ""), { width: widthOf(column) })
      })
      let rowHeight = Math.ceil(Math.max(12, ...heights))
      if (row.meta) {
        const metaWidth = widthOf(columns.find((column) => column.key === metaColumn) ?? columns[0])
        this.doc.font(documentFont(this.doc)).fontSize(this.design.tableMeta)
        rowHeight += 1 + Math.ceil(this.doc.heightOfString(toPdfSafeText(row.meta), { width: metaWidth }))
      }
      return { heights, rowHeight }
    }

    // A row can contain hundreds of lots. An automatic PDFKit break would skip our
    // repeated headings and move the other cells to the final page.
    const maxRowHeight = this.bottomLimit - this.pageTop - headerHeight - 20
    const renderTallRow = (row: CerpLineRow, rowIndex: number) => {
      const leading = Math.max(this.design.body, this.design.tableMeta) * 1.32
      const cells = columns.map(column => {
        const bold = column.key === metaColumn
        const width = widthOf(column)
        this.doc.font(documentFont(this.doc, bold)).fontSize(this.design.body)
        const lines = wrapTextLines(this.doc, toPdfSafeText(row.cells[column.key] || this.emptyLabel), width)
          .map(text => ({ text, bold, meta: false }))
        if (row.meta && bold) {
          this.doc.font(documentFont(this.doc)).fontSize(this.design.tableMeta)
          for (const text of wrapTextLines(this.doc, toPdfSafeText(row.meta), width)) {
            lines.push({ text, bold: false, meta: true })
          }
        }
        return lines
      })
      const count = Math.max(...cells.map(lines => lines.length))
      let offset = 0
      while (offset < count) {
        if (offset > 0 || this.bottomLimit - this.cursor < leading + 20) {
          this.newPage()
          drawHead()
          if (offset > 0) {
            this.doc.font(documentFont(this.doc, true)).fontSize(8.5).fillColor(this.colors.steel)
            this.text("Suite de la ligne " + (rowIndex + 1), MARGIN_X + 4, this.cursor + 3)
            this.cursor += 17
          }
        }
        const capacity = Math.max(1, Math.floor((this.bottomLimit - this.cursor - 20) / leading))
        const size = Math.min(capacity, count - offset)
        const height = size * leading + 12
        if (rowIndex % 2) this.doc.save().rect(MARGIN_X, this.cursor, CONTENT_WIDTH, height).fill(MODULE_PAPER.row).restore()
        columns.forEach((column, index) => {
          cells[index].slice(offset, offset + size).forEach(({ text, bold, meta }, part) => {
            this.doc.font(documentFont(this.doc, bold)).fontSize(meta ? this.design.tableMeta : this.design.body)
              .fillColor(meta ? this.colors.steel : this.colors.ink)
            this.text(text, xOf(index), this.cursor + 6 + part * leading, { width: widthOf(column), align: column.align ?? "left" })
          })
        })
        offset += size
        this.cursor += height
        this.rule(this.cursor, this.colors.hairlineSoft, 0.6)
      }
    }

    const firstHeight = this.editorial ? measureRow(rows[0]).rowHeight : 0
    const firstReserve = this.moduleTint && firstHeight > maxRowHeight ? this.design.body * 3 : firstHeight
    this.ensureSpace(this.editorial ? headerHeight + firstReserve + 20 : 46)
    drawHead()

    for (const [rowIndex, row] of rows.entries()) {
      const { heights, rowHeight } = measureRow(row)
      if (this.moduleTint && rowHeight > maxRowHeight) {
        renderTallRow(row, rowIndex)
        continue
      }

      // PDFKit decides automatic text page-breaks with floating-point line metrics.
      // Keep an explicit guard beyond the measured row so it can never add a page
      // halfway through a metadata-bearing row and bypass our repeated table header.
      const keepAfter = rowIndex === rows.length - 1 ? args.keepAfterLastRow ?? 0 : 0
      const pageBreakGuard = rowHeight + keepAfter <= maxRowHeight ? Math.max(8, keepAfter) : 8
      if (this.cursor + rowHeight + 12 + pageBreakGuard > this.bottomLimit) {
        this.doc.addPage()
        this.cursor = this.pageTop
        drawHead()
      }

      if (this.moduleTint && rowIndex % 2) {
        this.doc.save().rect(MARGIN_X, this.cursor, CONTENT_WIDTH, rowHeight + 12).fill(MODULE_PAPER.row).restore()
      }
      const top = this.cursor + 6
      columns.forEach((column, index) => {
        const isMeta = column.key === metaColumn
        this.doc
          .font(documentFont(this.doc, isMeta))
          .fontSize(this.design.body)
          .fillColor(row.cells[column.key]?.trim() ? this.colors.ink : this.colors.steel)
        this.doc.text(toPdfSafeText(row.cells[column.key] ?? this.emptyLabel), xOf(index), top, {
          width: widthOf(column),
          align: column.align ?? "left",
        })
      })

      let bottom = top + Math.max(12, ...heights)
      if (row.meta) {
        const metaIndex = columns.findIndex((column) => column.key === metaColumn)
        this.doc.font(documentFont(this.doc)).fontSize(this.design.tableMeta).fillColor(this.colors.steel)
        this.doc.text(toPdfSafeText(row.meta), xOf(metaIndex < 0 ? 0 : metaIndex), bottom + 1, {
          width: widthOf(columns[metaIndex < 0 ? 0 : metaIndex]),
        })
        bottom = this.doc.y
      }

      this.cursor = bottom + 6
      this.rule(this.cursor, this.colors.hairlineSoft, 0.6)
    }

    this.doc.fillColor(this.colors.ink)
  }

  /**
   * Titre de section suivi d'un paragraphe, la reserve de cohesion etant **mesuree sur le
   * paragraphe** au lieu d'etre forfaitaire.
   *
   * `section()` reserve 52 pt par defaut pour ne pas orpheliner son titre. Devant une note
   * courte, cette reserve depasse la hauteur reelle du bloc et provoque un saut de page
   * injustifie — une facture de deux lignes basculait sur une seconde page pour 1,1 pt.
   */
  notesSection(title: string, text: string): void {
    const inner = CONTENT_WIDTH - 26
    this.doc.font(documentFont(this.doc)).fontSize(9.2)
    const height = this.doc.heightOfString(toPdfSafeText(text), { width: inner }) + 22
    this.section(title, { cohesion: Math.min(height, 64) })
    this.notes(text)
  }

  /** Paragraphe sur fond gris, pour un texte long. */
  notes(text: string): void {
    const inner = CONTENT_WIDTH - 26
    this.doc.font(documentFont(this.doc)).fontSize(9.2)
    const safe = toPdfSafeText(text)
    const lineHeight = this.doc.currentLineHeight(true)
    const lines = wrapTextLines(this.doc, safe, inner)
    const padding = 11
    let offset = 0

    // A single shaded note block used to reserve at most 120pt while painting
    // its full height. Long operational notes could therefore run into a
    // footer. Render measured lines in page-sized blocks instead.
    while (offset < lines.length) {
      const minimum = padding * 2 + lineHeight
      this.ensureSpace(minimum)
      const capacity = Math.max(1, Math.floor((this.bottomLimit - this.cursor - padding * 2) / lineHeight))
      const chunk = lines.slice(offset, offset + capacity)
      const height = padding * 2 + chunk.length * lineHeight

      this.doc.save()
      if (this.moduleTint) this.doc.roundedRect(MARGIN_X, this.cursor, CONTENT_WIDTH, height, 6).fill(this.colors.wash)
      else this.doc.rect(MARGIN_X, this.cursor, CONTENT_WIDTH, height).fill(this.colors.wash)
      this.doc.restore()
      this.doc.font(documentFont(this.doc)).fontSize(9.2).fillColor(this.colors.ink)
      chunk.forEach((line, index) => {
        this.doc.text(line, MARGIN_X + 13, this.cursor + padding + index * lineHeight, { width: inner, lineBreak: false })
      })
      this.cursor += height
      offset += chunk.length
      if (offset < lines.length) {
        this.doc.addPage()
        this.cursor = this.pageTop
      }
    }
  }

  /** Utilisé uniquement pour le dernier montant des documents commerciaux. */
  total(label: string, value: string, x: number, width: number): number {
    if (!this.moduleTint) return this.field(label, value, x, width)
    const total = moduleTotalLayout(this.doc, toPdfSafeText(label.toUpperCase()), toPdfSafeText(value), width)
    total.draw(x, this.cursor)
    return this.cursor + total.height
  }

  /** Paire libelle / valeur, alignee sur la grille des champs. */
  field(label: string, value: string | null, x: number, width: number): number {
    const offset = this.fieldValueOffset(label, width)
    this.doc.font(documentFont(this.doc)).fontSize(this.labelSize).fillColor(this.colors.steel)
    this.text(label.toUpperCase(), x, this.cursor, { width, characterSpacing: 0.75 })

    const filled = Boolean(value && value.trim())
    this.doc
      .font(documentFont(this.doc, filled))
      .fontSize(this.design.body)
      .fillColor(filled ? this.colors.ink : this.colors.steel)
    this.doc.text(toPdfSafeText(filled ? (value as string) : "Non renseigné"), x, this.cursor + offset, { width })
    return this.doc.y
  }

  /**
   * Grille de champs multi-lignes. Chaque tranche de `columns` champs occupe sa
   * propre ligne mesuree : les champs 4+ ne sont donc jamais redessines par-dessus
   * la premiere ligne, meme lorsqu'une valeur se replie sur plusieurs lignes.
   */
  fieldsGrid(rows: ReadonlyArray<{ label: string; value: string | null }>, columns = 3): void {
    if (!rows.length) return
    const count = Math.min(3, Math.max(1, Math.trunc(columns)))
    const gap = 20
    const width = (CONTENT_WIDTH - gap * (count - 1)) / count

    for (let offset = 0; offset < rows.length; offset += count) {
      const chunk = rows.slice(offset, offset + count)
      const heights = chunk.map((row) => {
        const filled = Boolean(row.value && row.value.trim())
        const offset = this.fieldValueOffset(row.label, width)
        this.doc.font(documentFont(this.doc, filled)).fontSize(this.design.body)
        return offset + this.doc.heightOfString(toPdfSafeText(filled ? (row.value as string) : "Non renseigné"), { width })
      })
      const measuredHeight = Math.max(24, ...heights) + 8
      this.ensureSpace(measuredHeight)

      const top = this.cursor
      let bottom = top
      chunk.forEach((row, index) => {
        bottom = Math.max(bottom, this.field(row.label, row.value, MARGIN_X + index * (width + gap), width))
      })
      this.cursor = Math.max(top + measuredHeight, bottom + 8)
    }

    this.doc.fillColor(this.colors.ink)
  }

  /** Cadre de reception : nom, signature, date. Reste solidaire, jamais coupe. */
  signatureBox(title: string, fields: string[], options: { fit?: boolean } = {}): void {
    const gap = this.moduleTint ? 8 : 14
    const room = this.bottomLimit - this.cursor - gap - 26
    const spacing = options.fit && room >= fields.length * 22 && room < fields.length * 26 ? 22 : 26
    const height = 26 + fields.length * spacing
    this.cursor += gap
    this.ensureSpace(height)

    this.doc.save()
    this.doc.lineWidth(0.8).strokeColor(this.colors.hairline)
    if (this.moduleTint) this.doc.roundedRect(MARGIN_X, this.cursor, CONTENT_WIDTH, height, 8).stroke()
    else this.doc.rect(MARGIN_X, this.cursor, CONTENT_WIDTH, height).stroke()
    this.doc.restore()

    this.doc.font(documentFont(this.doc, true)).fontSize(this.labelSize).fillColor(this.colors.steel)
    this.text(title.toUpperCase(), MARGIN_X + 11, this.cursor + 10, { width: CONTENT_WIDTH - 22, characterSpacing: 0.9 })

    fields.forEach((label, index) => {
      const y = this.cursor + 30 + index * spacing
      this.doc.font(documentFont(this.doc)).fontSize(this.design.body).fillColor(this.colors.graphite)
      this.text(label, MARGIN_X + 11, y, { width: 140 })
      this.doc.save()
      this.doc.lineWidth(0.6).strokeColor(this.colors.hairline)
      this.doc
        .moveTo(MARGIN_X + 160, y + 11)
        .lineTo(MARGIN_X + CONTENT_WIDTH - 11, y + 11)
        .stroke()
      this.doc.restore()
    })

    this.cursor += height
    this.doc.fillColor(this.colors.ink)
  }

}

function drawMasthead(doc: PDFKit.PDFDocument, header: CerpDocumentHeader): number {
  const logoHeight = LOGO_WIDTH / CERP_LOGO_RATIO
  const brandLogo = documentBrandLogo(header)
  if (brandLogo) doc.image(brandLogo, MARGIN_X, MARGIN_TOP, { width: LOGO_WIDTH })
  else doc.font(documentFont(doc, true)).fontSize(13).fillColor(CERP_DOC_COLORS.ink)
    .text(toPdfSafeText(documentBrandName(header)), MARGIN_X, MARGIN_TOP + 7, { width: LOGO_WIDTH })

  doc.font(documentFont(doc, true)).fontSize(9.5).fillColor(CERP_DOC_COLORS.brand)
  const type = toPdfSafeText(header.documentType.toUpperCase())
  const typeWidth = doc.widthOfString(type, { characterSpacing: 2.4 })
  doc.text(type, MARGIN_X + CONTENT_WIDTH - typeWidth, MARGIN_TOP + logoHeight - 12, {
    lineBreak: false,
    characterSpacing: 2.4,
  })

  // Filet bicolore : amorce rouge, puis encre. Rappel du reperage du logo.
  const ruleY = MARGIN_TOP + logoHeight + 9
  doc.save()
  doc.rect(MARGIN_X, ruleY, 66, 1.6).fill(CERP_DOC_COLORS.brand)
  doc.rect(MARGIN_X + 66, ruleY, CONTENT_WIDTH - 66, 1.6).fill(CERP_DOC_COLORS.ink)
  doc.restore()

  return ruleY + 1.6 + 15
}

function drawIdentity(doc: PDFKit.PDFDocument, header: CerpDocumentHeader, top: number): number {
  const slotWidth = 92
  const slotHeight = 58
  const mainWidth = CONTENT_WIDTH - slotWidth - 16

  doc.font(documentFont(doc, true)).fontSize(20).fillColor(CERP_DOC_COLORS.ink)
  doc.text(toPdfSafeText(header.name), MARGIN_X, top, { width: mainWidth })
  let y = doc.y + 6

  doc.font(documentFont(doc, true)).fontSize(10).fillColor(CERP_DOC_COLORS.ink)
  const code = toPdfSafeText(header.code ?? "Code non attribué")
  doc.text(code, MARGIN_X, y, { lineBreak: false, characterSpacing: 0.8 })
  const codeWidth = doc.widthOfString(code, { characterSpacing: 0.8 })

  doc.font(documentFont(doc)).fontSize(10).fillColor(CERP_DOC_COLORS.hairline)
  doc.text("|", MARGIN_X + codeWidth + 7, y, { lineBreak: false })

  doc.font(documentFont(doc)).fontSize(10).fillColor(CERP_DOC_COLORS.graphite)
  const status = toPdfSafeText(header.status)
  doc.text(status, MARGIN_X + codeWidth + 18, y, { lineBreak: false })
  const statusWidth = doc.widthOfString(status)

  if (header.flag && header.flag.trim()) {
    const flag = toPdfSafeText(header.flag.toUpperCase())
    doc.font(documentFont(doc, true)).fontSize(7.5)
    const flagWidth = doc.widthOfString(flag, { characterSpacing: 1.1 })
    const flagX = MARGIN_X + codeWidth + 18 + statusWidth + 10
    doc.save()
    doc.rect(flagX, y - 1, flagWidth + 14, 14).fill(CERP_DOC_COLORS.brand)
    doc.restore()
    doc.fillColor(CERP_DOC_COLORS.paper).text(flag, flagX + 7, y + 2.5, { lineBreak: false, characterSpacing: 1.1 })
  }

  y += 16
  if (header.subtitle && header.subtitle.trim()) {
    doc.font(documentFont(doc)).fontSize(9).fillColor(CERP_DOC_COLORS.steel)
    doc.text(toPdfSafeText(header.subtitle), MARGIN_X, y, { width: mainWidth })
    y = doc.y
  }

  // Reserve de logo : toujours dessinee, occupee par un monogramme a defaut d'image. La
  // geometrie de l'en-tete ne depend donc pas de la presence d'un logo tiers.
  const slotX = MARGIN_X + CONTENT_WIDTH - slotWidth
  doc.save()
  doc.lineWidth(0.8).strokeColor(CERP_DOC_COLORS.hairline)
  doc.rect(slotX, top, slotWidth, slotHeight).stroke()
  doc.restore()

  let imageRendered = false
  if (header.entityImage?.byteLength) {
    try {
      doc.image(trimEntityImageForRender(header.entityImage), slotX + 6, top + 6, {
        fit: [slotWidth - 12, slotHeight - 12],
        align: "center",
        valign: "center",
      })
      imageRendered = true
    } catch {
      // Un format raster non pris en charge ne doit jamais casser le PDF métier.
    }
  }

  if (!imageRendered) {
    const monogram = monogramFromName(header.monogramName ?? header.name)
    doc.font(documentFont(doc, true)).fontSize(20).fillColor(CERP_DOC_COLORS.steel)
    const monogramWidth = doc.widthOfString(monogram, { characterSpacing: 1.8 })
    doc.text(monogram, slotX + (slotWidth - monogramWidth) / 2, top + slotHeight / 2 - 9, {
      lineBreak: false,
      characterSpacing: 1.8,
    })
  }

  doc.fillColor(CERP_DOC_COLORS.ink)
  return Math.max(y, top + slotHeight)
}

function drawRunningHead(doc: PDFKit.PDFDocument, header: CerpDocumentHeader): void {
  const colors = header.appearance === "module-v2" ? { ...MODULE_PAPER, brand: PDF_MODULE_ACCENTS[header.module ?? "commerce"] }
    : header.appearance === "module-v1" ? { ...CLIENT_DOCUMENT_COLORS, brand: PDF_MODULE_ACCENTS[header.module ?? "commerce"] }
    : header.appearance === "clients-v3" ? CLIENT_DOCUMENT_COLORS : CERP_DOC_COLORS
  if (header.designVersion === "editorial-v2" || (header.designVersion === "workshop-v3" || header.designVersion === "workshop-v4" || header.designVersion === "structured-v5")) {
    drawEditorialRunningHead(doc, header, { marginX: MARGIN_X, marginTop: MARGIN_TOP, width: CONTENT_WIDTH, colors }, toPdfSafeText)
    return
  }
  const headline = header.code ? [header.name, header.code].join(header.legacyTypography ? " — " : " · ") : header.name

  doc.font(documentFont(doc, true)).fontSize(7).fillColor(CERP_DOC_COLORS.brand)
  doc.text(toPdfSafeText(header.documentType.toUpperCase()), MARGIN_X, 13, { lineBreak: false, characterSpacing: 1.5 })

  doc.font(documentFont(doc)).fontSize(7.5).fillColor(CERP_DOC_COLORS.steel)
  const right = toPdfSafeText(headline)
  const rightWidth = doc.widthOfString(right)
  doc.text(right, MARGIN_X + CONTENT_WIDTH - rightWidth, 13, { lineBreak: false })

  doc.save()
  doc.lineWidth(0.6).strokeColor(CERP_DOC_COLORS.hairline)
  doc.moveTo(MARGIN_X, 27).lineTo(MARGIN_X + CONTENT_WIDTH, 27).stroke()
  doc.restore()
  doc.fillColor(CERP_DOC_COLORS.ink)
}

/**
 * Filigrane en diagonale, au centre de la page.
 *
 * Dessine dans la passe finale, donc **au-dessus** du contenu, avec une opacite
 * faible : sous le texte il disparaitrait derriere les aplats gris des sections,
 * et un filigrane invisible ne protege de rien. L'opacite est choisie assez basse
 * pour rester lisible en noir et blanc sans masquer un chiffre.
 */
function drawWatermark(doc: PDFKit.PDFDocument, label: string, fitPaper = false): void {
  const text = toPdfSafeText(label.toUpperCase())

  doc.save()
  doc.opacity(0.1)
  doc.font(documentFont(doc, true)).fillColor(CERP_DOC_COLORS.brand)

  // Taille ajustee pour occuper environ 80 % de la diagonale, quel que soit le mot.
  const target = Math.hypot(PAGE_WIDTH, PAGE_HEIGHT) * 0.8
  doc.fontSize(100)
  const spacing = fitPaper ? Math.min(5, 65 / text.length) : 8
  const widthAt100 = doc.widthOfString(text, { characterSpacing: spacing })
  // À 38°, tenir compte des deux côtés du rectangle projeté et de l'approche fixe.
  const angle = 38 * Math.PI / 180
  const available = (PAGE_WIDTH - 36) / Math.cos(angle) - spacing * text.length
  const projected = doc.widthOfString(text) + doc.currentLineHeight() * Math.tan(angle)
  const size = fitPaper
    ? Math.min(114, (available / projected) * 100)
    : Math.max(28, Math.min(160, (target / widthAt100) * 100))
  doc.fontSize(size)

  const width = doc.widthOfString(text, { characterSpacing: spacing })
  const height = doc.currentLineHeight()

  doc.rotate(-38, { origin: [PAGE_WIDTH / 2, PAGE_HEIGHT / 2] })
  doc.text(text, PAGE_WIDTH / 2 - width / 2, PAGE_HEIGHT / 2 - height / 2, {
    lineBreak: false,
    characterSpacing: spacing,
  })
  doc.restore()

  doc.opacity(1)
  doc.fillColor(CERP_DOC_COLORS.ink)
}

function drawFooter(
  doc: PDFKit.PDFDocument,
  header: CerpDocumentHeader,
  geometry: PrintFooter,
  pageNumber: number,
  totalPages: number
): void {
  if ("draw" in geometry) return geometry.draw(doc, pageNumber, totalPages)
  const y = FOOTER_BASELINE

  // Le pied vit **sous** la marge basse : c'est sa raison d'etre. pdfkit, lui, ouvre une
  // page des qu'un texte susceptible de revenir a la ligne depasse `maxY()` — un bloc de
  // mentions de trois lignes suffisait a ajouter une page vide a chaque document. Les
  // lignes uniques y echappent via `lineBreak: false` ; un paragraphe justifie, non. On
  // suspend donc la marge le temps de dessiner le pied, puis on la retablit.
  const savedBottomMargin = doc.page.margins.bottom
  doc.page.margins.bottom = 0

  // Mentions de reglement et clauses, au-dessus de l'identite legale.
  if (geometry.mentions) {
    doc.font(documentFont(doc)).fontSize(LEGAL_MENTIONS_SIZE).fillColor(CERP_DOC_COLORS.steel)
    // Fer a gauche, jamais justifie : pdfkit justifie en **positionnant** les mots plutot
    // qu'en ecrivant les espaces, et le texte extrait du PDF revient alors colle
    // (« Penalitesderetard:12,5% »). Une mention legale doit rester lisible par une
    // machine — copier-coller, indexation, controle automatise.
    doc.text(geometry.mentions, MARGIN_X, geometry.mentionsY, {
      width: CONTENT_WIDTH,
      lineGap: 0.3,
    })
  }

  // Identite legale : mention obligatoire, placee au plus pres du filet de pied et repetee
  // sur chaque page.
  if (geometry.identity) {
    doc.font(documentFont(doc)).fontSize(LEGAL_IDENTITY_SIZE).fillColor(CERP_DOC_COLORS.graphite)
    const legalWidth = doc.widthOfString(geometry.identity)
    // Une identite trop longue pour une ligne est laissee au retour a la ligne plutot que
    // rognee : une mention obligatoire tronquee ne vaut pas mieux qu'une mention absente.
    if (legalWidth <= CONTENT_WIDTH) {
      doc.text(geometry.identity, MARGIN_X + (CONTENT_WIDTH - legalWidth) / 2, y - 17, { lineBreak: false })
    } else {
      doc.text(geometry.identity, MARGIN_X, y - 17, { width: CONTENT_WIDTH, align: "center" })
    }
  }

  const note = header.footerNote && header.footerNote.trim() ? toPdfSafeText(header.footerNote.trim()) : null
  if (note) {
    doc.font(documentFont(doc)).fontSize(6.5).fillColor(CERP_DOC_COLORS.steel)
    const noteWidth = doc.widthOfString(note)
    doc.text(note, MARGIN_X + (CONTENT_WIDTH - noteWidth) / 2, geometry.noteY, { lineBreak: false })
  }

  doc.save()
  doc.lineWidth(0.8).strokeColor(CERP_DOC_COLORS.hairline)
  doc.moveTo(MARGIN_X, y - 6).lineTo(MARGIN_X + CONTENT_WIDTH, y - 6).stroke()
  doc.restore()

  doc.font(documentFont(doc)).fontSize(7).fillColor(CERP_DOC_COLORS.graphite)
  doc.text(toPdfSafeText(documentBrandName(header)), MARGIN_X, y, { lineBreak: false, characterSpacing: 0.7 })

  const author = header.generatedBy && header.generatedBy.trim() ? ` par ${header.generatedBy.trim()}` : ""
  const middle = toPdfSafeText(`Généré le ${header.generatedAt}${author}`)
  doc.fillColor(CERP_DOC_COLORS.steel)
  const middleWidth = doc.widthOfString(middle)
  doc.text(middle, MARGIN_X + (CONTENT_WIDTH - middleWidth) / 2, y, { lineBreak: false })

  doc.font(documentFont(doc, true)).fillColor(CERP_DOC_COLORS.graphite)
  const page = `Page ${pageNumber} / ${totalPages}`
  const pageWidth = doc.widthOfString(page)
  doc.text(page, MARGIN_X + CONTENT_WIDTH - pageWidth, y, { lineBreak: false })

  doc.page.margins.bottom = savedBottomMargin
  doc.fillColor(CERP_DOC_COLORS.ink)
}

/**
 * Rend un document CERP complet et renvoie son binaire.
 *
 * `bufferPages` est indispensable : « Page X / Y » exige de connaitre le total, donc de
 * repasser sur les pages une fois le contenu ecrit.
 */
export async function renderCerpDocument(
  header: CerpDocumentHeader,
  render: (ctx: CerpDocumentContext) => void
): Promise<Buffer> {
  const policy = currentPdfPresentation(header.documentType, header.module ?? header.category)
  if (!policy.legacy && header.appearance !== "legacy-v1") {
    const pinned = header.appearance === "module-v1" || header.appearance === "module-v2" ? header.appearance : undefined
    const appearance = pinned ?? policy.archiveCharter ?? "module-v2"
    header = { ...header, designVersion: "structured-v5", appearance, module: policy.module }
  }
  const geometry = measureFooter(header)
  const doc = new PDFDocument({
    size: "A4",
    bufferPages: true,
    margins: { top: MARGIN_TOP, bottom: geometry.reserve, left: MARGIN_X, right: MARGIN_X },
    info: {
      Title: toPdfSafeText(header.title),
      Author: documentBrandMetadataName(header),
      Subject: toPdfSafeText(header.subject),
      Creator: `CERP - ${documentBrandMetadataName(header)}`,
      Producer: "CERP",
      ...(header.appearance === "module-v1" || header.appearance === "module-v2"
        ? { Keywords: `CERP charter=${header.appearance}; module=${header.module}` } : {}),
      CreationDate: header.creationDate,
    },
  })

  const chunks: Buffer[] = []
  doc.on("data", (chunk) => chunks.push(chunk as Buffer))
  configureFonts(doc, header)
  const colors = header.appearance === "module-v2" ? { ...MODULE_PAPER, brand: PDF_MODULE_ACCENTS[header.module ?? "commerce"] }
    : header.appearance === "module-v1"
    ? { ...CLIENT_DOCUMENT_COLORS, brand: PDF_MODULE_ACCENTS[header.module ?? policy.module] }
    : header.appearance === "clients-v3" ? CLIENT_DOCUMENT_COLORS : CERP_DOC_COLORS

  const moduleTint = header.appearance === "module-v2" ? PDF_MODULE_TINTS[header.module ?? policy.module] : null
  const afterIdentity = header.deliveryHeading && !header.branding
    ? drawDeliveryHeading(doc, header, colors.ink, colors.brand)
    : moduleTint
    ? drawModuleHeader(doc, header, { x: MARGIN_X, y: MARGIN_TOP, width: CONTENT_WIDTH }, documentBrandLogo(header),
        header.monogramName?.trim() ? monogramFromName(header.monogramName) : null, toPdfSafeText)
    : (header.designVersion === "workshop-v3" || header.designVersion === "workshop-v4" || header.designVersion === "structured-v5")
    ? drawWorkshopDocumentHeader(doc, header, { marginX: MARGIN_X, marginTop: MARGIN_TOP, width: CONTENT_WIDTH }, toPdfSafeText)
    : header.designVersion === "editorial-v2"
    ? drawEditorialDocumentHeader(doc, header, { marginX: MARGIN_X, marginTop: MARGIN_TOP, width: CONTENT_WIDTH, colors }, toPdfSafeText)
    : drawIdentity(doc, header, drawMasthead(doc, header))

  const pageTop = header.designVersion === "editorial-v2" || (header.designVersion === "workshop-v3" || header.designVersion === "workshop-v4" || header.designVersion === "structured-v5") ? editorialPageTop(doc, header, CONTENT_WIDTH, toPdfSafeText) : MARGIN_TOP
  render(new CerpDocumentContext(doc, afterIdentity, geometry.reserve, header.designVersion, pageTop, colors, moduleTint, header.legacyTypography ? "—" : "-"))

  const watermark = header.watermark && header.watermark.trim() ? header.watermark.trim() : null

  const range = doc.bufferedPageRange()
  for (let index = 0; index < range.count; index += 1) {
    doc.switchToPage(range.start + index)
    if (watermark) drawWatermark(doc, watermark, Boolean(moduleTint))
    if (index > 0) drawRunningHead(doc, header)
    drawFooter(doc, header, geometry, index + 1, range.count)
  }

  doc.end()
  await new Promise<void>((resolve, reject) => {
    doc.on("end", () => resolve())
    doc.on("error", (err) => reject(err))
  })

  return Buffer.concat(chunks)
}
