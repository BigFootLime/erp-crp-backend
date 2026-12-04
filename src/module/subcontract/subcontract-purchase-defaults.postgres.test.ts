import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import pool from "../../config/database";
import { seedProductionWorkbenchFixture } from "../../__tests__/fixtures/production-workbench.fixture";
import { createMaterialDraftsTx, repoCreateCommandeFournisseurTx } from "../commande-fournisseur/repository/commande-fournisseur.repository";
import { createCommandeSchema } from "../commande-fournisseur/validators/commande-fournisseur.validators";
import { syncSubcontractDefinitionTx } from "../stock/repository/article-subcontract-definition.repository";
import { repoGetArticle } from "../stock/repository/stock-article-lifecycle.repository";
import { readSubcontractProcurementTx } from "./subcontract-procurement.repository";

const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1";
describe.skipIf(!isolated)("Sous-traitance sur la base de recette isolée", () => {
  afterAll(() => pool.end());
  it("conserve le plan de l’indice, le tarif applicable et les instructions des nouvelles commandes", async () => {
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
      description:"Usinage",material_provider:"CRP" as const,comment};
    const tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      await syncSubcontractDefinitionTx(tx,article,definition,f.audit.user_id);
      await tx.query(`INSERT INTO public.fournisseur_catalogue
        (id,fournisseur_id,article_id,designation,type,unite,unite_stock,coef_conversion,prix_unitaire,devise,reference_fournisseur,actif,valid_to)
        VALUES ($1,$2,$3,'Usinage','SOUS_TRAITANCE','u','u',1,35,'EUR',$4,true,NULL),
               ($5,$2,$3,'Ancien tarif','SOUS_TRAITANCE','u','u',1,15,'EUR',$6,true,current_date-1)`,
        [catalogue,supplier,article,code,expired,code+"-EXP"]);
      await tx.query(`INSERT INTO public.pieces_techniques_achats(piece_technique_id,piece_technique_version_id,phase,nom,designation,type_achat,article_id,quantite,unite_prix)
        VALUES($1,$2,20,'Usinage','Usinage','SOUS_TRAITANCE',$3,1,'u')`, [f.piece,f.version,article]);
      await tx.query("COMMIT");
      const stock = await repoGetArticle(article,true);
      expect(stock?.subcontract_definition).toMatchObject({plan_reference:f.code,comment});
      expect(stock?.suppliers).toEqual(expect.arrayContaining([
        expect.objectContaining({catalogue_id:catalogue,available_for_purchase:true,unit_price:35}),
        expect.objectContaining({catalogue_id:expired,available_for_purchase:false}),
      ]));
      await tx.query("BEGIN");
      const prep = await readSubcontractProcurementTx(tx,f.ids[0]);
      expect(prep.purchasePreparations[0]).toMatchObject({supplierId:supplier, service:{selection:{catalogueId:catalogue}}});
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
