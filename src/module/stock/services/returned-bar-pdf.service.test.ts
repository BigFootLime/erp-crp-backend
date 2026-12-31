import { beforeEach, describe, expect, it, vi } from "vitest";
import { findReturnLocation } from "../repository/material-bar-return.repository";
import { barReturnPdfQuery, barReturnPlaceQuery } from "../validators/material-bars.validators";
import { renderReturnedBarPdf, returnedBarPdf } from "./returned-bar-pdf.service";

const stub = vi.hoisted(() => ({
  profile: vi.fn(), label: vi.fn(), query: vi.fn(), audit: vi.fn(),
}));
vi.mock("../../../config/database", () => ({ default: {query: stub.query} }));
vi.mock("../../access-control/services/access-control.service", () => ({ resolveAccessProfile: stub.profile }));
vi.mock("../../identification/identification.repository", () => ({
  repoFindLabelById: stub.label, repoInsertAudit: stub.audit,
  withIdentificationTransaction: (run: (tx: object) => unknown) => run({ query: stub.query }),
}));

const guid = (i: number) => "10000000-0000-4000-8000-" + String(i).padStart(12, "0");
const actor = { user_id: 7, role: "MAGASINIER", request_id: null, correlation_id: null };
const input = { code: "MP-8015-13", barId: guid(1), batchId: guid(2), expectedVersion: 4 };
const print = { ...input, labelId: guid(3) };
const bar = { ...input, lengthMm: 2000.125, lotCode: "R-154", articleCode: "MP-8015", lotId: guid(4), sourceId: 7, scope: "MP" };
const label = { id: print.labelId, public_id: guid(8), entity_type: "STOCK_MATERIAL_BAR", entity_id: input.barId,
  status: "ACTIVE", human_code: input.code };
const bin = { id:8, code:"A1", magasinId:guid(5), magasinCode:"MAT" };
const scan = { ...input, locationCode:bin.code };

beforeEach(() => {
  vi.resetAllMocks();
  stub.label.mockResolvedValue(label);
  stub.profile.mockResolvedValue({is_superadmin:true});
  stub.query.mockResolvedValue({rows:[bar]});
});

describe("Étiquette de la barre rangée", () => {
  it("émet une page et un événement PDF pour l’identité active", async () => {
    const {pdf,code} = await returnedBarPdf(print, actor);
    expect(code).toBe(input.code);
    const raw = pdf.toString("latin1");
    expect(raw.startsWith("%PDF")).toBe(true);
    expect(raw.match(/\/Type \/Page\b/g)).toHaveLength(1);
    expect(raw).toContain("/Subtype /Image");
    expect(stub.label).toHaveBeenLastCalledWith(label.id,expect.anything(),true);
    expect(stub.audit).toHaveBeenCalledTimes(1);
    expect(stub.audit).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({
      action:"MATERIAL_BAR_LABEL_PDF_GENERATED",label_id:label.id,entity_id:input.barId,actor,
    }));
  });
  it("refuse un lot trop long au lieu de tronquer l’identité", async () => {
    await expect(renderReturnedBarPdf({ ...bar, lotCode:"LONG".repeat(50),payload:"CERP:1:"+guid(8) }))
      .rejects.toMatchObject({code:"BAR_LABEL_TOO_LONG"});
  });
  it("contrôle les droits avant toute recherche", async () => {
    stub.profile.mockResolvedValue({is_superadmin:false, modules:[]});
    await expect(returnedBarPdf(print,actor)).rejects.toMatchObject({code:"IDENTIFICATION_MANAGE_PERMISSION_REQUIRED"});
    expect(stub.label).not.toHaveBeenCalled();
    expect(stub.query).not.toHaveBeenCalled();
  });
  it.each([{entity_id:guid(15)},{entity_type:"STOCK_LOT"},{status:"INVALIDATED"},{human_code:"MP-8015-12"}])("refuse une autre identité %j",async change => {
    stub.label.mockResolvedValue({...label,...change});
    await expect(returnedBarPdf(print,actor)).rejects.toThrow();
    expect(stub.audit).not.toHaveBeenCalled();
  });
  it.each(["version","label","lot","cut"])("annule une édition devenue obsolète (%s)", async mode => {
    if(mode==="label") stub.label.mockResolvedValueOnce(label).mockResolvedValue({...label,status:"INVALIDATED"});
    if(mode==="version") stub.query.mockResolvedValueOnce({rows:[bar]}).mockResolvedValue({rows:[{...bar,expectedVersion:5}]});
    if(mode==="lot") stub.query.mockResolvedValueOnce({rows:[bar]}).mockResolvedValue({rows:[{...bar,lotId:guid(12)}]});
    if(mode==="cut") stub.query.mockResolvedValue({rows:[{...bar,cutEventId:guid(33)}]});
    await expect(returnedBarPdf(print,actor)).rejects.toMatchObject({code:"BAR_CHANGED"});
    expect(stub.audit).not.toHaveBeenCalled();
  });
  it("n’accepte ni identifiant absent ni version incohérente", () => {
    const raw = {...input,expectedVersion:"4"};
    expect(barReturnPdfQuery.safeParse(raw).success).toBe(false);
    expect(barReturnPdfQuery.parse({...raw,labelId:print.labelId})).toEqual(print);
    expect(barReturnPlaceQuery.parse({...raw,locationId:"8",locationCode:" A1 "})).toEqual({...scan,locationId:8});
    for(const value of ["0","-1","1.5","",["4","4"],"1e5","4 "]) {
      expect(barReturnPlaceQuery.safeParse({...scan,expectedVersion:value}).success).toBe(false);
    }
  });
});

describe("Casier de retour", () => {
  it("vérifie la barre et limite le QR au casier et au périmètre attendus", async () => {
    stub.query.mockResolvedValueOnce({rows:[bar]}).mockResolvedValueOnce({rows:[bin]});
    expect(await findReturnLocation({...scan,locationId:8})).toEqual(bin);
    expect(stub.query).toHaveBeenLastCalledWith(expect.stringContaining("e.allow_inbound"), ["A1",8,"MP"]);
    expect(stub.query).toHaveBeenCalledTimes(2);
  });
  it.each([
    {rows:[],code:"BAR_LOCATION_UNAVAILABLE"},{rows:[bin,bin],code:"BAR_LOCATION_AMBIGUOUS"},
    {rows:[{...bin,id:7}],code:"BAR_LOCATION_UNCHANGED"},
  ])("aucune sélection en cas de refus $code", async ({rows,code}) => {
    stub.query.mockResolvedValueOnce({rows:[bar]}).mockResolvedValueOnce({rows});
    await expect(findReturnLocation(scan)).rejects.toMatchObject({code});
  });
  it.each([{expectedVersion:5},{reserved:true},{qualityBlocked:true},{lengthMm:0}])("ne propose aucun casier pour %j", async change => {
    stub.query.mockResolvedValueOnce({rows:[{...bar,...change}]});
    await expect(findReturnLocation(scan)).rejects.toThrow();
    expect(stub.query).toHaveBeenCalledTimes(1);
  });
});
