import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { repoInsertAuditLog } from "../../audit-logs/repository/audit-logs.repository";
import type { CentralQuery } from "./planning-central.repository";
import { withPlanningCommand } from "./planning-command.repository";
import type { AuditContext } from "./planning.repository";

export const WORKSHOP_STAFFING_KEY = "planning.workshop_staffing";
type PresenceSource = "DECLARED" | "ATTENDANCE" | "PRODUCTION";

export async function readWorkshopPresence(tx: CentralQuery, now = new Date()) {
  const { rows } = await tx.query<{
    user_id: number | null; name: string | null; present: boolean;
    source: PresenceSource | null; day_end: Date; expected_people: number | null; revision: string;
  }>(`
    WITH bounds AS (
      SELECT date_trunc('day',$1::timestamptz AT TIME ZONE 'Europe/Paris') AT TIME ZONE 'Europe/Paris' AS start_at,
        (date_trunc('day',$1::timestamptz AT TIME ZONE 'Europe/Paris') + interval '1 day') AT TIME ZONE 'Europe/Paris' AS end_at
    ), evidence AS (
      SELECT p.user_id,p.present,p.declared_at AS at,'DECLARED'::text AS source,3 AS rank
      FROM public.planning_workshop_presence p,bounds b WHERE p.declared_at>=b.start_at AND p.declared_at<=$1
      UNION ALL
      SELECT e.user_id,t.event_type='IN',t.event_time,'ATTENDANCE',2
      FROM public.hr_employees e JOIN public.hr_time_events t ON t.employee_id=e.id CROSS JOIN bounds b
      WHERE e.status='ACTIVE' AND lower(btrim(e.service)) IN ('atelier','production','usinage','atelier de production')
        AND t.event_type IN ('IN','OUT') AND t.event_time>=b.start_at AND t.event_time<=$1
      UNION ALL
      SELECT p.operator_user_id, true, p.start_ts, 'PRODUCTION',1
      FROM public.production_pointages p,bounds b
      WHERE p.status='RUNNING' AND p.time_type='OPERATEUR' AND p.end_ts IS NULL AND p.start_ts>=b.start_at AND p.start_ts<=$1
    ), latest AS (
      SELECT DISTINCT ON (user_id) user_id,present,source FROM evidence
      ORDER BY user_id, at DESC, rank DESC, present ASC
    )
    SELECT u.id AS user_id, COALESCE(NULLIF(btrim(concat_ws(' ',u.name,u.surname)),''),u.username) AS name,
      COALESCE(l.present,false) AS present,l.source,b.end_at AS day_end,
      (SELECT (s.value_json->>'expectedPeople')::int FROM public.erp_settings s WHERE s.key=$2) AS expected_people,
      (SELECT revision::text FROM public.planning_central_settings WHERE singleton) AS revision
    FROM bounds b LEFT JOIN (
      SELECT latest.* FROM latest JOIN public.users account ON account.id=latest.user_id
      WHERE upper(account.status::text)='ACTIVE'
    ) l ON true LEFT JOIN public.users u ON u.id=l.user_id
    ORDER BY name,u.id`, [now.toISOString(), WORKSHOP_STAFFING_KEY]);
  const people = rows.flatMap(row => row.present && row.user_id !== null && row.name && row.source
    ? [{ id: row.user_id, name: row.name, source: row.source }] : []);
  return {
    people, known: rows.some(row => row.user_id !== null),
    expectedPeople: rows[0].expected_people, revision: rows[0].revision,
    validUntil: new Date(rows[0].day_end).toISOString(),
  };
}

export async function getWorkshopPresence(userId: number, canSeeNames: boolean) {
  const { people, known, expectedPeople, revision } = await readWorkshopPresence(pool);
  return {
    known, expectedPeople, revision, count: people.length, selfPresent: people.some(person => person.id === userId),
    people: canSeeNames ? people : null,
  };
}

export function declareWorkshopPresence(userId: number, present: boolean, audit: AuditContext, key: string) {
  return withPlanningCommand(audit,key,"workshop-presence",{present},async tx => {
    const result = await tx.query(`INSERT INTO public.planning_workshop_presence(user_id,present)
      SELECT id,$2 FROM public.users WHERE id=$1 AND upper(status::text)='ACTIVE'
      ON CONFLICT (user_id) DO UPDATE SET present=EXCLUDED.present,declared_at=clock_timestamp()
      RETURNING present`, [userId,present]);
    if (!result.rows[0]) throw new HttpError(403,"WORKSHOP_ACCOUNT_INACTIVE","Le compte doit être actif pour signaler une présence.");
    return { present };
  });
}

export function changeWorkshopStaffing(expectedPeople: number | null, revision: string, audit: AuditContext, key: string) {
  return withPlanningCommand(audit,key,"workshop-staffing",{expectedPeople,revision},async tx => {
    const { rows: [state] } = await tx.query<{ revision: string }>(
      "SELECT revision::text FROM public.planning_central_settings WHERE singleton FOR UPDATE");
    if (state?.revision !== revision) throw new HttpError(409,"PLANNING_STALE","Le planning a changé. Rechargez les paramètres atelier.");
    await tx.query(`INSERT INTO public.erp_settings(key,value_json,created_by,updated_by)
      VALUES($1,jsonb_build_object('expectedPeople',$2::int),$3,$3)
      ON CONFLICT (key) DO UPDATE SET value_json=EXCLUDED.value_json,updated_at=clock_timestamp(),updated_by=EXCLUDED.updated_by`,
      [WORKSHOP_STAFFING_KEY,expectedPeople,audit.user_id]);
    await tx.query(`WITH revised AS (
      UPDATE public.planning_central_settings SET revision=revision+1,updated_at=clock_timestamp() WHERE singleton RETURNING revision
    ) INSERT INTO public.planning_recalculation_jobs(entity_table,entity_id,source_revision)
      SELECT 'erp_settings',$1,revision FROM revised`,[WORKSHOP_STAFFING_KEY]);
    await repoInsertAuditLog({ tx,user_id:audit.user_id,ip:audit.ip,user_agent:audit.user_agent,device_type:audit.device_type,
      os:audit.os,browser:audit.browser,body:{event_type:"ACTION",action:"planning.workshop-staffing.configure",
      page_key:audit.page_key,entity_type:"erp_setting",entity_id:WORKSHOP_STAFFING_KEY,path:audit.path,
      details:{expectedPeople}} });
    return {expectedPeople};
  });
}
