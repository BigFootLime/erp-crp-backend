import { randomUUID } from "node:crypto";
import pool from "../../config/database";
import { createPilotFixtureClient } from "./demand-pilot.fixture";

export async function seedIndustrialBuyFixture(actorId: number, unique: string, visionReference: string, quantity: number) {
  const url = new URL(process.env.DATABASE_URL || "http://invalid");
  if (process.env.CERP_E2E_ISOLATED !== "1" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || url.pathname !== "/cerp_test" || !Number.isSafeInteger(quantity) || quantity <= 0) throw new Error("Recette CBN isolée requise");
  const pilotArticleCode = `VISION-${visionReference}-${unique.slice(0, 8)}`;
  const componentArticleCode = `CMP-${unique.slice(0, 8)}`;
  const articleId = randomUUID();
  const componentArticleId = randomUUID();
  const supplierId = randomUUID();
  const needDate = (
    await pool.query<{ due: string }>(
      "SELECT ((CURRENT_DATE + interval '35 days')::date)::text AS due",
    )
  ).rows[0].due;

  const clientId = await createPilotFixtureClient(
    pool,
    "B",
    "Vision Systems fixture isolated",
  );
  const manufactured = await pool.connect();
  let versionId: string;
  try {
    await manufactured.query("BEGIN");
    const pieceId = randomUUID();
    versionId = randomUUID();
    await manufactured.query(
      `INSERT INTO public.pieces_techniques(id,root_piece_technique_id,version_number,code_piece,name_piece,designation)
       VALUES($1::uuid,$1::uuid,1,$2,$2,'Article Vision synthétique de recette')`,
      [pieceId, `VS-${unique.slice(0, 8)}`],
    );
    await manufactured.query(
      `INSERT INTO public.piece_technique_versions(id,piece_technique_id,indice,statut,date_application,date_effet)
       VALUES($1::uuid,$2::uuid,'A','BROUILLON',CURRENT_DATE,CURRENT_DATE)`,
      [versionId, pieceId],
    );
    await manufactured.query(
      `INSERT INTO public.articles(id,root_article_id,version_number,plan_index,code,designation,article_type,piece_technique_id,unite,article_category,status,commercial_scope,is_sold,stock_managed,family_code)
       VALUES($1::uuid,$1::uuid,1,1,$2,'Article Vision synthétique de recette','PIECE_TECHNIQUE',$3::uuid,'PCE','fabrique','VALIDE','CLIENTS',true,true,'VISION')`,
      [articleId, pilotArticleCode, pieceId],
    );
    await manufactured.query(
      "INSERT INTO public.article_client_links(article_id,client_id,created_by) VALUES($1::uuid,$2,$3)",
      [articleId, clientId, actorId],
    );
    await manufactured.query(
      "INSERT INTO public.articles_fabrique_families(code,designation) VALUES('VISION','Famille de recette Vision') ON CONFLICT(code) DO NOTHING",
    );
    await manufactured.query(
      "INSERT INTO public.articles_fabrique(article_id,family_code,piece_technique_id) VALUES($1::uuid,'VISION',$2::uuid)",
      [articleId, pieceId],
    );
    await manufactured.query(
      `INSERT INTO public.articles(id,root_article_id,version_number,plan_index,code,designation,article_type,unite,article_category,status,commercial_scope,internal_reference,is_sold,family_code)
       VALUES($1,$1,1,1,$2,'Composant acheté synthétique du pilote Vision','PURCHASED','PCE','achat','VALIDE','CRP',$2,false,'VISION')`,
      [componentArticleId, componentArticleCode],
    );
    await manufactured.query(
      `INSERT INTO public.pieces_techniques_achats(piece_technique_id,piece_technique_version_id,phase,nom,designation,type_achat,article_id,quantite,unite_prix)
       SELECT piece_technique_id,$1::uuid,10,'Composant acheté synthétique','Composant acheté synthétique','COMPOSANT_CATALOGUE',$2::uuid,1,'PCE'
       FROM public.articles WHERE id=$3::uuid`,
      [versionId, componentArticleId, articleId],
    );
    await manufactured.query(
      "UPDATE public.piece_technique_versions SET statut='APPLICABLE' WHERE id=$1::uuid",
      [versionId],
    );
    await manufactured.query("COMMIT");
  } catch (error) {
    await manufactured.query("ROLLBACK");
    throw error;
  } finally {
    manufactured.release();
  }
  await pool.query(
    `INSERT INTO public.commande_client(numero,client_id,code_client,order_type,date_commande,total_ht,total_ttc)
     VALUES($1,$2::text,$3::text,'FERME',CURRENT_DATE,0,0)`,
    [`VISION-FIXTURE-${unique}`, clientId, clientId],
  );
  const command = await pool.query<{ id: number }>(
    "SELECT id FROM public.commande_client WHERE numero=$1",
    [`VISION-FIXTURE-${unique}`],
  );
  await pool.query(
    `INSERT INTO public.commande_ligne(commande_id,designation,code_piece,quantite,unite,delai_client,prix_unitaire_ht,remise_ligne,taux_tva,article_id,sale_price_decision,reconciliation_status,reconciliation_sources,reconciliation_decisions)
     VALUES($1,$2,$2,$3,'PCE',$4::date,0,0,20,$5,'KEEP','RESOLVED','{}'::jsonb,'{}'::jsonb)`,
    [command.rows[0].id, visionReference, quantity, needDate, articleId],
  );
  await pool.query(
    `INSERT INTO public.fournisseurs(id,code,code_fournisseur,nom,raison_sociale,actif,status,created_by,updated_by)
     VALUES($1,$2,$2,'Fournisseur isolé achat Vision','Fournisseur isolé achat Vision',true,'actif',$3,$3)`,
    [supplierId, `SUP-${unique.slice(0, 8)}`, actorId],
  );
  await pool.query(
    `INSERT INTO public.industrial_article_rules(article_id,family,lead_days,unit_cost_eur,yield_percent,lot_size,yield_qualified_at)
     VALUES($1,'VISION',5,12.5,100,1,now())`,
    [articleId],
  );
  await pool.query(
    `INSERT INTO public.industrial_article_rules(article_id,family,lead_days,unit_cost_eur,yield_percent,lot_size,yield_qualified_at)
     VALUES($1,'VISION',5,12.5,100,1,now())`,
    [componentArticleId],
  );
  return { clientId, needDate, componentArticleCode, componentArticleId, supplierId, articleId };
}
