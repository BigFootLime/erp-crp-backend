import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditContext } from "../../project-office/repository/project-office.repository";

const m=vi.hoisted(()=>({
  lock:vi.fn(),document:vi.fn(),folder:vi.fn(),copy:vi.fn(),existing:vi.fn(),insert:vi.fn(),count:vi.fn(),
  current:vi.fn(),annex:vi.fn(),saved:vi.fn(),record:vi.fn(),read:vi.fn(),stored:vi.fn(),audit:vi.fn(),
}));
vi.mock("../../ged/services/ged-vault.service",()=>({readBlob:vi.fn()}));
vi.mock("../../project-office/repository/project-office.repository",()=>({insertAuditLog:m.audit}));
vi.mock("../repository/of-versioning.repository",()=>({
  getDocument:m.document,lockOf:m.lock,OfCommitUncertainError:class extends Error{},
  withOfTransaction:(run:(tx:object)=>unknown)=>run({}),withOfDocumentReadTransaction:(run:(tx:object)=>unknown)=>run({}),
}));
vi.mock("../repository/workshop-folder.repository",()=>({
  getWorkshopFolder:m.folder,getWorkshopFolderCopy:m.copy,getWorkshopFolderPrint:m.saved,insertWorkshopFolderPrint:m.record,
}));
vi.mock("../repository/of-document-print.repository",()=>({
  lockPrintKey:vi.fn(),findPrintIntent:m.existing,officialPrintCount:m.count,insertPrintIntent:m.insert,
}));
vi.mock("../repository/of-dossier.repository",()=>({readOfDossierTx:m.current}));
vi.mock("../repository/workshop-annex.repository",()=>({readWorkshopAnnexSources:m.annex}));
vi.mock("../repository/improvement-returns.repository",()=>({readImprovementReturns:vi.fn()}));
vi.mock("./of-document-archive",()=>({readArchivedOfDocument:m.read,archiveOfDocument:vi.fn(),compensateOfDocumentArchive:vi.fn()}));
vi.mock("./of-document-stored-pdf",()=>({readOfDocumentStoredPdf:m.stored}));
vi.mock("./of-versioning.service",()=>({buildDocumentPayload:vi.fn(),emitDocument:vi.fn()}));
vi.mock("./workshop-pack-pdf",()=>({composeWorkshopPackPdf:vi.fn()}));
vi.mock("./workshop-support-paper",()=>({renderWorkshopSupportPaper:vi.fn()}));
import { previewWorkshopFolder, printWorkshopFolder } from "./workshop-folder.service";

const hash=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
const original=Buffer.from("OF 75"), packet=Buffer.from("Dossier OF 75");
const of={id:"of-doc",of_id:75,revision_id:"revision",statut:"OFFICIEL",pdf_sha256:hash(original),payload:{}};
const plan={role:"PLAN_CLIENT",document_id:"plan",version_id:"b",sha256:"plan-sha"};
const annex={hasClientPlan:true,plans:[plan],missingPlans:[],inspection:{id:"sheet",pdf_sha256:"sheet-sha",source_hash:"review"},ofDocumentsHash:"of-documents"};
const manifest=[
  {kind:"OF",id:of.id,sha256:of.pdf_sha256,source_hash:"of-documents"},
  {kind:plan.role,id:plan.document_id,version_id:plan.version_id,sha256:plan.sha256},
  {kind:"AUTOCONTROLE",id:"sheet",sha256:"sheet-sha",source_hash:"review"},
];
const folder={id:"packet",of_id:75,document_status:of.statut,document_id:of.id,source_manifest:manifest};
const intent={id:"intent",actor_id:7,of_id:75,document_id:of.id,document_status:of.statut,copy_mark:null,
  copy_sha256:of.pdf_sha256,copy_byte_size:original.length,official_ordinal:1};
const print=()=>printWorkshopFolder(75,"packet","print-key",7,{} as AuditContext);

beforeEach(()=>{
  vi.resetAllMocks();
  m.document.mockResolvedValue(of);
  m.folder.mockResolvedValue(folder);
  m.current.mockResolvedValue({status:"COMPLETE",executionStatus:"EN_COURS",planning:{planned:3}});
  m.annex.mockResolvedValue(annex);
  m.copy.mockResolvedValue({pdf_sha256:hash(packet),pdf_byte_size:packet.length,page_manifest:[]});
  m.read.mockResolvedValue(packet);
  m.stored.mockResolvedValue({pdf:original});
  m.count.mockResolvedValue(0);
  m.insert.mockResolvedValue(intent);
});

describe("Impression des dossiers de fabrication",()=>{
  it("contrôle le visa et les éditions sous verrou avant le premier numéro d’impression",async()=>{
    expect(await print()).toMatchObject({pdf:packet,replayed:false});
    expect(m.lock.mock.invocationCallOrder[0]).toBeLessThan(m.current.mock.invocationCallOrder[0]);
    expect(m.annex.mock.invocationCallOrder[0]).toBeLessThan(m.count.mock.invocationCallOrder[0]);
    expect(m.insert).toHaveBeenCalledOnce();expect(m.record).toHaveBeenCalledOnce();
  });
  it.each([
    {plans:[{...plan,version_id:"c"}]},{plans:[{...plan,sha256:"different"}]},{plans:[plan,{...plan,document_id:"second"}]},
    {missingPlans:[plan]},{ofDocumentsHash:"new-program"},{ofDocumentsHash:null},{inspection:null},
    {inspection:{...annex.inspection,source_hash:"review-2"}},
  ])("n’accepte aucune nouvelle intention lorsque le dossier a changé (%#)",async(delta)=>{
    m.annex.mockResolvedValue({...annex,...delta});
    await expect(print()).rejects.toMatchObject({code:"WORKSHOP_FOLDER_DOCUMENTS_CHANGED",status:409});
    expect(m.count).not.toHaveBeenCalled();expect(m.insert).not.toHaveBeenCalled();expect(m.audit).not.toHaveBeenCalled();
  });
  it("refuse une nouvelle demande pendant la revalidation",async()=>{
    m.current.mockResolvedValue({status:"REVALIDATION_REQUIRED"});
    await expect(print()).rejects.toMatchObject({code:"WORKSHOP_PREPARATION_REQUIRED"});
    expect(m.count).not.toHaveBeenCalled();expect(m.read).not.toHaveBeenCalled();
  });
  it("conserve un ancien dossier inchangé sans pièces propres à l’OF",async()=>{
    m.folder.mockResolvedValue({...folder,source_manifest:[{kind:"OF",id:of.id,sha256:of.pdf_sha256},...manifest.slice(1)]});
    m.annex.mockResolvedValue({...annex,ofDocumentsHash:null});
    expect(await print()).toMatchObject({pdf:packet,replayed:false});
  });
  it("garde la consultation et le rejeu strict de la copie archivée pendant une révision",async()=>{
    m.current.mockResolvedValue({status:"REVALIDATION_REQUIRED"});
    m.existing.mockResolvedValue(intent);
    m.saved.mockResolvedValue({folder_id:"packet",copy_mark:"ORIGINAL"});
    expect((await previewWorkshopFolder(75,"packet")).pdf).toEqual(packet);
    expect(await print()).toMatchObject({pdf:packet,replayed:true});
    for(const fn of [m.current,m.annex,m.count,m.insert,m.audit,m.record])expect(fn).not.toHaveBeenCalled();
  });
});
