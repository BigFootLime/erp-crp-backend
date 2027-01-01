import { randomUUID } from "node:crypto";
import { roleHasGedCapability } from "../../ged/domain/ged-policy";
import { describeStationChoices } from "../repository/station-phase-choices.repository";
import { stationMayReadOfFiles, stationOfFiles, stationMachineFilePath } from "../domain/station-of-documents";
import { resolveIdentification } from "../../identification/identification.service";
import { readOfDeliveryAffairs } from "../repository/of-document-commercial.repository";
// Service du poste opérateur tablette (#159).
//
// Il ORCHESTRE : il applique les politiques pures du domaine, appelle le
// repository, et compose les read models. Il ne contient ni SQL, ni règle
// métier inédite.
//
// CE QU'IL NE FAIT JAMAIS — et qui est vérifié par test :
//   * démarrer, mettre en pause ou terminer un segment d'exécution : c'est le
//     rôle exclusif de `production-execution.service.ts` (#274) ;
//   * écrire une présence, une pause ou une paie (#119) ;
//   * créer un mouvement de stock, un lot, une réception, un BL ou une facture ;
//   * envoyer quoi que ce soit vers une commande numérique.

import { HttpError } from "../../../utils/httpError";
import pool from "../../../config/database";
import { readWorkshopProgress } from "../repository/workshop-progress.repository";
import { assertPairedDirectoryTablet, type AssignmentIdentity } from "./station-tablet-assignment";
import { sharedDirectoryClient, validateSiteDirectoryToken } from "../../../shared-directory/site-runtime";
import { normalizeStoredImagePath } from "../../../utils/imageStorage";
import { findAssetIdsByStorageKeys } from "../../operational-media/repository/operational-media.repository";

async function resolveClientLogoAsset(storageKey: string | null | undefined) {
  const ids = await findAssetIdsByStorageKeys([storageKey]);
  const assetId = ids.get(normalizeStoredImagePath(storageKey) ?? "") ?? null;
  return assetId ? { asset_id: assetId, status: "AVAILABLE" as const } : null;
}
import { evaluateInstrumentUsage, type InstrumentState } from "../../qualite/domain/quality-release";
import { isSuperadmin, resolveAccessProfile } from "../../access-control/services/access-control.service";

import {
  assertDeviceUsable,
  assertHandoverAcknowledgeable,
  assertHandoverParties,
  assertOperatorSwitchDecided,
  assertOwnSessionOrSupervision,
  assessOperationReadiness,
  BADGE_LOCK_SECONDS,
  BADGE_MAX_FAILED_ATTEMPTS,
  buildStationOperationScanIdentifier,
  compareWorklistEntries,
  evaluateMachineSelectability,
  listStationCapabilitiesForAccess,
  resolvePlanForSnapshot,
  roleHasStationCapability,
  stripCostFields,
  WORKLIST_ORDERING_EXPLANATION,
  type IdentificationMethod,
  type NextBusinessAction,
  type OperatorSwitchDecision,
  type PlanDocumentRef,
} from "../domain/station";
import {
  repoAcknowledgeHandover,
  repoActiveExecutionForUser,
  repoConfirmSessionMachine,
  repoCreateHandover,
  repoDossier,
  repoEnrollDevice,
  repoEnsureDirectoryTabletDevice,
  repoFindDeviceByCode,
  repoFindDeviceById,
  repoGetHandover,
  repoIssueCredential,
  repoListCredentials,
  repoListDevices,
  repoListHandoversForUser,
  repoListHandoverOperators,
  repoListSelectableMachines,
  repoListStationAudit,
  repoOpenSession,
  repoRegisterCredentialFailure,
  repoRegisterCredentialSuccess,
  repoResolveCredential,
  repoResolveScan,
  repoRevokeCredential,
  repoRevokeDevice,
  repoSetSessionState,
  repoStationAudit,
  repoTouchDeviceSeen,
  repoUpdateDevice,
  repoUserRealtimeScope,
  repoWorklist,
  type DeviceRow,
} from "../repository/station.repository";
import type { StationContext } from "../middlewares/station-authorization.middleware";
import type {
  EnrollDeviceDTO,
  IssueCredentialDTO,
  ListDevicesQueryDTO,
  StationAuditQueryDTO,
  StationBootstrapQueryDTO,
  StationCloseDTO,
  StationConfirmMachineDTO,
  StationHandoverDTO,
  StationHeartbeatDTO,
  StationIdentifyDTO,
  StationLockDTO,
  StationScanDTO,
  StationUnlockDTO,
  StationWorklistQueryDTO,
  UpdateDeviceDTO,
} from "../validators/station.validators";

export type Actor = { id: number; role: string | null; mfa: boolean; mfaAssured: boolean; session_epoch?: number };

type DirectoryClaims = {
  id: number;
  directory_session?: string;
  directory_profile_id?: string;
  directory_global_epoch?: number;
  directory_membership_version?: number;
  mfa_factor_id?: string;
  mfa_factor_version?: number;
};

/** Resolves only a Directory PIN-backed tablet into the legacy station registry. */
export async function svcTabletContext(params: { claims: DirectoryClaims; lookupOnly?:boolean }): Promise<{ available: boolean; deviceCode?: string; home?: "CUTTING" | "WORKSHOP" }> {
  if (!sharedDirectoryClient()) return { available: false };
  let identity;
  try {
    identity = await validateSiteDirectoryToken(pool, params.claims);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, "DIRECTORY_UNAVAILABLE", "L’annuaire commun est momentanément indisponible.");
  }
  if (!identity.tablet_device_id) return { available: false };
  if (params.lookupOnly) {
    const assigned = await repoFindDeviceById(identity.tablet_device_id);
    const expectedCode = "T"+identity.tablet_device_id.replace(/-/g,"").slice(0,31).toUpperCase();
    return assigned?.status==="ACTIVE" && assigned.operator_home && assigned.public_code===expectedCode
      ? {available:true,home:assigned.operator_home} : {available:false};
  }
  const device = await repoEnsureDirectoryTabletDevice({
    directoryTabletDeviceId: identity.tablet_device_id,
    actorUserId: params.claims.id,
  });
  return { available: true, deviceCode: device.public_code };
}

/**
 * Les exceptions sensibles du poste exigent la même identité dans le JWT ERP
 * et dans la session tablette, une MFA attestée dans ce JWT, puis le marqueur
 * SuperAdmin lu en base. Un badge ou un mot de passe de poste ne suffit pas.
 */
async function hasStationSensitiveAuthority(
  station: StationContext | undefined,
  jwtActor: Actor | null | undefined
): Promise<boolean> {
  return Boolean(
    jwtActor?.mfaAssured === true &&
      (!station || jwtActor.id === station.user.id) &&
      (await isSuperadmin(jwtActor.id))
  );
}

/**
 * Chemin de téléchargement d'un document de pièce technique.
 *
 * Il pointe vers la route EXISTANTE du module Pièces techniques, qui applique
 * ses propres contrôles d'accès. Le poste ne réimplémente pas la distribution
 * de fichiers et n'expose jamais de chemin disque.
 */
function documentDownloadPath(pieceTechniqueId: string | null | undefined, documentId: string): string | null {
  if (!pieceTechniqueId) return null;
  return `/pieces-techniques/${pieceTechniqueId}/documents/${documentId}/file`;
}

/* -------------------------------------------------------------------------- */
/* Bootstrap                                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Un seul appel pour tout ce dont l'écran a besoin au démarrage : appareil,
 * session, utilisateur, machine, capacités, exécution en cours, heure serveur.
 *
 * Sans session, la réponse décrit l'écran VERROUILLÉ — c'est un état normal,
 * pas une erreur : une tablette au repos doit afficher quelque chose d'utile.
 */
export async function svcBootstrap(params: {
  query: StationBootstrapQueryDTO;
  station: StationContext | undefined;
  jwtActor: Actor | null;
}): Promise<Record<string, unknown>> {
  const now = new Date();

  const device = params.station
    ? await repoFindDeviceById(params.station.device_id)
    : params.query.device_code
      ? await repoFindDeviceByCode(params.query.device_code)
      : null;

  if (params.query.device_code && !device) {
    // On distingue « tablette inconnue » de « tablette révoquée » : la consigne
    // affichée n'est pas la même.
    await repoStationAudit({
      event_type: "AUTHORIZATION_DENIED",
      outcome: "DENIED",
      reason_code: "DEVICE_UNKNOWN",
      detail: { device_code: params.query.device_code },
    });
    throw new HttpError(
      404,
      "STATION_DEVICE_UNKNOWN",
      "Cette tablette n'est pas enregistrée dans CERP. Faites-la enrôler par le chef d'atelier."
    );
  }

  if (device && device.status !== "ACTIVE") {
    throw new HttpError(
      403,
      device.status === "REVOKED" ? "STATION_DEVICE_REVOKED" : "STATION_DEVICE_DISABLED",
      device.status === "REVOKED"
        ? "Cette tablette a été révoquée."
        : "Cette tablette est désactivée. Contactez le chef d'atelier."
    );
  }

  if (device) {
    await repoTouchDeviceSeen({ device_id: device.id, app_version: params.query.app_version ?? null });
  }

  const identity = params.station?.user ?? null;
  const effectiveUserId = identity?.id ?? params.jwtActor?.id ?? null;
  const profile = effectiveUserId === null ? null : await resolveAccessProfile(effectiveUserId);
  if (effectiveUserId !== null && profile === null) {
    throw new HttpError(503, "ACCESS_PROFILE_UNAVAILABLE", "Les habilitations sont temporairement indisponibles.");
  }
  const hasStationAccess = profile?.is_superadmin === true ||
    profile?.modules.some((module) => module.module_key === "production" && module.allowed === true) === true;

  const activeExecution = identity ? await repoActiveExecutionForUser(identity.id) : null;
  const pendingHandovers = identity
    ? await repoListHandoversForUser({ userId: identity.id, onlyPending: true, limit: 5 })
    : [];

  const machine =
    device?.assignment_mode === "FIXED"
      ? device.machine
      : params.station?.machine_id
        ? (await repoListSelectableMachines({ workshop_zone: null, limit: 1000 })).find(
            (m) => m.id === params.station?.machine_id
          ) ?? null
        : null;

  return {
    server_time: now.toISOString(),
    device: device
      ? {
          id: device.id,
          public_code: device.public_code,
          label: device.label,
          site: device.site,
          workshop_zone: device.workshop_zone,
          operator_home: device.operator_home,
          assignment_mode: device.assignment_mode,
          status: device.status,
          auto_lock_seconds: device.auto_lock_seconds,
          session_max_seconds: device.session_max_seconds,
          assigned_machine: device.machine,
        }
      : null,
    session: params.station
      ? {
          id: params.station.session_id,
          machine_id: params.station.machine_id,
          state: "ACTIVE",
        }
      : null,
    user: identity
      ? {
          id: identity.id,
          username: identity.username,
          display_name:
            [identity.name, identity.surname].filter(Boolean).join(" ").trim() || identity.username,
          first_name: identity.name,
          role: identity.role,
        }
      : null,
    machine: machine
      ? {
          id: machine.id,
          code: machine.code,
          name: machine.name,
          // `is_available` sur le type d'affectation fixe n'existe pas : on
          // renvoie ce qu'on sait, sans inventer.
          ...("is_available" in machine ? { is_available: machine.is_available } : {}),
        }
      : null,
    capabilities: listStationCapabilitiesForAccess(
      hasStationAccess,
      await hasStationSensitiveAuthority(params.station, params.jwtActor)
    ),
    active_execution: activeExecution,
    pending_handovers: pendingHandovers,
    /** Modes d'identification réellement exploitables sur ce serveur. */
    identification_methods: identificationMethodsAvailable(),
    realtime_rooms: identity
      ? await buildRealtimeRooms(identity.id, params.station?.machine_id ?? null, params.station?.device_id ?? null)
      : [],
  };
}

function identificationMethodsAvailable(): IdentificationMethod[] {
  const methods: IdentificationMethod[] = ["PASSWORD"];
  // Le badge n'est proposé que si le poivre est configuré : afficher un bouton
  // qui échouera systématiquement est pire que de ne pas l'afficher.
  if ((process.env.STATION_BADGE_PEPPER ?? "").length >= 16) {
    methods.unshift("BADGE", "QR");
  }
  return methods;
}

async function buildRealtimeRooms(
  userId: number,
  machineId: string | null,
  deviceId: string | null
): Promise<string[]> {
  const rooms = [`USER:${userId}`];
  if (machineId) rooms.push(`MACHINE:${machineId}`);
  if (deviceId) rooms.push(`STATION:${deviceId}`);
  const scope = await repoUserRealtimeScope(userId);
  for (const ofId of scope.ofIds) rooms.push(`OF:${ofId}`);
  return Array.from(new Set(rooms));
}

/* -------------------------------------------------------------------------- */
/* Identification et session                                                  */
/* -------------------------------------------------------------------------- */

export async function svcIdentify(params: {
  body: StationIdentifyDTO;
  jwtActor: Actor | null;
  requestId: string | null;
}): Promise<{
  token: string;
  maxAgeSeconds: number;
  payload: Record<string, unknown>;
}> {
  const device = await repoFindDeviceByCode(params.body.device_code);
  assertDeviceUsable(device);

  let userId: number;
  let credentialId: string | null = null;

  if (params.body.method === "PASSWORD" || params.body.method === "SSO") {
    // Ces modes ne créent AUCUN nouveau facteur d'authentification : ils
    // ouvrent une session de poste pour l'utilisateur DÉJÀ authentifié par
    // l'ERP. Sans JWT valide, refus.
    if (!params.jwtActor) {
      throw new HttpError(
        401,
        "STATION_ERP_LOGIN_REQUIRED",
        "Connectez-vous d'abord à CERP, puis ouvrez la session de poste."
      );
    }
    userId = params.jwtActor.id;
  } else {
    const resolved = await repoResolveCredential(params.body.credential ?? "");
    if (!resolved.ok) {
      await repoRegisterCredentialFailure({
        credentialId: resolved.credential_id,
        maxAttempts: BADGE_MAX_FAILED_ATTEMPTS,
        lockSeconds: BADGE_LOCK_SECONDS,
      });
      await repoStationAudit({
        event_type: "IDENTIFICATION_FAILED",
        outcome: "DENIED",
        reason_code: resolved.reason,
        device_id: device.id,
        request_id: params.requestId,
      });
      // Message VOLONTAIREMENT identique dans les trois cas : distinguer
      // « badge inconnu » de « badge révoqué » offrirait un oracle
      // d'énumération à qui présente des cartes au hasard.
      throw new HttpError(
        401,
        "STATION_IDENTIFICATION_FAILED",
        resolved.reason === "LOCKED"
          ? "Trop de tentatives sur ce support. Patientez ou identifiez-vous autrement."
          : "Support non reconnu. Réessayez ou identifiez-vous autrement."
      );
    }
    userId = resolved.user_id;
    credentialId = resolved.credential_id;
  }

  // Un pointage en cours sur ce poste impose une décision métier explicite.
  const liveExecutionOnMachine = device.machine_id
    ? (await repoListSelectableMachines({ workshop_zone: null, limit: 1000 })).find(
        (m) => m.id === device.machine_id
      )
    : null;
  const busyByOther =
    !!liveExecutionOnMachine?.active_operator_user_id &&
    liveExecutionOnMachine.active_operator_user_id !== userId;

  const actorIsSuperadmin = Boolean(
    params.jwtActor?.mfaAssured === true &&
      params.jwtActor.id === userId &&
      (await isSuperadmin(params.jwtActor.id))
  );
  assertOperatorSwitchDecided({
    hasActiveExecution: busyByOther,
    decision: params.body.switch_decision as OperatorSwitchDecision | undefined,
    actorIsSuperadmin,
  });

  const machineId =
    device.assignment_mode === "FIXED" ? device.machine_id : (params.body.machine_id ?? null);

  const { session, token } = await repoOpenSession({
    device,
    user_id: userId,
    machine_id: machineId,
    identification_method: params.body.method,
    account_epoch: credentialId ? undefined : params.jwtActor?.session_epoch,
    app_version: params.body.app_version ?? null,
    request_id: params.requestId,
    beforeCommit: credentialId ? async tx => {
      const credential = await tx.query(`SELECT id FROM public.operator_badge_credentials
        WHERE id=$1::uuid AND user_id=$2 AND active AND revoked_at IS NULL FOR SHARE`, [credentialId, userId]);
      if (!credential.rows.length) throw new HttpError(401, "STATION_IDENTIFICATION_FAILED", "Support non reconnu. Réessayez ou identifiez-vous autrement.");
    } : undefined,
  });

  if (credentialId) await repoRegisterCredentialSuccess(credentialId);

  return {
    token,
    maxAgeSeconds: device.session_max_seconds,
    payload: {
      session_id: session.id,
      device: { id: device.id, public_code: device.public_code, label: device.label },
      machine_id: machineId,
      expires_at: session.expires_at.toISOString(),
      auto_lock_seconds: device.auto_lock_seconds,
      /** Rappelé à chaque ouverture : le badge n'écrit rien dans le module RH. */
      notice:
        "Cette identification ouvre une session de poste. Elle ne crée aucun pointage de production et aucune donnée de présence RH.",
    },
  };
}

export async function svcLock(params: {
  station: StationContext;
  body: StationLockDTO;
}): Promise<Record<string, unknown>> {
  const session = await repoSetSessionState({ sessionId: params.station.session_id, state: "LOCKED" });
  await repoStationAudit({
    event_type: "SESSION_LOCKED",
    reason_code: params.body.reason,
    device_id: params.station.device_id,
    session_id: session.id,
    user_id: params.station.user.id,
  });

  // On DIT que rien n'a été arrêté. Un opérateur qui verrouille son écran doit
  // pouvoir le faire sans crainte.
  const active = await repoActiveExecutionForUser(params.station.user.id);
  return {
    state: session.state,
    execution_still_running: Boolean(active),
    notice: active
      ? "Écran verrouillé. Votre pointage continue : il n'a pas été arrêté."
      : "Écran verrouillé.",
  };
}

export async function svcUnlock(params: {
  device_code: string;
  body: StationUnlockDTO;
  jwtActor: Actor | null;
  sessionToken: string | null;
  requestId: string | null;
}): Promise<{ token: string; maxAgeSeconds: number; payload: Record<string, unknown> }> {
  // Déverrouiller = ré-identifier. On ne « reprend » pas une session sur la
  // simple foi d'un cookie encore présent : c'est le geste du badge qui prouve
  // que quelqu'un est bien revenu devant la tablette.
  return svcIdentify({
    body: {
      device_code: params.device_code,
      method: params.body.method,
      credential: params.body.credential,
    } as StationIdentifyDTO,
    jwtActor: params.jwtActor,
    requestId: params.requestId,
  });
}

export async function svcCloseSession(params: {
  station: StationContext;
  body: StationCloseDTO;
}): Promise<Record<string, unknown>> {
  const active = await repoActiveExecutionForUser(params.station.user.id);

  const session = await repoSetSessionState({
    sessionId: params.station.session_id,
    state: "CLOSED",
    reason: params.body.reason,
  });
  await repoStationAudit({
    event_type: "SESSION_CLOSED",
    reason_code: params.body.reason,
    device_id: params.station.device_id,
    session_id: session.id,
    user_id: params.station.user.id,
    detail: { execution_was_running: Boolean(active) },
  });

  return {
    state: session.state,
    execution_still_running: Boolean(active),
    // Fermer une session n'arrête pas un pointage : le dire évite qu'un
    // opérateur croie avoir terminé sa phase en quittant l'écran.
    notice: active
      ? "Session fermée. ATTENTION : votre pointage est toujours en cours. Arrêtez-le depuis « Mon poste » si votre travail est terminé."
      : "Session fermée.",
  };
}

export async function svcHeartbeat(params: {
  station: StationContext;
  body: StationHeartbeatDTO;
}): Promise<Record<string, unknown>> {
  const now = new Date();
  await repoTouchDeviceSeen({
    device_id: params.station.device_id,
    app_version: params.body.app_version ?? null,
  });

  // Dérive d'horloge : signalée, jamais utilisée pour un calcul métier.
  let clockDriftSeconds: number | null = null;
  if (params.body.client_time) {
    const clientTime = Date.parse(params.body.client_time);
    if (Number.isFinite(clientTime)) {
      clockDriftSeconds = Math.round((clientTime - now.getTime()) / 1000);
    }
  }

  return {
    server_time: now.toISOString(),
    session_id: params.station.session_id,
    clock_drift_seconds: clockDriftSeconds,
    clock_warning:
      clockDriftSeconds !== null && Math.abs(clockDriftSeconds) > 120
        ? "L'horloge de cette tablette est décalée de plus de deux minutes. Les durées affichées restent celles du serveur."
        : null,
    auto_lock_seconds: params.station.auto_lock_seconds,
  };
}

/* -------------------------------------------------------------------------- */
/* Machines                                                                   */
/* -------------------------------------------------------------------------- */

export async function svcListMachines(params: {
  station: StationContext;
  jwtActor?: Actor | null;
}): Promise<Record<string, unknown>> {
  const canSupervise = await hasStationSensitiveAuthority(params.station, params.jwtActor);
  const machines = await repoListSelectableMachines({
    workshop_zone: params.station.device_zone,
    limit: 200,
  });

  const evaluated = machines.map((machine) => {
    const verdict = evaluateMachineSelectability({
      machine: { ...machine, archived_at: null },
      actorUserId: params.station.user.id,
      deviceZone: params.station.device_zone,
      enforceZone: true,
    });
    return {
      id: machine.id,
      code: machine.code,
      name: machine.name,
      workshop_zone: machine.workshop_zone,
      selectable: verdict.selectable,
      reason: verdict.reason,
      reason_code: verdict.reason_code,
      busy_by_other: verdict.busy_by_other,
      // On montre QUI occupe la machine seulement à qui a le droit de superviser.
      occupied_by: canSupervise
        ? machine.active_operator_label
        : machine.active_operator_user_id
          ? "un autre opérateur"
          : null,
      active_of_numero: machine.active_of_numero,
      active_since: machine.active_since,
    };
  });

  return {
    assignment_mode: params.station.device_assignment_mode,
    // Une tablette fixe n'offre pas de choix : elle affiche sa machine.
    locked_to_machine: params.station.device_assignment_mode === "FIXED",
    current_machine_id: params.station.machine_id,
    machines: evaluated,
  };
}

export async function svcConfirmMachine(params: {
  station: StationContext;
  body: StationConfirmMachineDTO;
  jwtActor?: Actor | null;
}): Promise<Record<string, unknown>> {
  if (params.station.device_assignment_mode === "FIXED") {
    throw new HttpError(
      409,
      "STATION_DEVICE_FIXED",
      "Cette tablette est affectée à une machine : elle ne peut pas en changer."
    );
  }

  const machines = await repoListSelectableMachines({
    workshop_zone: params.station.device_zone,
    limit: 200,
  });
  const machine = machines.find((m) => m.id === params.body.machine_id);
  if (!machine) {
    await repoStationAudit({
      event_type: "MACHINE_REFUSED",
      outcome: "DENIED",
      reason_code: "OUT_OF_SCOPE",
      device_id: params.station.device_id,
      session_id: params.station.session_id,
      user_id: params.station.user.id,
      machine_id: params.body.machine_id,
    });
    throw new HttpError(
      403,
      "STATION_MACHINE_NOT_ALLOWED",
      "Cette machine n'est pas accessible depuis ce poste."
    );
  }

  const verdict = evaluateMachineSelectability({
    machine: { ...machine, archived_at: null },
    actorUserId: params.station.user.id,
    deviceZone: params.station.device_zone,
    enforceZone: true,
  });

  if (!verdict.selectable) {
    // Une machine occupée n'est jamais prise de force : reprendre exige une
    // décision explicite ET la capacité de supervision.
    if (verdict.busy_by_other && params.body.switch_decision === "SUPERVISOR_OVERRIDE") {
      assertOperatorSwitchDecided({
        hasActiveExecution: true,
        decision: "SUPERVISOR_OVERRIDE",
        actorIsSuperadmin: await hasStationSensitiveAuthority(params.station, params.jwtActor),
      });
    } else {
      await repoStationAudit({
        event_type: "MACHINE_REFUSED",
        outcome: "DENIED",
        reason_code: verdict.reason_code,
        device_id: params.station.device_id,
        session_id: params.station.session_id,
        user_id: params.station.user.id,
        machine_id: machine.id,
      });
      throw new HttpError(409, `STATION_${verdict.reason_code}`, verdict.reason, {
        machine: { id: machine.id, code: machine.code, name: machine.name },
        active_of_numero: machine.active_of_numero,
      });
    }
  }

  const session = await repoConfirmSessionMachine({
    sessionId: params.station.session_id,
    machineId: machine.id,
  });
  await repoStationAudit({
    event_type: "MACHINE_CONFIRMED",
    device_id: params.station.device_id,
    session_id: session.id,
    user_id: params.station.user.id,
    machine_id: machine.id,
  });

  return {
    machine: { id: machine.id, code: machine.code, name: machine.name },
    session_id: session.id,
  };
}

/* -------------------------------------------------------------------------- */
/* File de travail                                                            */
/* -------------------------------------------------------------------------- */

export async function svcWorklist(params: {
  station: StationContext;
  query: StationWorklistQueryDTO;
  jwtActor?: Actor | null;
}): Promise<Record<string, unknown>> {
  const machineOnly = !params.query.material_only && Boolean(params.station.machine_id) &&
    (params.station.device_assignment_mode === "FIXED" || params.query.machine_only);
  const rows = await repoWorklist({
    machineId: params.query.material_only ? null : params.station.machine_id,
    workshopZone: params.station.device_zone,
    q: params.query.q ?? null,
    machineOnly,
    includeBlocked: params.query.include_blocked,
    materialOnly: params.query.material_only,
  });

  const canViewCosts = await hasStationSensitiveAuthority(params.station, params.jwtActor);

  const items = rows.map((row) => {
    const remaining = row.quantite_lancee - row.quantite_bonne - row.quantite_rebut;
    const readiness = assessOperationReadiness({
      of_statut: row.of_statut,
      material_preparation_required: row.material_preparation_required,
      prepared_prelaunch: row.prepared_prelaunch,
      operation_status: row.operation_status,
      empty_cut_candidate: params.query.material_only && row.operation_status === "DONE",
      has_pending_predecessor: row.has_pending_predecessor,
      transferred_blanks: row.transferred_blanks,
      active_incident: row.active_incident,
      has_active_execution_by_other:
        row.active_by_user_id !== null && row.active_by_user_id !== params.station.user.id,
      // Découpe : l'OF fournit son affectation, aucune machine à choisir sur le poste.
      machine_matches: params.query.material_only || !row.machine_id || row.machine_id === params.station.machine_id ||
        (params.station.device_assignment_mode === "MOBILE" && !params.station.machine_id),
      machine_available: row.machine_is_available,
      has_technical_snapshot: row.has_technical_snapshot,
      has_plan_document: row.has_plan_document,
      first_article_pending: row.first_article_required && !row.first_article_passed,
      qty_pending_control: row.qty_pending_control,
      remaining_quantity: row.operation_remaining,
    });

    return stripCostFields(
      {
        operation_id: row.operation_id,
        phase: row.phase,
        designation: row.designation,
        operation_status: row.operation_status,
        operation_remaining: row.operation_remaining,
        ...(row.transferred_blanks ? { transferred_blanks: row.transferred_blanks } : {}),
        of: {
          id: row.of_id,
          numero: row.of_numero,
          statut: row.of_statut,
          priority: row.of_priority,
          date_fin_prevue: row.date_fin_prevue,
          quantite_lancee: row.quantite_lancee,
          remaining,
        },
        piece: row.piece_code
          ? { code: row.piece_code, designation: row.piece_designation }
          : null,
        affaire: row.affaire_id ? { id: row.affaire_id, reference: row.affaire_reference } : null,
        machine: row.machine_id
          ? { id: row.machine_id, code: row.machine_code, name: row.machine_name }
          : null,
        // Le temps prévu n'est affiché QUE s'il a réellement été renseigné : un
        // « 0 h 00 » se lit comme « instantané » et détruit la confiance.
        planned_hours: row.temps_total_planned > 0 ? row.temps_total_planned : null,
        real_hours: row.temps_total_real,
        readiness: row.plan_blocked ? 'BLOCKED' : readiness.level,
        readiness_headline: row.plan_alert || readiness.headline,
        readiness_reasons: readiness.reasons,
        qty_pending_control: row.qty_pending_control,
        ...(row.material_preparation_required ? { material_preparation_required: true } : {}),
        work_state: row.plan_blocked || row.material_preparation_required ? "BLOCKED" : row.active_by_user_id === params.station.user.id
          ? "IN_PROGRESS"
          : row.qty_pending_control > 0
            ? "PENDING_ENTRY"
            : readiness.level === "READY"
              ? "NEXT_READY"
              : "BLOCKED",
        next_action: row.active_incident || row.material_preparation_required ? readiness.headline : row.active_by_user_id === params.station.user.id
          ? "Reprendre l'exécution en cours et terminer les saisies attendues."
          : row.qty_pending_control > 0
            ? "Faire statuer la Qualité sur les quantités en attente."
            : readiness.level === "READY"
              ? "Ouvrir le dossier pour démarrer."
              : readiness.headline,
        scan_identifier: buildStationOperationScanIdentifier(row.of_numero, row.phase),
        hierarchy: {
          parent_of_id: row.parent_of_id,
          child_count: row.child_of_count,
          child_pending: row.child_of_pending,
        },
        busy_by_other:
          row.active_by_user_id !== null && row.active_by_user_id !== params.station.user.id,
        mine: !row.material_preparation_required && row.active_by_user_id === params.station.user.id,
      },
      canViewCosts
    );
  });

  const visible = params.query.include_blocked
    ? items
    : items.filter((item) => item.readiness !== "BLOCKED" || item.mine);

  // Classer toute la fenêtre de candidats avant de limiter la liste du poste.
  const exactId = params.query.q && /^\d+$/.test(params.query.q) ? Number(params.query.q) : null;
  visible.sort((a, b) =>
    Number(b.of.id === exactId) - Number(a.of.id === exactId) ||
    compareWorklistEntries(
      { readiness: a.readiness, due_date: a.of.date_fin_prevue, phase: a.phase, mine: a.mine, pending_entry: a.qty_pending_control > 0 },
      { readiness: b.readiness, due_date: b.of.date_fin_prevue, phase: b.phase, mine: b.mine, pending_entry: b.qty_pending_control > 0 }
    )
  );

  const offset = params.query.offset ?? 0;
  const page = visible.slice(offset, offset + params.query.limit);
  const progress=await readWorkshopProgress(pool,page.map(item=>item.of.id),"STATION");
  const filtered=page.map(item=>{
    const phase=progress.get(item.operation_id);
    if (!phase) return {...item, reserved_lot_status:null};
    return {...item, operation_target:phase.target, operation_remaining:phase.remaining,
      operation_unit:phase.unit, reserved_lot_status:phase.reservedLotStatus ?? null};
  });
  const recommended = filtered.find((item) => item.mine) ?? filtered.find((item) => item.readiness === "READY" && !item.reserved_lot_status) ?? null;

  return {
    server_time: new Date().toISOString(),
    machine_id: machineOnly ? params.station.machine_id : null,
    has_more: offset + filtered.length < visible.length,
    /** L'ordre est EXPLIQUÉ, jamais un score opaque. */
    ordering_explanation: WORKLIST_ORDERING_EXPLANATION,
    can_return_bar: params.station.canReturnBar === true,
    recommended_operation_id: recommended?.operation_id ?? null,
    recommendation_reason: recommended?.readiness_headline ?? null,
    pending_entry_count: filtered.filter((item) => item.qty_pending_control > 0).length,
    total: filtered.length,
    items: filtered,
  };
}

export async function svcScan(params: {
  station: StationContext;
  body: StationScanDTO;
}): Promise<Record<string, unknown>> {
  let code = params.body.code
  let labelOfId: string | null = null
  if (/^CERP:/i.test(code.trim())) {
    const eventId = randomUUID()
    const result = await resolveIdentification({
      code,
      flow: "START_WORK_ORDER",
      source: "KEYBOARD",
      expected_entity_types: ["WORK_ORDER"],
      device_id: params.station.device_id,
      event_id: eventId,
      client_scanned_at: new Date().toISOString(),
    }, {
      user_id: params.station.user.id,
      role: params.station.user.role,
      request_id: null,
      correlation_id: eventId,
    })
    if (!result.ok || result.entity?.type !== "WORK_ORDER") {
      throw new HttpError(404, "STATION_SCAN_UNRESOLVED", "Étiquette d’OF non reconnue ou indisponible sur ce poste.")
    }
    labelOfId = result.entity.id
    code = result.entity.code
  }
  const fixed = params.station.device_assignment_mode === "FIXED";
  if (fixed && !params.station.machine_id) {
    throw new HttpError(409, "STATION_MACHINE_REQUIRED", "Faites vérifier la machine affectée à cette tablette.");
  }
  const resolved = fixed
    ? await repoResolveScan(code, params.body.material_only, params.station.machine_id!)
    : await repoResolveScan(code, params.body.material_only);
  if (!resolved || (labelOfId !== null && String(resolved.of_id) !== labelOfId)) {
    throw new HttpError(
      404,
      "STATION_SCAN_UNRESOLVED",
      "Code non reconnu. Vérifiez l'étiquette ou saisissez le numéro d'OF."
    );
  }
  if (resolved.choices?.length) {
    if (params.body.choose_phase) return {
      ...resolved, choices: await describeStationChoices(resolved.of_id, resolved.choices, params.station.machine_id, fixed),
    };
    throw new HttpError(409, "STATION_SCAN_PHASE_REQUIRED",
      `Plusieurs phases pour ${resolved.of_numero}. Scannez le numéro suivi de / et du numéro de phase.`);
  }
  if (!resolved.operation_id) {
    throw new HttpError(
      409,
      "STATION_SCAN_NO_OPEN_OPERATION",
      params.body.material_only
        ? `L'OF ${resolved.of_numero} n'a aucune opération matière ouverte et préparée. Si la découpe est prévue, vérifiez sa préparation dans « Matière et achats » sur l’OF.`
        : `L'OF ${resolved.of_numero} n'a aucune opération ouverte.`
    );
  }
  return resolved;
}

/* -------------------------------------------------------------------------- */
/* Dossier opérateur                                                          */
/* -------------------------------------------------------------------------- */

export async function svcDossier(params: {
  station: StationContext;
  ofId: number;
  operationId: string;
  jwtActor?: Actor | null;
}): Promise<Record<string, unknown>> {
  const raw = await repoDossier({
    ofId: params.ofId,
    operationId: params.operationId,
    userId: params.station.user.id,
  });
  if (!raw) {
    throw new HttpError(
      404,
      "STATION_DOSSIER_UNKNOWN",
      "Cette opération d'ordre de fabrication est introuvable."
    );
  }

  const r = raw as unknown as Record<string, any>;
  const core = r.of_core ?? {};
  const piece = r.piece ?? null;
  const pieceVersion = r.piece_version ?? null;
  const canViewCosts = await hasStationSensitiveAuthority(params.station, params.jwtActor);
  const deliveryAffairs = core.operation_type === "EMBALLAGE"
    ? await readOfDeliveryAffairs(pool, params.ofId) : undefined;

  // --- Plan : le snapshot FIGÉ fait foi, jamais « la dernière version ». -----
  const planRows: Array<Record<string, unknown>> = r.plan_documents ?? [];
  const sameOperator = params.station.canReadGed !== false && stationMayReadOfFiles(params.station.user, params.jwtActor);
  const machineId = params.station.canReadMachineDocuments && params.station.user.id === params.jwtActor?.id &&
    Number(core.of_id) === params.ofId && core.operation_id === params.operationId && core.machine_id === r.machine?.id
    ? core.machine_id : null;
  const ofFiles = sameOperator &&
    Number(core.of_id) === params.ofId && core.operation_id === params.operationId &&
    core.piece_technique_version_id && core.technical_snapshot_sha256
    ? stationOfFiles(raw.of_documents).filter(file => file.role !== "PLAN_CLIENT" ||
      planRows.some(row => row.from_of === true && row.id === file.id && row.sha256 === file.sha256))
    : [];
  const plans = new Map(ofFiles.filter(file => file.role === "PLAN_CLIENT").map(file => [file.id, file]));
  const documents: PlanDocumentRef[] = planRows
    .filter(row => !row.from_of || (typeof row.sha256 === "string" && plans.get(String(row.id))?.sha256 === row.sha256))
    .map((d: any) => ({
      id: d.id,
      label: d.label ?? null,
      original_name: d.original_name,
      mime_type: d.mime_type,
      size_bytes: Number(d.size_bytes ?? 0),
      sha256: d.sha256 ?? null,
      piece_technique_id: core.piece_technique_id,
      piece_technique_version_id: d.piece_technique_version_id,
    }));

  const planResolution = resolvePlanForSnapshot({
    snapshot: {
      piece_technique_version_id: core.piece_technique_version_id ?? null,
      snapshot_sha256: core.technical_snapshot_sha256 ?? null,
      snapshot_at: core.technical_snapshot_at ? new Date(core.technical_snapshot_at) : null,
    },
    documentsForSnapshotVersion: documents,
    latestVersionIndice: r.latest_indice ?? null,
    snapshotIndice: pieceVersion?.indice ?? null,
  });

  // --- Instruments : éligibilité décidée par le SERVEUR (#228/#229). --------
  const characteristics = (r.characteristics ?? []) as any[];
  const instruments = ((r.instruments ?? []) as any[]).map((instrument) => {
    const state: InstrumentState = {
      id: instrument.id,
      code: instrument.code ?? null,
      designation: instrument.designation ?? null,
      statut: instrument.statut ?? null,
      criticite: instrument.criticite ?? null,
      categorie: instrument.categorie_code ?? instrument.categorie ?? null,
      next_due_date: null,
      deleted: false,
    };

    // Un instrument mis en quarantaine par la Métrologie n'est jamais proposé
    // comme utilisable : la décision appartient à #229, pas au poste.
    const quarantined = Boolean(instrument.quarantine_reason) || instrument.etat === "QUARANTAINE";

    const usage = evaluateInstrumentUsage({
      characteristic: {
        key: "generic",
        requires_instrument: true,
        instrument_category: null,
      },
      instrument: state,
      at: new Date(),
      policy: { block_on_overdue_critical: true },
    });

    return {
      id: instrument.id,
      code: instrument.code,
      designation: instrument.designation,
      categorie: instrument.categorie_code ?? instrument.categorie,
      etat: instrument.etat ?? instrument.statut,
      criticite: instrument.criticite,
      unite: instrument.unite,
      plage: { min: instrument.plage_min, max: instrument.plage_max },
      resolution: instrument.resolution,
      usable: !quarantined && usage.allowed,
      usage_code: quarantined ? "INSTRUMENT_QUARANTINED" : usage.code,
      usage_message: quarantined
        ? `Instrument en quarantaine : ${instrument.quarantine_reason ?? "décision Métrologie"}.`
        : usage.message,
      last_conforme_at: instrument.last_conforme_at ?? null,
    };
  });

  const firstArticleChars = characteristics.filter((c) => c.trigger_type === "FIRST_ARTICLE");
  const controls = (r.controls ?? []) as any[];
  const firstArticlePassed = controls.some(
    (c) => c.trigger_type === "FIRST_ARTICLE" && c.verdict === "CONFORME"
  );
  const firstArticleRequired = firstArticleChars.length > 0;

  const declarations = r.declarations ?? {
    qty_good: 0,
    qty_scrap: 0,
    qty_rework: 0,
    qty_pending_control: 0,
  };

  const remaining =
    Number(core.quantite_lancee ?? 0) -
    Number(core.quantite_bonne ?? 0) -
    Number(core.quantite_rebut ?? 0);

  const nextActions: NextBusinessAction[] = [];
  if (Number(declarations.qty_pending_control ?? 0) > 0) {
    nextActions.push({
      code: "QUALITY_DECISION",
      label: "Des quantités attendent une décision Qualité.",
      owning_module: "Qualité 360 (#228)",
      actionable_here: false,
    });
  }
  if (remaining <= 0) {
    nextActions.push({
      code: "PRODUCTION_RECEIPT",
      label: "Quantité lancée couverte : la mise en stock passe par la réception de production.",
      owning_module: "Réception de production (#223)",
      actionable_here: false,
    });
  }

  await repoStationAudit({
    event_type: "DOSSIER_OPENED",
    device_id: params.station.device_id,
    session_id: params.station.session_id,
    user_id: params.station.user.id,
    of_id: params.ofId,
    operation_id: params.operationId,
  });

  return {
    server_time: new Date().toISOString(),
    ...(deliveryAffairs ? { delivery_affairs: deliveryAffairs } : {}),

    operation_progress: r.operation_progress ?? [],

    identity: stripCostFields(
      {
        of: {
          id: Number(core.of_id),
          numero: core.numero,
          statut: core.statut,
          priority: core.priority,
          quantite_lancee: Number(core.quantite_lancee ?? 0),
          quantite_bonne: Number(core.quantite_bonne ?? 0),
          quantite_rebut: Number(core.quantite_rebut ?? 0),
          remaining,
          date_lancement_prevue: core.date_lancement_prevue,
          date_fin_prevue: core.date_fin_prevue,
          notes: core.notes,
        },
        operation: {
          id: core.operation_id,
          ...(core.series_owner ? {series_owner:String(core.series_owner)} : {}),
          phase: Number(core.phase ?? 0),
          designation: core.operation_designation,
          status: core.operation_status,
          type_operation: core.operation_type ?? null,
        ...(core.precut_units === true ? { precut_units: true } : {}),
          previous_good: core.previous_good == null ? null : Number(core.previous_good),
          notes: core.operation_notes,
          planned_hours: Number(core.temps_total_planned ?? 0) > 0 ? Number(core.temps_total_planned) : null,
          real_hours: Number(core.temps_total_real ?? 0),
        },
        piece: piece
          ? {
              code: piece.code_piece,
              designation: piece.designation,
              designation_2: piece.designation_2,
              ensemble: Boolean(piece.ensemble),
            }
          : null,
        version: pieceVersion
          ? {
              indice: pieceVersion.indice,
              plan_reference: pieceVersion.plan_reference,
              matiere_prevue: pieceVersion.matiere_prevue,
              statut: pieceVersion.statut,
              date_application: pieceVersion.date_application,
            }
          : null,
        client: r.client
          ? {
              id: String(r.client.id),
              code: r.client.code ?? null,
              company_name: r.client.company_name,
              logo_url: null,
              logo_asset: await resolveClientLogoAsset(r.client.logo_path),
            }
          : null,
        affaire: r.affaire ? { id: Number(r.affaire.id), reference: r.affaire.reference } : null,
        machine: r.machine
          ? { id: r.machine.id, code: r.machine.code, name: r.machine.name, status: r.machine.status }
          : null,
        poste: r.poste ? { id: r.poste.id, code: r.poste.code, label: r.poste.label } : null,
      },
      canViewCosts
    ),

    // Le snapshot est la RÉFÉRENCE : on expose son empreinte pour qu'un litige
    // puisse être tranché sur pièce.
    snapshot: {
      piece_technique_version_id: core.piece_technique_version_id ?? null,
      sha256: core.technical_snapshot_sha256 ?? null,
      frozen_at: core.technical_snapshot_at ?? null,
      indice: pieceVersion?.indice ?? null,
      latest_indice: r.latest_indice ?? null,
      is_superseded: Boolean(
        r.latest_indice && pieceVersion?.indice && r.latest_indice !== pieceVersion.indice
      ),
    },

    plan: {
      access_denied: !sameOperator && planRows.length > 0,
      document: sameOperator && planResolution.document
        ? {
            id: planResolution.document.id,
            label: plans.get(planResolution.document.id)?.label ?? planResolution.document.label,
            ...(plans.has(planResolution.document.id) ? { version_number: plans.get(planResolution.document.id)?.version_number } : {}),
            file_name: planResolution.document.original_name,
            mime_type: planResolution.document.mime_type,
            size_bytes: planResolution.document.size_bytes,
            sha256: planResolution.document.sha256,
            // Chemin de téléchargement CONSTRUIT PAR LE SERVEUR. Le client
            // n'assemble jamais un chemin de fichier lui-même, et la route
            // cible applique ses propres contrôles d'accès. Ce n'est pas un
            // chemin disque : `storage_path` ne sort jamais d'ici.
            download_path: `/ged/versions/${planResolution.document.id}/content`,
          }
        : null,
      matches_snapshot: planResolution.matches_snapshot,
      pending_review: !!(sameOperator && r.has_submitted_plan && !planResolution.document),
      can_attach: !!(sameOperator && params.jwtActor && roleHasGedCapability(params.jwtActor.role, "upload")
        && core.piece_technique_version_id && core.technical_snapshot_sha256 && !planResolution.document
        && !r.has_submitted_plan && ["BROUILLON","PLANIFIE","EN_COURS","EN_PAUSE"].includes(core.statut)),
      warning: !sameOperator && planRows.length ? null : planResolution.warning,
    },

    // The main viewer already shows the first approved client plan.
    of_documents: ofFiles.filter(file => file.id !== planResolution.document?.id),
    documents: (r.documents ?? []).map((d: any) => ({
      id: d.id,
      label: d.label,
      file_name: d.original_name,
      mime_type: d.mime_type,
      size_bytes: Number(d.size_bytes ?? 0),
      sha256: d.sha256,
      created_at: d.created_at,
      download_path: documentDownloadPath(core.piece_technique_id, d.id),
    })),

    instructions: {
      gamme: (r.instructions ?? []).map((i: any) =>
        stripCostFields(
          {
            phase: Number(i.phase ?? 0),
            designation: i.designation,
            designation_2: i.designation_2,
            consignes: i.consignes,
            numero_programme: i.numero_programme,
            programmes_complementaires: Array.isArray(i.programmes_complementaires)
              ? i.programmes_complementaires.filter((code: unknown) =>
                typeof code === "string" && code.trim().length > 0 && code.length <= 60).slice(0, 19)
              : [],
            programme_ponctuel: i.programme_ponctuel,
            type_operation: i.type_operation,
            tp: i.tp,
            tf_unit: i.tf_unit,
          },
          canViewCosts
        )
      ),
      dossier_documents: (r.dossier_documents ?? []).map((d: any) => ({
        id: d.id,
        slot_key: d.slot_key,
        label: d.label,
        commentaire: d.commentaire,
        document_id: d.document_id,
        file_name: d.file_name,
        mime_type: d.mime_type,
        size_bytes: d.file_size_bytes ? Number(d.file_size_bytes) : null,
      })),
    },

    material: {
      expected: pieceVersion?.matiere_prevue ?? null,
      consumptions: (r.materials ?? []).map((m: any) => ({
        id: m.id,
        article: m.article_id ? { id: m.article_id, code: m.article_code, designation: m.article_designation } : null,
        lot: m.lot_id ? { id: m.lot_id, code: m.lot_code, supplier_lot_code: m.supplier_lot_code, status: m.lot_status } : null,
        qty: Number(m.qty ?? 0),
        unit_code: m.unit_code,
        effective_at: m.effective_at,
        status: m.status,
      })),
      // Le poste LIT la consommation : il ne la crée pas. Scanner un lot ici
      // n'engendre aucun mouvement de stock.
      notice:
        "Scannez pour identifier la matière. Le stock change lors de la confirmation du débit ou du prélèvement.",
    },

    quality: {
      characteristics: characteristics.map((c) => ({
        plan_code: c.plan_code,
        plan_version: c.plan_version,
        trigger_type: c.trigger_type,
        characteristic_key: c.characteristic_key,
        label: c.label,
        characteristic_type: c.characteristic_type,
        value_kind: c.value_kind,
        unit: c.unit,
        nominal: c.nominal,
        tolerance_min: c.tolerance_min,
        tolerance_max: c.tolerance_max,
        criticality: c.criticality,
        mandatory: c.mandatory,
        requires_instrument: c.requires_instrument,
        instrument_category: c.instrument_category,
        method: c.method,
        sampling_rule: c.sampling_rule,
        sampling_value: c.sampling_value,
      })),
      controls: controls.map((c) => ({
        id: c.id,
        reference: c.reference,
        trigger_type: c.trigger_type,
        status: c.status,
        verdict: c.verdict,
        control_date: c.control_date,
        qty_controlled: c.qty_controlled,
        qty_conforming: c.qty_conforming,
      })),
      first_article: {
        required: firstArticleRequired,
        passed: firstArticlePassed,
        // C'est le PLAN DE CONTRÔLE qui décide, pas une règle universelle
        // câblée dans le poste.
        blocks_series: firstArticleRequired && !firstArticlePassed,
        message: firstArticleRequired
          ? firstArticlePassed
            ? "Premier article prononcé conforme : la série est autorisée."
            : "Premier article exigé par le plan de contrôle. La série reste interdite tant que la Qualité n'a pas tranché."
          : "Aucun premier article exigé par le plan de contrôle applicable.",
      },
      instruments,
    },

    machine_documents: (r.machine_documents ?? []).map((d: any) => ({
      id: d.id,
      title: d.title,
      document_type: d.document_type,
      revision: d.revision,
      mime_type: d.mime_type,
      size_bytes: d.size_bytes ? Number(d.size_bytes) : null,
      sha256: d.sha256,
      url: null,
      download_path: stationMachineFilePath(machineId,d),
    })),

    hierarchy: {
      parent: r.parent ?? null,
      children: (r.children ?? []).map((c: any) => ({
        of_id: Number(c.of_id),
        numero: c.numero,
        statut: c.statut,
        piece_code: c.piece_code,
        piece_designation: c.piece_designation,
        quantite_lancee: Number(c.quantite_lancee ?? 0),
        quantite_bonne: Number(c.quantite_bonne ?? 0),
        quantite_rebut: Number(c.quantite_rebut ?? 0),
      })),
      structure_path: core.structure_path ?? null,
    },

    execution: {
      active: r.active_execution ?? null,
      paused: r.active_execution ? null : r.paused_execution ?? null,
      declarations,
    },

    pending_handover: r.pending_handover ?? null,

    next_business_actions: nextActions,

    // Ce que le poste ne fera JAMAIS, affiché à l'opérateur pour qu'il ne
    // suppose pas d'effets invisibles.
    boundaries: [
      "Le pointage de fabrication est distinct de la présence RH.",
      "Le débit, le prélèvement et la mise en stock demandent une confirmation.",
      "Les références des programmes CN sont consultables ici. Ce poste ne les transmet pas à la machine.",
    ],
  };
}

/* -------------------------------------------------------------------------- */
/* Transmission de poste                                                      */
/* -------------------------------------------------------------------------- */

export async function svcCreateHandover(params: {
  station: StationContext;
  body: StationHandoverDTO;
  idempotencyKey: string;
}): Promise<Record<string, unknown>> {
  assertHandoverParties({
    outgoingUserId: params.station.user.id,
    incomingUserId: params.body.incoming_user_id,
  });

  const handover = await repoCreateHandover({
    device_id: params.station.device_id,
    machine_id: params.station.machine_id,
    of_id: params.body.of_id ?? null,
    operation_id: params.body.operation_id ?? null,
    pointage_id: params.body.pointage_id ?? null,
    outgoing_user_id: params.station.user.id,
    incoming_user_id: params.body.incoming_user_id,
    machine_state: params.body.machine_state,
    qty_done: params.body.qty_done ?? null,
    defects: params.body.defects ?? null,
    tooling_left: params.body.tooling_left ?? null,
    remaining_actions: params.body.remaining_actions ?? null,
    comment: params.body.comment ?? null,
    idempotency_key: params.idempotencyKey,
  });

  return {
    handover,
    // Une transmission décrit ; elle ne débite aucun temps et n'écrit rien en RH.
    notice:
      "Transmission enregistrée. Elle ne modifie aucun temps déjà déclaré et ne crée aucune donnée de présence RH.",
  };
}

export async function svcListHandovers(params: {
  station: StationContext;
  onlyPending: boolean;
  includeOperators?: boolean;
}): Promise<Record<string, unknown>> {
  const items = await repoListHandoversForUser({
    userId: params.station.user.id,
    onlyPending: params.onlyPending,
    limit: 50,
  });
  const operators = params.includeOperators ? await repoListHandoverOperators(params.station.user.id) : undefined;
  return { total: items.length, items, ...(operators ? { operators } : {}) };
}

export async function svcAcknowledgeHandover(params: {
  station: StationContext;
  id: string;
  jwtActor?: Actor | null;
}): Promise<Record<string, unknown>> {
  const existing = await repoGetHandover(params.id);
  if (!existing) throw new HttpError(404, "STATION_HANDOVER_UNKNOWN", "Transmission introuvable.");

  assertHandoverAcknowledgeable({
    incomingUserId: existing.incoming_user.id,
    actorUserId: params.station.user.id,
    actorIsSuperadmin: await hasStationSensitiveAuthority(params.station, params.jwtActor),
    alreadyAcknowledgedAt: existing.acknowledged_at ? new Date(existing.acknowledged_at) : null,
  });

  const updated = await repoAcknowledgeHandover({ id: params.id, actorUserId: params.station.user.id });
  return { handover: updated };
}

/* -------------------------------------------------------------------------- */
/* Administration des appareils et supports                                   */
/* -------------------------------------------------------------------------- */

export async function svcEnrollDevice(params: {
  actor: Actor;
  body: EnrollDeviceDTO;
}): Promise<DeviceRow> {
  return repoEnrollDevice({
    label: params.body.label,
    code_prefix: params.body.code_prefix,
    site: params.body.site ?? null,
    workshop_zone: params.body.workshop_zone ?? null,
    assignment_mode: params.body.assignment_mode,
    machine_id: params.body.machine_id ?? null,
    auto_lock_seconds: params.body.auto_lock_seconds,
    session_max_seconds: params.body.session_max_seconds,
    actorUserId: params.actor.id,
  });
}

export async function svcUpdateDevice(params: AssignmentIdentity & {
  actor: Actor;
  id: string;
  body: UpdateDeviceDTO;
}): Promise<DeviceRow> {
  const assignment=params.body.tablet_assignment;
  if (assignment) {
    await assertPairedDirectoryTablet(params.id,params);
    return repoUpdateDevice({
      id: params.id, actorUserId: params.actor.id, assignment,
      patch:{
        operator_home:assignment.home==="ERP"?null:assignment.home==="CUTTING"?"CUTTING":"WORKSHOP",
        assignment_mode:assignment.home==="FIXED"?"FIXED":"MOBILE",
        machine_id:assignment.machine_id,
      },
    });
  }
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params.body)) {
    if (value !== undefined) patch[key] = value;
  }
  return repoUpdateDevice({ id: params.id, patch, actorUserId: params.actor.id });
}

export async function svcRevokeDevice(params: {
  actor: Actor;
  id: string;
  reason: string;
}): Promise<Record<string, unknown>> {
  const result = await repoRevokeDevice({
    id: params.id,
    reason: params.reason,
    actorUserId: params.actor.id,
  });
  return {
    device: result.device,
    closed_sessions: result.closed_sessions,
    // Révoquer une tablette ferme des sessions ; cela n'arrête AUCUN pointage.
    notice:
      "Tablette révoquée et sessions fermées. Les pointages en cours ne sont pas arrêtés : ils restent la propriété du suivi de production.",
  };
}

export async function svcListDevices(params: { query: ListDevicesQueryDTO }): Promise<DeviceRow[]> {
  return repoListDevices({
    device_id:params.query.device_id,
    status: params.query.status,
    workshop_zone: params.query.workshop_zone,
    q: params.query.q,
    limit: params.query.limit,
  });
}

export async function svcIssueCredential(params: {
  actor: Actor;
  body: IssueCredentialDTO;
}): Promise<Record<string, unknown>> {
  const created = await repoIssueCredential({
    user_id: params.body.user_id,
    credential_type: params.body.credential_type,
    credential: params.body.credential,
    label: params.body.label ?? null,
    actorUserId: params.actor.id,
  });
  // L'empreinte n'est jamais renvoyée : elle ne quitte pas la base.
  return { credential: created };
}

export async function svcRevokeCredential(params: {
  actor: Actor;
  id: string;
  reason: string;
}): Promise<Record<string, unknown>> {
  await repoRevokeCredential({ id: params.id, reason: params.reason, actorUserId: params.actor.id });
  return { revoked: true };
}

export async function svcListCredentials(params: {
  actor: Actor;
  userId: number;
}): Promise<Record<string, unknown>> {
  // Anti-IDOR : on ne liste les supports d'un tiers qu'avec la capacité
  // d'administration.
  if (params.actor.id !== params.userId) {
    if (!params.actor.mfaAssured || !(await isSuperadmin(params.actor.id))) {
      throw new HttpError(
        403,
        "STATION_CAPABILITY_REQUIRED",
        "La capacité de poste 'administer_credentials' est requise."
      );
    }
  }
  const items = await repoListCredentials(params.userId);
  return { total: items.length, items };
}

export async function svcStationAudit(params: {
  query: StationAuditQueryDTO;
}): Promise<Record<string, unknown>> {
  const items = await repoListStationAudit({
    device_id: params.query.device_id,
    user_id: params.query.user_id,
    event_type: params.query.event_type,
    outcome: params.query.outcome,
    limit: params.query.limit,
  });
  return { total: items.length, items };
}

export async function svcSessionOwnershipGuard(params: {
  actor: Actor;
  sessionUserId: number;
  action: string;
}): Promise<void> {
  assertOwnSessionOrSupervision({
    actorUserId: params.actor.id,
    actorIsSuperadmin: params.actor.mfaAssured && await isSuperadmin(params.actor.id),
    sessionUserId: params.sessionUserId,
    action: params.action,
  });
}
