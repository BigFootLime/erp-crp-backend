import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  validate: vi.fn(),
  directory: vi.fn(),
  ensure: vi.fn(),
  lookup: vi.fn(),
  update: vi.fn(),
}));

vi.mock("../../../shared-directory/site-runtime", () => ({ sharedDirectoryClient: mocks.directory, validateSiteDirectoryToken: mocks.validate }));
vi.mock("../../../config/database", () => ({ default: {} }));
vi.mock("../repository/station.repository", () => ({
  repoEnsureDirectoryTabletDevice: mocks.ensure,
  repoFindDeviceById: mocks.lookup,
  repoUpdateDevice: mocks.update,
}));
vi.mock("../../operational-media/repository/operational-media.repository", () => ({
  findAssetIdsByStorageKeys: vi.fn(),
}));
vi.mock("../../access-control/services/access-control.service", () => ({
  isSuperadmin: vi.fn(), resolveAccessProfile: vi.fn(),
}));

import { parseDevice } from "../../../utils/requestMeta";
import { updateDeviceSchema } from "../validators/station.validators";
import { svcUpdateDevice, svcTabletContext } from "./station.service";

const claims = { id: 17, directory_session: "dir_" + "a".repeat(64) };
const tabletId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

describe("Directory tablet station context", () => {
  beforeEach(() => { vi.clearAllMocks(); mocks.directory.mockReturnValue({}); });

  it("keeps local installations available without calling Directory", async () => {
    mocks.directory.mockReturnValue(null);
    await expect(svcTabletContext({ claims })).resolves.toEqual({ available: false });
    expect(mocks.validate).not.toHaveBeenCalled();
    expect(mocks.ensure).not.toHaveBeenCalled();
  });

  it("lit l’accueil affecté par le responsable sans créer de poste lors d’une connexion ERP",async()=>{
    mocks.validate.mockResolvedValue({tablet_device_id:tabletId});
    mocks.lookup.mockResolvedValueOnce(null).mockResolvedValueOnce({operator_home:"CUTTING",status:"REVOKED"})
      .mockResolvedValueOnce({public_code:"TAAAAAAAAAAAA4AAA8AAAAAAAAAAAAAA",status:"ACTIVE",operator_home:"CUTTING"});
    const read=()=>svcTabletContext({claims,lookupOnly:true});
    await expect(read()).resolves.toEqual({available:false});
    await expect(read()).resolves.toEqual({available:false});
    await expect(read()).resolves.toEqual({available:true,home:"CUTTING"});
    expect(mocks.ensure).not.toHaveBeenCalled();
  });

  it("réserve la sélection du poste à une tablette du site appairée et vérifiée côté serveur",async()=>{
    const call=vi.fn();
    mocks.directory.mockReturnValue({call});
    const body=updateDeviceSchema.parse({tablet_assignment:{home:"CUTTING",machine_id:null,
      expected:{assignment_mode:"MOBILE",operator_home:null,machine_id:null}}});
    const payload={actor:{id:17,role:"Admin",mfa:true,mfaAssured:true},id:tabletId,body,
      meta:{ip:"127.0.0.1",user_agent:null,...parseDevice(null)},directorySession:claims.directory_session};
    await expect(svcUpdateDevice({...payload,directorySession:undefined})).rejects.toMatchObject({status:401});
    for (const devices of [[],[{deviceId:tabletId,status:"pending_pairing"}],[{deviceId:tabletId,status:"revoked"}],
      [{deviceId:"bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",status:"paired"}]]) {
      call.mockResolvedValueOnce({devices});
      await expect(svcUpdateDevice(payload)).rejects.toMatchObject({code:"STATION_PAIRING_REQUIRED"});
    }
    call.mockRejectedValueOnce({status:403}).mockRejectedValueOnce(new Error("offline"));
    await expect(svcUpdateDevice(payload)).rejects.toMatchObject({status:403});
    await expect(svcUpdateDevice(payload)).rejects.toMatchObject({status:503});
    expect(mocks.update).not.toHaveBeenCalled();
    call.mockResolvedValueOnce({devices:[{deviceId:tabletId,status:"paired"}]});
    await svcUpdateDevice(payload);
    expect(call).toHaveBeenLastCalledWith("tablet-pin-admin-list",{input:{},directory_session:claims.directory_session,meta:payload.meta});
    expect(mocks.update).toHaveBeenCalledWith({id:tabletId,actorUserId:17,assignment:body.tablet_assignment,
      patch:{machine_id:null,assignment_mode:"MOBILE",operator_home:"CUTTING"}});
    expect(updateDeviceSchema.safeParse({...body,status:"ACTIVE"}).success).toBe(false);
    expect(updateDeviceSchema.safeParse({tablet_assignment:{...body.tablet_assignment,home:"FIXED"}}).success).toBe(false);
    expect(updateDeviceSchema.safeParse({operator_home:"CUTTING"}).success).toBe(false);
  });

  it("keeps the normal ERP fallback available without a tablet proof", async () => {
    mocks.validate.mockResolvedValue({ tablet_device_id: undefined });
    await expect(svcTabletContext({ claims })).resolves.toEqual({ available: false });
    expect(mocks.ensure).not.toHaveBeenCalled();
  });

  it("materialises only the Directory-proven tablet and returns its public code", async () => {
    mocks.validate.mockResolvedValue({ tablet_device_id: tabletId });
    mocks.ensure.mockResolvedValue({ public_code: "TAAAAAAAAAAAA4AAA8AAAAAAAAAAAAAA" });
    await expect(svcTabletContext({ claims })).resolves.toEqual({
      available: true,
      deviceCode: "TAAAAAAAAAAAA4AAA8AAAAAAAAAAAAAA",
    });
    expect(mocks.ensure).toHaveBeenCalledWith({ directoryTabletDeviceId: tabletId, actorUserId: 17 });
  });

  it("treats Directory validation failure as unavailable and never materialises a device", async () => {
    mocks.validate.mockRejectedValue(new Error("DIRECTORY_SESSION_REJECTED"));
    await expect(svcTabletContext({ claims })).rejects.toMatchObject({ status: 503, code: "DIRECTORY_UNAVAILABLE" });
    expect(mocks.ensure).not.toHaveBeenCalled();
  });
});
