import { randomInt, randomUUID } from "node:crypto"
import { describe, expect, it } from "vitest"
import pool from "../../../config/database"
import { planBalance, saveReview } from "./client-plans.repository"
import { publishVersionTx, repoCreateNextVersion } from "./versions.repository"

const url = new URL(process.env.DATABASE_URL || "postgres://localhost/off")
const isolated = process.env.CERP_PLAN_TEST === "1" && url.hostname === "127.0.0.1"
  && url.pathname === "/cerp_test" && url.username === "cerp_e2e"

describe.skipIf(!isolated)("Changement d’indice avant la première publication", () => {
  it.each([0, 6])("conserve l’original avec %i phases et exige le plan et le bilan à la publication", async count => {
    const tx = await pool.connect()
    const piece = randomUUID(), source = randomUUID(), gamme = randomUUID()
    const ref = String(randomInt(260500, 269999))
    const audit = {user_id:1,ip:null,user_agent:null,device_type:null,os:null,browser:null,path:null,page_key:null,client_session_id:null}
    try {
      await tx.query("BEGIN")
      const db = (await tx.query("SELECT current_database() AS name,inet_server_port() AS port")).rows[0]
      expect(db).toEqual({name:"cerp_test",port:Number(url.port||5432)})
      await tx.query(`INSERT INTO public.pieces_techniques
        (id,root_piece_technique_id,version_number,name_piece,code_piece,designation,commercial_scope,crp_plan_reference,statut)
        VALUES ($1,$1,1,'Pièce fictive',$2,'Pièce fictive','CRP',$3,'ACTIVE')`,[piece,ref+"-CRP-A",ref])
      await tx.query(`INSERT INTO public.piece_technique_versions
        (id,piece_technique_id,plan_reference,indice,statut,created_at)
        VALUES($1,$2,$3,'A','BROUILLON',now()-interval '1 day')`,[source,piece,ref])
      if (count) {
        await tx.query("INSERT INTO public.gammes(id,piece_technique_version_id,nom,statut,is_current) VALUES($1,$2,'Gamme essai','BROUILLON',true)", [gamme,source])
        await tx.query(`INSERT INTO public.pieces_techniques_operations(piece_technique_id,gamme_id,phase,ordre,designation)
          SELECT $1,$2,i*10,i,'Phase '||i FROM generate_series(1,$3::int) i`,[piece,gamme,count])
      }
      const input = {indice:"B",sans_version:true,client_requirement_confirmed:true as const,raison_changement:"Nouvel indice client"}
      await expect(repoCreateNextVersion(piece,source,{...input,indice:"A"},audit,tx)).rejects.toThrow(/dernier brouillon/)
      const next = await repoCreateNextVersion(piece,source,input,audit,tx)
      expect(next).toMatchObject({indice:"B",statut:"BROUILLON",copied:{gamme_operations:count,current_gamme:count>0}})
      await expect(repoCreateNextVersion(piece,source,{...input,indice:"C"},audit,tx)).rejects.toThrow(/dernier brouillon/)
      const publish = () => publishVersionTx(tx,piece,next.id,{date_application:null,commentaire_validation:null},audit)
      await tx.query("SAVEPOINT before_publish")
      await expect(publish()).rejects.toThrow(/Importez/)
      await tx.query("ROLLBACK TO before_publish")
      const doc = await tx.query(`INSERT INTO public.ged_document_links(document_id,entity_type,entity_id,link_role,created_by)
        SELECT d.id,'PIECE_TECHNIQUE_VERSION',$1,'PLAN_CLIENT',1 FROM public.ged_documents d
        JOIN public.ged_document_versions g ON g.id=d.current_version_id
        JOIN public.ged_upload_sessions u ON u.id=g.upload_session_id
        WHERE d.class_key='PLAN_CLIENT' AND d.archived_at IS NULL AND g.status='APPLICABLE'
          AND u.scan_status='clean' AND u.quarantine_status='released' LIMIT 1`,[next.id])
      expect(doc.rowCount).toBe(1)
      await tx.query("SAVEPOINT before_review")
      await expect(publish()).rejects.toThrow(/bilan actualisé/)
      await tx.query("ROLLBACK TO before_review")
      const balance = await planBalance(tx,piece,next.id)
      await saveReview(tx,piece,next.id,{action:"review",lines:{},jobs:{},fingerprint:balance.fingerprint},audit.user_id)
      expect(await publish()).toMatchObject({statut:"APPLICABLE",indice:"B"})
      expect((await tx.query("SELECT indice FROM public.piece_technique_versions WHERE id=$1",[source])).rows[0].indice).toBe("A")
    } finally {
      await tx.query("ROLLBACK")
      tx.release()
    }
  },20000)
})
