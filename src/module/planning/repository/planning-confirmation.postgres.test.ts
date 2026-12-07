import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pool from '../../../config/database';
import { dossierSourceHash } from '../../production/domain/of-dossier';
import { confirmOfScheduleTx, PLANNING_CONFIRMATION_ACTION, readScheduleConfirmationStates } from './planning-confirmation.repository';
import { repoValidatePlanningForAr, type AuditContext } from './planning.repository';

const name = 'cerp_planning_confirmation_fixture';
const roleUrl = new URL(process.env.DATABASE_URL ?? 'postgresql://127.0.0.1/off');
const ownerUrl = new URL(process.env.CERP_PLANNING_CONFIRMATION_OWNER_URL ?? 'postgresql://127.0.0.1/off');
const isolated = process.env.CERP_E2E_ISOLATED === '1' &&
  [roleUrl, ownerUrl].every(url => url.hostname === '127.0.0.1' && url.pathname === '/' + name && url.port === '56447') &&
  roleUrl.username === 'cerp_app' && ownerUrl.username === 'cerp_planning_confirmation_owner';

describe.skipIf(!isolated)('confirmation du planning sous le rôle applicatif', () => {
  let owner: Pool;
  const revision = randomUUID();
  const machine = randomUUID();
  const cutting = randomUUID();
  const external = randomUUID();
  const technicalHash = 'a'.repeat(64);
  const operations = [
    {id: cutting, phase: 10, label: 'Découpe', setup: 0, unit: 1, base: 1, coefficient: 1},
    {id: external, phase: 20, label: 'Traitement', setup: 0, unit: 1, base: 1, coefficient: 1},
  ];

  beforeAll(async () => {
    owner = new Pool({connectionString: ownerUrl.toString()});
    const identity = (await owner.query(`SELECT current_database() AS db,current_user AS role,current_setting('cluster_name') AS cluster`)).rows[0];
    expect(identity).toEqual({db: name, role: 'cerp_planning_confirmation_owner', cluster: name});
    await owner.query(`
      CREATE TYPE of_status AS ENUM ('BROUILLON','PLANIFIE','EN_COURS','EN_PAUSE','TERMINE','CLOTURE','ANNULE');
      CREATE TYPE of_operation_status AS ENUM ('TODO','READY','RUNNING','DONE','BLOCKED');
      CREATE TYPE planning_event_status AS ENUM ('PLANNED','IN_PROGRESS','DONE','CANCELLED','BLOCKED');
      CREATE TABLE ordres_fabrication(id bigint PRIMARY KEY,statut of_status,technical_readiness text,technical_snapshot_sha256 text,
        piece_technique_version_id uuid,quantite_lancee numeric,updated_at timestamptz DEFAULT now(),updated_by integer,numero text,
        commande_id bigint,commande_ligne_id bigint,date_lancement_reelle date,date_fin_reelle date,preparation_rules_version int,technical_snapshot jsonb);
      CREATE TABLE commande_client(id bigint PRIMARY KEY,order_type text,numero text,client_id text,
        planning_validated_at timestamptz,ar_sent_at timestamptz);
      CREATE TABLE commande_ligne(id bigint PRIMARY KEY,delai_client date,delai_interne date,commande_id bigint);
      CREATE TABLE of_revisions(id uuid PRIMARY KEY,statut text);
      CREATE TABLE public.pieces_techniques_operations(id uuid PRIMARY KEY, type_operation text);
      CREATE TABLE of_operations(source_piece_operation_id uuid,id uuid PRIMARY KEY,of_id bigint,phase integer,designation text,status of_operation_status,
        revision_id uuid,tp numeric,tf_unit numeric,qte numeric,coef numeric);
      CREATE TABLE machines(id uuid PRIMARY KEY,name text);
      CREATE TABLE postes(id uuid PRIMARY KEY,label text);
      CREATE TABLE planning_events(of_operation_id uuid,archived_at timestamptz,status planning_event_status,start_ts timestamptz,end_ts timestamptz,
        machine_id uuid,poste_id uuid,operator_id int,updated_at timestamptz DEFAULT now());
      CREATE TABLE planning_tasks(operation_id uuid,committed_start timestamptz,committed_end timestamptz,
        forecast_end timestamptz,forecast_issues jsonb,id text);
      CREATE TABLE planning_simulations(result jsonb,status text,applied_at timestamptz);
      CREATE TABLE planning_central_settings(singleton boolean,revision bigint,activation text,updated_at timestamptz);
      INSERT INTO planning_central_settings VALUES (true,1,'COMMIT',clock_timestamp());
      CREATE TABLE of_dossier_validations(id uuid DEFAULT gen_random_uuid(),of_id bigint,source_hash text,decided_at timestamptz DEFAULT now(),decided_by int,
        invalidated_at timestamptz,invalidation_reason text);
      CREATE TABLE planning_forecast_state(singleton boolean,calculated_at timestamptz,source_revision bigint,issue_count int,last_error text);
      CREATE TABLE planning_recalculation_jobs(processed_at timestamptz);
      CREATE TABLE erp_audit_logs(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,user_id int,event_type text,action text,
        page_key text,entity_type text,entity_id text,path text,client_session_id uuid,ip text,user_agent text,
        device_type text,os text,browser text,details jsonb,created_at timestamptz DEFAULT now());
      CREATE TABLE realtime_stream_enqueue_state(stream_id text PRIMARY KEY,next_ordinal bigint,updated_at timestamptz);
      CREATE TABLE erp_outbox_events(event_key text PRIMARY KEY,aggregate_type text,aggregate_id text,event_type text,
        payload jsonb,correlation_id uuid,status text,available_at timestamptz,realtime_stream_id text,realtime_stream_ordinal bigint);
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO cerp_app;
      GRANT UPDATE (statut,updated_at,updated_by) ON ordres_fabrication TO cerp_app;
      GRANT UPDATE ON planning_central_settings,commande_client,realtime_stream_enqueue_state TO cerp_app;
      GRANT INSERT ON erp_audit_logs,realtime_stream_enqueue_state,erp_outbox_events TO cerp_app;
    `);
    const snapshot = {operations: [{phase: 20, type_operation: 'SOUS_TRAITANCE'}]};
    await owner.query(`INSERT INTO ordres_fabrication(id,statut,technical_readiness,technical_snapshot_sha256,
      piece_technique_version_id,quantite_lancee,numero,technical_snapshot) VALUES(42,'BROUILLON','VALIDATED',$1,$2,4,'OF-RECETTE-42',$3)`,
      [technicalHash, revision, JSON.stringify(snapshot)]);
    for (const op of operations) await owner.query(`INSERT INTO of_operations(id,of_id,phase,designation,status,tp,tf_unit,qte,coef)
      VALUES($1,42,$2,$3,'TODO',0,1,1,1)`, [op.id, op.phase, op.label]);
    await owner.query(`INSERT INTO machines VALUES($1,'Machine synthétique')`, [machine]);
    await owner.query(`INSERT INTO planning_events(of_operation_id,status,start_ts,end_ts,machine_id)
      VALUES($1,'PLANNED','2026-11-30 08:00+00','2026-11-30 09:00+00',$2)`, [cutting,machine]);
    await owner.query(`INSERT INTO planning_tasks VALUES($1,'2026-11-30 10:00+00',NULL,NULL,'[]',$2)`, [external,`op:${external}`]);
    await owner.query(`INSERT INTO of_dossier_validations(of_id,source_hash,decided_by) VALUES(42,$1,7)`,
      [dossierSourceHash({technicalHash, revision, quantity: 4, operations})]);
  });

  afterAll(async () => { await owner?.end(); await pool.end(); });

  it('valide les créneaux complets et conserve le résultat au rejeu', async () => {
    const tx = await pool.connect();
    try {
      expect((await tx.query(`SELECT current_database() AS db,current_user AS role`)).rows[0]).toEqual({db:name,role:'cerp_app'});
      await tx.query('BEGIN');
      expect((await readScheduleConfirmationStates(tx,[42])).get(42)?.required).toBe(true);
      await expect(confirmOfScheduleTx(tx, 42, 12)).resolves.toMatchObject({kind:'BLOCKED',missingPhases:[20]});
      await tx.query('COMMIT');
      await owner.query(`UPDATE planning_tasks SET committed_end='2026-11-30 13:00+00' WHERE operation_id=$1`, [external]);

      await tx.query('BEGIN');
      await expect(confirmOfScheduleTx(tx, 42, 12)).resolves.toEqual({kind:'CONFIRMED'});
      const first = (await tx.query(`SELECT statut, updated_at, updated_by, date_lancement_reelle, date_fin_reelle FROM ordres_fabrication WHERE id=42`)).rows[0];
      expect(first).toMatchObject({statut:'PLANIFIE',updated_by:12,date_lancement_reelle:null,date_fin_reelle:null});
      await tx.query('COMMIT');

      await tx.query('BEGIN');
      await expect(confirmOfScheduleTx(tx, 42, 27)).resolves.toEqual({kind:'ALREADY_CONFIRMED'});
      expect((await tx.query(`SELECT statut, updated_at, updated_by, date_lancement_reelle, date_fin_reelle FROM ordres_fabrication WHERE id=42`)).rows[0]).toEqual(first);
      await tx.query('COMMIT');
    } finally { await tx.query('ROLLBACK'); tx.release(); }
  });

  it('ne rouvre que les créneaux engagés modifiés après confirmation', async () => {
    const audit: AuditContext = {
      user_id: 12, role: 'planning', ip: null, user_agent: null, device_type: null, os: null, browser: null,
      path: null, page_key: null, client_session_id: null,
    };
    const state = async () => (await readScheduleConfirmationStates(pool,[42])).get(42)!;
    await owner.query("UPDATE ordres_fabrication SET statut='PLANIFIE',updated_by=12 WHERE id=42");
    await owner.query("UPDATE planning_tasks SET committed_end='2026-11-30 13:00+00' WHERE operation_id=$1", [external]);
    await owner.query(`INSERT INTO erp_audit_logs(action,entity_type,details) VALUES(
      'planning.validate_for_ar','planning','{"of_results":[{"of_id":42,"kind":"CONFIRMED"}]}'::jsonb)`);
    await owner.query(`INSERT INTO planning_simulations VALUES('{"changes":null}','APPLIED',clock_timestamp())`);
    const before = await state();
    expect(before.required).toBe(false);
    await owner.query(`UPDATE planning_tasks SET forecast_end='2026-12-01 10:15+00' WHERE operation_id=$1`, [external]);
    expect(await state()).toEqual(before);
    await owner.query(`UPDATE planning_events SET end_ts=end_ts+interval '30 minutes',updated_at=clock_timestamp()
      WHERE of_operation_id=$1`, [cutting]);
    expect(await state()).toMatchObject({required:true});
    expect((await state()).fingerprint).not.toBe(before.fingerprint);
    await expect(repoValidatePlanningForAr({body:{of_ids:[42],expected_planning_revision:'1'},audit}))
      .resolves.toMatchObject({of_results:[{of_id:42,kind:'CONFIRMED'}]});
    const validated = await state();
    expect(validated.required).toBe(false);
    await expect(repoValidatePlanningForAr({body:{of_ids:[42],expected_planning_revision:'1'},audit}))
      .rejects.toMatchObject({code:'PLANNING_REVISION_CONFLICT'});
    await expect(repoValidatePlanningForAr({body:{of_ids:[42],expected_planning_revision:'2'},audit}))
      .resolves.toMatchObject({of_results:[{of_id:42,kind:'ALREADY_CONFIRMED'}]});
    await owner.query(`UPDATE planning_events SET operator_id=16 WHERE of_operation_id=$1`, [cutting]);
    await owner.query(`UPDATE planning_tasks SET forecast_end='2026-12-01 10:30+00' WHERE operation_id=$1`, [external]);
    expect(await state()).toMatchObject({required:true});
    await owner.query(`UPDATE planning_events SET operator_id=NULL WHERE of_operation_id=$1`, [cutting]);
    expect(await state()).toEqual(validated);
    await owner.query(`UPDATE planning_tasks SET committed_end=committed_end+interval '1 hour' WHERE operation_id=$1`, [external]);
    expect(await state()).toMatchObject({required:true});
    await expect(repoValidatePlanningForAr({body:{of_ids:[42],expected_planning_revision:'2'},audit}))
      .resolves.toMatchObject({of_results:[{of_id:42,kind:'CONFIRMED'}]});
    expect((await state()).required).toBe(false);
    expect((await owner.query(`SELECT count(*)::int AS n FROM erp_audit_logs WHERE action=$1 AND entity_id='42'`,
      [PLANNING_CONFIRMATION_ACTION])).rows[0].n).toBe(2);
    expect((await owner.query(`SELECT statut,updated_by FROM ordres_fabrication WHERE id=42`)).rows[0])
      .toEqual({statut:'PLANIFIE',updated_by:12});
  });
});
