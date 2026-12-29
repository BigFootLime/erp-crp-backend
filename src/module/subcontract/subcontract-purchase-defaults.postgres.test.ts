import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import pool from "../../config/database";
import { seedProductionWorkbenchFixture } from "../../__tests__/fixtures/production-workbench.fixture";
import { createMaterialDraftsTx, repoCreateCommandeFournisseurTx } from "../commande-fournisseur/repository/commande-fournisseur.repository";
import { createCommandeSchema } from "../commande-fournisseur/validators/commande-fournisseur.validators";
import { repoPublishGamme, repoUpdateGammeOperation, repoDeleteGammeOperation, repoCreateGammeOperation, repoListGammeOperations, repoReorderGammeOperations } from "../gammes/repository/gamme-operations.repository";
import {repoCreateNextVersion, repoPreparePieceEdit } from "../pieces-techniques/repository/versions.repository";
import { repoCreateGammeRevision } from "../gammes/repository/gammes.repository";
import { addAchatSVC, updateAchatSVC } from "../pieces-techniques/services/pieces-techniques.service";
import { addAchatSchema } from "../pieces-techniques/validators/pieces-techniques.validators";
import { syncSubcontractDefinitionTx } from "../stock/repository/article-subcontract-definition.repository";
import { listArticlesQuerySchema } from "../stock/validators/stock.validators";
import { readSubcontractPlanTx } from "./subcontract-plan.repository";
import { repoListArticles, repoGetArticle } from "../stock/repository/stock-article-lifecycle.repository";
import { readSubcontractMaterialPolicy, readSubcontractProcurementTx } from "./subcontract-procurement.repository";

const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1";
describe.skipIf(!isolated)("Sous-traitance sur la base de recette isolée", () => {
  afterAll(() => pool.end());
  it("prépare un dossier modifiable et retrouve l’article d’usinage au même indice",async()=>{
    const f=await seedProductionWorkbenchFixture()
    const {version,created}=await repoPreparePieceEdit(f.piece,f.audit)
    expect(created).toBe(true)
    const work=version!.id
    const article=await addArticle(f, work)
    const reopen=await repoPreparePieceEdit(f.piece,f.audit)
    expect(reopen).toMatchObject({created:false,version:{id:work}})
    expect(await repoGetArticle(article,true)).toMatchObject({
      purchase_price_reference:16.875,subcontract_definition:{piece_technique_version_id:work,lead_time_days:6}
    })
  })

  async function addArticle(f:Awaited<ReturnType<typeof seedProductionWorkbenchFixture>>,work:string) {
    const article=randomUUID()
    const code="ST-PIECE-COMMERCE-"+f.code.toUpperCase()+"-A"
    const tx=await pool.connect()
    try {
      await tx.query("BEGIN")
      await tx.query(`INSERT INTO public.articles(id,code,designation,article_type,unite,lot_tracking,is_active,article_category,
        stock_managed,family_code,root_article_id,version_number,plan_index,status,is_sold,row_version,purchase_price_reference)
        VALUES($1,$2,'Usinage','PURCHASED','u',true,true,'achat',true,'PIECE_COMMERCE',$1,1,1,'VALIDE',false,1,16.875)`,[article,code])
      await tx.query("INSERT INTO public.article_category_link(article_id,category_code) VALUES($1,'sous_traitance')",[article])
      await syncSubcontractDefinitionTx(tx,article,{piece_technique_id:f.piece,piece_technique_version_id:work,
        family_label:"Pièce commerce",description:"Usinage",material_provider:"CRP",comment:"Protéger les faces.",
        lead_time_days:6,lead_time_basis:"CALENDAR"},f.audit.user_id)
      await tx.query("COMMIT")
    }finally{
      await tx.query("ROLLBACK")
      tx.release()
    }
    return article
  }

    async function attach(tx:import('pg').PoolClient,f:Awaited<ReturnType<typeof seedProductionWorkbenchFixture>>,classKey: string, original: string, entity: string, linkId: string, role: string) {
      const id = randomUUID(), version = randomUUID(), session = randomUUID();
      await tx.query(`INSERT INTO public.ged_documents(id,code,class_key,title,created_by)
        VALUES($1,$2,$3,'Pièce de recette',$4)`, [id,"QA-"+id,classKey,f.audit.user_id]);
      await tx.query(`INSERT INTO public.ged_upload_sessions(id,class_key,document_id,title,status,sha256,size_bytes,mime_type,original_name,
        created_by,expires_at,scan_status,quarantine_status,scan_provider,signature_version,scan_duration_ms,scan_attempts,scanned_at)
        SELECT $1,$2,$3,'Recette','PUBLISHED',sha256,size_bytes,mime_type,$4,$5,now()+interval '1 day',
        'clean','released','isolated-e2e-scanner','TEST',1,1,now() FROM public.ged_blobs WHERE id='92000000-0000-4000-8000-000000000004'`,
        [session,classKey,id,original,f.audit.user_id]);
      await tx.query(`INSERT INTO public.ged_document_versions(id,document_id,version_number,status,blob_id,original_name,created_by,approved_by,approved_at,published_at,upload_session_id,created_at)
        VALUES($1,$2,1,'APPLICABLE','92000000-0000-4000-8000-000000000004',$3,$4,$4,now(),now(),$5,'2001-01-01')`, [version,id,original,f.audit.user_id,session]);
      await tx.query("UPDATE public.ged_documents SET current_version_id=$2 WHERE id=$1", [id,version]);
      await tx.query(`INSERT INTO public.ged_document_links(document_id,entity_type,entity_id,link_role,created_by) VALUES($1,$2,$3,$4,$5)`, [id,entity,linkId,role,f.audit.user_id]);
      return { id, version };
    }

  async function preparedSubcontract(withPlan=false) {
    const f=await seedProductionWorkbenchFixture()
    const article=await addArticle(f, f.version)
    let plan:string|undefined
    if(withPlan){
      const tx=await pool.connect()
      try {
        await tx.query("BEGIN")
        plan=(await attach(tx,f,"PLAN_CLIENT","Plan-prestation.pdf","PIECE_TECHNIQUE_VERSION",f.version,"PLAN_SOUS_TRAITANCE")).version
        await syncSubcontractDefinitionTx(tx,article,{piece_technique_id:f.piece,piece_technique_version_id:f.version,
          family_label:"Pièce commerce",description:"Usinage",material_provider:"SUPPLIER",comment:"Matière du fournisseur.",
          plan_document_version_id:plan},f.audit.user_id)
        await tx.query("COMMIT")
      }finally{await tx.query("ROLLBACK");tx.release()}
    }
    const source=(await repoCreateGammeRevision(f.gamme,{},f.audit,randomUUID())).gamme
    const milling=(await repoListGammeOperations(source.id)).find(o=>o.phase===10)!
    await repoUpdateGammeOperation(source.id,milling.id,{expected_updated_at:milling.updated_at!,numero_programme:"O211"},f.audit)
    await repoCreateGammeOperation(source.id,{designation:"Contrôle",type_operation:"CONTROLE",temps_unitaire_minutes:2},f.audit)
    const purchase={kind:"NEW" as const,article_id:article,quantity:2,unit_price:16.875}
    const initial=await repoCreateGammeOperation(source.id,{
      insert_after_operation_id:milling.id, designation:"Usinage externe",type_operation:"SOUS_TRAITANCE",
      temps_unitaire_minutes:0, subcontract_purchase:purchase
    },f.audit)
    const line=(await pool.query("SELECT id::text FROM public.pieces_techniques_achats WHERE gamme_operation_id=$1",[initial.id])).rows[0].id
    const at=(await pool.query("SELECT updated_at::text FROM public.gammes WHERE id=$1",[source.id])).rows[0].updated_at
    await repoPublishGamme(source.id,at,f.audit,false)
    return {f,source,article,initial,purchase,line,plan}
  }

  it.each(["lire","dupliquer","supprimer","changer de type"])("respecte la liaison héritée de la phase révisée pour %s",async gesture=>{
    const {f,source,purchase,line,initial}=await preparedSubcontract()
    const {gamme}=await repoCreateGammeRevision(source.id,{},f.audit,randomUUID())
    const op=(await repoListGammeOperations(gamme.id)).find(o=>o.phase===20)!
    expect(op.id).not.toBe(initial.id)
    switch(gesture){
      case "lire":
        expect(op).toMatchObject({subcontract_purchase_ids:[line]})
        break
      case "dupliquer":
        await expect(repoUpdateGammeOperation(gamme.id,op.id,{expected_updated_at:op.updated_at!,subcontract_purchase:purchase},f.audit))
          .rejects.toMatchObject({code:"PURCHASE_ALREADY_PRESENT"})
        break
      case "supprimer":
        await expect(repoDeleteGammeOperation(gamme.id,op.id,op.updated_at!,f.audit))
          .rejects.toMatchObject({code:"OPERATION_HAS_PURCHASE"})
        break
      case "changer de type":
        await expect(repoUpdateGammeOperation(gamme.id,op.id,{type_operation:"FRAISAGE",cf_id:f.cf,numero_programme:"O212",expected_updated_at:op.updated_at!},f.audit))
          .rejects.toMatchObject({code:"OPERATION_HAS_PURCHASE"})
    }
    expect((await pool.query("SELECT gamme_operation_id::text FROM public.pieces_techniques_achats WHERE article_id=$1",[purchase.article_id])).rows)
      .toEqual([{gamme_operation_id:initial.id}])
  })

  it("retrouve le même achat après une copie interne, même si on le détache puis le rattache",async()=>{
    const {f,article,line}=await preparedSubcontract()
    const {version}=await repoPreparePieceEdit(f.piece,f.audit)
    const rows=(await pool.query(`SELECT a.id::text, a.gamme_operation_id::text,a.gamme_id::text, a.phase, a.total_achat_ht::float8
      FROM public.pieces_techniques_achats a WHERE a.article_id=$1 AND a.piece_technique_version_id=$2`,[article,version!.id])).rows
    expect(rows).toHaveLength(1)
    const copy=rows[0]
    expect(copy).toMatchObject({phase:20,total_achat_ht:33.75})
    expect(copy.id).not.toBe(line)
    await updateAchatSVC(f.piece,copy.id,{gamme_operation_id:null},f.audit)
    const op=(await repoListGammeOperations(copy.gamme_id)).find(o=>o.id===copy.gamme_operation_id)!
    await repoUpdateGammeOperation(copy.gamme_id,op.id,{expected_updated_at:op.updated_at!,
      subcontract_purchase:{kind:"EXISTING",line_id:copy.id,article_id:article}},f.audit)
    expect((await pool.query("SELECT gamme_operation_id::text FROM public.pieces_techniques_achats WHERE id=$1",[copy.id])).rows[0])
      .toMatchObject({gamme_operation_id:op.id})
  })


  async function checkCandidate(version:string,article:string) {
    const list=await repoListArticles(listArticlesQuerySchema.parse({
      subcontract_version_id:version,business_category:"sous_traitance",is_active:true
    }))
    return list.items.some(a=>a.id===article)
  }

  it("reprend le plan de sous-traitance applicable et la fourniture matière pour la copie interne",async()=>{
    const {f,article,plan}=await preparedSubcontract(true)
    const {version}=await repoPreparePieceEdit(f.piece,f.audit)
    const selected=version!.id
    const tx=await pool.connect()
    try {
      await tx.query("BEGIN")
      const read=await readSubcontractPlanTx(tx,{pieceVersionId:selected,versionId:plan!})
      expect(read).toMatchObject({pieceVersionId:selected,filename:"Plan-prestation.pdf"})
      expect(await checkCandidate(selected,article)).toBe(true)
      await tx.query("UPDATE public.ordres_fabrication SET technical_preparation=jsonb_build_object('selected_version_id',$2::text) WHERE id=$1",[f.ids[0],selected])
      const context=await readSubcontractProcurementTx(tx,f.ids[0])
      const purchase=context.purchases.find(p=>p.article_id===article)!
      expect(purchase).toMatchObject({materialProvider:"SUPPLIER",planVersionId:plan})
      const policy=await readSubcontractMaterialPolicy(tx,purchase,selected)
      expect(policy.snapshot).toMatchObject({materialProvider:"SUPPLIER",plan:{versionId:plan,pieceVersionId:selected,sha256:read.sha256}})
      expect(policy.documents).toContain("CERTIFICAT_MATIERE")
      await tx.query("DELETE FROM public.ged_document_links WHERE document_id=$1 AND entity_id=$2",[read.documentId,selected])
      await expect(readSubcontractMaterialPolicy(tx,purchase,selected)).rejects.toMatchObject({code:"SUBCONTRACT_PLAN_UNAVAILABLE"})
    } finally {await tx.query("ROLLBACK");tx.release()}
  })

  it("ne transmet jamais le plan ni le rattachement antérieur sur un nouveau plan client au même indice",async()=>{
    const {f,article,plan}=await preparedSubcontract(true)
    const next=await repoCreateNextVersion(f.piece,f.version,{
      indice:"A",plan_version:"02BT",sans_version:false,client_requirement_confirmed:true,raison_changement:"Nouveau fichier client"
    },f.audit)
    expect(await checkCandidate(next.id,article)).toBe(false)
    const row=(await pool.query(`SELECT a.id::text, a.gamme_id::text, a.gamme_operation_id::text AS op
      FROM public.pieces_techniques_achats a WHERE a.article_id=$1 AND a.piece_technique_version_id=$2`,[article,next.id])).rows[0]
    await expect(readSubcontractPlanTx(pool,{pieceVersionId:next.id,versionId:plan!})).rejects.toMatchObject({code:"SUBCONTRACT_PLAN_UNAVAILABLE"})
    expect(row).toBeDefined()
    await updateAchatSVC(f.piece,row.id,{gamme_operation_id:null},f.audit)
    await expect(updateAchatSVC(f.piece,row.id,{gamme_operation_id:row.op},f.audit))
      .rejects.toMatchObject({code:"PURCHASE_ARTICLE_INCOMPATIBLE"})
  })


  it("ouvre le dossier quand une prestation n’existe que sur la gamme de travail, sans publier ni déplacer l’OF",async()=>{
    const f=await seedProductionWorkbenchFixture()
    const article=await addArticle(f,f.version)
    const source=(await repoCreateGammeRevision(f.gamme,{},f.audit,randomUUID())).gamme
    const op=await repoCreateGammeOperation(source.id,{numero_operation:20,designation:"Reprise",type_operation:"SOUS_TRAITANCE",
      temps_unitaire_minutes:0,subcontract_purchase:{kind:"NEW",article_id:article,quantity:2,unit_price:16.875}},f.audit)
    const {version}=await repoPreparePieceEdit(f.piece,f.audit)
    const link=(await pool.query(`SELECT a.id, a.phase, o.gamme_source_operation_id::text, g.statut, g.is_current
      FROM public.pieces_techniques_achats a JOIN public.pieces_techniques_operations o ON o.id=a.gamme_operation_id
      JOIN public.gammes g ON g.id=o.gamme_id AND a.piece_technique_version_id=g.piece_technique_version_id
      WHERE a.piece_technique_version_id=$1 AND a.article_id=$2`,[version!.id,article])).rows
    expect(link).toEqual([expect.objectContaining({phase:20,gamme_source_operation_id:op.id,statut:"BROUILLON",is_current:true})])
    expect((await pool.query("SELECT id::text,statut FROM public.gammes WHERE piece_technique_version_id=$1 AND is_current",[f.version])).rows)
      .toEqual([{id:f.gamme,statut:"APPLICABLE"}])
    expect((await pool.query("SELECT technical_preparation->>'selected_version_id' AS v FROM public.ordres_fabrication WHERE id=$1",[f.ids[0]])).rows[0].v).toBe(f.version)
  })

  it("enregistre la phase recalculée après publication sans toucher à l’ancienne gamme",async()=>{
    const {f,source,article,line}=await preparedSubcontract()
    const {gamme}=await repoCreateGammeRevision(source.id,{},f.audit,randomUUID())
    const operations=await repoListGammeOperations(gamme.id)
    const order=[20,10,30].map(phase=>operations.find(o=>o.phase===phase)!.id)
    const moved=await repoReorderGammeOperations(gamme.id,order,f.audit,{
      expected_operations:operations.map(o=>({id:o.id,updated_at:o.updated_at!}))
    })
    expect(moved[0]).toMatchObject({phase:10,subcontract_purchase_ids:[line]})
    const at=(await pool.query("SELECT updated_at::text FROM public.gammes WHERE id=$1",[gamme.id])).rows[0].updated_at
    await repoPublishGamme(gamme.id,at,f.audit,false)
    const {version}=await repoPreparePieceEdit(f.piece,f.audit)
    const phases=(await pool.query(`SELECT a.phase, o.phase AS effective FROM public.pieces_techniques_achats a
      JOIN public.pieces_techniques_operations o ON o.id=a.gamme_operation_id
      WHERE a.article_id=$1 AND a.piece_technique_version_id=$2`,[article,version!.id])).rows
    expect(phases).toEqual([{phase:10,effective:10}])
    expect((await pool.query("SELECT phase FROM public.pieces_techniques_achats WHERE id=$1",[line])).rows[0].phase).toBe(20)
  })

  it("enregistre une séquence de programmes et refuse les doublons avant toute écriture définitive",async()=>{
    const f=await seedProductionWorkbenchFixture()
    const {gamme}=await repoCreateGammeRevision(f.gamme,{},f.audit,randomUUID())
    const body={type_operation:"TOURNAGE" as const,machine_family_code:"T",
      designation:"Tournage séquentiel",temps_unitaire_minutes:2,numero_programme:"O21",programme_ponctuel:"X90"}
    await expect(repoCreateGammeOperation(gamme.id,{...body,programmes_complementaires:["O12","o21 "]},f.audit))
      .rejects.toMatchObject({code:"PROGRAM_NUMBER_DUPLICATE"})
    const op=await repoCreateGammeOperation(gamme.id,{...body,programmes_complementaires:["o12","O18"]},f.audit)
    const expected={numero_programme:"O21",programme_ponctuel:"X90",programmes_complementaires:["O12","O18"]}
    expect(op).toMatchObject(expected)
    const updated=await repoUpdateGammeOperation(gamme.id,op.id,{expected_updated_at:op.updated_at!,designation:"Opération ajustée"},f.audit)
    expect(updated).toMatchObject(expected)
    expect(op.phase).toBe(20)
    const read=(await repoListGammeOperations(gamme.id)).filter(o=>o.phase===op.phase)
    expect(read).toHaveLength(1)
    expect(read[0]).toMatchObject(expected)
    await expect(repoUpdateGammeOperation(gamme.id,op.id,{expected_updated_at:updated.updated_at!,numero_programme:"O18"},f.audit))
      .rejects.toMatchObject({code:"PROGRAM_NUMBER_DUPLICATE"})
    const single=await repoUpdateGammeOperation(gamme.id,op.id,{expected_updated_at:updated.updated_at!,programmes_complementaires:[]},f.audit)
    expect(single.programmes_complementaires??[]).toEqual([])
    expect(single.numero_programme).toBe("O21")
  })

  it("rattache une sous-traitance et conserve le plan, le tarif et les instructions des nouvelles commandes", async () => {
    const f = await seedProductionWorkbenchFixture();
    const article = randomUUID(), code = `ST-PIECE-COMMERCE-${f.code.toUpperCase()}-A`;
    const supplier = "50000000-0000-4000-8000-000000000001";
    const catalogue = randomUUID(), expired = randomUUID();
    const comment = "Protéger toutes les surfaces.";
    await pool.query(`INSERT INTO public.articles(id,code,designation,article_type,unite,lot_tracking,is_active,article_category,
      stock_managed,family_code,root_article_id,version_number,plan_index,status,is_sold,row_version)
      VALUES($1,$2,'Usinage','PURCHASED','u',true,true,'achat',true,'PIECE_COMMERCE',$1,1,1,'VALIDE',false,1)`, [article,code]);
    await pool.query("INSERT INTO public.article_category_link(article_id,category_code) VALUES($1,'sous_traitance')", [article]);
    const definition = {piece_technique_id:f.piece,piece_technique_version_id:f.version,family_label:"Pièce commerce",
      description:"Usinage",material_provider:"CRP" as const,comment,lead_time_days:6,lead_time_basis:"CALENDAR" as const};
    const tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      await syncSubcontractDefinitionTx(tx,article,definition,f.audit.user_id);
      await tx.query(`INSERT INTO public.fournisseur_catalogue
        (id,fournisseur_id,article_id,designation,type,unite,unite_stock,coef_conversion,prix_unitaire,devise,reference_fournisseur,actif,valid_to)
        VALUES ($1,$2,$3,'Usinage','SOUS_TRAITANCE','u','u',1,35,'EUR',$4,true,NULL),
               ($5,$2,$3,'Ancien tarif','SOUS_TRAITANCE','u','u',1,15,'EUR',$6,true,current_date-1)`,
        [catalogue,supplier,article,code,expired,code+"-EXP"]);
      await tx.query("COMMIT");
      const { gamme } = await repoCreateGammeRevision(f.gamme, {}, f.audit, randomUUID());
      const first = await repoCreateGammeOperation(gamme.id, {
        numero_operation:20, designation:"Usinage externe", type_operation:"SOUS_TRAITANCE", temps_unitaire_minutes:0,
      }, f.audit);
      const second = await repoCreateGammeOperation(gamme.id, {
        numero_operation:30, designation:"Reprise externe", type_operation:"SOUS_TRAITANCE", temps_unitaire_minutes:0,
      }, f.audit);
      const invalid = (await pool.query<{ id: string }>(
        "SELECT id::text FROM public.pieces_techniques_operations WHERE gamme_id=$1 AND phase=10", [gamme.id],
      )).rows[0];
      const purchase = addAchatSchema.parse({ body: {
        type_achat:"SOUS_TRAITANCE", piece_technique_version_id:f.version, article_id:article,
        nom:"Usinage", designation:"Usinage", quantite:1, unite_prix:"u", gamme_operation_id:first.id,
      } }).body;
      await expect(addAchatSVC(f.piece, { ...purchase, gamme_operation_id:invalid.id }, f.audit))
        .rejects.toMatchObject({ code:"PURCHASE_OPERATION_CHOICE" });
      expect((await pool.query("SELECT id FROM public.pieces_techniques_achats WHERE article_id=$1", [article])).rowCount).toBe(0);
      const linked = await addAchatSVC(f.piece, purchase, f.audit);
      expect(linked).toMatchObject({ gamme_operation_id:first.id, phase:20 });
      expect(await updateAchatSVC(f.piece, linked!.id!, { gamme_operation_id:second.id }, f.audit))
        .toMatchObject({ gamme_operation_id:second.id, phase:30 });
      await pool.query("UPDATE public.pieces_techniques_operations SET phase=35 WHERE id=$1", [second.id]);
      expect((await pool.query("SELECT phase FROM public.pieces_techniques_achats WHERE id=$1", [linked!.id])).rows[0].phase).toBe(35);
      await expect(pool.query("UPDATE public.pieces_techniques_operations SET type_operation='DECOUPE' WHERE id=$1", [second.id]))
        .rejects.toThrow("OPERATION_PURCHASE_LINKED");
      const current = await repoListGammeOperations(gamme.id);
      const order = [invalid.id, second.id, first.id];
      const versions = current.map(row => ({ id:row.id, updated_at:row.updated_at! }));
      await expect(repoReorderGammeOperations(gamme.id, order, f.audit, {
        expected_operations:versions.map((row, i) => i ? row : { ...row, updated_at:"2000-01-01T00:00:00Z" }),
      })).rejects.toMatchObject({ status:409 });
      expect((await repoListGammeOperations(gamme.id)).map(row => row.phase)).toEqual([10,20,35]);
      const reordered = await repoReorderGammeOperations(gamme.id, order, f.audit, { expected_operations:versions });
      expect(reordered.map(row => [row.id, row.phase])).toEqual([[invalid.id,10],[second.id,20],[first.id,30]]);
      expect((await pool.query("SELECT phase FROM public.pieces_techniques_achats WHERE id=$1", [linked!.id])).rows[0].phase).toBe(20);
      const inserted = await repoCreateGammeOperation(gamme.id, {
        insert_after_operation_id:invalid.id, designation:"Ébavurage externe",
        type_operation:"SOUS_TRAITANCE", temps_unitaire_minutes:0,
      }, f.audit);
      expect(inserted.phase).toBe(20);
      expect((await pool.query("SELECT gamme_operation_id::text,phase FROM public.pieces_techniques_achats WHERE id=$1", [linked!.id])).rows[0])
        .toMatchObject({gamme_operation_id:second.id,phase:30});
      expect((await repoListGammeOperations(gamme.id)).map(row => row.id))
        .toEqual([invalid.id,inserted.id,second.id,first.id]);
      // The order shown at confirmation is authoritative for renumbering.
      const snapshot = (await repoListGammeOperations(gamme.id)).map(op => ({id:op.id, updated_at:op.updated_at!}));
      const checkedDelete = (id:string, expected = snapshot) => repoDeleteGammeOperation(
        gamme.id, id, snapshot.find(row=>row.id === id)!.updated_at, f.audit, {expected_operations:expected});
      await expect(checkedDelete(first.id, versions)).rejects.toMatchObject({code:"CONCURRENT_MODIFICATION"});
      await expect(checkedDelete(second.id)).rejects.toMatchObject({code:"OPERATION_HAS_PURCHASE"});
      expect((await repoListGammeOperations(gamme.id)).map(op => op.phase)).toEqual([10,20,30,40]);
      await checkedDelete(first.id);
      expect((await repoListGammeOperations(gamme.id)).map(op => [op.id,op.phase]))
        .toEqual([[invalid.id,10],[inserted.id,20],[second.id,30]]);
      expect((await pool.query("SELECT gamme_operation_id::text,phase FROM public.pieces_techniques_achats WHERE id=$1", [linked!.id])).rows[0])
        .toMatchObject({gamme_operation_id:second.id,phase:30});
      expect(await updateAchatSVC(f.piece, linked!.id!, { gamme_operation_id:null }, f.audit))
        .toMatchObject({ gamme_operation_id:null, phase:null });
      expect((await pool.query("SELECT designation FROM public.pieces_techniques_operations WHERE id=$1", [second.id])).rows[0].designation)
        .toBe("Reprise externe");

      // Inverse flow from an operation, including rollback of the entire command.
      const source = { kind:"EXISTING" as const, line_id:linked!.id!, article_id:article };
      const target = { numero_operation:40, designation:"Usinage externe", type_operation:"SOUS_TRAITANCE" as const,
        temps_unitaire_minutes:0 };
      const creation = {kind:"NEW" as const, article_id:article, quantity:2, unit_price:3.15};
      await expect(repoCreateGammeOperation(gamme.id, {...target, subcontract_purchase:creation}, f.audit))
        .rejects.toMatchObject({code:"PURCHASE_ALREADY_PRESENT"});
      const phase40 = await repoCreateGammeOperation(gamme.id, {...target, subcontract_purchase:source}, f.audit);
      const targetOp = {...target, numero_operation:50};
      await expect(repoCreateGammeOperation(gamme.id, {...targetOp, subcontract_purchase:source}, f.audit))
        .rejects.toMatchObject({code:"PURCHASE_LINK_CHANGED"});
      await expect(repoCreateGammeOperation(gamme.id, {...targetOp, subcontract_purchase:{...creation,article_id:randomUUID()}}, f.audit))
        .rejects.toMatchObject({code:"PURCHASE_ARTICLE_INCOMPATIBLE"});
      const phase50 = await repoCreateGammeOperation(gamme.id, targetOp, f.audit);
      await repoUpdateGammeOperation(gamme.id, phase50.id, {expected_updated_at:phase50.updated_at!, subcontract_purchase:creation}, f.audit);
      const attachments = (await pool.query(`
        SELECT id::text,gamme_operation_id::text,phase,quantite::float8,pu_achat::float8,total_achat_ht::float8
        FROM public.pieces_techniques_achats WHERE article_id=$1 ORDER BY phase`,[article])).rows;
      expect(attachments).toHaveLength(2);
      expect(attachments[0]).toMatchObject({id:linked!.id, gamme_operation_id:phase40.id, phase:40});
      expect(attachments[1]).toMatchObject({gamme_operation_id:phase50.id, phase:50, quantite:2, pu_achat:3.15, total_achat_ht:6.30});

      await pool.query("UPDATE public.articles SET purchase_price_reference=16.875 WHERE id=$1",[article]);
      const stock = await repoGetArticle(article,true);
      expect(stock).toMatchObject({purchase_price_reference:16.875, sale_price_reference:null,
        subcontract_definition:{lead_time_days:6,lead_time_basis:"CALENDAR"}});
      expect((await repoGetArticle(article,false))?.purchase_price_reference).toBeNull();
      expect(stock?.subcontract_definition).toMatchObject({plan_reference:f.code,comment});
      expect(stock?.suppliers).toEqual(expect.arrayContaining([
        expect.objectContaining({catalogue_id:catalogue,available_for_purchase:true,unit_price:35}),
        expect.objectContaining({catalogue_id:expired,available_for_purchase:false}),
      ]));
      await tx.query("BEGIN");
      const prep = await readSubcontractProcurementTx(tx,f.ids[0]);
      expect(prep.purchasePreparations[0]).toMatchObject({supplierId:null, service:{selection:{catalogueId:null}}});
      const line = {type:"SOUS_TRAITANCE" as const, article_id:article,designation:"Usinage",quantite:1,unite:"u",prix_unitaire_ht:35};
      const body = createCommandeSchema.parse({body:{fournisseur_id:supplier,commentaire_public:"Livrer mardi",lignes:[line,line]}}).body;
      const manual = await repoCreateCommandeFournisseurTx(body,f.audit,tx,{sideEffects:"none"});
      const [generated] = await createMaterialDraftsTx(tx,[{type:"SOUS_TRAITANCE",articleId:article,designation:"Usinage",
        supplierId:supplier,catalogueId:catalogue,needId:null,sourceRef:randomUUID(),ofId:f.ids[0],currency:"EUR",destinationId:null,
        unit:"u",quantity:1,assigned:0,price:35,due:null,requirements:[],operation:"Usinage"}],f.audit,{standalone:true});
      const rows = await tx.query(`SELECT id,fournisseur_id,commentaire_public FROM public.commande_fournisseur WHERE id=ANY($1::uuid[])`,
        [[manual.id,generated.id]]);
      expect(rows.rows).toEqual(expect.arrayContaining([
        {id:manual.id,fournisseur_id:supplier,commentaire_public:`Livrer mardi\n${code} : ${comment}`},
        {id:generated.id,fournisseur_id:supplier,commentaire_public:`${code} : ${comment}`},
      ]));
    } finally {
      await tx.query("ROLLBACK");
      tx.release();
    }
  });
});
