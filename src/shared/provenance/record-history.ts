import { logger } from "../observability/logger";
import pool from "../../config/database";
import type { Request } from "express";
import type { PoolClient } from "pg";

// Private server-side allowlist. Call only once the detail service has authorised
// and returned this exact record. No identifier or table supplied by the UI.
const tables = {
  affaire:"bigint", clients:"varchar", commande_client:"bigint", commande_fournisseur:"uuid",
  devis:"bigint", avoir:"bigint", facture:"bigint", fournisseurs:"uuid", bon_livraison:"uuid",
  metrologie_equipements:"uuid", machines:"uuid", ordres_fabrication:"bigint",
  production_pointages:"uuid", quality_control_plan:"uuid", quality_derogation:"uuid",
  non_conformity:"uuid", quality_action:"uuid", quality_control:"uuid", receptions_fournisseurs:"uuid",
  stock_inventory_sessions:"uuid", stock_movements:"uuid",
} as const;
type Entity = keyof typeof tables;
type RecordHistory = {
  created_at:Date|null; updated_at:Date|null; creator_name:string|null; editor_name:string|null
};

export async function recordHistory(req: Pick<Request,"user"|"terminal">,entity:Entity,id:unknown,db:Pick<PoolClient,"query">=pool){
  if(!req.user?.id || req.terminal || !Object.prototype.hasOwnProperty.call(tables,entity) ||
    !["string","number"].includes(typeof id) || !String(id).trim())return {};
  const creationAvailable=entity!=="affaire" && entity!=="devis";
  const editAvailable=creationAvailable && entity!=="facture" && entity!=="avoir";
  const key=entity==="clients"?"client_id":"id";
  // For legacy quotes and jobs, only an action with an exact timestamp and a
  // unique actor is evidence. Views, print events and guessed owners do not count.
  const legacy=(kind:"create"|"update")=>{
    const action=(entity==="affaire"?"affaires":entity)+"."+kind;
    return `(SELECT min(log.user_id) FROM public.erp_audit_logs log
      WHERE log.entity_type='${entity}' AND log.entity_id=r.id::text AND log.event_type='ACTION'
        AND log.action='${action}' AND log.created_at=r.${kind==="create"?"created_at":"updated_at"}
      HAVING count(DISTINCT log.user_id)=1)`;
  };
  const creation=creationAvailable?"r.created_by":legacy("create");
  const edit=editAvailable?"r.updated_by":creationAvailable?"NULL::int":legacy("update");
  try {
  const result=await db.query<RecordHistory>(`SELECT r.created_at,r.updated_at,
      CASE WHEN strpos(creator.username,'@')=0 THEN creator.username END AS creator_name,
      CASE WHEN strpos(editor.username,'@')=0 THEN editor.username END AS editor_name
    FROM public.${entity} r
    LEFT JOIN public.users creator ON creator.id=${creation}
    LEFT JOIN public.users editor ON editor.id=${edit}
    WHERE r.${key}=$1::${tables[entity]}`,[id]);
  return result.rows[0] ? {record_history:result.rows[0]} : {};
  } catch {
    // Metadata must not prevent a previously authorised read. Never log the user or entity id.
    logger.warn("record_history_unavailable",{entity});
    return {};
  }
}
