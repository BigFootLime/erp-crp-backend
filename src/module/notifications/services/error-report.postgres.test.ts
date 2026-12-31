import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pool from "../../../config/database";
import { svcSendErrorReport } from "./notifications.service";
import { repoListAppNotifications, repoMarkAppNotificationRead } from "../repository/notifications.repository";
import { errorReportSchema } from "../validators/notifications.validators";

const appUrl = new URL(process.env.DATABASE_URL || "postgres://localhost/off");
const ownerUrl = new URL(process.env.CERP_RECEIPT_OF_TEST_OWNER_URL || "postgres://localhost/off");
const enabled = process.env.CERP_RECEIPT_OF_PROOF_PG_TEST === "1" && process.env.CERP_E2E_ISOLATED === "1"
  && [appUrl,ownerUrl].every(url=>url.hostname==="127.0.0.1" && url.pathname==="/cerp_reception_of_2134_fixture"
    && url.search==="" && url.port===appUrl.port && Number(url.port)>1024)
  && appUrl.username==="cerp_app" && ownerUrl.username==="cerp_machining_owner";

describe.skipIf(!enabled)("signalement interne · destinataires, contenu et reprise", () => {
  let owner: Pool;
  beforeAll(async () => {
    owner = new Pool({ connectionString:ownerUrl.href });
    for (const [connection, url] of [[pool, appUrl], [owner, ownerUrl]] as const) {
      expect((await connection.query("SELECT current_user AS role,current_database() AS db,inet_server_port() AS port")).rows[0])
        .toEqual({role:url.username,db:"cerp_reception_of_2134_fixture",port:Number(url.port)});
    }
  });
  afterAll(async () => { await owner?.end(); await pool.end(); });
  it("deux clics, un message par administrateur, sans fuite à la révocation", async () => {
    const add = async (admin:boolean) => {
      const id = (await owner.query(`INSERT INTO public.users
        (username,password,role,status,is_superadmin,email)
      SELECT $1,'DISABLED_TEST_CREDENTIAL',role,'Active',$2,$3 FROM public.users WHERE is_superadmin LIMIT 1 RETURNING id`,
      ["mes-"+randomUUID().slice(0,8),admin,randomUUID()+"@example.invalid"])).rows[0].id;
      await owner.query(`INSERT INTO public.user_role_assignments(user_id,role_key,assigned_by)
        SELECT u.id,r.role_key,u.id FROM public.users u JOIN public.app_roles r ON r.role_key=u.role::text AND r.is_active
        WHERE u.id=$1 ON CONFLICT DO NOTHING`, [id]);
      return id;
    };
    const reporter = await add(false);
    const recipient = await add(true);
    const audit = {user_id:reporter,ip:null,user_agent:null,device_type:null,os:null,browser:null,path:null,client_session_id:null};
    const requestId = randomUUID();
    const incident = errorReportSchema.parse({reportId:randomUUID(),kind:"ERROR",module:"Production",screen:"Ordre de fabrication",
      tab:"Stock",ofId:42,ofNumber:"OF-0042",requestId,message:"Traçabilité indisponible. PIN 457821"});
    const first = await Promise.all([svcSendErrorReport(incident,audit),svcSendErrorReport(incident,audit)]);
    expect(first.map(r => r.replayed).sort()).toEqual([false,true]);
    const received = await repoListAppNotifications({user_id:recipient});
    expect(received.items).toHaveLength(1);
    expect(received.items[0].message).toContain("Ordre de fabrication · Stock · OF-0042");
    expect(received.items[0].message).toContain("Référence CERP " + requestId);
    expect(received.items[0].message).not.toContain("457821");
    await expect(svcSendErrorReport({...incident,requestId:randomUUID()},audit)).rejects.toMatchObject({status:409});
    const report = errorReportSchema.parse({reportId:randomUUID(),kind:"MISSING_PLAN",module:"Production",screen:"Découpe",
      tab:"Plan",ofId:42,ofNumber:"OF-0042",phase:10,message:"Plan non rattaché à l’indice B. PIN 457821"});
    const results = await Promise.all([svcSendErrorReport(report,audit),svcSendErrorReport(report,audit)]);
    expect(results.map(x=>x.replayed).sort()).toEqual([false,true]);
    const recipientItems = await repoListAppNotifications({user_id:recipient});
    expect(recipientItems.items).toHaveLength(2);
    const item = recipientItems.items.find(row => row.title === "Plan demandé · Production")!;
    expect(item).toBeDefined();
    expect(item.message).not.toContain(requestId);
    expect(item).toMatchObject({title:"Plan demandé · Production",action_url:"/production/of/42?tab=documents",
      kind:"ERP_ERROR_REPORT",entity_id:String(reporter)});
    expect(item.message).toContain("Découpe · Plan · OF-0042 · Phase 10");
    expect(item.message).toContain("indice B");
    expect(JSON.stringify(item)).not.toContain("457821");
    await expect(svcSendErrorReport({...report,message:"différent"},audit)).rejects.toMatchObject({status:409});
    expect((await repoListAppNotifications({user_id:reporter})).total).toBe(0);
    await owner.query("UPDATE public.users SET is_superadmin=false WHERE id=$1",[recipient]);
    expect((await repoListAppNotifications({user_id:recipient})).unread_total).toBe(0);
    expect(await repoMarkAppNotificationRead({user_id:recipient,notification_id:item.id,read_by:recipient})).toBeNull();
    for(let i=2;i<10;i++) await svcSendErrorReport({...report,reportId:randomUUID()},audit);
    await expect(svcSendErrorReport({...report,reportId:randomUUID()},audit)).rejects.toMatchObject({status:429});
    expect((await svcSendErrorReport(report,audit)).replayed).toBe(true);
  },30000);
});
