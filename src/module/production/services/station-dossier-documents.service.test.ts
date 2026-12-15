import type { Request, Response } from "express";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ dossier: vi.fn(), audit: vi.fn(), profile: vi.fn() }));
vi.mock("../../../config/database", () => ({ default: {} }));
vi.mock("../../../shared-directory/site-runtime", () => ({ sharedDirectoryClient: vi.fn(), validateSiteDirectoryToken: vi.fn() }));
vi.mock("../../operational-media/repository/operational-media.repository", () => ({ findAssetIdsByStorageKeys: vi.fn() }));
vi.mock("../../identification/identification.service", () => ({ resolveIdentification: vi.fn() }));
vi.mock("../../access-control/services/access-control.service", () => ({ isSuperadmin: vi.fn(), resolveAccessProfile: mocks.profile }));
vi.mock("../../access-control/middlewares/sensitive-capability.middleware", () => ({ hasActiveSensitiveMfaAssurance: vi.fn() }));
vi.mock("../repository/station.repository", () => ({ repoDossier: mocks.dossier, repoStationAudit: mocks.audit }));

import { requireStationCapability, type StationContext } from "../middlewares/station-authorization.middleware";
import { svcDossier } from "./station.service";

const operator = { id: 8, role: "Atelier", username: "ATELIER", name: null, surname: null };
const station: StationContext = { session_id: "s1", device_id: "d1", device_code: "atelier", device_zone: null,
  device_assignment_mode: "MOBILE", machine_id: null, user: operator, auto_lock_seconds: 300 };
const login = { id: 8, role: "Atelier", mfa: false, mfaAssured: false };
const params = { ofId: 75, operationId: "op-20", jwtActor: login, station };
const plan = { from_of:true, id: "c69d8ba1-0dd8-4efa-bbd1-cb753e24656c", version_number: 2,
  label: "Plan", original_name: "P01-B.pdf", sha256: "a".repeat(64), mime_type: "application/pdf",
  size_bytes: 420, role: "PLAN_CLIENT", piece_technique_version_id:"pt-v1" };
const setting = { ...plan, id: "a9252ce5-e823-41c5-814b-243834f73ecc", label:"Réglage", role:"FICHE_REGLAGE",
  original_name:"montage.pdf", storage_path:"secret", purchase_price:123 };
const raw = { of_core: { of_id:75, operation_id:"op-20", piece_technique_version_id:"pt-v1",
  technical_snapshot_sha256:"f".repeat(64) }, plan_documents:[plan], of_documents:[plan,setting,setting],
  documents:[{id:"old", label:"Historique PT"}], piece_version:{indice:"A"} };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dossier.mockResolvedValue(raw);
  mocks.audit.mockResolvedValue(undefined);
});

it("le profil Atelier seul reçoit le plan visé et une seule fiche sans information de gestion", async () => {
  const view = await svcDossier(params);
  expect(mocks.dossier).toHaveBeenCalledWith({ofId:75,operationId:"op-20",userId:8});
  expect(view.plan).toMatchObject({document:{id:plan.id,file_name:"P01-B.pdf",version_number:2}});
  expect(view.of_documents).toEqual([{id:setting.id,label:"Réglage",role:"FICHE_REGLAGE",version_number:2,
    file_name:"montage.pdf",sha256:setting.sha256,size_bytes:420,mime_type:"application/pdf",
    download_path:`/ged/versions/${setting.id}/content`}]);
  expect(view.documents).toMatchObject([{id:"old",label:"Historique PT"}]);
  expect(mocks.audit).toHaveBeenCalledWith(expect.objectContaining({event_type:"DOSSIER_OPENED",user_id:8,of_id:75}));
});
it.each([null, {...login,id:2}, {...login,role:"Visiteur"}])("ne donne pas les documents du précédent opérateur %#", async jwtActor => {
  const view = await svcDossier({...params,jwtActor});
  expect(view.of_documents).toEqual([]);
  expect(view.plan).toMatchObject({document:null});
});
it("n’attribue jamais le plan d’une autre opération ou d’un autre OF",async()=>{
  for (const delta of [{of_id:74},{operation_id:"autre"},{technical_snapshot_sha256:null}]) {
    mocks.dossier.mockResolvedValueOnce({...raw,of_core:{...raw.of_core,...delta}});
    expect(await svcDossier(params)).toMatchObject({of_documents:[],plan:{document:null}});
  }
});
it("conserve le plan figé de la PT sur un ancien dossier et ne substitue aucune version en cas de divergence",async()=>{
  mocks.dossier.mockResolvedValueOnce({...raw,of_documents:undefined,plan_documents:[{...plan,from_of:false}]});
  expect(await svcDossier(params)).toMatchObject({of_documents:[],plan:{document:{id:plan.id}}});
  mocks.dossier.mockResolvedValueOnce({...raw,of_documents:[{...plan,sha256:"c".repeat(64)}]});
  expect(await svcDossier(params)).toMatchObject({of_documents:[],plan:{document:null}});
});
it.each([true,false])("le module Production du poste reste obligatoire, habilité %s", async allowed=>{
  mocks.profile.mockResolvedValue({is_superadmin:false,modules:[{module_key:"production",allowed}]});
  const result = await new Promise<unknown>(resolve=>requireStationCapability("read_dossier")(
    {station,user:login,path:"/dossier/75/op-20"} as unknown as Request, {} as Response, resolve));
  if (allowed) expect(result).toBeUndefined();
  else expect(result).toMatchObject({code:"STATION_CAPABILITY_REQUIRED"});
  expect(mocks.profile).toHaveBeenCalledWith(8);
});
