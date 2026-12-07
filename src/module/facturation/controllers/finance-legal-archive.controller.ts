import type { RequestHandler } from "express";
import { HttpError } from "../../../utils/httpError";
import { financeArchiveParamsSchema, financeLegacyIdParamsSchema } from "../validators/workflow.validators";
import { getFinanceLegalArchive, listFinanceLegalArchive, printFinanceLegalArchive, readFinanceLegalArchive } from "../services/finance-legal-archive.service";

type Kind = "FACTURE" | "AVOIR";
const actor = (req: { user?: { id?: unknown } }) => {
  if (typeof req.user?.id !== "number" || !Number.isInteger(req.user.id) || req.user.id <= 0) throw new HttpError(401, "UNAUTHORIZED", "Authentification requise.");
  return req.user.id;
};
const send = (res: Parameters<RequestHandler>[1], bytes: Buffer, filename: string, disposition: "inline" | "attachment") => {
  res.setHeader("Content-Type", "application/pdf"); res.setHeader("Content-Length", String(bytes.byteLength));
  res.setHeader("Content-Disposition", `${disposition}; filename=\"${filename.replace(/[\\\"\r\n]/g, "_")}\"`); res.send(bytes);
};
const handlers = (kind: Kind) => {
  const list: RequestHandler = async (req, res, next) => {
    try {
      const { id } = financeLegacyIdParamsSchema.parse(req.params);
      actor(req);
      res.json(await listFinanceLegalArchive(kind, id));
    } catch (error) { next(error); }
  };
  const get: RequestHandler = async (req, res, next) => {
    try {
      const { id, documentId } = financeArchiveParamsSchema.parse(req.params);
      actor(req);
      const document = await getFinanceLegalArchive(kind, id, documentId);
      if (!document) throw new HttpError(404, "OFFICIAL_DOCUMENT_NOT_FOUND", "Document officiel introuvable.");
      res.json(document);
    } catch (error) { next(error); }
  };
  const read = (disposition: "inline" | "attachment"): RequestHandler => async (req, res, next) => {
    try {
      const { id, documentId } = financeArchiveParamsSchema.parse(req.params);
      const event = disposition === "inline" ? "AUTHORITATIVE_PDF_PREVIEWED" : "AUTHORITATIVE_PDF_DOWNLOADED";
      const document = await readFinanceLegalArchive(kind, id, documentId, actor(req), event);
      send(res, document.bytes, document.filename, disposition);
    } catch (error) { next(error); }
  };
  const print: RequestHandler = async (req, res, next) => {
    try {
      const { id, documentId } = financeArchiveParamsSchema.parse(req.params);
      await printFinanceLegalArchive(kind, id, documentId, actor(req));
      res.status(204).send();
    } catch (error) { next(error); }
  };
  return { list, get, preview: read("inline"), download: read("attachment"), print };
};
export const factureLegalArchive = handlers("FACTURE");
export const avoirLegalArchive = handlers("AVOIR");
