import { randomUUID } from "node:crypto"
import { createPilotFixtureClient } from "../../../__tests__/fixtures/demand-pilot.fixture"
import { afterAll, describe, expect, it } from "vitest"
import pool from "../../../config/database"
import { seedProductionWorkbenchFixture } from "../../../__tests__/fixtures/production-workbench.fixture"
import { readIndustrialInput } from "./industrial-input.repository"
import { calculateIndustrialPlan } from "../domain/industrial-plan"

const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1"
describe.skipIf(!isolated)("CBN des barres sur la base de recette isolée", () => {
  afterAll(() => pool.end())

  it("explose la matière de la version applicable avec rendement et pertes entières", async () => {
    const f = await seedProductionWorkbenchFixture()
    const tx = await pool.connect()
    try {
      await tx.query("BEGIN")
      const material = (await tx.query(`UPDATE public.pieces_techniques_achats
        SET longueur_mm=1000,quantite_pieces=35,quantite=1000::numeric/35,unite_prix='mm',
        coefficient_chute=1.05,planned_blank_count=105,usable_blank_count=100
        WHERE piece_technique_version_id=$1 AND type_achat='MATIERE' RETURNING article_id`,[f.version])).rows[0].article_id
      await tx.query("UPDATE public.articles SET unite='mm' WHERE id=$1",[material])
      const clientId=await createPilotFixtureClient(tx,"M","Essai de calcul des bruts")
      const draft=randomUUID(), piece=randomUUID(), code="PT-CBN-"+draft.slice(0,8)
      await tx.query(`INSERT INTO public.pieces_techniques(id,client_id,name_piece,code_piece,designation,statut,en_fabrication,root_piece_technique_id,version_number,piece_critique)
        VALUES($1,$2,$3,$3,'Pièce en préparation','ACTIVE',true,$1,1,false)`,[piece,clientId,code])
      await tx.query(`INSERT INTO public.articles(id,code,designation,article_type,piece_technique_id,unite,lot_tracking,is_active,article_category,stock_managed,family_code,root_article_id,version_number,plan_index,status,is_sold,row_version)
        VALUES($1,$2,'Brouillon sans unité','PIECE_TECHNIQUE',$3,NULL,false,false,'fabrique',false,'piece_finie',$1,1,1,'EN_DEVIS',false,1)`,[draft,code,piece])
      await tx.query("INSERT INTO public.article_technical_drafts(article_id,initial_version) SELECT id,row_version FROM public.articles WHERE id=$1",[draft])
      await tx.query("INSERT INTO public.article_client_links(article_id,client_id) VALUES($1,$2),($3,$2) ON CONFLICT DO NOTHING",[f.article,clientId,draft])
      const data = await readIndustrialInput(tx,clientId,"2027-01-01",1,4)
      expect(data.articles.some(a=>a.id===draft)).toBe(false)
      const bom = data.bom.filter(edge => edge.parent===f.article)
      expect(bom).toEqual([{parent:f.article, child:material, factor:"1000",
        cutting:{piecesPerBlank:35,planned:105,usable:100,coefficient:"1.05"}}])

      // Feed just this order to the planner, independent of other SOL-05 dates, policies and stock.
      const result = calculateIndustrialPlan({...data, workdays:Array.from({length:31},(_,i)=>"2027-01-"+String(i+1).padStart(2,"0")),
        articles:data.articles.filter(a=>[f.article,material].includes(a.id)).map(a=>({...a,leadDays:2,cost:"10",yieldPercent:"100",lot:null})),
        bom,supplies:[],rules:[],demand:[{id:"firm",article:f.article,unit:"u",kind:"FIRM",quantity:"140",
          contractLine:null,orderLine:"firm",allocation:null,due:"2027-01-25",priceEur:"100"}]})
      expect(result.proposals.find(p=>p.article_id===f.article)).toMatchObject({quantity:140})
      expect(result.proposals.find(p=>p.article_id===material)).toMatchObject({quantity:5000})
      // In stock units, a blank is indivisible as well. A unit order can
      // retain a legacy length for information. It must not be used as a quantity.
      const unitDemand = async (unit: string, requested: number) => {
        await tx.query("UPDATE public.articles SET unite=$1 WHERE id=$2",[unit,material])
        const snapshot=await readIndustrialInput(tx,clientId,"2027-01-01",1,4)
        const edges=snapshot.bom.filter(edge => edge.parent===f.article)
        return calculateIndustrialPlan({...snapshot,workdays:Array.from({length:31},(_,i)=>"2027-01-"+String(i+1).padStart(2,"0")),
          articles:snapshot.articles.filter(a=>[f.article,material].includes(a.id)).map(a=>({...a,leadDays:2,cost:"10",yieldPercent:"100",lot:null})),
          bom:edges,supplies:[],rules:[],demand:[{id:"firm",article:f.article,unit:"u",kind:"FIRM",quantity:String(requested),
            contractLine:null,orderLine:"firm",allocation:null,due:"2027-01-25",priceEur:"100"}]})
          .proposals.find(p=>p.article_id===material)?.quantity
      }
      await tx.query("UPDATE public.pieces_techniques_achats SET unite_prix='u',quantite=1::numeric/35 WHERE piece_technique_version_id=$1 AND type_achat='MATIERE'",[f.version])
      expect(await unitDemand("u",140)).toBe(5)
      await tx.query(`UPDATE public.pieces_techniques_achats SET longueur_mm=NULL,quantite_brut_mm=NULL,
         planned_blank_count=NULL,usable_blank_count=NULL,coefficient_chute=NULL
         WHERE piece_technique_version_id=$1 AND type_achat='MATIERE'`,[f.version])
      expect(await unitDemand("u",141)).toBe(5)
      await tx.query("UPDATE public.pieces_techniques_achats SET unite_prix='kg',quantite=0.245 WHERE piece_technique_version_id=$1 AND type_achat='MATIERE'",[f.version])
      expect(await unitDemand("kg",140)).toBe(34.3)
      await tx.query("DELETE FROM public.article_technical_drafts WHERE article_id=$1",[draft])
      await expect(readIndustrialInput(tx,clientId,"2027-01-01",1,4)).rejects.toMatchObject({code:"UNIT_REQUIRED"})
    } finally {await tx.query("ROLLBACK");tx.release()}
  })
})
