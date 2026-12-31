import bwipjs from "bwip-js";
import PDFDocument from "pdfkit";
import { HttpError } from "../../../utils/httpError";
import { documentFont, registerInterDocumentFonts } from "../../../shared/pdf/document-fonts";
import { authorizeBarPdf } from "../../identification/identification.service";
import { repoFindLabelById, repoInsertAudit, withIdentificationTransaction, type IdentificationActor } from "../../identification/identification.repository";
import { readReturnSnapshot } from "../repository/material-bar-return.repository";
import type { BarReturnPdfQuery } from "../validators/material-bars.validators";

const mm = 72 / 25.4;
type LabelData = { code: string; lotCode: string; lengthMm: number; articleCode: string; payload: string };

export async function renderReturnedBarPdf(input: LabelData): Promise<Buffer> {
  const options = { bcid: "qrcode", text: input.payload, eclevel: "M", scale: 6 };
  const qr = await bwipjs.toBuffer(options);
  const doc = new PDFDocument({ size: [50 * mm, 30 * mm], margin: 0, info: {Title: "Barre " + input.code} });
  registerInterDocumentFonts(doc);
  const x = 22.8 * mm, width = 25.7 * mm;
  const bold = documentFont(doc, true), regular = documentFont(doc);
  // A quiet zone remains around the symbol. Do not elide an identifier to make it fit.
  const lines: [string, string, number, number][] = [
    [input.code, bold, 10.5, 7],
    [input.lengthMm.toLocaleString("fr-FR", {maximumFractionDigits: 3}) + " mm", bold, 10, 7],
    ["Lot " + input.lotCode, regular, 8, 6],
    [input.articleCode, regular, 8, 6],
  ];
  const layout = lines.map(([value, font, max, min]) => {
    const text = value.replace(/[\u00a0\u202f]/g, " ");
    doc.font(font);
    let size = max;
    while (size > min && doc.fontSize(size).widthOfString(text) > width) size -= 0.25;
    const height = doc.fontSize(size).heightOfString(text, {width, lineGap: 0});
    return {text, font, size, height};
  });
  const height = layout.reduce((sum, line) => sum + line.height, 9);
  if (height > 27 * mm)
    throw new HttpError(422, "BAR_LABEL_TOO_LONG", "Référence trop longue pour une étiquette 50 × 30 mm. Vérifiez le format avec le magasin.");
  const chunks: Buffer[] = [];
  const result = new Promise<Buffer>((resolve, reject) => {
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.once("end", () => resolve(Buffer.concat(chunks)));
    doc.once("error", reject);
  });
  doc.image(qr, 2.6 * mm, 6.25 * mm, { width: 17.5 * mm, height: 17.5 * mm });
  let y = (30 * mm - height) / 2;
  for (const line of layout) {
    doc.font(line.font).fontSize(line.size).text(line.text, x, y, {width, lineGap: 0});
    y += line.height + 3;
  }
  doc.end();
  return result;
}

export async function returnedBarPdf(input: BarReturnPdfQuery, actor: IdentificationActor) {
  const label = await authorizeBarPdf(actor, input.labelId, input.barId);
  const bar = await readReturnSnapshot(input);
  const changed = () => new HttpError(409, "BAR_CHANGED", "La barre ou son étiquette a changé. Vérifiez le lot avant d’imprimer.");
  if (bar.code !== label.human_code || bar.cutEventId) throw changed();
  const pdf = await renderReturnedBarPdf({ ...bar, payload: label.payload });
  // Rendering runs outside the transaction. Recheck both identities and the stock before releasing the file.
  await withIdentificationTransaction(async tx => {
    const active = await repoFindLabelById(input.labelId, tx, true);
    if (!active || active.status !== "ACTIVE" || active.entity_type !== "STOCK_MATERIAL_BAR" ||
        active.entity_id !== input.barId || active.public_id !== label.public_id || active.human_code !== bar.code) throw changed();
    const latest = await readReturnSnapshot(input, tx);
    if (latest.cutEventId || latest.code !== bar.code || latest.lengthMm !== bar.lengthMm || latest.lotId !== bar.lotId ||
        latest.lotCode !== bar.lotCode || latest.articleCode !== bar.articleCode) throw changed();
    await repoInsertAudit(tx, { actor, action: "MATERIAL_BAR_LABEL_PDF_GENERATED",
      entity_type: active.entity_type, entity_id: active.entity_id, label_id: active.id,
      details: { profile:"STANDARD_50X30", version:bar.expectedVersion } });
  });
  return { pdf, code: bar.code };
}
