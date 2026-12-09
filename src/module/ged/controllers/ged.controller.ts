// GED centrale CERP (ADR-0037) — contrôleurs HTTP.

import type { NextFunction, Request, Response } from "express";

import { HttpError } from "../../../utils/httpError";
import { sendSecureStoredFile } from "../../../shared/uploads/secure-download";
import * as service from "../services/ged.service";
import * as revisionLinks from "../services/ged-revision-links.service";
import {
  listQuerySchema,
  reuseRevisionDocumentBodySchema,
  newVersionBodySchema,
  transitionBodySchema,
  uploadDocumentBodySchema,
  uuidParamSchema,
} from "../validators/ged.validators";

export async function listReusableRevisionDocuments(req: Request, res: Response, next: NextFunction) {
  try {
    res.json({ data: await revisionLinks.listReusableRevisionDocuments(actorFrom(req), parseUuid(req.params.revisionId, "Révision")) });
  } catch (err) { next(err); }
}

export async function reuseRevisionDocument(req: Request, res: Response, next: NextFunction) {
  try {
    const input = reuseRevisionDocumentBodySchema.safeParse(req.body);
    if (!input.success) throw new HttpError(400, "VALIDATION_ERROR", "Champs invalides.", input.error.flatten());
    res.json({ data: await revisionLinks.reuseRevisionDocument(actorFrom(req), parseUuid(req.params.id, "Document"), input.data) });
  } catch (err) { next(err); }
}

function actorFrom(req: Request): service.GedActor {
  const user = req.user;
  if (!user || typeof user.id !== "number") {
    throw new HttpError(401, "UNAUTHORIZED", "Authentification requise.");
  }
  return { id: user.id, role: (user.role as string | null) ?? null };
}

function parseUuid(value: unknown, label: string): string {
  const parsed = uuidParamSchema.safeParse(value);
  if (!parsed.success) {
    throw new HttpError(400, "VALIDATION_ERROR", `${label} invalide.`);
  }
  return parsed.data;
}

/**
 * Un multipart transporte tout en texte. Les champs sont donc reparsés ici,
 * jamais consommés bruts.
 */
function parseMultipartBody(req: Request) {
  const parsed = uploadDocumentBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    throw new HttpError(400, "VALIDATION_ERROR", "Champs invalides.", parsed.error.flatten());
  }
  return parsed.data;
}

export async function getClasses(req: Request, res: Response, next: NextFunction) {
  try {
    res.json({ data: await service.listClasses(actorFrom(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getTree(req: Request, res: Response, next: NextFunction) {
  try {
    res.json({ data: await service.getTree(actorFrom(req)) });
  } catch (err) {
    next(err);
  }
}

export async function getVaultStatus(req: Request, res: Response, next: NextFunction) {
  try {
    res.json({ data: await service.getVaultStatus(actorFrom(req)) });
  } catch (err) {
    next(err);
  }
}

export async function listQuarantine(req: Request, res: Response, next: NextFunction) {
  try {
    res.json({ data: await service.listQuarantine(actorFrom(req)) });
  } catch (err) {
    next(err);
  }
}

export async function rescanQuarantine(req: Request, res: Response, next: NextFunction) {
  try {
    const sessionId = parseUuid(req.params.sessionId, "Identifiant de quarantaine");
    res.json({ data: await service.rescanQuarantine(actorFrom(req), sessionId) });
  } catch (err) {
    next(err);
  }
}

export async function releaseQuarantine(req: Request, res: Response, next: NextFunction) {
  try {
    const sessionId = parseUuid(req.params.sessionId, "Identifiant de quarantaine");
    res.status(201).json({ data: await service.releaseQuarantine(actorFrom(req), sessionId) });
  } catch (err) {
    next(err);
  }
}

export async function deleteQuarantine(req: Request, res: Response, next: NextFunction) {
  try {
    const sessionId = parseUuid(req.params.sessionId, "Identifiant de quarantaine");
    await service.deleteQuarantine(actorFrom(req), sessionId);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
}

export async function listDocuments(req: Request, res: Response, next: NextFunction) {
  try {
    const parsed = listQuerySchema.safeParse(req.query ?? {});
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Filtres invalides.", parsed.error.flatten());
    }
    const q = parsed.data;
    const result = await service.listDocuments(actorFrom(req), {
      q: q.q ?? null,
      class_key: q.class_key ?? null,
      domain: q.domain ?? null,
      status: q.status ?? null,
      entity_type: q.entity_type ?? null,
      entity_id: q.entity_id ?? null,
      link_role: q.link_role ?? null,
      folder: q.folder,
      affaire_id: q.affaire_id,
      historical: q.historical,
      include_archived: Boolean(q.include_archived),
      page: q.page,
      page_size: q.page_size,
    });
    res.json({ data: result.items, meta: { total: result.total, page: result.page, page_size: result.page_size } });
  } catch (err) {
    next(err);
  }
}

export async function getDocument(req: Request, res: Response, next: NextFunction) {
  try {
    const id = parseUuid(req.params.id, "Identifiant de document");
    res.json({ data: await service.getDocument(actorFrom(req), id) });
  } catch (err) {
    next(err);
  }
}

export async function getDocumentHistory(req: Request, res: Response, next: NextFunction) {
  try {
    const id = parseUuid(req.params.id, "Identifiant de document");
    res.json({ data: await service.listDocumentHistory(actorFrom(req), id) });
  } catch (err) {
    next(err);
  }
}

export async function postDocument(req: Request, res: Response, next: NextFunction) {
  try {
    const body = parseMultipartBody(req);
    const link =
      body.entity_type && body.entity_id
        ? { entity_type: body.entity_type, entity_id: body.entity_id, link_role: body.link_role ?? null }
        : null;

    const detail = await service.uploadDocument(
      actorFrom(req),
      {
        class_key: body.class_key,
        title: body.title,
        description: body.description ?? null,
        change_reason: body.change_reason ?? null,
        link,
      },
      req.file
    );
    res.status(201).json({ data: detail });
  } catch (err) {
    next(err);
  }
}

export async function postDocumentVersion(req: Request, res: Response, next: NextFunction) {
  try {
    const id = parseUuid(req.params.id, "Identifiant de document");
    const parsed = newVersionBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new HttpError(400, "VALIDATION_ERROR", "Un motif de révision est requis.", parsed.error.flatten());
    }
    const detail = await service.uploadNewVersion(actorFrom(req), id, parsed.data, req.file);
    res.status(201).json({ data: detail });
  } catch (err) {
    next(err);
  }
}

function transitionHandler(
  action: (actor: service.GedActor, versionId: string, comment: string | null) => Promise<unknown>
) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const versionId = parseUuid(req.params.versionId, "Identifiant de version");
      const parsed = transitionBodySchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        throw new HttpError(400, "VALIDATION_ERROR", "Commentaire invalide.", parsed.error.flatten());
      }
      res.json({ data: await action(actorFrom(req), versionId, parsed.data.comment ?? null) });
    } catch (err) {
      next(err);
    }
  };
}

export const submitVersion = transitionHandler((a, v, c) => service.submitVersion(a, v, c));
export const approveVersion = transitionHandler((a, v, c) => service.approveVersion(a, v, c));
export const obsoleteVersion = transitionHandler((a, v, c) => service.obsoleteVersion(a, v, c));

export async function publishVersion(req: Request, res: Response, next: NextFunction) {
  try {
    const versionId = parseUuid(req.params.versionId, "Identifiant de version");
    res.json({ data: await service.publishVersion(actorFrom(req), versionId) });
  } catch (err) {
    next(err);
  }
}

export async function downloadVersion(req: Request, res: Response, next: NextFunction) {
  try {
    const versionId = parseUuid(req.params.versionId, "Identifiant de version");
    const actor = actorFrom(req);
    const result = await service.downloadVersion(actor, versionId);

    // This write is an authorization receipt, not a claimed successful
    // transfer. It is intentionally before any response byte: if durable audit
    // storage is unavailable, the private document stays unavailable.
    await service.recordVersionDownloadAuthorized(actor, result);

    // `attachment` + `nosniff` : un document n'est jamais interprété par le
    // navigateur, quel que soit son type déclaré.
    res.setHeader("X-CERP-Document-SHA256", result.sha256);
    res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
    try {
      const delivery = await sendSecureStoredFile(res, {
        filePath: result.file_path,
        allowedRoots: [result.allowed_root],
        filename: result.original_name,
        mimeType: result.mime_type,
        download: true,
        expectedSha256: result.sha256,
        integrityError: {
          status: 409,
          code: "GED_INTEGRITY",
          message: "L'intégrité du document ne peut pas être vérifiée. Le contenu ne sera pas servi.",
        },
      });
      if (delivery === "completed") {
        await service.recordVersionDownload(actor, result, "DOWNLOAD");
      }
    } catch (error) {
      if (error instanceof HttpError && error.code === "GED_INTEGRITY") {
        await service.recordVersionDownload(actor, result, "INTEGRITY_FAILURE");
      }
      throw error;
    }
  } catch (err) {
    next(err);
  }
}
