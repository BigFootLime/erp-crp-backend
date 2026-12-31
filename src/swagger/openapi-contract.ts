import crypto from "node:crypto";
import { projectWorkOperation } from "./project-work-contract";
import { COMPANY_CONTEXT_HTTP_HEADERS } from "../module/entreprises/contract/company-context-contract-v1";
import { ASSIGNABLE_USER_ROLES, PRIMARY_USER_ROLES } from "../module/auth/domain/roles";
import { deliveryAffairsOperation, deliveryAffairsSchemas } from "./delivery-affairs-contract";
import { proformaOperation, proformaSchemas } from "./proforma-contract";
import {RECEIPT_PROCESSING_ACTIONS,receiptProcessingOperation,receiptProcessingSchemas} from "./receipt-processing-contract";
import { clientCrmOperation, clientCrmSchemas } from "./client-crm-contract";
import { clientContractOperation, clientContractSchemas } from "./client-contract-contract";
import { clientContractLegacyOperation, clientContractLegacySchemas } from "./client-contract-legacy-contract";
import { clientContractForecastOperation, clientContractForecastSchemas } from "./client-contract-forecast-contract";
import { clientContractReplenishmentOperation, clientContractReplenishmentSchemas } from "./client-contract-replenishment-contract";
import { assemblyComponentOperation, assemblyComponentSchemas } from './assembly-component-contract';
import { terminalAssemblyOperation, TERMINAL_ASSEMBLY_OPERATIONS } from './terminal-assembly-contract';
import { stockValuationOperation } from './stock-valuation-contract';
import { stockValueAdjustmentOperation } from './stock-value-adjustment-contract';
import { supplierInvoiceHeaderOperation } from './supplier-invoice-header-contract';
import { materialInvoiceReconciliationOperation } from './material-invoice-reconciliation-contract';
import { supplierRecommendationOperation } from './supplier-recommendation-contract';
import { mesOperatorOperation } from "./mes-operator-contract";
import { stockLanesOperation } from './stock-lanes-contract';
import { productionReceiptLanesOperation } from './production-receipt-lanes-contract';
import { manufacturingCostBasisOperation } from './manufacturing-cost-basis-contract';
import { assemblyComponentReturnOperation, assemblyComponentReturnSchemas } from './assembly-component-return-contract';
import { metrologyDocumentsOperation } from './metrology-documents-contract';
import { nuanceLibraryOperation } from './nuance-library-contract';
import { errorResponseSchemas } from "./error-response-contract";
import { materialReferentialOperation, materialReferentialSchemas } from "./material-referential-contract";
import { ofTechnicalPreparationOperation, ofTechnicalPreparationSchemas } from "./of-technical-preparation-contract";

import {
  GENERATED_ROUTE_INVENTORY,
  GENERATED_ROUTE_SOURCE_SHA256,
  type GeneratedRouteContract,
} from "./generated-route-inventory";

type OpenApiObject = Record<string, unknown>;
type OpenApiOperation = Record<string, unknown>;
type OpenApiPathItem = Record<string, OpenApiOperation>;

const PUBLIC_ROUTE_POLICIES: Readonly<Record<string, string>> = {
  "post /intercompany/messages": "Transport entre entreprises authentifié par HMAC-SHA256 avec clé propre au pair, empreinte du message canonique, cible/environnement fixes, horodatage de 60 secondes et nonce ; traitement transactionnel de l’inbox et rejeu idempotent par identifiant et empreinte. Aucun jeton utilisateur n’est accepté comme preuve du pair.",
  "get /entreprises/sign-in-context": "Contexte minimal de connexion d'une instance entreprise active. La cible et l'environnement doivent correspondre au runtime fixe ; aucune liste d'entreprises, session ou donnée privée n'est exposée.",
  "post /entreprises/switches/exchange": "Ticket opaque de changement d'entreprise valable au plus 60 secondes, lié au profil, à la session source, à la cible et aux versions d'adhésion ; limitation IP/ticket persistée, aucun Bearer source accepté, consommation et émission de session idempotentes par la même clé.",
  "get /auth/test-registration": "Disponibilité du formulaire test, désactivé par défaut et limité à current_database()=cerp_test avec opt-in serveur.",
  "post /auth/test-registration": "Création test uniquement avec opt-in serveur, vérification de la base connectée, débit persisté, idempotence et MFA obligatoire avant première session.",
  "post /terminals/pair": "Appairage par secret temporaire aléatoire de 128 bits, à usage unique, valable quinze minutes et lié à un terminal enregistré.",
  "post /auth/activate": "Activation par jeton administratif à usage unique avec limitation de débit.",
  "post /auth/forgot-password": "Demande de récupération non révélatrice avec limitation de débit.",
  "post /auth/login": "Échange d’identifiants contre une session avec limitation de débit distribuée.",
  "post /auth/tablet-pin/login": "Connexion PIN limitée en débit, liée à un appareil Directory révocable par un secret aléatoire et verrouillée après des échecs répétés ; la MFA reste requise quand la politique du compte l’impose.",
  "post /auth/tablet-pin/pair": "Échange unique d’un code d’appairage aléatoire de 128 bits valable quinze minutes contre le secret d’une tablette neutre ; aucune identité ERP n’est exposée.",
  "post /auth/tablet-pin/qr/start": "Crée une demande d’appairage signée de cinq minutes et remet le secret de l’appareil au demandeur. Seule la demande signée figure dans le QR code.",
  "post /auth/tablet-pin/qr/status": "Indique à la tablette qui détient le secret si sa demande a été confirmée.",
  "post /auth/mfa/verify": "Vérification d’un challenge MFA signé, court, à usage unique et limité en débit avant émission de session.",
  "post /auth/reset-password": "Réinitialisation par jeton à usage unique avec limitation de débit.",
  "post /auth/account-requests": "Demande d'accès Production soumise sans session ERP, limitée par IP et par adresse e-mail ; aucun compte ni jeton n'est créé avant l'approbation SuperAdmin.",
  "get /auth/account-requests/status": "Suivi minimal d'une demande par reçu opaque présenté exclusivement dans l'en-tête Authorization ; aucune identité, rôle ou donnée du formulaire n'est exposé.",
  "post /electronic-invoicing/webhooks/{providerCode}": "Webhook prestataire authentifié par signature sur le corps brut et limité en débit.",
  "post /time-clock/device-events": "Ingestion de badge authentifiée par le token opaque aléatoire de 192 bits d’une borne active ; UID haché côté serveur et commande idempotente.",
  "post /time-clock/device-heartbeat": "Présence d’une borne authentifiée par son token opaque aléatoire de 192 bits ; aucune donnée RH n’est retournée.",
  "get /environment": "Signal public minimal de routage de base, sans secret ni donnée métier.",
  "get /openapi.json": "Contrat public de la version API déployée.",
  "get /realtime/readiness": "Signal public booléen de disponibilité temps réel, sans détail d’infrastructure.",
  "post /portal/auth/activate": "Activation par jeton portail à usage unique avec limitation de débit persistée.",
  "post /portal/auth/forgot-password": "Demande de récupération portail non révélatrice avec limitation de débit persistée.",
  "post /portal/auth/login": "Connexion portail par e-mail ou identifiant dédié, avec une session courte et une limite de débit commune au compte.",
  "post /portal/auth/reset-password": "Réinitialisation portail par jeton à usage unique avec limitation de débit persistée.",
  "post /supplier-sandbox/auth/login": "Connexion au bac à sable fournisseur, disponible uniquement en recette locale isolée.",
  "post /supplier-portal/auth/login": "Pilote fournisseur désactivé par défaut. Son ouverture hors recette locale exige les preuves et habilitations configurées chez CRP.",
  "post /supplier-portal/auth/activate": "Invitation de pilote à usage unique, expiration et consentement de politique requis.",
  "post /supplier-portal/auth/recover": "Récupération de compte de pilote avec réponse uniforme.",
  "post /supplier-portal/auth/reset": "Jeton de récupération haché à usage unique et expirant.",
  "get /supplier-portal/portal-context": "Session de pilote fournisseur dédiée, audience distincte et compte actif requis.",
  "get /supplier-portal/orders": "Session de pilote fournisseur et commandes explicitement accordées.",
  "put /supplier-portal/orders/{orderId}/lines/{lineId}/promise": "Proposition idempotente soumise aux Achats avec contrôle de version.",
};

const CLIENT_PORTAL_AUTH_OPERATIONS = new Set([
  "get /client-portal/demand",
  "get /client-portal/demand/{id}",
  "post /client-portal/demand/{id}/response",
  "post /client-portal/demand/imports",
  "post /client-portal/demand/manual",
  "post /client-portal/demand/preview",
  "post /client-portal/demand/carco",
  "get /client-portal/demand/carco",
  "get /client-portal/demand/carco/{id}/return",
  "get /portal/deliveries",
  "get /portal/commercial-overview",
  "get /portal/pieces",
  "post /portal/deliveries/{deliveryId}/receipt",
  "get /portal/deliveries/dashboard",
  "get /portal/documents",
  "post /portal/documents/{publicationId}/acknowledgements",
  "get /portal/documents/{publicationId}/download",
  "get /portal/invoices",
  "get /portal/me",
  "get /portal/orders",
]);

// This surface is physically mounted before the ERP JWT middleware because it
// uses an isolated supplier-session issuer.  It is nevertheless never a
// public business API: availability is fail-closed and the read/write routes
// require a short-lived, audience-bound supplier JWT.
const SUPPLIER_SANDBOX_SESSION_OPERATIONS = new Set([
  "get /supplier-sandbox/purchase-lines",
  "post /supplier-sandbox/promise-proposals",
]);
const SUPPLIER_SANDBOX_CREDENTIAL_OPERATIONS = new Set([
  "post /supplier-sandbox/auth/login",
]);
const SUPPLIER_PORTAL_SESSION_OPERATIONS = new Set([
  "get /supplier-portal/portal-context",
  "get /supplier-portal/orders",
  "put /supplier-portal/orders/{orderId}/lines/{lineId}/promise",
]);
const SUPPLIER_PORTAL_CREDENTIAL_OPERATIONS = new Set([
  "post /supplier-portal/auth/login",
  "post /supplier-portal/auth/activate",
  "post /supplier-portal/auth/recover",
  "post /supplier-portal/auth/reset",
]);

const IDEMPOTENT_OPERATIONS = new Set([
  "post /stock/articles/{id}/reconfigure",
  "post /admin/webhooks/subscriptions",
  "patch /admin/webhooks/subscriptions/{id}",
  "post /admin/webhooks/subscriptions/{id}/rotate-secret",
  "post /admin/webhooks/subscriptions/{id}/test",
  "post /admin/webhooks/deliveries/{id}/replay",
]);

const TERMINAL_DEVICE_OPERATIONS = new Set(["get /terminals/bootstrap", "post /terminals/identify"]);
const TERMINAL_SESSION_OPERATIONS = new Set([
  ...TERMINAL_ASSEMBLY_OPERATIONS,
  "get /terminals/cutting/worklist", "post /terminals/cutting/resolve-of",
  "get /terminals/cutting/ofs/{of_id}/operations/{operation_id}",
  "get /terminals/cutting/ofs/{of_id}/operations/{operation_id}/documents/{id}",
  "post /terminals/cutting/ofs/{of_id}/operations/{operation_id}/scan",
  "post /terminals/cutting/ofs/{of_id}/operations/{operation_id}/debits",
  "post /terminals/cutting/ofs/{of_id}/operations/{operation_id}/execution",
  "get /terminals/cutting/ofs/{of_id}/operations/{operation_id}/client-logo",
  "get /terminals/cutting/ofs/{of_id}/operations/{operation_id}/client-logo/content",
  "get /terminals/operator/ofs/{of_id}/operations/{operation_id}/client-logo",
  "get /terminals/operator/ofs/{of_id}/operations/{operation_id}/client-logo/content",
  "get /terminals/reception/processing","get /terminals/reception/{id}/lines/{lineId}/processing","get /terminals/reception/mp-articles",
  "get /terminals/reception/{id}/documents/{docId}/download",
  ...RECEIPT_PROCESSING_ACTIONS.map(action=>`post /terminals/reception/{id}/lines/{lineId}/${action}`),
  "post /terminals/reception/{id}/lines/{lineId}/stock-receipt","post /terminals/reception/{id}/lines/{lineId}/create-lot",
  "get /terminals/reception/quality/executions/{id}","get /terminals/reception/quality/instruments",
  "post /terminals/reception/quality/executions/preview","post /terminals/reception/quality/executions",
  "post /terminals/reception/quality/executions/{id}/measurements","get /terminals/reception/quality/executions/{id}/verdict-preview","post /terminals/reception/quality/executions/{id}/decision",
  "get /terminals/logistics/article-categories", "get /terminals/logistics/magasins", "get /terminals/logistics/emplacements",
  "get /terminals/reception/expected-lines", "get /terminals/reception/drafts", "get /terminals/reception/scan",
  "post /terminals/reception/grouped", "get /terminals/reception/{id}",
  "post /terminals/reception/{id}/confirm", "post /terminals/reception/{id}/documents",
  "get /terminals/procurement/ofs", "get /terminals/procurement/ofs/{id}",
  "post /terminals/procurement/ofs/{id}/configure", "post /terminals/procurement/ofs/{id}/prepare",
  "post /terminals/procurement/ofs/{id}/withdraw", "post /terminals/procurement/ofs/{id}/reconcile",
  "get /terminals/procurement/consumables/resolve", "get /terminals/procurement/consumables/{id}/supply",
  "post /terminals/procurement/consumables/{id}/replenish", "post /terminals/procurement/consumables/{id}/finish-pack",
  "get /terminals/session", "post /terminals/session/activity", "post /terminals/session/lock", "post /terminals/session/close",
  "get /terminals/operator/worklist", "get /terminals/operator/activities", "post /terminals/operator/scan",
  "get /terminals/operator/ofs/{of_id}/operations/{operation_id}",
  "get /terminals/operator/ofs/{of_id}/operations/{operation_id}/documents/{id}",
  "post /terminals/operator/ofs/{of_id}/operations/{operation_id}/handover",
  "post /terminals/operator/ofs/{of_id}/operations/{operation_id}/program/confirm",
  "post /terminals/operator/ofs/{of_id}/operations/{operation_id}/start",
  "post /terminals/operator/executions/{id}/{action}",
  "post /terminals/operator/ofs/{of_id}/operations/{operation_id}/declaration/preview",
  "post /terminals/operator/ofs/{of_id}/operations/{operation_id}/declaration/confirm",
  "post /terminals/operator/ofs/{of_id}/operations/{operation_id}/controls/{action}",
  "post /terminals/operator/ofs/{of_id}/operations/{operation_id}/controls/{id}/measurements",
  "post /terminals/operator/ofs/{of_id}/operations/{operation_id}/controls/{id}/autocontrol-capture",
  "get /terminals/operator/ofs/{of_id}/operations/{operation_id}/controls/{id}/paper-documents",
  "post /terminals/operator/ofs/{of_id}/operations/{operation_id}/controls/{id}/paper-documents",
  "get /terminals/operator/ofs/{of_id}/operations/{operation_id}/controls/{id}/paper-documents/{docId}/file",
]);

function operationKey(route: GeneratedRouteContract): string {
  return `${route.method} ${route.path}`;
}

function operationId(route: GeneratedRouteContract): string {
  const suffix = route.path
    .replace(/[{}]/g, "")
    .split("/")
    .filter(Boolean)
    .map((part) => part.replace(/[^A-Za-z0-9]+(.)?/g, (_match, next: string | undefined) => next?.toUpperCase() ?? ""))
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
  return `${route.method}${suffix || "ApiRoot"}`;
}

function tagFor(route: GeneratedRouteContract): string {
  return route.path.split("/").filter(Boolean)[0] ?? "system";
}

function pathParameters(route: GeneratedRouteContract): OpenApiObject[] {
  return [...route.path.matchAll(/\{([A-Za-z0-9_]+)\}/g)].map((match) => ({
    name: match[1],
    in: "path",
    required: true,
    schema: { type: "string", minLength: 1 },
  }));
}

function genericResponses(route: GeneratedRouteContract, authenticated = route.authenticated): OpenApiObject {
  const responses: OpenApiObject = {
    "200": {
      description: "Réponse conforme au contrat de l’opération.",
      content: { "application/json": { schema: { $ref: "#/components/schemas/ApiResponse" } } },
    },
    "400": { $ref: "#/components/responses/BadRequest" },
    "429": { $ref: "#/components/responses/RateLimited" },
    "500": { $ref: "#/components/responses/InternalError" },
  };
  if (authenticated) {
    responses["401"] = { $ref: "#/components/responses/Unauthenticated" };
    responses["403"] = { $ref: "#/components/responses/Forbidden" };
  }
  if (route.method === "post") responses["201"] = responses["200"];
  if (["post", "put", "patch", "delete"].includes(route.method)) {
    responses["409"] = { $ref: "#/components/responses/Conflict" };
    responses["422"] = { $ref: "#/components/responses/Unprocessable" };
  }
  return responses;
}

function tabletQrOperation(path: string, operation: OpenApiOperation): OpenApiOperation {
  const approvalToken = { type: "string", description: "Demande signée de cinq minutes, liée à l’environnement." };
  const deviceSecret = { type: "string", pattern: "^[a-f0-9]{64}$", description: "Secret réservé à la tablette." };
  const objectSchema = (properties: OpenApiObject) => ({
    type: "object", properties, required: Object.keys(properties), additionalProperties: false,
  });
  const json = (properties: OpenApiObject) => ({ "application/json": { schema: objectSchema(properties) } });
  const unavailable = { description: "Annuaire indisponible." };
  if (path === "/auth/tablet-pin/qr/start") return {
    ...operation,
    requestBody: undefined,
    responses: {
      "201": {
        description: "Demande temporaire créée. Inclure uniquement approvalToken dans le QR code.",
        content: json({ deviceId: { type: "string", format: "uuid" }, approvalToken, deviceSecret, expiresAt: { type: "string", format: "date-time" } }),
      },
      "429": { $ref: "#/components/responses/RateLimited" },
      "503": unavailable,
    },
  };
  const approve = path === "/auth/tablet-pin/qr/approve";
  return {
    ...operation,
    ...(approve ? {
      description: "Enregistre et audite la tablette avec une session superadministrateur de l’environnement. Une confirmation répétée est sans effet.",
      "x-cerp-idempotency": "inherent",
    } : {}),
    requestBody: { required: true, content: json(approve
      ? { approvalToken, name: { type: "string", minLength: 1, maxLength: 80 } }
      : { approvalToken, deviceSecret }) },
    responses: {
      ...(approve ? {
        "204": { description: "Tablette autorisée." },
        "401": { $ref: "#/components/responses/Unauthenticated" },
        "403": { $ref: "#/components/responses/Forbidden" },
      } : {
        "200": { description: "État de la demande d’appairage.", content: json({ approved: { type: "boolean" } }) },
        "429": { $ref: "#/components/responses/RateLimited" },
      }),
      "400": { $ref: "#/components/responses/BadRequest" },
      "410": { description: "Demande inactive dans cet environnement." },
      "503": unavailable,
    },
  };
}

function generatedOperation(route: GeneratedRouteContract): OpenApiOperation {
  const key = operationKey(route);
  const publicReason = PUBLIC_ROUTE_POLICIES[key];
  const providerSigned = key === "post /electronic-invoicing/webhooks/{providerCode}";
  const intercompanySigned = key === "post /intercompany/messages";
  const clientPortalAuthenticated = CLIENT_PORTAL_AUTH_OPERATIONS.has(key);
  const supplierSandboxSession = SUPPLIER_SANDBOX_SESSION_OPERATIONS.has(key);
  const supplierSandboxCredentialExchange = SUPPLIER_SANDBOX_CREDENTIAL_OPERATIONS.has(key);
  const supplierPortalSession = SUPPLIER_PORTAL_SESSION_OPERATIONS.has(key);
  const supplierPortalCredentialExchange = SUPPLIER_PORTAL_CREDENTIAL_OPERATIONS.has(key);
  const terminalSession = TERMINAL_SESSION_OPERATIONS.has(key);
  const terminalDevice = TERMINAL_DEVICE_OPERATIONS.has(key) || terminalSession;
  const idempotent = IDEMPOTENT_OPERATIONS.has(key);
  const parameters = pathParameters(route);
  if (intercompanySigned) {
    for (const suffix of ["Source", "Destination", "Environment", "Time", "Nonce"]) {
      parameters.push({ name: `X-CERP-Intercompany-${suffix}`, in: "header", required: true, schema: { type: "string" } });
    }
  }
  if (idempotent) parameters.push({ $ref: "#/components/parameters/IdempotencyKey" });
  if (key === "get /stock/analytics/alerts") {
    parameters.push({
      name: "kind", in: "query", required: true,
      schema: { type: "string", enum: ["OUT_OF_STOCK", "BELOW_MINIMUM", "HELD_LOT"] },
      description: "Une ligne par article et emplacement sous le minimum, ou une ligne par lot à contrôler. Les compteurs de /stock/analytics emploient le même périmètre.",
    }, {
      name: "magasin_id", in: "query", required: false, schema: { type: "string", format: "uuid" },
    }, {
      name: "page", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 1000000, default: 1 },
    }, {
      name: "pageSize", in: "query", required: false, schema: { type: "integer", minimum: 1, maximum: 100, default: 20 },
    });
  }
  if (key === "get /stock/reservations") {
    parameters.push({
      name: "at_risk", in: "query", required: false, schema: { type: "boolean", default: false },
      description: "Réservations actives avec un solde et une échéance sous sept jours ou un stock physique insuffisant. Chaque ligne précise qty_remaining, unit_code et risk_reason (EXPIRED, EXPIRING, STOCK ou null).",
    }, {
      name: "magasin_id", in: "query", required: false, schema: { type: "string", format: "uuid" },
      description: "Magasin de l’emplacement de la réservation.",
    });
  }
  if (key === "get /stock/movements") {
    for (const name of ["from", "to"]) {
      parameters.push({
        name, in: "query", required: false, schema: { type: "string" },
        description: "Jour inclus à Paris ou instant ISO avec fuseau. Chaque ligne précise unit_code lorsque l’unité de stock est connue.",
      });
    }
  }
  if (key === "get /stock/analytics") {
    parameters.push({
      name: "with_units", in: "query", required: false, schema: { type: "boolean", default: false },
      description: "Ajoute units.groups par unité physique de position. Chaque groupe donne unit_id, unit_code, la position actuelle ou null, net_by_date et les huit premiers articles. incomplete_positions et incomplete_movements signalent les données non attribuables.",
    }, {
      name: "magasin_id", in: "query", required: false, schema: { type: "string", format: "uuid" },
      description: "Magasin des positions et des flux.",
    });
    for (const name of ["from", "to"]) {
      parameters.push({
        name, in: "query", required: false, schema: { type: "string" },
        description: "Flux uniquement. Jour inclus à Paris avec with_units, ou instant ISO avec fuseau.",
      });
    }
  }
  if (key === "get /commandes") {
    parameters.push({
      name: "with_delivery_progress", in: "query", required: false, schema: { type: "boolean", default: false },
      description: "Ajoute delivery_progress à chaque commande de la page. remaining contient le reste par unité après expéditions, quantity est un décimal en texte. next_due_date est la prochaine date promise ouverte, ou null. Une ventilation incomplète donne delivery_progress à null.",
    });
    parameters.push({
      name: "statuts", in: "query", schema: { type: "string", maxLength: 512 },
      description: "Liste de statuts de workflow séparés par des virgules. Appliquée au total et aux lignes avant pagination, en plus du filtre statut si présent. La réponse confirme la liste par applied_statuts.",
      example: "ATTENTE_TECHNIQUE,ATTENTE_STOCK,ATTENTE_OF,ATTENTE_PLANNING",
    });
  }
  const operation: OpenApiOperation = {
    tags: [tagFor(route)],
    summary: `${route.method.toUpperCase()} ${route.path}`,
    operationId: operationId(route),
    parameters,
    responses: genericResponses(route, route.authenticated || clientPortalAuthenticated || supplierSandboxSession || supplierSandboxCredentialExchange || supplierPortalSession || supplierPortalCredentialExchange || terminalDevice || intercompanySigned),
    security: terminalSession ? [{terminalDevice:[], terminalSession:[]}]
      : terminalDevice ? [{terminalDevice:[]}]
      : intercompanySigned ? [{intercompanySignature:[]}]
      : route.authenticated
      ? [{ bearerAuth: [] }]
      : clientPortalAuthenticated
        ? [{ clientPortalBearerAuth: [] }]
      : supplierSandboxSession
        ? [{ supplierSandboxBearerAuth: [] }]
      : supplierPortalSession
        ? [{ supplierPortalBearerAuth: [] }]
      : providerSigned
        ? [{ providerSignature: [] }]
        : [],
    "x-cerp-source": route.source,
    "x-cerp-authentication": terminalSession ? "Appareil appairé + session PIN active liée à cet appareil + compte et droits vérifiés"
      : terminalDevice ? "Secret d’appareil appairé et non révoqué"
      : intercompanySigned ? "HMAC-SHA256 du pair + message canonique + cible/environnement fixes + fenêtre de 60 secondes"
      : route.authenticated
      ? "JWT Bearer + compte actif"
      : clientPortalAuthenticated
        ? "JWT Bearer portail + compte client actif + session_epoch"
        : supplierSandboxSession
          ? "JWT Bearer fournisseur court, audience cerp-supplier-sandbox, compte actif et session_epoch"
          : supplierSandboxCredentialExchange
            ? "Échange d’identifiants uniquement dans le bac à sable local opt-in ; indisponible (404) hors recette isolée"
            : supplierPortalSession
              ? "JWT Bearer fournisseur de pilote, audience dédiée, compte actif et session_epoch"
              : supplierPortalCredentialExchange
                ? "Échange limité au pilote autorisé, indisponible (404) si le pilote est fermé"
        : providerSigned
          ? "signature prestataire"
          : "public contrôlé",
    "x-cerp-rbac": intercompanySigned ? ["configuredPeerScope", "fixedCompanyEnvironmentScope", "transactionalInboxIdentity"]
      : terminalDevice ? ["terminalDeviceScope", ...(terminalSession ? ["terminalSessionScope", "terminalKindScope"] : [])]
      : clientPortalAuthenticated ? ["clientPortalTenantBoundary", ...route.rbac]
      : supplierSandboxSession ? ["supplierSandboxTenantBoundary", "supplierSandboxLocalOnly", ...route.rbac]
      : supplierPortalSession ? ["supplierPortalTenantBoundary", "supplierPortalPilotOnly", ...route.rbac]
      : route.rbac.length > 0
      ? [...route.rbac]
      : route.authenticated
        ? ["moduleAccessGate"]
        : supplierSandboxCredentialExchange
          ? ["supplierSandboxLocalOnly", "credentialExchange"]
          : [],
    "x-cerp-rate-limit-policy": route.middleware.filter((name) => /RateLimit/i.test(name)),
    "x-cerp-idempotency": idempotent ? "required" : "not-declared",
    ...(publicReason ? { "x-cerp-public-reason": publicReason } : {}),
  };
  if (["post", "put", "patch"].includes(route.method)) {
    const multipart = route.middleware.some((name) => /\.single\(|\.array\(|\.fields\(/.test(name));
    operation.requestBody = {
      required: false,
      content: {
        [multipart ? "multipart/form-data" : "application/json"]: {
          schema: multipart
            ? { type: "object", additionalProperties: true }
            : { $ref: "#/components/schemas/ApiRequest" },
        },
      },
    };
  }
  if (key === "post /replenishment-proposals/{id}/validate") {
    operation.summary = "Confirmer la proposition de réapprovisionnement";
    operation.description = "Renvoyer la révision du calcul avec le tarif choisi. En cas de conflit 409 REPLENISHMENT_PREVIEW_CHANGED, relire la proposition.";
    operation.requestBody = { required: true, content: { "application/json": { schema: {
      type: "object", required: ["catalogue_id", "expected_version", "idempotency_key"], additionalProperties: false,
      properties: {
        catalogue_id: { type: "string", format: "uuid" },
        expected_version: { type: "integer", minimum: 1 },
        expected_calculation: { type: "string", pattern: "^[0-9a-f]{64}$", description: "Révision de l’aperçu validé." },
        idempotency_key: { type: "string", minLength: 8, maxLength: 200 },
      },
    } } } };
  }
  if (key === "post /commandes-fournisseurs/material-purchasing/rfqs/{id}/award") {
    const uuid = { type: "string", format: "uuid" };
    operation.summary = "Attribuer les paliers au fournisseur";
    operation.description = "expectedOffers reprend exactement les paliers sélectionnés, leurs prix et leurs dates. Le conflit 409 MATERIAL_RFQ_TERMS_CHANGED impose de relire l’offre.";
    operation.requestBody = { required: true, content: { "application/json": { schema: {
      type: "object", required: ["supplierId", "tierIds"], additionalProperties: false,
      properties: {
        supplierId: uuid,
        tierIds: { type: "array", minItems: 1, maxItems: 100, uniqueItems: true, items: uuid },
        expectedOffers: { type: "array", minItems: 1, maxItems: 100, items: {
          type: "object", additionalProperties: false, required: ["tierId", "price", "deliveryDate"],
          properties: { tierId: uuid, price: { type: "number", minimum: 0, maximum: 999_999_999 },
            deliveryDate: { type: "string", format: "date" } },
        } },
      },
    } } } };
  }
  if (key === "post /time-clock/kilometers") {
    operation.summary = "Enregistrer un trajet personnel";
    operation.description = "Fournir request_id pour reprendre le même envoi. Le serveur rattache le trajet au salarié connecté. À contenu et état identiques, la réponse reprend le trajet existant. Un conflit de reprise renvoie 409. L’envoi pour validation exige un véhicule actif.";
    operation["x-cerp-idempotency"] = "optional-body-key";
    const reference = { type: "integer", minimum: 1, nullable: true };
    const location = { type: "string", maxLength: 300, nullable: true };
    const odometer = { type: "number", minimum: 0, maximum: 9999999, nullable: true, description: "Une décimale au maximum avec request_id." };
    operation.requestBody = { required: true, content: { "application/json": { schema: {
      type: "object", additionalProperties: false, required: ["date"],
      properties: {
        request_id: { type: "string", format: "uuid", description: "UUID v4 unique par nouvelle déclaration." },
        date: { type: "string", format: "date" },
        type: { type: "string", enum: ["MISSION", "CLIENT", "FOURNISSEUR", "LIVRAISON", "AUTRE"], default: "MISSION" },
        vehicle_id: { type: "string", format: "uuid", nullable: true, description: "Obligatoire si submit vaut true." },
        start_location: location, end_location: location, start_odometer: odometer, end_odometer: odometer,
        distance_km: { type: "number", minimum: 0, maximum: 100000, default: 0, description: "L’écart de compteurs prime si les deux sont saisis." },
        affaire_id: reference, client_id: reference, fournisseur_id: reference,
        submit: { type: "boolean", default: false },
      },
    } } } };
  }
  if (key === "patch /time-clock/kilometers/{id}/submit") {
    operation.summary = "Envoyer son brouillon au responsable";
    operation.description = "Le véhicule peut être complété à l’envoi. Un choix absent renvoie 422. Un remplacement ou une nouvelle soumission renvoie 409.";
    operation.requestBody = { required: false, content: { "application/json": { schema: {
      type: "object", additionalProperties: false, properties: {
        vehicle_id: { type: "string", format: "uuid", description: "Véhicule actif à ajouter au brouillon ou confirmation du véhicule déjà choisi." },
      },
    } } } };
  }
  if (key === "get /time-clock/kilometers/team") {
    operation.summary = "Consulter les trajets de son périmètre";
    operation.description = "Les 500 derniers trajets indiquent le matricule et is_own. Le responsable ne peut ni accepter ni refuser ses propres trajets.";
    parameters.push({ name: "status", in: "query", required: false, schema: { type: "string", enum: ["DRAFT", "SUBMITTED", "VALIDATED", "REJECTED"] } });
  }
  if (key === "post /admin/reference-data/imports" || key === "post /admin/reference-data/changes") {
    operation.summary = "Soumettre une proposition de référentiel";
    operation.description = "Renvoyer le snapshot_sha256 de la comparaison dans expected_snapshot_sha256. Une source modifiée donne 409 REFERENCE_SNAPSHOT_STALE. Le même auteur peut reprendre sa demande à contenu identique avec la même clé. La décision et l’application restent distinctes.";
    operation["x-cerp-idempotency"] = "required-body-key";
    operation.requestBody = { required: true, content: { "application/json": { schema: {
      type: "object", additionalProperties: false,
      required: ["idempotency_key", "effective_from", "source", "reason", "reliability", "changes"],
      properties: {
        idempotency_key: { type: "string", minLength: 8, maxLength: 120, pattern: "^[A-Za-z0-9._:-]+$" },
        expected_snapshot_sha256: { type: "string", pattern: "^[a-f0-9]{64}$" },
        expected_sources: { type: "array", minItems: 1, maxItems: 200, items: {
          type: "object", required: ["record_label"], additionalProperties: false,
          properties: { record_label: { type: "string", minLength: 1, maxLength: 4000 },
            record_unit: { type: "string", maxLength: 100, nullable: true } },
        } },
        effective_from: { type: "string", format: "date" },
        effective_to: { type: "string", nullable: true, format: "date" },
        reason: { type: "string", minLength: 5, maxLength: 2000 },
        source: { type: "string", minLength: 3, maxLength: 500 },
        reliability: { type: "string", enum: ["DECLARED", "VERIFIED"] },
        changes: { type: "array", minItems: 1, maxItems: 200, items: {
          type: "object", required: ["dataset_code", "record_key", "value"], additionalProperties: false,
          properties: {
            dataset_code: { type: "string", enum: ["HOURLY_RATES", "PRODUCTION_CALENDARS", "MATERIAL_COSTS", "UNIT_CONVERSIONS", "SUPPLIER_LEAD_TIMES", "STOCK_VALUATION"] },
            record_key: { type: "string" }, value: { type: "object", additionalProperties: true },
          },
        } },
      },
    } } } };
  }
  if (key === "post /receptions/{id}/documents" || key === "post /terminals/reception/{id}/documents") {
    operation.summary = "Déposer les justificatifs d’une réception";
    operation.description = "Avec uploadKey, envoyer un fichier par requête. Seul le même utilisateur peut reprendre le même dépôt. Une reprise renvoie la référence active déjà enregistrée. Un fichier retiré ou une demande différente donne un conflit 409. Sans cette clé, le dépôt multiple historique reste disponible.";
    operation["x-cerp-idempotency"] = "optional-body-key";
    operation.requestBody = { required: true, content: { "multipart/form-data": { schema: {
      type: "object", required: ["document_type", "documents[]"], properties: {
        document_type: { type: "string", enum: ["BON_LIVRAISON", "CERTIFICAT_MATIERE", "AUTRE"] },
        uploadKey: { type: "string", format: "uuid" },
        "documents[]": {type:"array", minItems:1, items:{type:"string", format:"binary"}},
        label: {type:"string", minLength:1, maxLength:200},
        commentaire: {type:"string", minLength:1, maxLength:5000},
        reception_line_id: {type:"string",format:"uuid"},
      },
    } } } };
  }
  if (key === "get /stock/articles/{id}/reconfiguration-impact") {
    operation.summary = "Relire les conséquences d’un remplacement avant confirmation";
    operation.description = "Exige la lecture du stock et l’écriture des articles. Renvoie la version de la source, son état, le droit d’archivage, le nombre de pièces concernées, de brouillons à créer et d’indices modifiables. Les références historiques entrent uniquement dans le contrôle de changement d’unité. Lecture sans réservation ni nouveau code. La commande vérifie de nouveau la source et les droits.";
  }
  if (key === "post /stock/articles/{id}/reconfigure") {
    operation.summary = "Reconfigurer un article et choisir l'application aux pièces techniques";
    operation.description = "Commande atomique et idempotente : REPLACE_ALL remplace les liens modifiables et prépare des brouillons pour les versions applicables ; ARCHIVE_OLD archive la source en préservant ses références ; KEEP_BOTH conserve les deux articles. Coûts masqués selon les droits. Droits d'archivage et de gestion fournisseur vérifiés selon le contenu. Les contrats article et finish réutilisent respectivement createArticleSchema et stockArticleFinishConfirmBodySchema. Aucune réécriture des versions obsolètes, OF, documents ou stocks existants.";
    operation.requestBody = { required: true, content: { "application/json": { schema: {
      type: "object", additionalProperties: false, required: ["expected_row_version", "action"],
      properties: {
        expected_row_version: { type: "integer", minimum: 1 },
        action: { type: "string", enum: ["REPLACE_ALL", "ARCHIVE_OLD", "KEEP_BOTH"] },
        article: { type: "object", required: ["article_category", "family_code"], additionalProperties: true,
          description: "Configuration complète conforme au contrat de création Article ; code attribué par le serveur.",
          properties: { article_category: { type: "string", enum: ["matiere", "achat"] }, family_code: { type: "string", minLength: 1, maxLength: 40 }, article_matiere: { type: "object" }, subcontract_definition: { type: "object" } } },
        finish: { type: "object", required: ["piece_technique_id", "piece_technique_version_id", "finish_revision_id", "decision", "preview_hash", "spec_fingerprint"],
          description: "Confirmation conforme au contrat stockArticleFinishConfirmBodySchema, avec les empreintes de l'aperçu serveur.", additionalProperties: true },
      },
      oneOf: [{ required: ["article"], not: { required: ["finish"] } }, { required: ["finish"], not: { required: ["article"] } }],
    } } } };
  }
  if (key === "get /auth/tablet-pin/release") return {
    ...operation,
    description: "Guide Tablettes, superadministrateur de l’environnement. Lit la version et le lien du manifeste Android public, sans session externe ni corps de requête.",
    responses: {
      "200": { description: "Lien de la version publiée contrôlé.", content: { "application/json": {
        schema: { type: "object", required: ["version", "url"], additionalProperties: false,
          properties: { version: {type: "string", example: "2.1.2"}, url: {type: "string", format: "uri"} } },
      } } },
      "401": { $ref: "#/components/responses/Unauthenticated" },
      "403": { $ref: "#/components/responses/Forbidden" },
      "503": { description: "Manifeste absent, inaccessible ou incohérent.", content: { "application/json": {
        schema: { type: "object", required: ["code", "message"], properties: {
          code: { type: "string", enum: ["TABLET_RELEASE_UNAVAILABLE"] }, message: {type: "string"},
        } },
      } } },
    },
  }
  if (route.path.startsWith("/project-office/")) return projectWorkOperation(key, operation);
  const mesOperation = mesOperatorOperation(key,operation);
  if (mesOperation !== operation) return mesOperation;
  if (route.path.startsWith("/auth/tablet-pin/qr/")) return tabletQrOperation(route.path, operation);
  if (route.path.startsWith("/stock/matiere-nuances")) return nuanceLibraryOperation(key, materialReferentialOperation(key, operation));
  if (route.path.startsWith("/stock/matiere-etats") || route.path.startsWith("/stock/matiere-sous-etats") || route.path === "/stock/matiere-referential-capabilities") return materialReferentialOperation(key, operation);
  if (route.path.startsWith("/production/ofs/{id}/technical-preparation")) return ofTechnicalPreparationOperation(key, operation);
  if (route.path.startsWith("/entreprises")) return companyOperation(key, operation);
  const enriched = supplierRecommendationOperation(key,materialInvoiceReconciliationOperation(key,supplierInvoiceHeaderOperation(key,stockValueAdjustmentOperation(key, manufacturingCostBasisOperation(key, stockValuationOperation(key, terminalAssemblyOperation(key, assemblyComponentReturnOperation(key, assemblyComponentOperation(key, clientCrmOperation(key, receiptProcessingOperation(key,webhookOperation(key, operation))))))))))));
  return metrologyDocumentsOperation(key, accountRequestOperation(key, proformaOperation(key,clientContractReplenishmentOperation(key, clientContractForecastOperation(key, clientContractLegacyOperation(key, deliveryAffairsOperation(key, clientContractOperation(key, productionReceiptLanesOperation(key, stockLanesOperation(key, enriched))))))))));
}

function companyOperation(key: string, operation: OpenApiOperation): OpenApiOperation {
  const signInContext = key === "get /entreprises/sign-in-context";
  const exchange = key === "post /entreprises/switches/exchange";
  const createSwitch = key === "post /entreprises/switches";
  const parameters = Array.isArray(operation.parameters) ? operation.parameters : [];
  const result: OpenApiOperation = {
    ...operation,
    tags: ["entreprises"],
    parameters: [...parameters,
      { name: COMPANY_CONTEXT_HTTP_HEADERS.company, in: "header", required: exchange, schema: { type: "string", format: "uuid" }, description: "Entreprise active, recoupée avec le runtime fixe et l'adhésion Directory. Requise sur les requêtes protégées en mode multi-entreprises, facultative pour la découverte initiale." },
      { name: COMPANY_CONTEXT_HTTP_HEADERS.environment, in: "header", required: exchange, schema: { type: "string", enum: ["cerp_prod", "cerp_test"] }, description: "Environnement indépendant de l'entreprise ; jamais une URL ou une connexion SQL." },
    ],
    "x-cerp-rbac": signInContext ? ["fixedCompanyRuntime", "activeCompanyInstance"] : exchange ? ["shortLivedCompanySwitchTicket", "fixedCompanyRuntime", "liveSourceAndTargetMembership"] : key.includes("/admin/") ? ["liveDirectoryOwner", "recentMfa", "fixedCompanyRuntime"] : ["liveDirectorySession", "activeCompanyMembership", "fixedCompanyRuntime"],
    responses: { ...operation.responses as OpenApiObject, ...(signInContext ? {} : { "401": { $ref: "#/components/responses/Unauthenticated" } }), "403": { $ref: "#/components/responses/Forbidden" }, "503": { description: "Annuaire, contexte entreprise ou instance non disponible ; aucun repli vers une autre entreprise." } },
  };
  if (exchange || createSwitch) result.requestBody = {
    required: true,
    content: { "application/json": { schema: {
      type: "object", additionalProperties: false,
      required: exchange ? ["ticket", "key"] : ["target_company_id", "key"],
      properties: { key: { type: "string", format: "uuid", description: "Conserver la même clé lors d'un réessai après une réponse réseau ambiguë." }, ...(exchange ? { ticket: { type: "string", pattern: "^[a-f0-9]{64}$" } } : { target_company_id: { type: "string", format: "uuid" } }) },
    } } },
  };
  if (exchange) result["x-cerp-authentication"] = "Ticket opaque à cible fixe, sans en-tête Authorization source";
  if (signInContext) result["x-cerp-authentication"] = "Public : l'instance fixe confirme uniquement sa propre société active ; les en-têtes de cible sont facultatifs et, s'ils sont fournis, doivent correspondre au runtime.";
  if (exchange || createSwitch) result["x-cerp-idempotency"] = "required-body-key";
  return result;
}

function accountRequestOperation(key: string, operation: OpenApiOperation): OpenApiOperation {
  const existingParameters = Array.isArray(operation.parameters) ? operation.parameters : [];
  const productionDatabase = {
    name: "X-CERP-Database",
    in: "header",
    required: true,
    schema: { type: "string", enum: ["cerp_prod"] },
    description: "La demande et son suivi sont exclusivement rattachés au site Production.",
  };
  if (key === "post /auth/account-requests") {
    return {
      ...operation,
      parameters: [...existingParameters, productionDatabase],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/AccountRequestSubmit" } } } },
      responses: {
        ...operation.responses as OpenApiObject,
        "202": jsonSchemaResponse("Demande placée en attente ; conserver le reçu opaque hors ligne.", "#/components/schemas/AccountRequestReceipt"),
      },
    };
  }
  if (key === "get /auth/account-requests/status") {
    return {
      ...operation,
      parameters: [...existingParameters, productionDatabase, {
        name: "Authorization",
        in: "header",
        required: true,
        schema: { type: "string", pattern: "^Account-Request-Receipt [A-Za-z0-9_-]{43}$" },
        description: "Reçu opaque retourné lors de la soumission. Ce n'est pas un jeton Bearer ni une session ERP.",
      }],
      responses: { ...operation.responses as OpenApiObject, "200": jsonSchemaResponse("État minimal de la demande.", "#/components/schemas/AccountRequestStatus") },
    };
  }
  if (key === "get /admin/account-requests") {
    return { ...operation, responses: { ...operation.responses as OpenApiObject, "200": jsonSchemaResponse("Demandes administrables non expurgées.", "#/components/schemas/AccountRequestList") } };
  }
  if (key === "post /admin/account-requests/{id}/approve") {
    return {
      ...operation,
      parameters: [...existingParameters, { $ref: "#/components/parameters/IdempotencyKey" }],
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/AccountRequestApproval" } } } },
      responses: { ...operation.responses as OpenApiObject, "201": jsonSchemaResponse("Approbation et activation locale terminées, ou résultat terminal d'un rejeu.", "#/components/schemas/AccountRequestDecision") },
    };
  }
  if (key === "post /admin/account-requests/{id}/reject" || key === "delete /admin/account-requests/{id}") {
    return { ...operation, parameters: [...existingParameters, { $ref: "#/components/parameters/IdempotencyKey" }] };
  }
  return operation;
}

function jsonSchemaResponse(description: string, schemaRef: string): OpenApiObject {
  return {
    description,
    content: { "application/json": { schema: { $ref: schemaRef } } },
  };
}

function webhookOperation(key: string, operation: OpenApiOperation): OpenApiOperation {
  const success = (operation.responses ?? {}) as OpenApiObject;
  const withErrors = (responses: OpenApiObject): OpenApiObject => ({
    ...responses,
    "400": success["400"],
    "401": success["401"],
    "403": success["403"],
    "409": success["409"],
    "422": success["422"],
    "429": success["429"],
    "500": success["500"],
  });
  if (key === "get /admin/webhooks/subscriptions") {
    return { ...operation, responses: withErrors({ "200": jsonSchemaResponse("Abonnements webhook.", "#/components/schemas/WebhookSubscriptionList") }) };
  }
  if (key === "get /admin/webhooks/subscriptions/{id}") {
    return { ...operation, responses: withErrors({ "200": jsonSchemaResponse("Abonnement webhook.", "#/components/schemas/WebhookSubscription") }) };
  }
  if (key === "post /admin/webhooks/subscriptions") {
    return {
      ...operation,
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/WebhookCreateRequest" } } } },
      responses: withErrors({
        "200": jsonSchemaResponse("Rejeu idempotent de la création.", "#/components/schemas/WebhookSecretResult"),
        "201": jsonSchemaResponse("Abonnement créé ; le secret n'est retourné qu'ici.", "#/components/schemas/WebhookSecretResult"),
      }),
    };
  }
  if (key === "patch /admin/webhooks/subscriptions/{id}") {
    return {
      ...operation,
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/WebhookPatchRequest" } } } },
      responses: withErrors({ "200": jsonSchemaResponse("Abonnement modifié.", "#/components/schemas/WebhookSubscriptionMutationResult") }),
    };
  }
  if (key === "post /admin/webhooks/subscriptions/{id}/rotate-secret") {
    return {
      ...operation,
      requestBody: { required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/WebhookRotateRequest" } } } },
      responses: withErrors({ "200": jsonSchemaResponse("Secret tourné ou résultat idempotent identique.", "#/components/schemas/WebhookSecretResult") }),
    };
  }
  if (key === "post /admin/webhooks/subscriptions/{id}/test" || key === "post /admin/webhooks/deliveries/{id}/replay") {
    return {
      ...operation,
      requestBody: undefined,
      responses: withErrors({
        "200": jsonSchemaResponse("Rejeu idempotent de la commande.", "#/components/schemas/WebhookDeliveryMutationResult"),
        "202": jsonSchemaResponse("Livraison mise en file.", "#/components/schemas/WebhookDeliveryMutationResult"),
      }),
    };
  }
  if (key === "get /admin/webhooks/deliveries") {
    return { ...operation, responses: withErrors({ "200": jsonSchemaResponse("Livraisons récentes.", "#/components/schemas/WebhookDeliveryList") }) };
  }
  return operation;
}

function legacyPathOperation(legacy: OpenApiObject, route: GeneratedRouteContract): OpenApiOperation | null {
  const paths = legacy.paths;
  if (!paths || typeof paths !== "object" || Array.isArray(paths)) return null;
  const pathItem = (paths as Record<string, unknown>)[route.path];
  if (!pathItem || typeof pathItem !== "object" || Array.isArray(pathItem)) return null;
  const operation = (pathItem as Record<string, unknown>)[route.method];
  return operation && typeof operation === "object" && !Array.isArray(operation)
    ? operation as OpenApiOperation
    : null;
}

type SchemaFidelity = "precise" | "partial" | "generic" | "unknown" | "not_applicable";

function mergeSchemaFidelity(values: readonly SchemaFidelity[]): SchemaFidelity {
  if (values.length === 0) return "unknown";
  if (values.includes("unknown")) return "unknown";
  if (values.includes("generic")) return "generic";
  if (values.includes("partial")) return "partial";
  return "precise";
}

function schemaFidelity(value: unknown, schemas: OpenApiObject, seen = new Set<string>()): SchemaFidelity {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "unknown";
  const schema = value as OpenApiObject;
  const hasRuntimeNormalizationLimitation = Array.isArray(schema["x-cerp-schema-fidelity-limitations"])
    && (schema["x-cerp-schema-fidelity-limitations"] as unknown[]).includes("runtime_normalization");
  const reference = schema.$ref;
  if (typeof reference === "string") {
    const prefix = "#/components/schemas/";
    if (!reference.startsWith(prefix)) return "unknown";
    const name = reference.slice(prefix.length);
    if (name === "ApiRequest" || name === "ApiResponse") return "generic";
    if (seen.has(name)) return "unknown";
    const target = schemas[name];
    if (!target) return "unknown";
    const next = new Set(seen);
    next.add(name);
    return schemaFidelity(target, schemas, next);
  }
  const nested: SchemaFidelity[] = [];
  const properties = schema.properties;
  const propertyValues = properties && typeof properties === "object" && !Array.isArray(properties)
    ? Object.values(properties as OpenApiObject)
    : [];
  if (propertyValues.length > 0) {
    nested.push(...propertyValues.map((item) => schemaFidelity(item, schemas, seen)));
  }
  if (schema.items !== undefined) nested.push(schemaFidelity(schema.items, schemas, seen));
  for (const key of ["allOf", "anyOf", "oneOf"] as const) {
    const branches = schema[key];
    if (Array.isArray(branches)) nested.push(...branches.map((item) => schemaFidelity(item, schemas, seen)));
  }
  if (schema.not !== undefined) nested.push(schemaFidelity(schema.not, schemas, seen));
  const objectLike = schema.type === "object" || propertyValues.length > 0 || schema.additionalProperties !== undefined;
  const additionalProperties = schema.additionalProperties;
  if (objectLike && additionalProperties === undefined) nested.push("generic");
  if (additionalProperties === true) nested.push("generic");
  if (additionalProperties && typeof additionalProperties === "object" && !Array.isArray(additionalProperties)) {
    nested.push(schemaFidelity(additionalProperties, schemas, seen));
  }
  const arrayLike = schema.type === "array";
  const hasTypedSurface = propertyValues.length > 0
    || schema.items !== undefined
    || Object.keys(schema).some((key) => ["enum", "const", "format", "pattern"].includes(key));
  if (nested.length === 0) {
    if (objectLike || arrayLike) return "generic";
    const direct = typeof schema.type === "string" || hasTypedSurface ? "precise" : "unknown";
    return direct === "precise" && hasRuntimeNormalizationLimitation ? "partial" : direct;
  }
  const merged = mergeSchemaFidelity(nested);
  const classified = merged === "generic" && hasTypedSurface ? "partial" : merged;
  return classified === "precise" && hasRuntimeNormalizationLimitation ? "partial" : classified;
}

function operationSchemaFidelity(operation: OpenApiOperation, schemas: OpenApiObject): OpenApiObject {
  const requestBody = operation.requestBody;
  const request = requestBody && typeof requestBody === "object" && !Array.isArray(requestBody)
    ? (() => {
      const content = (requestBody as OpenApiObject).content;
      if (!content || typeof content !== "object" || Array.isArray(content)) return "unknown" as SchemaFidelity;
      const representations = Object.values(content as OpenApiObject).map((media) => {
        const schema = media && typeof media === "object" && !Array.isArray(media) ? (media as OpenApiObject).schema : undefined;
        return schemaFidelity(schema, schemas);
      });
      return mergeSchemaFidelity(representations);
    })()
    : "not_applicable" as SchemaFidelity;
  const responses = operation.responses;
  const response = responses && typeof responses === "object" && !Array.isArray(responses)
    ? (() => {
      const successes = Object.entries(responses as OpenApiObject).filter(([status]) => /^2\d\d$/.test(status));
      if (successes.length === 0) return "unknown" as SchemaFidelity;
      return mergeSchemaFidelity(successes.map(([, definition]) => {
        if (!definition || typeof definition !== "object" || Array.isArray(definition)) return "unknown" as SchemaFidelity;
        const content = (definition as OpenApiObject).content;
        if (!content || typeof content !== "object" || Array.isArray(content)) return "unknown" as SchemaFidelity;
        return mergeSchemaFidelity(Object.values(content as OpenApiObject).map((media) => {
          const schema = media && typeof media === "object" && !Array.isArray(media) ? (media as OpenApiObject).schema : undefined;
          return schemaFidelity(schema, schemas);
        }));
      }));
    })()
    : "unknown" as SchemaFidelity;
  const overall = mergeSchemaFidelity([request, response].filter((value) => value !== "not_applicable"));
  return { request, response, overall };
}

function componentSchemas(legacy: OpenApiObject): OpenApiObject {
  const components = legacy.components;
  const legacyComponents = components && typeof components === "object" && !Array.isArray(components)
    ? components as OpenApiObject
    : {};
  const legacySchemas = legacyComponents.schemas && typeof legacyComponents.schemas === "object" && !Array.isArray(legacyComponents.schemas)
    ? legacyComponents.schemas as OpenApiObject
    : {};
  return {
    ...legacyComponents,
    securitySchemes: {
      intercompanySignature: { type: "apiKey", in: "header", name: "X-CERP-Intercompany-Signature", description: "HMAC-SHA256 hexadécimal du cadre signé incluant méthode, chemin, entreprises, environnement, horodatage, nonce et empreinte canonique. Les autres en-têtes X-CERP-Intercompany sont obligatoires." },
      terminalDevice: {type:"apiKey",in:"header",name:"X-Terminal-Device",description:"Secret aléatoire du terminal appairé."},
      terminalSession: {type:"apiKey",in:"header",name:"X-Station-Session",description:"Jeton opérateur en mémoire, lié au terminal."},
      bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" },
      clientPortalBearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
        description: "Jeton de session court du portail client, audience cerp-client-portal.",
      },
      supplierSandboxBearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
        description: "Jeton fournisseur de recette uniquement : audience cerp-supplier-sandbox, durée 15 minutes, session_epoch vérifié.",
      },
      supplierPortalBearerAuth: {
        type: "http",
        scheme: "bearer",
        bearerFormat: "JWT",
        description: "Jeton du pilote fournisseur, audience cerp-supplier-portal-pilot, durée 15 minutes et session_epoch vérifié.",
      },
      providerSignature: {
        type: "apiKey",
        in: "header",
        name: "X-Provider-Signature",
        description: "Nom indicatif : le nom exact et l’algorithme sont définis par l’adaptateur prestataire qualifié.",
      },
    },
    parameters: {
      IdempotencyKey: {
        name: "Idempotency-Key",
        in: "header",
        required: true,
        schema: { type: "string", format: "uuid" },
        description: "Clé UUID stable pour la commande et son retry. Une réutilisation avec un autre payload retourne 409.",
      },
      Limit: {
        name: "limit",
        in: "query",
        required: false,
        schema: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      },
      Cursor: {
        name: "cursor",
        in: "query",
        required: false,
        schema: { type: "string", maxLength: 512 },
      },
    },
    schemas: {
      ...receiptProcessingSchemas,
      ...clientCrmSchemas,
      ...clientContractSchemas,
      ...clientContractLegacySchemas,
      ...clientContractForecastSchemas,
      ...clientContractReplenishmentSchemas,
      ...deliveryAffairsSchemas,
      ...proformaSchemas,
      ...assemblyComponentSchemas,
      ...assemblyComponentReturnSchemas,
      ...materialReferentialSchemas,
      ...ofTechnicalPreparationSchemas,
      ...errorResponseSchemas,
      ...legacySchemas,
      ApiRequest: {
        type: "object",
        additionalProperties: true,
        description: "Le schéma précis est porté par le validateur Zod du contrôleur référencé dans x-cerp-source.",
      },
      ApiResponse: {
        oneOf: [
          { type: "object", additionalProperties: true },
          { type: "array", items: {} },
          { type: "string" },
        ],
      },
      AccountRequestSubmit: {
        type: "object",
        required: ["name", "surname", "email", "password", "avatar_key"],
        properties: {
          name: { type: "string", minLength: 2, maxLength: 80, description: "Nom." },
          surname: { type: "string", minLength: 2, maxLength: 80, description: "Prénom ; le serveur dérive l'identifiant immuable lors de l'approbation." },
          email: { type: "string", format: "email" },
          password: { type: "string", format: "password", minLength: 10, maxLength: 72, writeOnly: true },
          avatar_key: { type: "string", description: "Clé d'avatar prédéfinie ; aucun fichier n'est accepté avant authentification." },
        },
        additionalProperties: false,
      },
      AccountRequestReceipt: {
        type: "object",
        required: ["request_id", "status", "receipt"],
        properties: {
          request_id: { type: "string", format: "uuid" },
          status: { type: "string", enum: ["PENDING"] },
          receipt: { type: "string", readOnly: true, pattern: "^[A-Za-z0-9_-]{43}$", description: "Affiché une seule fois ; le serveur ne conserve que son empreinte." },
        },
        additionalProperties: false,
      },
      AccountRequestStatus: {
        type: "object",
        required: ["status"],
        properties: {
          status: { type: "string", enum: ["PENDING", "PROJECTION_PENDING", "APPROVED", "REJECTED", "EXPIRED"] },
          username: { type: "string", nullable: true, description: "Présent seulement après approbation." },
        },
        additionalProperties: false,
      },
      AccountRequestApproval: {
        type: "object",
        required: ["expected_version", "primary_role", "roles", "administrative_kind", "module_keys"],
        properties: {
          expected_version: { type: "integer", minimum: 0 },
          primary_role: { type: "string", enum: [...PRIMARY_USER_ROLES] },
          roles: { type: "array", minItems: 1, maxItems: ASSIGNABLE_USER_ROLES.length, items: { type: "string", enum: [...ASSIGNABLE_USER_ROLES] }, description: "Toutes les fonctions du catalogue peuvent être cumulées." },
          administrative_kind: { type: "string", enum: ["STANDARD", "BUSINESS_ADMIN"] },
          module_keys: { type: "array", minItems: 1, maxItems: 100, uniqueItems: true, items: { type: "string", pattern: "^[a-z0-9-]+$" } },
          link_historical_user_id: { type: "integer", minimum: 1, nullable: true, description: "Réservé à une opération propriétaire distincte ; la route retourne 422 si fourni." },
        },
        additionalProperties: false,
      },
      AccountRequestDecision: {
        type: "object",
        required: ["request_id", "status", "username"],
        properties: {
          request_id: { type: "string", format: "uuid" },
          status: { type: "string", enum: ["APPROVED"] },
          username: { type: "string" },
        },
        additionalProperties: true,
      },
      AccountRequestList: {
        type: "object",
        required: ["requests", "next_cursor", "historical_link_supported"],
        properties: {
          requests: { type: "array", items: { type: "object", additionalProperties: true } },
          next_cursor: { type: "string", format: "uuid", nullable: true },
          historical_link_supported: { type: "boolean", enum: [false] },
        },
        additionalProperties: false,
      },
      ErrorResponse: {
        type: "object",
        required: ["message"],
        properties: {
          success: { type: "boolean", enum: [false] },
          message: { type: "string" },
          code: { type: "string", nullable: true },
          path: { type: "string", nullable: true },
          public_message: { type: "boolean", enum: [true], description: "Conseil 5xx public tiré d’un catalogue fermé." },
        },
        additionalProperties: true,
      },
      WebhookSubscription: {
        type: "object",
        required: ["id", "name", "endpoint_url", "event_types", "status", "secret_hint", "secret_version", "consecutive_failure_count", "disabled_reason", "created_at", "updated_at"],
        properties: {
          id: { type: "string", format: "uuid" },
          name: { type: "string", minLength: 2, maxLength: 120 },
          endpoint_url: { type: "string", format: "uri", example: "https://receiver.example.invalid/cerp-events" },
          event_types: { type: "array", minItems: 1, items: { type: "string", example: "erp.invoice.issued.v1" } },
          status: { type: "string", enum: ["ACTIVE", "PAUSED", "DISABLED"] },
          secret_hint: { type: "string", description: "Huit derniers caractères, jamais le secret." },
          secret_version: { type: "integer", minimum: 1 },
          consecutive_failure_count: { type: "integer", minimum: 0 },
          disabled_reason: { type: "string", nullable: true },
          created_at: { type: "string", format: "date-time" },
          updated_at: { type: "string", format: "date-time" },
        },
        additionalProperties: false,
      },
      WebhookSubscriptionList: { type: "array", items: { $ref: "#/components/schemas/WebhookSubscription" } },
      WebhookCreateRequest: {
        type: "object",
        required: ["name", "endpoint_url", "event_types"],
        properties: {
          name: { type: "string", minLength: 2, maxLength: 120, example: "Connecteur comptable" },
          endpoint_url: { type: "string", format: "uri", example: "https://receiver.example.invalid/cerp-events" },
          event_types: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", example: "erp.invoice.issued.v1" } },
        },
        additionalProperties: false,
      },
      WebhookPatchRequest: {
        type: "object",
        required: ["expected_updated_at"],
        properties: {
          expected_updated_at: { type: "string", format: "date-time" },
          name: { type: "string", minLength: 2, maxLength: 120 },
          endpoint_url: { type: "string", format: "uri" },
          event_types: { type: "array", minItems: 1, maxItems: 20, items: { type: "string" } },
          status: { type: "string", enum: ["ACTIVE", "PAUSED", "DISABLED"] },
        },
        additionalProperties: false,
      },
      WebhookRotateRequest: {
        type: "object",
        required: ["expected_updated_at"],
        properties: { expected_updated_at: { type: "string", format: "date-time" } },
        additionalProperties: false,
      },
      WebhookSecretResult: {
        type: "object",
        required: ["subscription", "secret", "idempotent_replay"],
        properties: {
          subscription: { $ref: "#/components/schemas/WebhookSubscription" },
          secret: { type: "string", writeOnly: true, example: "whsec_<store-in-secret-manager>" },
          idempotent_replay: { type: "boolean" },
        },
        additionalProperties: false,
      },
      WebhookSubscriptionMutationResult: {
        type: "object",
        required: ["subscription", "idempotent_replay"],
        properties: {
          subscription: { $ref: "#/components/schemas/WebhookSubscription" },
          idempotent_replay: { type: "boolean" },
        },
        additionalProperties: false,
      },
      WebhookDelivery: {
        type: "object",
        required: ["id", "subscription_id", "event_id", "replay_of_delivery_id", "status", "attempt_count", "next_attempt_at", "last_http_status", "last_error_code", "delivered_at", "created_at", "updated_at"],
        properties: {
          id: { type: "string", format: "uuid" },
          subscription_id: { type: "string", format: "uuid" },
          event_id: { type: "string", format: "uuid" },
          replay_of_delivery_id: { type: "string", format: "uuid", nullable: true },
          status: { type: "string", enum: ["PENDING", "PROCESSING", "RETRY", "DELIVERED", "DEAD_LETTER", "CANCELLED"] },
          attempt_count: { type: "integer", minimum: 0, maximum: 8 },
          next_attempt_at: { type: "string", format: "date-time" },
          last_http_status: { type: "integer", minimum: 100, maximum: 599, nullable: true },
          last_error_code: { type: "string", nullable: true },
          delivered_at: { type: "string", format: "date-time", nullable: true },
          created_at: { type: "string", format: "date-time" },
          updated_at: { type: "string", format: "date-time" },
          event_type: { type: "string", example: "erp.invoice.issued.v1" },
        },
        additionalProperties: false,
      },
      WebhookDeliveryList: { type: "array", items: { $ref: "#/components/schemas/WebhookDelivery" } },
      WebhookDeliveryMutationResult: {
        type: "object",
        required: ["delivery", "idempotent_replay"],
        properties: {
          delivery: { $ref: "#/components/schemas/WebhookDelivery" },
          idempotent_replay: { type: "boolean" },
        },
        additionalProperties: false,
      },
    },
    responses: {
      BadRequest: { description: "Entrée invalide.", content: { "application/json": { schema: { $ref: "#/components/schemas/ErrorResponse" } } } },
      Unauthenticated: { description: "Authentification absente ou expirée." },
      Forbidden: { description: "Compte, module, rôle ou capacité insuffisant." },
      Conflict: { description: "Conflit de version, de transition ou d’idempotence." },
      Unprocessable: { description: "Précondition métier non satisfaite." },
      RateLimited: { description: "Limite de débit atteinte ; respecter Retry-After." },
      InternalError: { description: "Erreur interne corrélée par X-Request-Id." },
    },
  };
}

export function assertOpenApiRouteSecurity(): void {
  const undocumentedPublic = GENERATED_ROUTE_INVENTORY
    .filter((route) => !route.authenticated
      && !TERMINAL_DEVICE_OPERATIONS.has(operationKey(route))
      && !TERMINAL_SESSION_OPERATIONS.has(operationKey(route))
      && !CLIENT_PORTAL_AUTH_OPERATIONS.has(operationKey(route))
      && !SUPPLIER_SANDBOX_SESSION_OPERATIONS.has(operationKey(route))
      && !SUPPLIER_SANDBOX_CREDENTIAL_OPERATIONS.has(operationKey(route))
      && !PUBLIC_ROUTE_POLICIES[operationKey(route)])
    .map((route) => operationKey(route));
  if (undocumentedPublic.length > 0) {
    throw new Error(`OPENAPI_PUBLIC_ROUTE_POLICY_MISSING:${undocumentedPublic.join(",")}`);
  }
  const stalePolicies = Object.keys(PUBLIC_ROUTE_POLICIES).filter((key) =>
    !GENERATED_ROUTE_INVENTORY.some((route) => operationKey(route) === key)
  );
  if (stalePolicies.length > 0) throw new Error(`OPENAPI_PUBLIC_ROUTE_POLICY_STALE:${stalePolicies.join(",")}`);
}

export function buildOpenApiDocument(legacy: OpenApiObject = {}): OpenApiObject {
  assertOpenApiRouteSecurity();
  const components = componentSchemas(legacy);
  const schemas = ((components.schemas && typeof components.schemas === "object" && !Array.isArray(components.schemas))
    ? components.schemas
    : {}) as OpenApiObject;
  const paths: Record<string, OpenApiPathItem> = {};
  const fidelity = { operations: { precise: 0, partial: 0, generic: 0, unknown: 0 }, request: { precise: 0, partial: 0, generic: 0, unknown: 0, not_applicable: 0 }, response: { precise: 0, partial: 0, generic: 0, unknown: 0 } };
  for (const route of GENERATED_ROUTE_INVENTORY) {
    const generated = generatedOperation(route);
    const detailed = legacyPathOperation(legacy, route);
    const pathItem = paths[route.path] ?? {};
    const operation = detailed
      ? {
          ...generated,
          ...detailed,
          security: generated.security,
          "x-cerp-source": generated["x-cerp-source"],
          "x-cerp-authentication": generated["x-cerp-authentication"],
          "x-cerp-rbac": generated["x-cerp-rbac"],
          "x-cerp-public-reason": generated["x-cerp-public-reason"],
        }
      : generated;
    const classification = operationSchemaFidelity(operation, schemas) as {
      request: SchemaFidelity;
      response: Exclude<SchemaFidelity, "not_applicable">;
      overall: Exclude<SchemaFidelity, "not_applicable">;
    };
    operation["x-cerp-schema-fidelity"] = classification;
    fidelity.operations[classification.overall] += 1;
    fidelity.request[classification.request] += 1;
    fidelity.response[classification.response] += 1;
    pathItem[route.method] = operation;
    paths[route.path] = pathItem;
  }
  const deployedVersion = process.env.CERP_RELEASE_VERSION?.trim() || "development";
  return {
    openapi: "3.0.3",
    info: {
      title: "CERP+ API",
      version: deployedVersion,
      description: "Contrat API v1 généré depuis les routeurs Express. Les schémas détaillés complètent progressivement l’inventaire structurel sans masquer les opérations existantes.",
      "x-cerp-source-sha256": GENERATED_ROUTE_SOURCE_SHA256,
      "x-cerp-deprecation-policy": "Préavis documenté de 180 jours minimum ; en-têtes Deprecation et Sunset ; maintien dans /api/v1 pendant la fenêtre annoncée.",
    },
    servers: [{ url: "/api/v1", description: "Même hôte, API v1" }],
    tags: [...new Set(GENERATED_ROUTE_INVENTORY.map(tagFor))].sort().map((name) => ({ name })),
    components,
    paths,
    "x-cerp-route-coverage": {
      scope: "/api/v1",
      discovered: GENERATED_ROUTE_INVENTORY.length,
      documented: GENERATED_ROUTE_INVENTORY.length,
      percent: 100,
      source_sha256: GENERATED_ROUTE_SOURCE_SHA256,
    },
    "x-cerp-schema-fidelity": {
      scope: "/api/v1",
      denominator: GENERATED_ROUTE_INVENTORY.length,
      operation: fidelity.operations,
      request: fidelity.request,
      response: fidelity.response,
      criteria: "precise: every declared request/2xx response schema resolves without generic or open-ended branches; partial: typed surface contains an open-ended branch or an explicit runtime-normalization limitation; generic: ApiRequest/ApiResponse wrapper or bare open shape; unknown: no inspectable schema, unresolved reference or reference cycle (unknown wins over generic). request not_applicable means no request body.",
    },
    "x-cerp-contract-digest": crypto.createHash("sha256")
      .update(`${GENERATED_ROUTE_SOURCE_SHA256}:${deployedVersion}`)
      .digest("hex"),
  };
}

export function openApiContractDigest(document: OpenApiObject): string {
  return crypto.createHash("sha256").update(JSON.stringify(document)).digest("hex");
}
