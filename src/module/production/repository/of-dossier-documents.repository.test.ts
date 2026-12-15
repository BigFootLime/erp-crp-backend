import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { isOfDocumentParent, readCurrentOfDocuments, reopenOfForDocument, validatedOfDocumentsSql } from "./of-dossier-documents.repository";
import { frozenStationPlansSql } from "./station-plan.sql";
import { reviewedWorkshopDocumentLabels } from "./of-document-technical.repository";

const versionId="21000000-0000-4000-8000-000000000075";
const parent={ entity_type:"OF", entity_id:"75" };
const row={ ...parent,code:"GED-31",version_number:1,shared:false };
function fake(...values: unknown[][]) {
  const query=vi.fn();
  for (const rows of values) query.mockResolvedValueOnce({rows});
  return {query,tx:{query} as unknown as Pick<PoolClient,"query">};
}

describe("GED — dossier propre à l’OF", () => {
  it.each(["OF","ORDRE_FABRICATION","ORDRE-FABRICATION"])("reconnaît le rattachement %s",entity_type=>{
    expect(isOfDocumentParent({entity_type,entity_id:"75"})).toBe(true);
    expect(isOfDocumentParent({entity_type,entity_id:"75/10"})).toBe(false);
  });
  it.each(["PIECE_TECHNIQUE_VERSION","PIECE_TECHNIQUE","OF_OPERATION","AFFAIRE"])("exclut %s",entity_type=>{
    expect(isOfDocumentParent({entity_type,entity_id:"75"})).toBe(false);
  });
  it("limite les pièces candidates aux dépôts techniques applicables du seul OF, sans chemins de stockage",async()=>{
    const f=fake([]);
    expect(await readCurrentOfDocuments(f.tx,75)).toEqual([]);
    const [sql,args]=f.query.mock.calls[0];
    expect(args).toEqual(["75"]);
    for (const guard of ["l.entity_id=$1::text","d.current_version_id","v.status='APPLICABLE'","scan.document_id=d.id",
      "scan.sha256=b.sha256","scan.scan_status='clean'","scan.quarantine_status='released'","NOT EXISTS",
      "DOSSIER_OF","PLAN_CLIENT","PROGRAMME_CN","OF_DOSSIER","PLAN_FABRICATION","v.published_at DESC"]) expect(sql).toContain(guard);
    expect(sql).not.toMatch(/OF_PHOTO|NC_CONSTAT|RELEVE_CONTROLE|storage_key|FICHE_AUTOCONTROLE|UPDATE |INSERT |DELETE /);
  });
  it.each([
    ["APPLICABLE",1,"ADDED","ajouté"], ["APPLICABLE",2,"REPLACED","remplacé"], ["OBSOLETE",2,"REMOVED","retiré"],
  ] as const)("sérialise %s v%s et n’invalide que le dernier visa", async(target,n,change,verb)=>{
    const f=fake([{...row,version_number:n}],[{editable:true}],[{id:"visa"}]),guard=vi.fn(async()=>true);
    expect(await reopenOfForDocument(f.tx,versionId,target,guard)).toEqual({of_id:75,change,invalidated_validation_id:"visa"});
    expect(guard).toHaveBeenCalledWith(parent);
    const [source,lock,update]=f.query.mock.calls;
    expect(source[1]).toEqual([versionId,target]);
    expect(source[0]).toContain("v.id=d.current_version_id");
    expect(lock[0]).toContain("FOR NO KEY UPDATE");
    expect(lock[0]).toContain("'EN_COURS','EN_PAUSE'");
    expect(lock[1]).toEqual([75]);
    expect(update[0]).toContain("WHERE of_id=$1 AND invalidated_at IS NULL");
    expect(update[0]).toContain("jsonb_build_object('version_id',$4::text)");
    expect(update[1]).toEqual([75,expect.stringContaining(verb),target==="OBSOLETE",versionId]);
    expect(f.query.mock.calls.map(([sql])=>sql).join("\n")).not.toMatch(/(?:INSERT INTO|UPDATE|DELETE FROM) public\.(?:ordres_fabrication|of_operations|planning|piece|stock)/);
  });
  it("une seconde édition en attente ne fabrique pas un nouveau visa",async()=>{
    const f=fake([row],[{editable:true}],[]);
    expect(await reopenOfForDocument(f.tx,versionId,"APPLICABLE")).toMatchObject({invalidated_validation_id:null});
    expect(f.query).toHaveBeenCalledTimes(3);
  });
  it("n'invalide ni une édition non courante ni un document d'exécution ou émis automatiquement",async()=>{
    const f=fake([]);
    expect(await reopenOfForDocument(f.tx,versionId,"OBSOLETE")).toBeNull();
    expect(f.query).toHaveBeenCalledOnce();
  });
  it("préserve les archives et les OF terminés",async()=>{
    const f=fake([row],[]);
    expect(await reopenOfForDocument(f.tx,versionId,"OBSOLETE")).toBeNull();
    expect(f.query).toHaveBeenCalledTimes(2);
  });
  it("bloque une modification partagée, sans invalider les autres OF",async()=>{
    const f=fake([{...row,shared:true}]);
    await expect(reopenOfForDocument(f.tx,versionId,"APPLICABLE")).rejects.toMatchObject({code:"OF_DOCUMENT_SHARED"});
    expect(f.query).toHaveBeenCalledOnce();
  });
  it("propage le refus sur le parent sans toucher au visa",async()=>{
    const f=fake([row]);
    await expect(reopenOfForDocument(f.tx,versionId,"OBSOLETE",async()=>{throw new Error("parent") })).rejects.toThrow("parent");
    expect(f.query).toHaveBeenCalledOnce();
  });
  it.each(["b","c"] as const)("poste %s, plan visé du même OF lié à la version et à l’empreinte",alias=>{
    const sql=frozenStationPlansSql(alias);
    for(const guard of [validatedOfDocumentsSql(alias),"ofDocumentRevision","dv.evidence->'ofDocuments'",
      "WHERE NOT EXISTS (SELECT 1 FROM reviewed_plans)",`link.entity_id = ${alias}.of_id::text`,
      "link.link_role IS NOT DISTINCT FROM","blob.sha256 = frozen.document->>'sha256'",
      "scan.quarantine_status = 'released'","dv.status IN ('APPLICABLE', 'OBSOLETE')"]) expect(sql).toContain(guard);
    expect(sql).not.toMatch(/current_version_id|ORDER BY .*published_at/i);
  });
  it("mentionne la référence visée sans la confondre avec l’indice PT ni modifier la définition",()=>{
    const snapshot={documents:[{role:"PLAN_CLIENT",title:"PT d’origine"},{role:"FICHE_REGLAGE",title:"Fiche maintenue"}]};
    const source={snapshot} as unknown as Parameters<typeof reviewedWorkshopDocumentLabels>[0];
    const local={id:"doc",version_id:versionId,code:"GED-31",version_number:2,title:"Plan atelier",
      original_name:"atelier.pdf",role:"PLAN_CLIENT",link_role:"DOSSIER_OF",mime_type:"application/pdf",sha256:"a".repeat(64)};
    expect(reviewedWorkshopDocumentLabels(source,[local])).toEqual(["Plan client OF - Plan atelier - GED-31 v2","Fiche de réglage - Fiche maintenue"]);
    expect(reviewedWorkshopDocumentLabels(source,[])[0]).toContain("PT d’origine");
    expect(snapshot.documents[0].title).toBe("PT d’origine");
  });
});
