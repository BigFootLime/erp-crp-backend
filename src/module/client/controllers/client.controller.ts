import { recordHistory } from "../../../shared/provenance/record-history";
// src/module/client/controllers/client.controller.ts
import { Request, RequestHandler } from "express";
import { HttpError } from "../../../utils/httpError";
import { getClientIp, parseDevice } from "../../../utils/requestMeta";
import { stripQueryFromUrl } from "../../../utils/logPath";
import { createCreationSnapshotHandlers } from "../../../shared/authoritative-documents/creation-snapshot-http";
import { setSecureDownloadHeaders } from "../../../shared/uploads/secure-download";
import { assertAuthoritativePdfFilename } from "../../../shared/authoritative-documents/authoritative-document.filename";

import * as clientService from "../services/client.service"; // ✅ namespace import
import { svcGetClientById, svcListClientAddresses } from "../services/clients.read.service";
import {
  createClientSchema,
  createClientContactBodySchema,
  clientPatchSchema,
  duplicateCheckSchema,
  setPrimaryContactSchema,
  clientProfileDocumentRequestSchema,
} from "../validators/client.validators";
import {
  type AuditContext,
  repoArchiveClient,
  repoCheckDuplicates,
  repoCreateClient,
  repoCreateClientContact,
  repoDeleteClient,
  repoPatchClient,
  repoSetPrimaryContact,
} from "../repository/client.repository";
import { canViewClientFinance } from "../client.permissions";
import {
  listClientProfileDocuments,
  queueClientProfileDocument,
  readClientProfileDocument,
  recordClientProfilePrintIntent,
} from "../services/client-profile-document.service";

// Upload logo désactivé (CA-APP-05) : la route et ce handler restent commentés
// tant qu'un upload sécurisé (auth + RBAC + sniffing MIME + taille max + nom
// serveur) n'est pas spécifié. Réactiver imposera de réimporter node:path,
// LOGO_BASE_DIR et updateClientLogoPath.
// export const uploadClientLogo: RequestHandler = async (req, res, next) => {
//   try {
//     const clientId = req.params.id;
//     if (!clientId) {
//       return res.status(400).json({ message: "client_id manquant dans l'URL" });
//     }
//     const file = (req as any).file as Express.Multer.File | undefined;
//     if (!file) {
//       return res.status(400).json({ message: "Aucun fichier 'logo' reçu" });
//     }
//     const absolutePath = file.path;
//     let relativePath = path.relative(LOGO_BASE_DIR, absolutePath);
//     relativePath = relativePath.replace(/\\/g, "/");
//     await updateClientLogoPath(clientId, relativePath);
//     return res.status(200).json({ client_id: clientId, logo_path: relativePath });
//   } catch (e) {
//     next(e);
//   }
// };

function buildAuditContext(req: Request): AuditContext {
  const user = req.user;
  if (!user || typeof user.id !== "number") {
    throw new HttpError(401, "UNAUTHORIZED", "Authentication required");
  }

  const userAgent = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : null;
  const ip = getClientIp(req);
  const device = parseDevice(userAgent);

  const pageKey = typeof req.headers["x-page-key"] === "string" ? req.headers["x-page-key"] : null;
  const clientSessionId =
    typeof req.headers["x-client-session-id"] === "string"
      ? req.headers["x-client-session-id"]
      : typeof req.headers["x-session-id"] === "string"
        ? req.headers["x-session-id"]
        : null;

  return {
    user_id: user.id,
    ip,
    user_agent: userAgent,
    device_type: device.device_type,
    os: device.os,
    browser: device.browser,
    // Sans query string : les recherches mettent des PII en query (?q=email),
    // le contexte d'audit n'a besoin que du chemin + page_key.
    path: stripQueryFromUrl(req.originalUrl),
    page_key: pageKey,
    client_session_id: clientSessionId,
  };
}

function routeParam(req: Request, name: string): string {
  const value = req.params[name];
  if (typeof value === "string" && value.length > 0) return value;
  throw new HttpError(400, "INVALID_ROUTE_PARAM", `${name} must be a string`);
}

const clientCreationSnapshotHandlers = createCreationSnapshotHandlers({
  entityType: "client",
  documentKind: "CLIENT_CREATION_SNAPSHOT",
  parseEntityId: (req) => routeParam(req, "id"),
  // Keep the existing client read policy (including its active record semantics)
  // ahead of the archive lookup; finance fields are never used by this endpoint.
  canReadEntity: async (id) => Boolean(await svcGetClientById(id, { includeSensitiveFinance: false })),
  baseUrl: (id) => `/clients/${encodeURIComponent(id)}/creation-snapshot`,
});

export const getClientCreationSnapshot = clientCreationSnapshotHandlers.metadata;
export const previewClientCreationSnapshot = clientCreationSnapshotHandlers.preview;
export const downloadClientCreationSnapshot = clientCreationSnapshotHandlers.download;
export const printClientCreationSnapshot = clientCreationSnapshotHandlers.printIntent;

/**
 * Le code visible est généré côté serveur et immuable (ADR-0013). Toute valeur
 * non vide fournie par le client est rejetée explicitement — aucune ambiguïté,
 * pas d'écrasement silencieux. Les chaînes vides des anciens payloads restent
 * tolérées (elles signifiaient déjà « laisse le serveur générer »).
 */
function rejectClientCodeInBody(body: unknown, code: string, message: string) {
  if (!body || typeof body !== "object") return;
  const value = (body as Record<string, unknown>).client_code;
  if (typeof value === "string" && value.trim() === "") return;
  if (value === undefined || value === null) return;
  throw new HttpError(400, code, message);
}

export const getClientById: RequestHandler = async (req, res, next) => {
  try {
    const includeSensitiveFinance = canViewClientFinance(req.user?.role);
    const row = await svcGetClientById(routeParam(req, "id"), { includeSensitiveFinance });
    if (!row) {
      res.status(404).json({ message: "Client not found" });
      return;
    }
    res.json({ ...row, ...await recordHistory(req,"clients",routeParam(req, "id")) });
  } catch (e) {
    next(e);
  }
};

export const listClients: RequestHandler = async (req, res, next) => {
  try {
    const q = typeof req.query.q === "string" ? req.query.q : "";

    const limitCandidateRaw =
      typeof req.query.limit === "string"
        ? Number.parseInt(req.query.limit, 10)
        : typeof req.query.limit === "number"
          ? req.query.limit
          : NaN;

    // Défaut relevé (25 -> 2000) et plafond (100 -> 2000) pour que la liste clients
    // affiche l'intégralité du parc (191 fiches importées depuis Clipper) sans
    // pagination côté UI. Pagination = évolution ciblée si le parc dépasse ce seuil.
    const limitCandidate = Number.isFinite(limitCandidateRaw) ? limitCandidateRaw : 2000;
    const limit = Math.min(Math.max(limitCandidate, 1), 2000);

    const rows = await clientService.listClients(q, limit);
    res.json(rows);
  } catch (e) {
    next(e);
  }
};

export const listClientContacts: RequestHandler = async (req, res, next) => {
  try {
    const clientId = routeParam(req, "clientId");
    const rows = await clientService.listClientContacts(clientId, {
      includePersonalPhone: canViewClientFinance(req.user?.role),
    });
    res.json(rows);
  } catch (e) {
    next(e);
  }
};

export const postClientContact: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const clientId = routeParam(req, "clientId");
    const dto = createClientContactBodySchema.parse(req.body);
    const created = await repoCreateClientContact(clientId, dto, audit);
    res.status(201).json(created);
  } catch (e) {
    next(e);
  }
};

export const listClientAddresses: RequestHandler = async (req, res, next) => {
  try {
    const clientId = routeParam(req, "clientId");
    const rows = await svcListClientAddresses(clientId);
    res.json(rows);
  } catch (e) {
    next(e);
  }
};

const uuidHeaderRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function assertClientReadable(id: string): Promise<void> {
  if (!(await svcGetClientById(id, { includeSensitiveFinance: false }))) {
    throw new HttpError(404, "CLIENT_NOT_FOUND", "Client not found");
  }
}

function profileDocumentId(req: Request): string {
  const id = routeParam(req, "documentId");
  if (!uuidHeaderRe.test(id)) throw new HttpError(400, "INVALID_ROUTE_PARAM", "documentId must be a UUID");
  return id;
}

export const listClientOfficialDocuments: RequestHandler = async (req, res, next) => {
  try {
    const id = routeParam(req, "id");
    await assertClientReadable(id);
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    res.json(await listClientProfileDocuments(id));
  } catch (error) { next(error); }
};

export const postClientOfficialDocument: RequestHandler = async (req, res, next) => {
  try {
    const id = routeParam(req, "id");
    await assertClientReadable(id);
    const idempotencyKey = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"].trim() : "";
    if (!uuidHeaderRe.test(idempotencyKey)) {
      throw new HttpError(400, "IDEMPOTENCY_KEY_REQUIRED", "Une clé d'idempotence UUID est requise.");
    }
    const input = clientProfileDocumentRequestSchema.parse(req.body ?? {});
    res.status(201).json(await queueClientProfileDocument(id, idempotencyKey, buildAuditContext(req), input));
  } catch (error) { next(error); }
};

function sendClientOfficialPdf(download: boolean): RequestHandler {
  return async (req, res, next) => {
    try {
      const id = routeParam(req, "id");
      await assertClientReadable(id);
      const file = await readClientProfileDocument(
        id,
        profileDocumentId(req),
        buildAuditContext(req).user_id,
        download ? "AUTHORITATIVE_PDF_DOWNLOADED" : "AUTHORITATIVE_PDF_PREVIEWED"
      );
      assertAuthoritativePdfFilename(file.filename);
      setSecureDownloadHeaders(res, { filename: file.filename, mimeType: "application/pdf", download });
      res.setHeader("Content-Length", String(file.bytes.byteLength));
      res.send(file.bytes);
    } catch (error) { next(error); }
  };
}

export const previewClientOfficialDocument = sendClientOfficialPdf(false);
export const downloadClientOfficialDocument = sendClientOfficialPdf(true);

export const printClientOfficialDocument: RequestHandler = async (req, res, next) => {
  try {
    const id = routeParam(req, "id");
    await assertClientReadable(id);
    await recordClientProfilePrintIntent(id, profileDocumentId(req), buildAuditContext(req).user_id);
    res.status(204).send();
  } catch (error) { next(error); }
};

export const postClient: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    rejectClientCodeInBody(
      req.body,
      "CLIENT_CODE_READONLY",
      "Le code client est généré automatiquement par le serveur."
    );

    // Rejeu sûr (double clic / retry réseau) : même clé -> même fiche, 200.
    const idempotencyHeader = req.headers["idempotency-key"];
    const idempotencyKey = typeof idempotencyHeader === "string" ? idempotencyHeader.trim() : "";
    if (idempotencyKey && !uuidHeaderRe.test(idempotencyKey)) {
      throw new HttpError(400, "IDEMPOTENCY_KEY_INVALID", "Idempotency-Key doit être un UUID.");
    }

    const dto = createClientSchema.parse(req.body);
    const { replayed, ...created } = await repoCreateClient(dto, audit, idempotencyKey || null);
    res.status(replayed ? 200 : 201).json(created); // { client_id, client_code }
  } catch (e) {
    next(e);
  }
};

export const checkClientDuplicates: RequestHandler = async (req, res, next) => {
  try {
    const criteria = duplicateCheckSchema.parse(req.body);
    const candidates = await repoCheckDuplicates(criteria);
    res.json({ candidates });
  } catch (e) {
    next(e);
  }
};

export const patchClientPrimaryContact: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const clientId = routeParam(req, "id");
    const { contact_id } = setPrimaryContactSchema.parse(req.body);
    // Appartenance au client + affectation + audit sous une même transaction.
    await repoSetPrimaryContact(clientId, contact_id, audit);
    res.status(204).end();
  } catch (e) {
    next(e);
  }
};

export const patchClient: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const id = routeParam(req, "id");

    rejectClientCodeInBody(
      req.body,
      "CLIENT_CODE_IMMUTABLE",
      "Le code client est immuable : il ne peut pas être modifié."
    );

    // Vrai PATCH partiel : on valide avec un schéma partiel (validateurs par champ préservés),
    // puis on ne conserve que les champs RÉELLEMENT présents dans le body (les .default() du
    // schéma réinjectent des tableaux vides qu'il ne faut pas appliquer -> risque d'écrasement).
    const provided = new Set(Object.keys((req.body ?? {}) as Record<string, unknown>));
    const dto = clientPatchSchema.parse(req.body);
    const fields = new Set([...provided].filter((k) => k in dto));

    if (fields.size === 0) {
      throw new HttpError(400, "EMPTY_PATCH", "Aucun champ à mettre à jour");
    }

    await repoPatchClient(id, dto, fields, audit);

    res.status(204).end();
  } catch (e) {
    next(e);
  }
};

export const deleteClient: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const id = routeParam(req, "id");

    // Archivage logique — aucune suppression physique (voir repoDeleteClient).
    await repoDeleteClient(id, audit);
    res.status(204).end();
  } catch (e) {
    next(e);
  }
};

export const archiveClient: RequestHandler = async (req, res, next) => {
  try {
    const audit = buildAuditContext(req);
    const id = routeParam(req, "id");

    await repoArchiveClient(id, audit);
    res.status(204).end();
  } catch (e) {
    next(e);
  }
};
