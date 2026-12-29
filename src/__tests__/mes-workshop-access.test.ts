import type { Request, Response } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveOperationFiles, resolveOperationInspection } from "../module/production/services/operation-inspection.service";
import { authorizePosteAssignment } from "../module/production/controllers/production.controller";

const read=vi.hoisted(()=>({profile:vi.fn(), role:vi.fn(), inspection:vi.fn(), documents:vi.fn()}));
vi.mock("../module/access-control/services/access-control.service",()=>({resolveAccessProfile:read.profile}));
vi.mock("../module/ged/domain/ged-policy",async original=>({
  ...await original<typeof import("../module/ged/domain/ged-policy")>(),roleHasGedCapability:read.role,
}));
vi.mock("../module/production/repository/operation-inspection.repository",()=>({
  repoOperationInspection:read.inspection,repoOperationFiles:read.documents,
}));
const file={source:"GENERATED",id:"sheet",version_id:"sheet",sha256:"f".repeat(64),mime_type:"application/pdf",original_name:"fiche.pdf"};
const actor={id:31,role:"OPERATEUR"};
const op="cb5b925a-9ea1-45b0-8be3-55afa70319a7";
function badge(id:number,canReadGed:boolean) {
  return {user:{id},canReadGed} as NonNullable<Parameters<typeof resolveOperationInspection>[3]>;
}
beforeEach(()=>{
  vi.resetAllMocks();
  read.profile.mockResolvedValue({is_superadmin:false, modules:[]});
  read.role.mockReturnValue(true);
  read.inspection.mockResolvedValue({imports:0,generated:file,applicable:[]});
});

describe("Dossier du poste",()=>{
  it("ne lit rien après changement d’utilisateur",async()=>{
    await expect(resolveOperationInspection(7,op,actor,badge(15,true))).rejects.toMatchObject({code:"INSPECTION_OPERATOR_MISMATCH"});
    expect(read.inspection).not.toHaveBeenCalled();
  });
  it("restitue la fiche générée de cette phase seulement",async()=>{
    await expect(resolveOperationInspection(7,op,actor,badge(31,false))).resolves.toEqual({of_id:7,operation_id:op,file});
    expect(read.inspection).toHaveBeenCalledWith(7,op);
    read.inspection.mockResolvedValue(null);
    await expect(resolveOperationInspection(7,op,actor,null)).rejects.toMatchObject({code:"INSPECTION_OPERATION_UNKNOWN"});
  });
  it("respecte la permission GED active sur le compte et sur le badge",async()=>{
    const imported={...file,source:"IMPORTED"};
    read.inspection.mockResolvedValue({imports:1,applicable:[imported]});
    for(const station of [null,badge(31,false)]) {
      await expect(resolveOperationInspection(7,op,actor,station)).rejects.toMatchObject({code:"INSPECTION_ACCESS_REQUIRED"});
    }
    await expect(resolveOperationFiles(7,op,actor)).rejects.toMatchObject({code:"OPERATION_DOCUMENT_ACCESS"});
    expect(read.documents).not.toHaveBeenCalled();
    read.profile.mockResolvedValue({is_superadmin:false,modules:[{module_key:"ged",allowed:true}]});
    await expect(resolveOperationInspection(7,op,actor,null)).resolves.toMatchObject({file:imported});
    read.role.mockImplementation((_role,action)=>action!=="download");
    await expect(resolveOperationInspection(7,op,actor,badge(31,true))).rejects.toMatchObject({code:"INSPECTION_ACCESS_REQUIRED"});
  });
  it.each([
    {imports:1,generated:file,applicable:[]},
    {imports:2,generated:file,applicable:[file,file]},
    {imports:1,generated:file,applicable:[{...file,sha256:""}]},
  ])("n’utilise jamais une ancienne fiche en cas de doublon ou de révocation",async(row)=>{
    read.inspection.mockResolvedValue(row);
    await expect(resolveOperationInspection(7,op,actor,badge(31,true))).rejects.toMatchObject({code:"OPERATION_INSPECTION_UNAVAILABLE"});
  });
});

describe("Affectation du poste dans une gamme",()=>{
  const assignment={workstation_assignment:{type:"EMBALLAGE",expected_poste_id:null,expected_updated_at:null}};
  const response=(body:unknown)=>new Promise<number>((resolve,reject)=>{
    let status=200;
    const res={status(code:number){status=code;return res},json(){resolve(status)}};
    authorizePosteAssignment({body,method:"POST",user:actor} as Request,res as unknown as Response,
      err=>{if(err) reject(err);else resolve(204)});
  });
  it.each([assignment,{data:JSON.stringify(assignment)}])("vérifie aussi l’affectation dans les données encapsulées",async(body)=>{
    await expect(response(body)).resolves.toBe(403);
    read.profile.mockResolvedValue({modules:[{module_key:"parametrage-erp",allowed:true}]});
    await expect(response(body)).resolves.toBe(428);
  });
  it("laisse les modifications simples sous le contrôle habituel",async()=>{
    await expect(response({label:"Rangement"})).resolves.toBe(204);
    expect(read.profile).not.toHaveBeenCalled();
    await expect(response({data:"{"})).rejects.toMatchObject({code:"INVALID_JSON"});
  });
});
