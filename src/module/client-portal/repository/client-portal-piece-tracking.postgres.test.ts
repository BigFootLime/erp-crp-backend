import { afterAll, beforeAll, describe, expect, it } from "vitest";

import pool from "../../../config/database";
import { repoTrackPortalPieces } from "./client-portal-piece-tracking.repository";

const dedicatedFixture = process.env.CERP_PORTAL_PIECE_TRACKING_POSTGRES === "1";
const account = "f95f5365-30fe-4c11-9fa2-85dbbb821111";
const allowed = "6b9baff9-2e01-4f88-9e71-4f11b2271111";
const otherSite = "6b9baff9-2e01-4f88-9e71-4f11b2272222";
const identity = { accountId: account, clientId: "T01", sessionEpoch: 0 };

// A dedicated PostgreSQL container models the order-line schema found in the
// restored common Test database. The usual E2E bootstrap provides both optional
// columns and would otherwise miss this regression.
describe.skipIf(!dedicatedFixture)("portal piece tracking on order-line schema variants", () => {
  beforeAll(async () => {
    const url = new URL(process.env.DATABASE_URL ?? "");
    expect(url.hostname).toBe("127.0.0.1");
    expect(url.pathname).toBe("/cerp_test");
    const { rows: [scope] } = await pool.query(
      "SELECT current_database() AS name, current_setting('cluster_name') AS cluster, " +
      "(SELECT count(*)::int FROM pg_tables WHERE schemaname='public') AS tables",
    );
    expect(scope).toEqual({ name: "cerp_test", cluster: "cerp_portal_piece_tracking_fixture", tables: 0 });

    await pool.query(`
      CREATE TABLE public.clients(client_id varchar(3) PRIMARY KEY,company_name text,planning_color_hex text);
      INSERT INTO public.clients VALUES ('T01','CLAYENS VS','#EDE9FE'),('T02','Autre client','#DBEAFE');
      CREATE TABLE public.client_portal_orders_v(id text PRIMARY KEY, client_id varchar(3), statut text);
      CREATE TABLE public.commande_client(
        id bigint PRIMARY KEY, client_id varchar(3), numero text, code_client text,
        destinataire_id uuid, updated_at timestamptz, order_type text
      );
      CREATE TABLE public.client_portal_delivery_site_bindings(account_id uuid, delivery_address_id uuid);
      CREATE TABLE public.commande_ligne(
        id bigint PRIMARY KEY, commande_id bigint, code_piece text, designation text, unite text,
        quantite numeric, delai_client date
      );
      CREATE TABLE public.commande_ligne_affaire_allocation(id uuid, commande_ligne_id bigint, commande_id bigint);
      CREATE TABLE public.bon_livraison_ligne_allocations(
        commande_ligne_affaire_allocation_id uuid, bon_livraison_ligne_id uuid, quantite numeric
      );
      CREATE TABLE public.bon_livraison_ligne(id uuid, commande_ligne_id bigint, bon_livraison_id uuid, quantite numeric);
      CREATE TABLE public.bon_livraison(id uuid, client_id varchar(3), adresse_livraison_id uuid, statut text);
      CREATE TABLE public.ordres_fabrication(
        id bigint, commande_id bigint, commande_ligne_id bigint, client_id varchar(3), parent_of_id bigint,
        statut text, quantite_bonne numeric, quantite_lancee numeric, date_fin_prevue date
      );
      CREATE TABLE public.production_consolidation_allocations(source_of_id bigint, state text);
      CREATE TABLE public.delivery_promise_roots(id uuid, line_id bigint, commande_id bigint);
      ALTER TABLE public.commande_client ADD COLUMN date_commande date DEFAULT '2026-10-12';
      ALTER TABLE public.commande_ligne ADD COLUMN piece_technique_version_id uuid;
      ALTER TABLE public.ordres_fabrication ADD COLUMN date_lancement_reelle date, ADD COLUMN date_lancement_prevue date DEFAULT CURRENT_DATE;
      ALTER TABLE public.delivery_promise_roots ADD COLUMN initial_due_date date;
      CREATE TABLE public.piece_technique_versions(id uuid PRIMARY KEY,plan_reference text);
      CREATE TABLE public.of_operations(id uuid,of_id bigint,status text,phase int,source_piece_operation_id uuid);
      CREATE TABLE public.pieces_techniques_operations(id uuid,type_operation text);
      CREATE TABLE public.delivery_promise_site_evidence(root_id uuid, delivery_address_id uuid);
      CREATE TABLE public.delivery_promise_parts(id uuid, root_id uuid, due_date date, quantity numeric, retired_at timestamptz);
      CREATE TABLE public.delivery_promise_shipments(part_id uuid, quantity numeric);
    `);
    const db = await pool.connect();
    try {
      await db.query("BEGIN");
      await db.query(
        "INSERT INTO public.client_portal_delivery_site_bindings VALUES($1,$2)",
        [account, allowed],
      );
      await db.query(
        `INSERT INTO public.commande_client VALUES
           (1,'T01','T01-001','F-CLIENT',$1,'2026-11-20T12:00:00Z','FERME'),
           (2,'T01','T01-002','F-AUTRE-SITE',$2,'2026-11-21T12:00:00Z','FERME'),
           (3,'T02','T02-003','F-AUTRE-CLIENT',$1,'2026-11-22T12:00:00Z','FERME')`,
        [allowed, otherSite],
      );
      await db.query(`
        INSERT INTO public.client_portal_orders_v VALUES
          ('1','T01','EN_COURS'),('2','T01','EN_COURS'),('3','T02','EN_COURS');
        INSERT INTO public.commande_ligne VALUES
          (10,1,'P-001','Première pièce','u',5,CURRENT_DATE+10),
          (20,1,'P-002','Seconde pièce','u',8,CURRENT_DATE+14),
          (30,2,'P-002-SITE','Seconde pièce hors site','u',8,CURRENT_DATE+14),
          (40,3,'P-002-CLIENT','Seconde pièce autre client','u',8,CURRENT_DATE+14);
        INSERT INTO public.ordres_fabrication VALUES
          (100,1,20,'T01',NULL,'PLANIFIE',0,8,CURRENT_DATE+3),
          (101,1,10,'T01',NULL,'EN_COURS',0,5,CURRENT_DATE+4);
        INSERT INTO public.piece_technique_versions VALUES(gen_random_uuid(),'PLAN-77');
        UPDATE public.commande_ligne SET piece_technique_version_id=(SELECT id FROM public.piece_technique_versions) WHERE id=10;
        INSERT INTO public.pieces_techniques_operations VALUES(gen_random_uuid(),'TOURNAGE');
        INSERT INTO public.of_operations SELECT gen_random_uuid(),101,'RUNNING',10,id FROM public.pieces_techniques_operations;
        INSERT INTO public.delivery_promise_roots VALUES(gen_random_uuid(),10,1,'2026-12-01');
        INSERT INTO public.delivery_promise_site_evidence SELECT id,'6b9baff9-2e01-4f88-9e71-4f11b2271111' FROM public.delivery_promise_roots;
      `);
      await db.query("COMMIT");
    } catch (error) {
      await db.query("ROLLBACK");
      throw error;
    } finally {
      db.release();
    }
  });

  afterAll(() => pool.end());

  it("supports lines without an explicit position or timestamp and keeps positions under search and pagination", async () => {
    const full = await repoTrackPortalPieces(identity, { q: "", page: 1, pageSize: 20 });
    expect(full.pagination.total).toBe(2);
    expect(full.data.map((line: { part_number: string; line_number: number }) => [line.part_number, line.line_number]))
      .toEqual([["P-002", 2], ["P-001", 1]]);
    expect(full.data[0]).toMatchObject({ stage: "PLANNED", ordered_quantity: "8", customer_order: "F-CLIENT" });
    expect(full.data[0].locked).toBe(false);
    expect(full.meta.client_color).toBe("#EDE9FE");
    expect(full.data[0].started).toBe(false);
    const { rows: [period] } = await pool.query('SELECT CURRENT_DATE::text AS start,(CURRENT_DATE+3)::text AS "end"');
    expect(full.data[0].workshop_periods).toEqual([period]);
    const plan = await repoTrackPortalPieces(identity, { q: "plan-77", page: 1, pageSize: 20 });
    expect(plan.data).toEqual([expect.objectContaining({ order_date: "2026-10-12", initial_dates: ["2026-12-01"], locked: true, active_phase: "MACHINING", stage: "IN_PRODUCTION" })]);
    expect(full.data[0].estimated_workshop_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);

    const filtered = await repoTrackPortalPieces(identity, { q: "seconde", page: 1, pageSize: 20 });
    expect(filtered.pagination.total).toBe(1);
    expect(filtered.data).toEqual([expect.objectContaining({ part_number: "P-002", line_number: 2 })]);

    const next = await repoTrackPortalPieces(identity, { q: "", page: 2, pageSize: 1 });
    expect(next.pagination.total).toBe(2);
    expect(next.data).toEqual([expect.objectContaining({ part_number: "P-001", line_number: 1 })]);
  });

  it("uses the workshop colour and reports assembly without exposing internal identities", async () => {
    await pool.query("UPDATE public.clients SET planning_color_hex=NULL WHERE client_id='T01'");
    await pool.query("UPDATE public.pieces_techniques_operations SET type_operation='MONTAGE'");
    const result = await repoTrackPortalPieces(identity, {q:"PLAN-77",page:1,pageSize:20});
    expect(result.meta.client_color).toBe("#DCFCE7");
    expect(result.data[0]).toMatchObject({stage:"IN_PRODUCTION",started:true,active_phase:"ASSEMBLY"});
    expect(result.data[0]).not.toHaveProperty("of_id");
    expect(result.data[0]).not.toHaveProperty("machine_id");
  });

  it("separates dispatch from final delivery and never shows an old machining phase on delivered lines", async () => {
    await pool.query(`WITH bl AS (
      INSERT INTO public.bon_livraison VALUES(gen_random_uuid(),'T01',$1,'SHIPPED') RETURNING id
    ) INSERT INTO public.bon_livraison_ligne SELECT gen_random_uuid(),10,id,5 FROM bl`, [allowed]);
    const read = async () => (await repoTrackPortalPieces(identity, {q:"PLAN-77",page:1,pageSize:20})).data[0];
    expect(await read()).toMatchObject({stage:"SHIPPED",delivered:false,active_phase:null,locked:true});
    await pool.query("UPDATE public.bon_livraison SET statut='DELIVERED' WHERE client_id='T01'");
    expect(await read()).toMatchObject({stage:"SHIPPED",delivered:true,workshop_periods:[],active_phase:null,locked:true});
  });

  it("preserves explicit line positions and timestamps when the schema supplies them", async () => {
    await pool.query(`
      ALTER TABLE public.commande_ligne ADD COLUMN ordre integer, ADD COLUMN updated_at timestamptz;
      UPDATE public.commande_ligne SET ordre = 70, updated_at = '2026-11-24T12:00:00Z' WHERE id=10;
    `);
    const full = await repoTrackPortalPieces(identity, { q: "", page: 1, pageSize: 20 });
    expect(full.data.map((line: { part_number: string; line_number: number }) => [line.part_number, line.line_number]))
      .toEqual([["P-001", 70], ["P-002", 2]]);
  });
});
