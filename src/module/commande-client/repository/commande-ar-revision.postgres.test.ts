import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pool from "../../../config/database";
import { readPendingCommandeArRevision } from "./commande-ar-revision.repository";
import { repoFinalizeCommandeArSend } from "./commande-ar.repository";

const database = "cerp_ar_revision_fixture";
const appUrl = new URL(process.env.DATABASE_URL ?? "postgresql://127.0.0.1/off");
const ownerUrl = new URL(process.env.CERP_AR_REVISION_OWNER_URL ?? "postgresql://127.0.0.1/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" &&
  [appUrl,ownerUrl].every(url => url.hostname === "127.0.0.1" && url.pathname === "/" + database) &&
  /^\d{5}$/.test(appUrl.port) && appUrl.port === ownerUrl.port &&
  appUrl.username === "cerp_app" && ownerUrl.username === "cerp_ar_revision_owner";

describe.skipIf(!isolated)("AR révisé — registre PostgreSQL sous le rôle applicatif", () => {
  let owner: Pool;
  const sent = randomUUID();
  const root = randomUUID();
  const originalPart = randomUUID();
  const subsequent = randomUUID();
  const documentId = randomUUID();
  const sendLock = randomUUID();
  const initialContent = {
    header:{numero:"CMD-AR-RECETTE",statut:"AR_PRET"},
    lines:[{designation:"Pièce fictive",quantite:5,delai_client:"2026-12-01"}],
  };
  beforeAll(async () => {
    owner = new Pool({connectionString:ownerUrl.toString()});
    const identity = "SELECT current_database() AS db,current_user AS actor,current_setting('cluster_name') AS cluster";
    expect((await owner.query(identity)).rows).toEqual([{db:database,actor:"cerp_ar_revision_owner",cluster:database}]);
    expect((await pool.query(identity)).rows).toEqual([{db:database,actor:"cerp_app",cluster:database}]);
    await owner.query(`
      CREATE TABLE commande_client(id bigint PRIMARY KEY,order_type text,ar_sent_at timestamptz);
      CREATE TABLE commande_ar_log(id uuid PRIMARY KEY,commande_id bigint,ar_reference text,
        content_snapshot jsonb,status text,sent_at timestamptz,document_id uuid,ar_series_number bigint,version_number integer,
        subject text,body_text text,generated_at timestamptz DEFAULT now(),generated_by integer,send_started_at timestamptz,
        recipient_emails text[],recipient_contact_ids uuid[],email_provider_id text,content_fingerprint text,pdf_sha256 text,
        send_idempotency_key text,send_payload_fingerprint text,sent_by integer,provider_name text,sent_email_subject text,
        sent_email_text text,sent_email_html text,error_message text,send_lock_token uuid);
      CREATE TABLE documents_clients(id uuid PRIMARY KEY,document_name text);
      CREATE TABLE commande_client_event_log(commande_id bigint,event_type text,old_values jsonb,new_values jsonb,user_id integer);
      CREATE TABLE realtime_stream_enqueue_state(stream_id text PRIMARY KEY,next_ordinal bigint,updated_at timestamptz);
      CREATE TABLE erp_outbox_events(event_key text PRIMARY KEY,aggregate_type text,aggregate_id text,event_type text,
        payload jsonb,correlation_id uuid,status text,available_at timestamptz,realtime_stream_id text,realtime_stream_ordinal bigint);
      CREATE TABLE commande_client_workflow_checkpoint(commande_id bigint,checkpoint_code text,
        status text,responsible_role text,assigned_user_id integer);
      CREATE TABLE commande_historique(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
        commande_id bigint,nouveau_statut text,date_action timestamptz DEFAULT clock_timestamp());
      CREATE TABLE commande_ligne(id bigint PRIMARY KEY,commande_id bigint,quantite numeric,delai_client date);
      CREATE TABLE commande_ligne_affaire_allocation(id bigint PRIMARY KEY,commande_ligne_id bigint,qty_ordered numeric);
      CREATE TABLE delivery_promise_roots(id uuid PRIMARY KEY,commande_id bigint,line_id bigint,
        allocation_id bigint,ar_id uuid,version bigint,initial_quantity numeric);
      CREATE TABLE delivery_promise_events(id uuid PRIMARY KEY,root_id uuid,created_at timestamptz DEFAULT clock_timestamp());
      CREATE TABLE delivery_promise_parts(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),root_id uuid,
        quantity numeric,due_date date,retired_at timestamptz);
      CREATE TABLE delivery_promise_shipments(part_id uuid,quantity numeric,due_date_at_shipment date);
      GRANT USAGE ON SCHEMA public TO cerp_app;
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO cerp_app;
      GRANT UPDATE ON commande_ar_log,realtime_stream_enqueue_state TO cerp_app;
      GRANT INSERT ON commande_client_event_log,realtime_stream_enqueue_state,erp_outbox_events TO cerp_app;
      INSERT INTO commande_client VALUES(51,'FERME','2026-11-20 08:00:00+00');
      INSERT INTO commande_client_workflow_checkpoint VALUES(51,'ar_sent','done','secretariat',7);
      INSERT INTO commande_historique(commande_id,nouveau_statut) VALUES(51,'EN_PRODUCTION');
      INSERT INTO commande_ligne VALUES(29,51,5,'2026-12-01');
      INSERT INTO commande_ligne_affaire_allocation VALUES(15,29,5);
    `);
    await owner.query(`INSERT INTO commande_ar_log(id,commande_id,ar_reference,content_snapshot,status,sent_at)
      VALUES($1,51,'AR-00000051-v1',$2,'SENT','2026-11-20 08:00:00+00')`,
      [sent,initialContent]);
    await owner.query("INSERT INTO delivery_promise_roots VALUES($1,51,29,15,$2,1,5)",[root,sent]);
    await owner.query("INSERT INTO delivery_promise_parts(id,root_id,quantity,due_date) VALUES($1,$2,5,'2026-12-01')",[originalPart,root]);
  });
  afterAll(async () => {await pool.end();await owner?.end();});

  async function revise(date: string) {
    const event = randomUUID();
    await owner.query("UPDATE delivery_promise_parts SET retired_at=now() WHERE root_id=$1 AND retired_at IS NULL",[root]);
    await owner.query("INSERT INTO delivery_promise_events(id,root_id) VALUES($1,$2)",[event,root]);
    await owner.query("UPDATE delivery_promise_roots SET version=version+1 WHERE id=$1",[root]);
    await owner.query("INSERT INTO delivery_promise_parts(root_id,quantity,due_date) VALUES($1,4,$2)",[root,date]);
    return event;
  }

  it("identifies changed dates, carries shipped pieces, rejects stale cycles and preserves initial evidence", async () => {
    expect(await readPendingCommandeArRevision(pool,51)).toBeNull();
    await owner.query("INSERT INTO delivery_promise_shipments VALUES($1,1,'2026-12-01')",[originalPart]);
    await revise("2026-12-01");
    expect(await readPendingCommandeArRevision(pool,51)).toBeNull(); // same five promised on the same date

    const event = await revise("2026-12-08");
    const v2 = await readPendingCommandeArRevision(pool,51);
    expect(v2).toMatchObject({
      proof:{kind:"DELIVERY_PROMISE_REVISION",previous_ar_id:sent,roots:[{id:root,version:"3",revision_event_id:event}]},
      previous:{reference:"AR-00000051-v1"}, assigned_user_id:7,
    });
    await revise("2026-12-09");
    const v3 = await readPendingCommandeArRevision(pool,51);
    expect(v3?.proof.token).not.toEqual(v2?.proof.token);

    // Simulate the externally sent PDF for the previous dates while a later
    // decision exists; a later send still remains available.
    const v2Content = {...initialContent,ar_promise_revision:v2?.proof,lines:[{...initialContent.lines[0],promise_schedule:[
      {quantity:"1",due_date:"2026-12-01"},{quantity:"4",due_date:"2026-12-08"},
    ]}]};
    await owner.query("INSERT INTO documents_clients VALUES($1,'AR-00000051-v2.pdf')",[documentId]);
    await owner.query(`INSERT INTO commande_ar_log(id,commande_id,ar_reference,content_snapshot,status,document_id,
      ar_series_number,version_number,send_lock_token) VALUES($1,51,'AR-00000051-v2',$2,'SENDING',$3,51,2,$4)`,
      [subsequent,v2Content,documentId,sendLock]);
    const finalize = {
      commande_id:51,ar_id:subsequent,send_lock_token:sendLock,sent_by:7,recipient_emails:["client@example.test"],
      recipient_contact_ids:[],email_provider_id:"isolated-fixture-receipt",provider_name:"fixture",commentaire:null,
      sent_email_subject:"AR révisé",sent_email_text:"Recette",sent_email_html:"<p>Recette</p>",
    };
    await expect(repoFinalizeCommandeArSend(finalize)).resolves.toMatchObject({result:{reference:"AR-00000051-v2"}});
    await expect(repoFinalizeCommandeArSend(finalize)).resolves.toMatchObject({result:{already_sent:true}});
    expect((await pool.query("SELECT event_type FROM commande_client_event_log")).rows).toEqual([{event_type:"AR_REVISION_SENT"}]);
    expect((await pool.query("SELECT count(*)::int AS n FROM erp_outbox_events")).rows).toEqual([{n:1}]);
    expect((await pool.query("SELECT ar_sent_at::date::text AS first_send FROM commande_client")).rows).toEqual([{first_send:"2026-11-20"}]);
    expect((await pool.query("SELECT status FROM commande_client_workflow_checkpoint")).rows).toEqual([{status:"done"}]);
    expect(await readPendingCommandeArRevision(pool,51)).toMatchObject({proof:{previous_ar_id:subsequent}});

    await owner.query("UPDATE commande_ligne_affaire_allocation SET qty_ordered=4 WHERE id=15");
    expect(await readPendingCommandeArRevision(pool,51)).toBeNull();
    await owner.query("UPDATE commande_ligne_affaire_allocation SET qty_ordered=5 WHERE id=15");
    await owner.query("INSERT INTO commande_historique(commande_id,nouveau_statut) VALUES(51,'LIVRE')");
    expect(await readPendingCommandeArRevision(pool,51)).toBeNull();
    expect((await pool.query("SELECT content_snapshot FROM commande_ar_log WHERE id=$1",[sent])).rows[0].content_snapshot).toEqual(initialContent);
  });
});
