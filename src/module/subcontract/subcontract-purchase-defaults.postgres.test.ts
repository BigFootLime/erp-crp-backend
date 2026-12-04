import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import pool from "../../config/database";
import { seedProductionWorkbenchFixture } from "../../__tests__/fixtures/production-workbench.fixture";
import { createMaterialDraftsTx, repoCreateCommandeFournisseurTx } from "../commande-fournisseur/repository/commande-fournisseur.repository";
import { createCommandeSchema } from "../commande-fournisseur/validators/commande-fournisseur.validators";
import { repoCreateGammeOperation, repoListGammeOperations, repoReorderGammeOperations } from "../gammes/repository/gamme-operations.repository";
import { repoCreateGammeRevision } from "../gammes/repository/gammes.repository";
import { addAchatSVC, updateAchatSVC } from "../pieces-techniques/services/pieces-techniques.service";
import { addAchatSchema } from "../pieces-techniques/validators/pieces-techniques.validators";
import { syncSubcontractDefinitionTx } from "../stock/repository/article-subcontract-definition.repository";
import { repoGetArticle } from "../stock/repository/stock-article-lifecycle.repository";
import { readSubcontractProcurementTx } from "./subcontract-procurement.repository";

const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1";
describe.skipIf(!isolated)("Sous-traitance sur la base de recette isolée", () => {
  afterAll(() => pool.end());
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
      expect(inserted.phase).toBe(15);
      expect((await repoListGammeOperations(gamme.id)).map(row => row.id))
        .toEqual([invalid.id,inserted.id,second.id,first.id]);
      expect(await updateAchatSVC(f.piece, linked!.id!, { gamme_operation_id:null }, f.audit))
        .toMatchObject({ gamme_operation_id:null, phase:null });
      expect((await pool.query("SELECT designation FROM public.pieces_techniques_operations WHERE id=$1", [second.id])).rows[0].designation)
        .toBe("Reprise externe");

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
