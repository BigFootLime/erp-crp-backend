import bwipjs from "bwip-js";
import PDFDocument from "pdfkit";
import { documentFont, registerInterDocumentFonts } from "../../../shared/pdf/document-fonts";
import { PDF_MODULE_ACCENTS, PDF_MODULE_TINTS } from "../../../shared/pdf/document-theme";
import { MODULE_PAPER as paper } from "../../../shared/pdf/module-document-layout";

type PackagingLabel = {
  articleCode: string;
  articleDesignation: string;
  label: string;
  index: string | null;
  planVersion?: string|null;
  planApproval?:string|null;
  internalVersion?:number|null;
  ofNumber: string;
  scope: string;
};

// Format physique historique de 100 × 60 mm, en points PDF.
const WIDTH = 283.46;
const HEIGHT = 170.08;
const LEFT = 15;
const INNER = WIDTH - 2 * LEFT;
const QR = { x: 215, y: 15, size: 52 };

/** Les références s'ajustent à leur zone. Seule la désignation peut être abrégée. */
function fitText(doc: PDFKit.PDFDocument, text: string, width: number, height: number, size: number, description = false): void {
  let fontSize = size;
  for (let attempt = 0; attempt < 48; attempt++) {
    if (doc.fontSize(fontSize).heightOfString(text, { width }) <= height) break;
    if (description && fontSize <= 8) break;
    fontSize = fontSize > 7 ? fontSize - 0.5 : fontSize * 0.9;
  }
  doc.text(text, { width, height: height + 0.1, ellipsis: description });
}

export async function renderFinishedPackagingLabels(
  id: string, label: PackagingLabel, portions: readonly number[],
): Promise<Buffer> {
  const doc = new PDFDocument({ autoFirstPage: false, info: { Title: "Étiquettes de conditionnement" } });
  registerInterDocumentFonts(doc);
  const chunks: Buffer[] = [];
  const result = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);
  });
  const bold = documentFont(doc, true);
  const regular = documentFont(doc);
  for (const [index, quantity] of portions.entries()) {
    const number = index + 1;
    const code = `CERP-PACK:${id}:${number}`;
    const qr = await bwipjs.toBuffer({ bcid: "qrcode", text: code, scale: 3 });
    doc.addPage({ size: [WIDTH, HEIGHT], margin: 0 });
    // Rien autour du QR dans une bande d'au moins 10 pt, même avec un code sur deux lignes.
    doc.image(qr, QR.x, QR.y, { width: QR.size, height: QR.size });
    const textWidth = QR.x - LEFT - 12;
    const counter = `COLIS  ${number}/${portions.length}`;
    doc.font(bold).fontSize(8);
    const counterWidth = doc.widthOfString(counter) + 16;
    doc.roundedRect(LEFT, 12, counterWidth, 17, 7).fill(PDF_MODULE_TINTS.stock);
    doc.fillColor(PDF_MODULE_ACCENTS.stock).text(counter, LEFT + 8, 15.5, { lineBreak: false });
    const units = `${quantity} ${quantity === 1 ? "pièce" : "pièces"}`;
    const available = textWidth - counterWidth - 6;
    const natural = doc.fontSize(12).widthOfString(units);
    const size = 12 * Math.min(1, available / natural);
    doc.fontSize(size).fillColor(paper.ink).text(units, LEFT + textWidth - doc.widthOfString(units), 12.5 + (12 - size) / 2,
      { lineBreak: false });
    doc.x = LEFT;
    doc.y = 34;
    fitText(doc, label.articleCode, textWidth, 20, 12);
    doc.font(regular).fillColor(paper.graphite);
    doc.x = LEFT;
    doc.y = Math.max(50, doc.y + 1);
    fitText(doc, label.articleDesignation, textWidth, 77 - doc.y, 9.5, true);

    doc.roundedRect(LEFT, 81, INNER, 24, 5).fill(paper.wash);
    doc.font(bold).fontSize(8).fillColor(paper.steel).text("LOT", LEFT + 8, 88, { lineBreak: false });
    doc.fillColor(paper.ink);
    doc.x = LEFT + 34;
    doc.y = 86;
    fitText(doc, `${label.label} / ${number}`, INNER - 40, 16, 11);
    doc.font(regular);
    doc.x = LEFT;
    doc.y = 110;
    fitText(doc, `Indice : ${label.index ?? "sans indice"} · version ${label.planVersion ?? "—"}${label.planApproval?" · Ancien indice autorisé pour "+label.planApproval:""}`, INNER, 13, 9);
    doc.x = LEFT;
    doc.y = 124;
    fitText(doc, `OF : ${label.ofNumber} · provenance ${label.scope}`, INNER, 14, 9);
    doc.lineWidth(0.65).strokeColor(paper.hairline).moveTo(LEFT, 141).lineTo(WIDTH - LEFT, 141).stroke();
    doc.fillColor(paper.steel);
    doc.x = LEFT;
    doc.y = 146;
    fitText(doc, code, INNER, 10, 7);
  }
  doc.end();
  return result;
}
