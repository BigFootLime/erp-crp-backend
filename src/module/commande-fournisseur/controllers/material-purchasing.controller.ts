import type { Request, RequestHandler, Response } from "express";
import { setSecureDownloadHeaders } from "../../../shared/uploads/secure-download";
import { HttpError } from "../../../utils/httpError";
import {
  listMaterialPurchaseNeeds, orderMaterialPurchaseNeeds, withdrawMaterialPurchaseNeed,
} from "../repository/material-purchasing.repository";
import {
  addMaterialRfqSuppliers, awardMaterialRfq, cancelMaterialRfq, createMaterialRfq, listMaterialRfqs, readMaterialRfq,
  readMaterialRfqAttachment, saveMaterialRfqAttachment, saveMaterialRfqOffers,
} from "../repository/material-rfq.repository";
import { materialRfqFilename, materialRfqPdf, sendMaterialRfq } from "../services/material-rfq.service";
import {
  attachmentParams, awardSchema, invitationParams, needOrderSchema, needParams, purchasingListSchema,
  rfqCreateSchema, rfqParams, rfqResponseSchema, rfqSuppliersSchema,
} from "../validators/material-purchasing.validators";
import { buildAuditContext } from "./commande-fournisseur.controller";

function handler(work: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res, next) => void work(req, res).catch(next);
}

export const listPurchaseNeeds = handler(async (req, res) => {
  res.json(await listMaterialPurchaseNeeds(purchasingListSchema.parse(req.query)));
});

export const orderPurchaseNeeds = handler(async (req, res) => {
  const { needIds, supplierId } = needOrderSchema.parse(req.body);
  res.json(await orderMaterialPurchaseNeeds(needIds, supplierId, buildAuditContext(req)));
});

export const withdrawPurchaseNeed = handler(async (req, res) => {
  await withdrawMaterialPurchaseNeed(needParams.parse(req.params).id, buildAuditContext(req));
  res.status(204).end();
});

export const listRfqs = handler(async (req, res) => {
  res.json(await listMaterialRfqs(purchasingListSchema.parse(req.query)));
});

export const getRfq = handler(async (req, res) => {
  res.json(await readMaterialRfq(rfqParams.parse(req.params).id));
});

export const createRfq = handler(async (req, res) => {
  res.status(201).json(await createMaterialRfq(rfqCreateSchema.parse(req.body), buildAuditContext(req)));
});

export const addRfqSuppliers = handler(async (req, res) => {
  const { id } = rfqParams.parse(req.params);
  const { supplierIds } = rfqSuppliersSchema.parse(req.body);
  res.json(await addMaterialRfqSuppliers(id, supplierIds, buildAuditContext(req)));
});

export const getRfqPdf = handler(async (req, res) => {
  const { id } = rfqParams.parse(req.params);
  const bytes = await materialRfqPdf(id);
  setSecureDownloadHeaders(res, { filename: materialRfqFilename(id), mimeType: "application/pdf" });
  res.send(bytes);
});

export const sendRfq = handler(async (req, res) => {
  res.json(await sendMaterialRfq(rfqParams.parse(req.params).id, buildAuditContext(req)));
});

export const saveRfqResponse = handler(async (req, res) => {
  const { id, supplierId } = invitationParams.parse(req.params);
  const { offers } = rfqResponseSchema.parse(req.body);
  res.json(await saveMaterialRfqOffers(id, supplierId, offers, buildAuditContext(req)));
});

export const uploadRfqAttachment = handler(async (req, res) => {
  const { id, supplierId } = invitationParams.parse(req.params);
  const file = req.file;
  if (!file?.buffer || !file.uploadSecurity) {
    throw new HttpError(400, "MATERIAL_RFQ_ATTACHMENT_REQUIRED", "Sélectionnez un PDF ou une capture d’écran.");
  }
  const mimeType = file.mimetype.toLowerCase();
  res.json(await saveMaterialRfqAttachment(id, supplierId, { filename: file.originalname,
    mimeType: mimeType === "image/jpg" ? "image/jpeg" : mimeType,
    sha256: file.uploadSecurity.sha256, bytes: file.buffer }, buildAuditContext(req)));
});

export const downloadRfqAttachment = handler(async (req, res) => {
  const { id, supplierId } = invitationParams.parse(req.params);
  const attachmentId = req.params.attachmentId ? attachmentParams.parse(req.params).attachmentId : undefined;
  const { bytes, mimeType, filename } = await readMaterialRfqAttachment(id, supplierId, attachmentId);
  setSecureDownloadHeaders(res, { filename, mimeType, download: true });
  res.send(bytes);
});

export const awardRfq = handler(async (req, res) => {
  res.json(await awardMaterialRfq(rfqParams.parse(req.params).id, awardSchema.parse(req.body), buildAuditContext(req)));
});

export const cancelRfq = handler(async (req, res) => {
  res.json(await cancelMaterialRfq(rfqParams.parse(req.params).id, buildAuditContext(req)));
});
