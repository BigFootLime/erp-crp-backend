import { beforeEach, expect, it, vi } from "vitest";
import type { DbQueryer, OfDocumentRow } from "./of-versioning.repository";
const mock=vi.hoisted(()=>({revision:vi.fn(),plans:vi.fn()}));
vi.mock("./of-versioning.repository",()=>({getRevision:mock.revision}));
vi.mock("./workshop-plan-sources.repository",()=>({readWorkshopPlanSources:mock.plans}));
import { readWorkshopAnnexSources } from "./workshop-annex.repository";
const uuid=(n:number)=>`13200000-0000-4000-8000-${String(n).padStart(12,"0")}`;
const snapshot={version:{id:uuid(1)},piece:{code:"QUAL"},documents:[{id:uuid(2),version_id:uuid(3),sha256:"a".repeat(64),role:"PLAN_CLIENT"}],
  preparation_evidence:{quality_plan:{id:uuid(4)}}};
const document={id:uuid(6),of_id:7,revision_id:uuid(5),payload:{quantiteLancee:40,
  technicalEvidence:{source:{hash:"technical-hash",technicalVersionId:uuid(1)}}}} as OfDocumentRow;
let query:ReturnType<typeof vi.fn>;
beforeEach(()=>{
  vi.resetAllMocks();mock.revision.mockResolvedValue({statut:"ACTIVE",snapshot:{},snapshot_sha256:"revision-hash"});
  mock.plans.mockResolvedValue([{document_id:uuid(2),version_id:uuid(3),sha256:"a".repeat(64),role:"PLAN_CLIENT"}]);
  query=vi.fn().mockResolvedValueOnce({rows:[{snapshot,hash:"technical-hash",sheet_id:uuid(7),execution_plan_id:uuid(8)}]})
    .mockResolvedValue({rows:[{id:uuid(7)}]});
});
const read=()=>readWorkshopAnnexSources({query} as DbQueryer,document);
it("pins the technical definition, exact control plan and quantity from the saved OF",async()=>{
  const result=await read();expect(result.hasClientPlan).toBe(true);expect(result.missingPlans).toEqual([]);
  expect(mock.revision).toHaveBeenCalledWith(7,uuid(5),expect.anything());
  expect(query.mock.calls[1][1]).toEqual([7,uuid(7),uuid(1),uuid(4),40]);
  expect(query.mock.calls[1][0]).toContain("snapshot#>'{of,quantite_lancee}'=to_jsonb($5::numeric)");
});
it("refuses current dossier replacement rather than substituting its plans",async()=>{
  query=vi.fn().mockResolvedValue({rows:[{snapshot,hash:"different"}]});
  await expect(read()).rejects.toMatchObject({code:"WORKSHOP_DEFINITION_UNAVAILABLE"});expect(mock.plans).not.toHaveBeenCalled();
});
it("keeps unavailable or unqualified frozen plans visible as missing annexes",async()=>{
  mock.plans.mockResolvedValue([]);const result=await read();expect(result.hasClientPlan).toBe(false);
  expect(result.missingPlans).toEqual(snapshot.documents);
});
it("does not cast malformed paper UUIDs or fall back to another inspection sheet",async()=>{
  query=vi.fn().mockResolvedValue({rows:[{snapshot,hash:"technical-hash",sheet_id:"broken-id"}]});
  expect((await read()).inspection).toBeNull();expect(query).toHaveBeenCalledTimes(1);
});

it("joint les plans visés de l’OF, le dernier en premier, et garde le plan de fabrication PT",async()=>{
  const local=(n:number)=>({id:uuid(n),version_id:uuid(n+1),role:"PLAN_CLIENT",sha256:"f".repeat(64),link_role:"DOSSIER_OF"});
  const newer=local(20),older=local(12),fabrication={id:uuid(22),version_id:uuid(23),role:"PLAN_FABRICATION",sha256:"b".repeat(64)};
  query=vi.fn().mockResolvedValue({rows:[{snapshot:{...snapshot,documents:[...snapshot.documents,fabrication]},
    hash:"technical-hash",of_documents:[newer,older]}]});
  mock.plans.mockResolvedValue([newer,older,fabrication].map(file=>({...file,document_id:file.id})));
  const result=await read();
  expect(mock.plans.mock.calls[0][3]).toBe(7);
  expect(mock.plans.mock.calls[0][2]).toMatchObject([
    {id:newer.id,version_id:newer.version_id,ofLinkRole:"DOSSIER_OF"},
    {id:older.id,version_id:older.version_id,ofLinkRole:"DOSSIER_OF"},
    fabrication,
  ]);
  expect(result.missingPlans).toEqual([]);
  expect(result.source.snapshot.documents).toEqual([...snapshot.documents,fabrication]);
});
it("une pièce OF devenue indisponible ne fait pas réapparaître un plan PT silencieusement",async()=>{
  const local={id:uuid(20),version_id:uuid(21),role:"PLAN_CLIENT",sha256:"c".repeat(64),link_role:"PLAN_CLIENT"};
  query=vi.fn().mockResolvedValue({rows:[{snapshot,hash:"technical-hash",of_documents:[local]}]});
  mock.plans.mockResolvedValue([]);
  expect((await read()).missingPlans).toMatchObject([{id:local.id,version_id:local.version_id}]);
  expect(mock.plans.mock.calls[0][2]).toHaveLength(1);
});