import type { Request, Response, NextFunction } from "express";
import { HttpError } from "../utils/httpError";
import { ApiError } from "../utils/apiError";
import { stripQueryFromUrl } from "../utils/logPath";
import { errorFingerprint, logger, safeErrorCode, safeErrorConstraint } from "../shared/observability/logger";
import { observabilityRoute } from "./requestLogger";

// Message générique renvoyé au client pour toute erreur serveur (5xx) ou inconnue.
// CA-SEC-04 : ne jamais fuiter d'internes (message d'exception brut, nom de colonne/table,
// stack) au client. Les logs conservent les codes sûrs et une empreinte de l’erreur. Le client
// peut corréler via l'en-tête X-Request-Id (posé par requestIdMiddleware sur chaque réponse).
// Volontairement indépendant de NODE_ENV : en prod le backend tourne avec NODE_ENV=development
// (cf. /environment.appEnv), donc un gate sur NODE_ENV ne se déclencherait pas.
const GENERIC_SERVER_ERROR_MESSAGE = "Erreur serveur.";

const OF_CONSTRAINT_ERRORS = new Map([
  [
    "OF_PREPARATION_REQUIRED: terminer et valider le dossier de préparation",
    new HttpError(409, "OF_PREPARATION_REQUIRED", "Vérifiez la préparation de l’OF et sa fiche d’autocontrôle, puis validez le dossier."),
  ],
  [
    "OF_DOSSIER_REQUIRED: valider le dossier complet avant planning",
    new HttpError(409, "OF_DOSSIER_REQUIRED", "Validez le dossier complet de l’OF avant de poursuivre."),
  ],
  [
    "OF_PROGRAMMING_REQUIRED: terminer la programmation avant démarrage",
    new HttpError(409, "OF_PROGRAMMING_REQUIRED", "Terminez la programmation de l’opération avant de démarrer."),
  ],
  [
    "OF_COVERED_BY_CONSOLIDATION: utiliser l'OF producteur",
    new HttpError(409, "OF_COVERED_BY_CONSOLIDATION", "Cet OF est couvert par un regroupement. Ouvrez l’OF producteur pour poursuivre."),
  ],
]);

function mapOfConstraintError(error: unknown): HttpError | undefined {
  if (!error || typeof error !== "object" || !("code" in error) || error.code !== "23514"
    || !("message" in error) || typeof error.message !== "string") {
    return undefined;
  }
  return OF_CONSTRAINT_ERRORS.get(error.message);
}

function mapRequestBodyError(error: unknown): HttpError | undefined {
  if (!error || typeof error !== "object" || !("type" in error) || !("status" in error)) {
    return undefined;
  }
  if (error.type === "entity.parse.failed" && error.status === 400) {
    return new HttpError(400, "INVALID_JSON", "Le contenu envoyé n’est pas un JSON valide. Corrigez la saisie ou rechargez le formulaire.");
  }
  if (error.type === "entity.too.large" && error.status === 413) {
    return new HttpError(413, "REQUEST_BODY_TOO_LARGE", "Le contenu envoyé est trop volumineux. Réduisez sa taille puis réessayez.");
  }
  return undefined;
}

const REFERENCE_DATA_SQLSTATE = "P2606";
const REFERENCE_DATA_FIELDS = [
  "prerequisite_code", "ready", "definition", "unit", "period_start", "period_end",
  "source", "freshness_at", "reliability", "actual_value", "expected_value", "remediation",
] as const;

function mapReferenceDataError(error: unknown): HttpError | null {
  if (!error || typeof error !== "object" || !("code" in error) || error.code !== REFERENCE_DATA_SQLSTATE) {
    return null;
  }
  const rawDetail = "detail" in error && typeof error.detail === "string" ? error.detail : "";
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawDetail);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 20) return null;
  const prerequisites = parsed.map((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const safe: Record<string, unknown> = {};
    for (const field of REFERENCE_DATA_FIELDS) {
      if (field in entry) safe[field] = (entry as Record<string, unknown>)[field];
    }
    return typeof safe.prerequisite_code === "string" && typeof safe.remediation === "string"
      ? safe
      : null;
  });
  if (prerequisites.some((entry) => entry === null)) return null;
  return new HttpError(
    409,
    "BUSINESS_PREREQUISITES_MISSING",
    "Le flux ne peut pas démarrer : des référentiels obligatoires sont incomplets.",
    {
      prerequisites,
      suggested_action: "Corrigez les prérequis listés puis relancez la même commande idempotente.",
    }
  );
}

// Closed allowlist for operational failures where a generic 5xx would obscure
// the issue or what to do next. Values are public constants: the
// exception's own message, details, path, and stack are never reused here.
const PUBLIC_OPERATIONAL_5XX_MESSAGES = new Map<string, string>([
  ["UPLOAD_SCAN_UNAVAILABLE",
    "Le contrôle antivirus est temporairement indisponible. Réessayez plus tard.",
  ],
  ["GED_SCAN_FAILED",
    "Le verdict antivirus n'a pas pu être obtenu. Le fichier reste isolé en quarantaine ; contactez l'administrateur.",
  ],
  ["UPLOAD_STAGING_PERMISSION_FAILED",
    "La zone sécurisée de dépôt est temporairement indisponible. Réessayez plus tard ou contactez l’administrateur.",
  ],
  ["UPLOAD_CLEANUP_FAILED",
    "Le nettoyage sécurisé du fichier n’a pas pu être confirmé. Ne relancez pas l’envoi et contactez l’administrateur.",
  ],
  ["UPLOAD_COMMIT_UNCERTAIN",
    "Le résultat de l’enregistrement doit être vérifié. Ne relancez pas l’opération avant actualisation.",
  ],
  ["UPLOAD_ROLLBACK_UNCERTAIN",
    "L’annulation n’a pas pu être confirmée. Le fichier est préservé ; une vérification est requise avant toute nouvelle tentative.",
  ],
  ["GED_COMMIT_UNCERTAIN",
    "Le résultat du dépôt GED doit être vérifié. Ne relancez pas le dépôt avant actualisation.",
  ],
  ["GED_UPLOAD_COMMIT_UNCERTAIN",
    "Le résultat du dépôt GED doit être vérifié. Ne relancez pas le dépôt avant actualisation.",
  ],
  ["GED_ROLLBACK_UNCERTAIN",
    "L’annulation du dépôt GED n’a pas pu être confirmée. Le fichier est préservé ; contactez l’administrateur.",
  ],
  ["GED_BLOB_CLEANUP_UNCERTAIN",
    "Le rapprochement du fichier GED n’a pas pu être confirmé. Ne relancez pas le dépôt et contactez l’administrateur.",
  ],
  ["GED_VAULT_STAGING_CLEANUP_FAILED",
    "Le nettoyage du staging GED n’a pas pu être confirmé. Ne relancez pas le dépôt et contactez l’administrateur.",
  ],
  ["METROLOGY_COMMIT_UNCERTAIN",
    "Le résultat du dépôt métrologique doit être vérifié. Ne relancez pas l’opération avant actualisation.",
  ],
  ["METROLOGY_ROLLBACK_UNCERTAIN",
    "L’annulation du dépôt métrologique n’a pas pu être confirmée. La preuve est préservée ; contactez l’administrateur.",
  ],
  ["PO_COMMIT_UNCERTAIN",
    "Le résultat du dépôt Project Office doit être vérifié. Ne relancez pas l’opération avant actualisation.",
  ],
  ["PO_UPLOAD_COMMIT_UNCERTAIN",
    "Le résultat du dépôt Project Office doit être vérifié. Ne relancez pas l’opération avant actualisation.",
  ],
  ["PO_UPLOAD_COMMIT_NOT_APPLIED",
    "Le dépôt Project Office n’a pas été appliqué. Vous pouvez réessayer.",
  ],
  ["PO_ROLLBACK_UNCERTAIN",
    "L’annulation du dépôt Project Office n’a pas pu être confirmée. Le fichier est préservé ; contactez l’administrateur.",
  ],
  ["LIVRAISON_PDF_COMMIT_UNCERTAIN",
    "Le résultat de l’enregistrement du PDF de livraison doit être vérifié. Ne relancez pas la génération avant actualisation.",
  ],
  ["OF_COMMIT_UNCERTAIN",
    "Le résultat de l’opération OF doit être vérifié. Ne relancez pas l’opération avant actualisation.",
  ],
  ["OF_DOCUMENT_COMMIT_UNCERTAIN",
    "Le résultat de l’émission du document OF doit être vérifié. Ne relancez pas l’émission avant actualisation.",
  ],
  ["OF_ROLLBACK_UNCERTAIN",
    "L’annulation de l’opération OF n’a pas pu être confirmée. Les fichiers sont préservés ; contactez l’administrateur.",
  ],
  ["OF_DOCUMENT_COMMIT_NOT_APPLIED",
    "L’émission du document OF n’a pas été appliquée. Vous pouvez réessayer.",
  ],
  ["DEVIS_SCHEMA_NOT_READY",
    "La création de devis est temporairement indisponible : le schéma commercial doit être mis à niveau. Contactez l’administrateur avant de réessayer.",
  ],
  ["DEVIS_IDEMPOTENCY_NOT_READY",
    "La création de devis est temporairement indisponible : le registre d’idempotence doit être mis à niveau. Contactez l’administrateur avant de réessayer.",
  ],
  ["ACCESS_CONTROL_UNAVAILABLE",
    "La vérification de vos droits est temporairement indisponible. Réessayez dans quelques instants.",
  ],
  ["STATION_DEVICE_UNAVAILABLE",
    "Le registre des tablettes est temporairement indisponible. Réessayez dans quelques instants.",
  ],
  ["PRODUCTION_EXECUTION_READ_BACK_FAILED",
    "Le résultat du pointage n’a pas pu être affiché. Actualisez le dossier pour vérifier son état avant de recommencer.",
  ],
  ["STOCK_SCHEMA_UPGRADE_REQUIRED",
    "Cette opération de stock nécessite une mise à niveau ou un paramétrage. Contactez l’administrateur.",
  ],
  ["OFFICIAL_DOCUMENT_UNAVAILABLE",
    "Le document officiel est temporairement indisponible. Actualisez sa fiche dans quelques instants.",
  ],
  ["OFFICIAL_DOCUMENT_COMMIT_UNCERTAIN",
    "L’enregistrement du document n’a pas pu être confirmé. Actualisez sa fiche pour vérifier son état avant de recommencer.",
  ],
  ["SUPPLIER_EMAIL_PROVIDER_UNAVAILABLE",
    "Le service d’envoi des bons de commande fournisseur est indisponible. Contactez l’administrateur.",
  ],
  ["SUPPLIER_EMAIL_SEND_FAILED",
    "L’envoi du bon de commande fournisseur n’a pas été confirmé. Vérifiez son statut avant de relancer l’envoi.",
  ],
  ["GED_VAULT_FULL",
    "Le coffre documentaire est plein. Contactez l’administrateur avant de déposer un nouveau fichier.",
  ],
]);

const PUBLIC_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function publicOperational5xxDetails(error: unknown, code: string): Record<string, string> | undefined {
  if (!(error instanceof HttpError) || code !== "GED_SCAN_FAILED") return undefined;
  if (!error.details || typeof error.details !== "object") return undefined;
  const details = error.details as Record<string, unknown>;
  return typeof details.quarantine_id === "string"
    && PUBLIC_UUID.test(details.quarantine_id)
    && details.state === "quarantined"
    ? { quarantine_id: details.quarantine_id, state: "quarantined" }
    : undefined;
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction) {
  const mappedReferenceDataError = mapReferenceDataError(err);
  const sealedCall = err && typeof err === "object" && "code" in err && err.code === "23514" && "message" in err && err.message === "OPEN_CONTRACT_CALL_SEALED"
    ? new HttpError(409,"OPEN_CONTRACT_CALL_SEALED","Cet appel conserve ses lignes et ses conditions d’origine. Créez un nouvel appel pour une correction commerciale.") : null;
  const maintenanceSeal = err && typeof err==="object" && "code" in err && err.code==="23514" && "message" in err && typeof err.message==="string" && ["MAINTENANCE_EVIDENCE_RETAINED","MAINTENANCE_HOLD_SEALED","MAINTENANCE_RECEIPT_SEALED"].includes(err.message)
    ? new HttpError(409,err.message,"Ce justificatif ou compte rendu est conservé dans l’historique de maintenance. Déposez une nouvelle preuve pour une nouvelle décision.") : null;
  const physicalStockConflict = err && typeof err === 'object' && 'code' in err && err.code === '23514'
    && 'constraint' in err && err.constraint === 'stock_material_geometry_complete_1246'
    ? new HttpError(409, 'MATERIAL_BAR_STOCK_INCOMPLETE', 'Le mouvement a été annulé : les longueurs des barres ne correspondent pas au stock. Actualisez les barres avant de recommencer.') : null;
  const physicalQualityConflict = err && typeof err === 'object' && 'code' in err && err.code === '23514'
    && 'constraint' in err && ['stock_material_quality_complete_1246', 'stock_material_bar_quality_length_1246'].includes(String(err.constraint))
    ? new HttpError(409, 'MATERIAL_BAR_QUALITY_INCOMPLETE', 'L’opération a été annulée : vérifiez les barres dépréciées et les réservations concernées avant de recommencer.') : null;
  const handledError = mappedReferenceDataError ?? sealedCall ?? maintenanceSeal ?? physicalStockConflict
    ?? physicalQualityConflict ?? mapOfConstraintError(err) ?? mapRequestBodyError(err) ?? err;
  const isKnown = handledError instanceof HttpError || handledError instanceof ApiError;
  const status = isKnown ? handledError.status : 500;
  const code = isKnown ? handledError.code : "INTERNAL_ERROR";

  // Les erreurs connues < 500 portent un message volontaire. Une 5xx ne devient
  // actionnable que si son code figure exactement dans l'allowlist ci-dessus.
  // Même alors, le texte vient de la constante publique, jamais de l'exception.
  const operationalMessage = isKnown && status >= 500
    ? PUBLIC_OPERATIONAL_5XX_MESSAGES.get(code)
    : undefined;
  const message = isKnown && status < 500
    ? (handledError.message ?? GENERIC_SERVER_ERROR_MESSAGE)
    : (operationalMessage ?? GENERIC_SERVER_ERROR_MESSAGE);

  // Path sans query string : les recherches métier mettent des PII en query
  // (?q=email, ?siret=...) ; ni la réponse ni les logs ne doivent les rejouer.
  const safePath = stripQueryFromUrl(req.originalUrl);
  const publicDetails = handledError instanceof HttpError && status < 500
    ? handledError.details
    : publicOperational5xxDetails(handledError, code);

  // details : uniquement pour les erreurs 4xx construites volontairement (HttpError/ApiError
  // avec details explicites, ex. 409 doublon SIRET -> { client_id, company_name }). Jamais pour
  // les 5xx/erreurs inconnues (CA-SEC-04 : aucune fuite d'internes).
  const payload = {
    success: false,
    message,
    code,
    path: safePath,
    ...(operationalMessage === undefined ? {} : { public_message: true }),
    ...(typeof publicDetails !== "undefined"
      ? { details: publicDetails }
      : {}),
  };

  // Les éléments de diagnostic sont corrélés à la requête côté serveur.
  logger.error("http_request_failed", {
    http_status: status,
    error_code: code,
    failure_code: safeErrorCode(err),
    failure_constraint: safeErrorConstraint(err),
    failure_type: err instanceof Error ? err.name : "UnknownError",
    error_fingerprint: errorFingerprint(err),
    http_method: req.method,
    http_route: observabilityRoute(req),
  });

  res.status(status).json(payload);
}
