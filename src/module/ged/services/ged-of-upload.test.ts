import type { Request, Response } from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Real multipart validation, GED orchestration, publication and OF hook.
// Storage, scanner, access profile and query execution are isolated.
const m=vi.hoisted(()=>({
  query:vi.fn(),parent:vi.fn(),create:vi.fn(),addLink:vi.fn(),detail:vi.fn(),log:vi.fn(),version:vi.fn(),
  current:vi.fn(),status:vi.fn(),source:vi.fn(),locked:vi.fn(),previous:vi.fn(),accepted:vi.fn(),
}));
vi.mock("../../../config/database",()=>({default:{}}));
vi.mock("../../../utils/logger",()=>({default:{error:vi.fn()}}));
vi.mock("../../../shared/uploads/secure-download",()=>({sendSecureStoredFile:vi.fn()}));
vi.mock("../../../shared/uploads/secure-upload",()=>({}));
vi.mock("../../../shared/uploads/upload-scanner",()=>({scanUpload:async()=>({status:"clean",provider:"fixture",duration_ms:1})}));
vi.mock("../../../shared/observability/metrics",()=>({observeDocumentScan:vi.fn()}));
vi.mock("../../access-control/repository/access-control.repository",()=>({repoIsSuperadmin:vi.fn()}));
vi.mock("../../access-control/services/access-control.service",()=>({resolveAccessProfile:vi.fn()}));
vi.mock("../../qualite/domain/quality-policy",()=>({roleHasQualityCapability:vi.fn()}));
vi.mock("../domain/ged-content",()=>({assertAcceptedFileOnDisk:m.accepted}));
vi.mock("../repository/ged-historical-documents.repository",()=>({}));
vi.mock("./ged-revision-links.service",()=>({}));
vi.mock("./ged-parent-authorization.service",()=>({assertGedParentLinkWritable:m.parent}));
vi.mock("./ged-vault.service",()=>({
  storageKeyForSha256:()=>"fixture",persistQuarantinedUpload:async()=>({quarantine_key:"q",file_path:"synthetic"}),
  stageQuarantinedFileForRelease:async()=>"approved",deleteQuarantinedFile:vi.fn(),
  writeBlobFromPath:async (_:unknown,sha256:string)=>({sha256,size_bytes:10,storage_key:"fixture"}),
}));
vi.mock("../repository/ged-automatic-publication.repository",()=>({repoLockAutomaticPublicationSource:m.source}));
vi.mock("../repository/ged.repository",()=>({
  withGedTransaction:(run:(tx:object)=>unknown)=>run({query:m.query}),
  repoGetClass:async(class_key:string)=>({class_key,domain:"TECHNIQUE"}),
  repoCreateUploadSession:async()=>({id:"session"}),repoRecordUploadScan:vi.fn(),repoClearQuarantineKey:vi.fn(),
  repoLockGedBlobSha256:vi.fn(),repoFindDocumentByBlobHash:vi.fn(),repoUpsertBlob:async()=>({id:"blob"}),
  repoCreateDocumentWithVersion:m.create,repoAddLink:m.addLink,repoGetDocumentDetail:m.detail,
  repoFinalizeUploadSession:vi.fn(),repoLogAccess:m.log,repoAddVersion:m.version,repoGetVersionForUpdate:m.locked,
  repoSetCurrentVersion:m.current,repoSetVersionStatus:m.status,repoObsoletePreviousApplicable:m.previous,
  GedCommitUncertainError:class extends Error{},
}));
import { postDocument,postDocumentVersion,obsoleteVersion,publishVersion } from "../controllers/ged.controller";

const doc="21000000-0000-4000-8000-000000000075",version="21000000-0000-4000-8000-000000000076";
const user={id:7,role:"Administrateur"};
const link={entity_type:"ORDRE_FABRICATION",entity_id:"75",link_role:"DOSSIER_OF"};
const file=(originalname:string)=>({originalname,path:"synthetic",mimetype:originalname.endsWith(".nc")?"text/plain":"application/pdf",
  uploadSecurity:{sha256:"c".repeat(64),scanStatus:"pending"}});
function request(body:Record<string,string>,filename:string){
  const next=vi.fn(),response={status:vi.fn().mockReturnThis(),json:vi.fn()};
  const req={body,params:{id:doc,versionId:version},file:file(filename),user};
  return {req:req as unknown as Request,res:response as unknown as Response,next,response};
}
function ready(n:number) {
  m.query.mockResolvedValueOnce({rows:[{entity_type:"OF",entity_id:"75",version_number:n,code:"DT-000075",shared:false}]})
    .mockResolvedValueOnce({rows:[{editable:true}]}).mockResolvedValueOnce({rows:[{id:"visa"}]});
}
beforeEach(()=>{
  vi.resetAllMocks();
  m.parent.mockResolvedValue({entityType:link.entity_type,entityId:link.entity_id});
  m.accepted.mockImplementation(async f=>({sanitized_name:f.originalname,mime_type:f.mimetype,size_bytes:10}));
  m.create.mockResolvedValue({document_id:doc,version_id:version,code:"DT-000075"});
  m.version.mockResolvedValue({version_id:version,version_number:2});
  m.detail.mockResolvedValue({id:doc,title:"Plan client OF 75 indice B",class_key:"PLAN_CLIENT"});
  m.source.mockResolvedValue({status:"BROUILLON",archived:false,held:false,checked_out_by_other:false,scan_status:"clean",
    quarantine_status:"released",scan_matches_blob:true,links:[{entity_type:"OF",entity_id:"75"}]});
});

describe("Contrat des deux dialogues OF",()=>{
  it.each([
    ["PLAN_CLIENT","DOSSIER_OF","Plan client OF 75 indice B","plan-of75-B.pdf"],
    ["PLAN_CLIENT","PLAN_CLIENT","Plan client OF 75","local-75.pdf"],
    ["GAMME_DOC","PLAN_FABRICATION","Plan de fabrication OF 75","fabrication-of75.pdf"],
    ["PROGRAMME_CN","DOSSIER_OF","Programme OF 75 phase 20","programme-of75.nc"],
    ["OF_DOSSIER","DOSSIER_OF","Instruction spéciale OF 75","instruction-of75.pdf"],
  ])("conserve le titre et la pièce jointe %s / %s",async(class_key,link_role,title,filename)=>{
    const {req,res,response,next}=request({...link,link_role,class_key,title:" "+title+" "},filename);
    ready(1);
    await postDocument(req,res,next);
    expect(next.mock.calls).toEqual([]);expect(response.status).toHaveBeenCalledWith(201);
    expect(m.create).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({class_key,title,original_name:filename,upload_session_id:"session"}));
    expect(m.addLink).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({...link,link_role,document_id:doc}));
    expect(m.log).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({event_type:"PUBLISH",version_id:version,
      details:expect.objectContaining({of_dossier:{of_id:75,change:"ADDED",invalidated_validation_id:"visa"}})}));
  });
  it("remplace sur le même document, garde le titre initial et conserve le motif",async()=>{
    ready(2);
    const {req,res,response,next}=request({change_reason:"Nouvel indice client"},"plan-of75-C.pdf");
    await postDocumentVersion(req,res,next);
    expect(next.mock.calls).toEqual([]);expect(response.status).toHaveBeenCalledWith(201);
    expect(m.version).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({
      document_id:doc,original_name:"plan-of75-C.pdf",change_reason:"Nouvel indice client"}));
    expect(m.log).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({event_type:"PUBLISH",
      details:expect.objectContaining({of_dossier:expect.objectContaining({change:"REPLACED"})})}));
    expect(m.create).not.toHaveBeenCalled();expect(m.addLink).not.toHaveBeenCalled();
  });
  it.each([["APPLICABLE","OBSOLETE","REMOVED"],["APPROUVE","APPLICABLE","REPLACED"]])(
    "conserve les droits du parent sur décision manuelle %s vers %s",async(status,target,change)=>{
      ready(2);
      m.locked.mockResolvedValue({id:version,document_id:doc,status,version_number:2});
      const {req,res,next}=request({comment:"Plan remplacé"},"");
      await (target==="OBSOLETE"?obsoleteVersion:publishVersion)(req,res,next);
      expect(next.mock.calls).toEqual([]);
      expect(m.parent).toHaveBeenCalledWith(7,{entity_type:"OF",entity_id:"75"});
      expect(m.log).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({version_id:version,
        details:expect.objectContaining({of_dossier:expect.objectContaining({change})})}));
    });
  it("le retrait d’un brouillon n’invalide pas la version applicable",async()=>{
    m.locked.mockResolvedValue({id:version,document_id:doc,status:"BROUILLON",version_number:3});
    const {req,res,next}=request({comment:"Abandon"},"");
    await obsoleteVersion(req,res,next);
    expect(next.mock.calls).toEqual([]);expect(m.query).not.toHaveBeenCalled();
  });
});
