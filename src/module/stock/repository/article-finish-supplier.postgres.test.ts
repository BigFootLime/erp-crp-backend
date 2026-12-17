import {randomUUID} from "node:crypto";
import {expect, it} from "vitest";
import pool from "../../../config/database";
import {updateArticleSchema} from "../validators/stock.validators";
import {repoUpdateArticle} from "./stock-article-lifecycle.repository";

const isolated = process.env.CERP_E2E_ISOLATED === "1" &&
  process.env.CERP_FINISH_SUPPLIER_PG_TEST === "1" &&
  process.env.DATABASE_URL === "postgresql://postgres@127.0.0.1:50349/cerp_test";

it.runIf(isolated)("persists a finish supplier without touching the customer or duplicating a stale write", async () => {
  const tx = await pool.connect();
  try {
    expect((await tx.query("SELECT current_database() AS db, inet_server_port() AS port")).rows[0])
      .toEqual({db:"cerp_test",port:50349});
    await tx.query("BEGIN");
    const id = randomUUID(), supplier = randomUUID();
    const actor = (await tx.query("SELECT id FROM public.users WHERE username='KEENAN'")).rows[0].id;
    const client = (await tx.query("SELECT client_id FROM public.clients LIMIT 1")).rows[0].client_id;
    const audit = {user_id:actor,ip:null,user_agent:null,device_type:null,os:null,browser:null,path:null,page_key:null,client_session_id:null};
    await tx.query("INSERT INTO public.fournisseurs(id,code,nom) VALUES($1,$2,'Fictif passivation')",[supplier,'T-'+supplier.slice(0,8)]);
    await tx.query(`INSERT INTO public.articles(id,root_article_id,code,designation,family_code,version_number,plan_index,status,
      article_type,article_category,unite,stock_managed,lot_tracking,commercial_scope,created_by,updated_by)
      VALUES($1,$1,$2,'Passivation test','PASS',1,1,'VALIDE','PURCHASED','traitement','u',false,true,'CLIENTS',$3,$3)`,
      [id,'PS-PASS-'+id.slice(0,8),actor]);
    await tx.query("INSERT INTO public.article_client_links(article_id,client_id,created_by) VALUES($1,$2,$3)", [id,client,actor]);
    await tx.query("INSERT INTO public.article_category_link(article_id,category_code,is_primary) VALUES($1,'traitement_surface',true)",[id]);
    const version = Number((await tx.query("SELECT row_version FROM public.articles WHERE id=$1",[id])).rows[0].row_version);
    const patch = updateArticleSchema.parse({body:{expected_row_version:version,supplier_conditions:[
      {supplier_id:supplier,reference_fournisseur:"FICTIF-PASS",unite:"u",prix_unitaire:1,actif:true},
    ]}}).body;
    await repoUpdateArticle(id,patch,audit,true,tx);
    await tx.query("SET CONSTRAINTS ALL IMMEDIATE");
    await expect(repoUpdateArticle(id,patch,audit,true,tx)).rejects.toMatchObject({code:"ARTICLE_VERSION_CONFLICT"});
    expect((await tx.query(`SELECT a.commercial_scope,l.client_id,c.type,c.prix_unitaire::float8 AS price,
      c.fournisseur_id,a.row_version::int AS revision FROM public.articles a
      JOIN public.article_client_links l ON l.article_id=a.id JOIN public.fournisseur_catalogue c ON c.article_id=a.id
      WHERE a.id=$1`,[id])).rows).toEqual([{commercial_scope:"CLIENTS",client_id:client,type:"SOUS_TRAITANCE",
        price:1,fournisseur_id:supplier,revision:version+1}]);
  } finally {
    await tx.query("ROLLBACK");
    tx.release();
  }
});
