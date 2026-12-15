import { Pool } from "pg";
import { syncCommandeAmounts } from "../module/commande-client/repository/commande-amounts.repository";
import type { PoolClient } from "pg";
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

/**
 * Isolated, opt-in coverage for the AR readiness barrier.  This deliberately
 * uses the local disposable cerp_test cluster, never the application default.
 */
type ArRepository = typeof import("../module/commande-client/repository/commande-ar.repository");
type ReadinessRepository = typeof import("../module/commande-client/repository/commande-ar-readiness.repository");

const integrationUrl = process.env.CERP_AR_GUARD_TEST_DATABASE_URL;
const describePg = integrationUrl ? describe : describe.skip;

let harness: Pool | null = null;
let appPool: Pool | null = null;
let tx: PoolClient | null = null;
let arRepository: ArRepository;
let readiness: ReadinessRepository;

function requireIsolatedDatabase() {
  if (!integrationUrl) throw new Error("CERP_AR_GUARD_TEST_DATABASE_URL is required");
  if (process.env.DATABASE_URL !== integrationUrl) {
    throw new Error("DATABASE_URL must exactly match CERP_AR_GUARD_TEST_DATABASE_URL");
  }
  const url = new URL(integrationUrl);
  const allowedPort = process.env.CERP_AR_GUARD_TEST_PORT ?? "56144";
  if (!(url.hostname === "127.0.0.1" || url.hostname === "localhost") || url.port !== allowedPort || url.pathname !== "/cerp_test") {
    throw new Error(`AR readiness integration tests only run on loopback:${allowedPort}/cerp_test`);
  }
}

async function seedCommande(db: PoolClient, token: string, status: "PLANNING_VALIDE" | "AR_PRET", checkpoint: "ar_preparation" | "ar_sent") {
  const command = await db.query<{ id: string }>(`INSERT INTO public.commande_client(numero,date_commande,total_ht,total_ttc,order_type)
    VALUES($1,CURRENT_DATE,0,0,'FERME') RETURNING id::text AS id`, [`AR-GUARD-${token}`]);
  const orderId = Number(command.rows[0]!.id);
  await db.query("INSERT INTO public.commande_historique(commande_id, nouveau_statut) VALUES ($1, $2)", [orderId, status]);
  await db.query(`INSERT INTO public.commande_client_workflow_checkpoint(commande_id,checkpoint_code,label,sort_order,status,responsible_role)
    VALUES($1,$2,'Fixture AR',1,'active','secretariat')`, [orderId, checkpoint]);
  return orderId;
}

async function seedFullyPlannedManufacturing(db: PoolClient, orderId: number) {
  const piece = await db.query<{ id: string }>("SELECT id::text AS id FROM public.pieces_techniques ORDER BY id LIMIT 1");
  if (!piece.rows[0]) throw new Error("Fixture requires an existing technical piece");
  const line = await db.query<{ id: string }>(`INSERT INTO public.commande_ligne(commande_id,designation,quantite,unite,prix_unitaire_ht)
    VALUES($1,'Ligne AR synthétique',5,'u',0) RETURNING id::text AS id`, [orderId]);
  const of = await db.query<{ id: string }>(`INSERT INTO public.ordres_fabrication(numero,piece_technique_id,commande_id,commande_ligne_id,statut,technical_readiness,technical_snapshot_sha256,technical_snapshot,quantite_lancee)
    VALUES($1,$2::uuid,$3,$4,'PLANIFIE','VALIDATED',repeat('a',64),'{"operations":[{"phase":10}]}'::jsonb,5) RETURNING id::text AS id`, [`OF-AR-${orderId}`, piece.rows[0].id, orderId, line.rows[0].id]);
  const revision = randomUUID();
  await db.query("INSERT INTO public.of_revisions(id,of_id,statut,revision_rank,revision_code,motif,snapshot,snapshot_sha256) VALUES($1::uuid,$2,'ACTIVE',1,'R01','Fixture','{}'::jsonb,repeat('b',64))", [revision, of.rows[0].id]);
  const operation = await db.query<{ id: string }>(`INSERT INTO public.of_operations(of_id,phase,designation,revision_id,status)
    VALUES($1,10,'Opération AR',$2::uuid,'READY') RETURNING id::text AS id`, [of.rows[0].id, revision]);
  const eventId = randomUUID();
  await db.query(`INSERT INTO public.planning_events(id,title,of_operation_id,status,start_ts,end_ts,machine_id)
    SELECT $1::uuid,'Créneau AR',$2,'PLANNED',free.start_at,free.start_at+interval '1 hour',machine.id
    FROM (SELECT id FROM public.machines ORDER BY id LIMIT 1 FOR UPDATE) machine
    CROSS JOIN LATERAL (SELECT GREATEST(now(),max(e.end_ts))+interval '1 minute' AS start_at
      FROM public.planning_events e WHERE e.machine_id=machine.id AND e.archived_at IS NULL AND e.status<>'CANCELLED') free`, [eventId, operation.rows[0].id]);
  return { eventId };
}

describePg("AR readiness barrier — isolated PostgreSQL", () => {
  beforeAll(async () => {
    requireIsolatedDatabase();
    harness = new Pool({ connectionString: integrationUrl });
    const databaseModule = await import("../config/database");
    appPool = databaseModule.default;
    arRepository = await import("../module/commande-client/repository/commande-ar.repository");
    readiness = await import("../module/commande-client/repository/commande-ar-readiness.repository");
  });

  beforeEach(async () => {
    if (!harness) throw new Error("harness unavailable");
    tx = await harness.connect();
    await tx.query("BEGIN");
  });

  afterEach(async () => {
    await tx?.query("ROLLBACK").catch(() => undefined);
    tx?.release();
    tx = null;
  });

  it.each([[false, false], [true, true], [true, false], [false, true]])(
    "synchronises inserted amounts with generated columns HT=%s TTC=%s", async (generatedHt, generatedTtc) => {
      if (!tx) throw new Error("transaction unavailable");
      const db = tx;
      const ht = "round(quantite * prix_unitaire_ht * (1 - remise_ligne / 100), 2)";
      await db.query(`CREATE TEMP TABLE commande_client (
        id bigint, remise_globale numeric, total_ht numeric(18,2), total_ttc numeric(18,2),
        shipping_fee_ht numeric(12,2), shipping_fee_tax_rate_percent numeric(9,4)
      ) ON COMMIT DROP;
      CREATE TEMP TABLE commande_ligne (
        commande_id bigint, quantite numeric, prix_unitaire_ht numeric, remise_ligne numeric, taux_tva numeric,
        total_ht numeric(18,2) ${generatedHt ? "GENERATED ALWAYS AS (" + ht + ") STORED" : "DEFAULT 0"},
        total_ttc numeric(18,2) ${generatedTtc ? "GENERATED ALWAYS AS (round(" + ht + " * (1 + taux_tva / 100), 2)) STORED" : "DEFAULT 0"}
      ) ON COMMIT DROP;
      INSERT INTO pg_temp.commande_client VALUES (1,0,999,999),(2,0,20,24),(3,50,0,0);
      INSERT INTO pg_temp.commande_ligne(commande_id,quantite,prix_unitaire_ht,remise_ligne,taux_tva)
      VALUES (1,10,12.35,5,20),(2,2,10,0,20),(3,1,0.03,0,20)`);
      // Redirect the statements and PostgreSQL attribute lookup to the same temporary relations.
      const adapter = { query: (sql: string, values?: unknown[]) =>
        db.query(sql.replaceAll("public.commande_", "pg_temp.commande_"), values) } as Pick<PoolClient, "query">;
      await syncCommandeAmounts(adapter, "1");
      expect((await db.query("SELECT total_ht, total_ttc FROM pg_temp.commande_ligne WHERE commande_id=1")).rows)
        .toEqual([{ total_ht: "117.33", total_ttc: "140.80" }]);
      await db.query("UPDATE pg_temp.commande_client SET remise_globale=10 WHERE id=1");
      await syncCommandeAmounts(adapter, "1");
      await syncCommandeAmounts(adapter, "3");
      expect((await db.query("SELECT total_ht, total_ttc FROM pg_temp.commande_client ORDER BY id")).rows)
        .toEqual([{ total_ht: "105.60", total_ttc: "126.72" }, { total_ht: "20.00", total_ttc: "24.00" }, { total_ht: "0.02", total_ttc: "0.03" }]);
      await db.query("UPDATE pg_temp.commande_client SET remise_globale=10,shipping_fee_ht=8.50,shipping_fee_tax_rate_percent=5.5 WHERE id=2");
      await syncCommandeAmounts(adapter, "2");
      expect((await db.query("SELECT total_ht, total_ttc FROM pg_temp.commande_client WHERE id=2")).rows)
        .toEqual([{ total_ht: "26.50", total_ttc: "30.57" }]);
    });

  it("refuses a historical AR_PRET that predates every OF, planning proof and AR preparation", async () => {
    if (!tx) throw new Error("transaction unavailable");
    const orderId = await seedCommande(tx, "101", "AR_PRET", "ar_sent");

    await expect(arRepository.repoAuthorizeCommandeArGeneration({
      tx, commande_id: orderId, user_id: 7, user_role: "Secretaire", stage: "preview",
    })).rejects.toMatchObject({ status: 409, code: "COMMAND_AR_COVERAGE_REQUIRED" });
  });

  it("does not claim an AR for sending when its document row is absent", async () => {
    if (!tx) throw new Error("transaction unavailable");
    const orderId = await seedCommande(tx, "102", "AR_PRET", "ar_sent");
    const arId = "00000000-0000-4000-8000-000000000102";
    await tx.query("SAVEPOINT ar_without_document");
    await expect(tx.query("INSERT INTO public.commande_ar_log(id, commande_id, document_id, ar_series_number, version_number, ar_reference) VALUES ($1::uuid,$2,$3::uuid,1,1,'AR-FIXTURE')", [arId, orderId, "00000000-0000-4000-8000-000000000202"])).rejects.toMatchObject({ code: "23503" });
    await tx.query("ROLLBACK TO SAVEPOINT ar_without_document");
    const row = await tx.query<{ count: number }>("SELECT count(*)::int AS count FROM public.commande_ar_log WHERE commande_id=$1", [orderId]);
    expect(row.rows[0]?.count).toBe(0);
  });

  it("authorizes an AR only after every active operation has a valid, qualified slot", async () => {
    if (!tx) throw new Error("transaction unavailable");
    const orderId = await seedCommande(tx, "103", "PLANNING_VALIDE", "ar_preparation");
    const seeded = await seedFullyPlannedManufacturing(tx, orderId);

    await expect(arRepository.repoAuthorizeCommandeArGeneration({
      tx, commande_id: orderId, user_id: 7, user_role: "Secretaire", stage: "preview",
    })).resolves.toBeUndefined();

    await tx.query("UPDATE public.planning_events SET status='CANCELLED' WHERE id=$1::uuid", [seeded.eventId]);
    await expect(arRepository.repoAuthorizeCommandeArGeneration({
      tx, commande_id: orderId, user_id: 7, user_role: "Secretaire", stage: "preview",
    })).rejects.toMatchObject({ status: 409, code: "PLANNING_REQUIRES_PLANNED_OF" });
  });

  it("accepts a fully reserved 100% stock order but rejects partial and expired reservations", async () => {
    if (!tx) throw new Error("transaction unavailable");
    const orderId = await seedCommande(tx, "104", "PLANNING_VALIDE", "ar_preparation");
    const article = await tx.query<{ id: string }>("SELECT f.article_id::text AS id FROM public.articles_fabrique f JOIN public.articles a ON a.id=f.article_id WHERE NOT a.lot_tracking ORDER BY f.article_id LIMIT 1");
    const location = await tx.query<{ id: string }>("SELECT id::text AS id FROM public.locations ORDER BY id LIMIT 1");
    const actor = await tx.query<{ id: number }>("SELECT id::int AS id FROM public.users ORDER BY id LIMIT 1");
    if (!article.rows[0] || !location.rows[0] || !actor.rows[0]) throw new Error("Fixture requires an article, stock location and actor");
    const line = await tx.query<{ id: string }>("INSERT INTO public.commande_ligne(commande_id,designation,quantite,unite,prix_unitaire_ht,article_id) VALUES($1,'Stock AR',5,'u',0,$2::uuid) RETURNING id::text AS id", [orderId, article.rows[0].id]);
    const reservation = await tx.query<{ id: string }>(`INSERT INTO public.stock_reservations(article_id,location_id,commande_ligne_id,qty_reserved,source_type,source_id,status,created_by)
      VALUES($1::uuid,$2::uuid,$3::bigint,5,'COMMANDE_LIGNE',$4::text,'ACTIVE',$5) RETURNING id::text AS id`, [article.rows[0].id, location.rows[0].id, line.rows[0].id, line.rows[0].id, actor.rows[0].id]);
    await expect(readiness.assertOrderArReady(tx, orderId)).resolves.toBeUndefined();

    await tx.query("UPDATE public.stock_reservations SET qty_reserved=4 WHERE id=$1::uuid", [reservation.rows[0].id]);
    await expect(readiness.assertOrderArReady(tx, orderId)).rejects.toMatchObject({ status: 409, code: "COMMAND_AR_COVERAGE_REQUIRED" });
    await tx.query("UPDATE public.stock_reservations SET qty_reserved=5, expires_at=now()-interval '1 second' WHERE id=$1::uuid", [reservation.rows[0].id]);
    await expect(readiness.assertOrderArReady(tx, orderId)).rejects.toMatchObject({ status: 409, code: "COMMAND_AR_COVERAGE_REQUIRED" });
  });

  it("keeps a prepared BL reservation as cover, but rejects an incomplete or mismatched physical binding", async () => {
    if (!tx) throw new Error("transaction unavailable");
    const orderId = await seedCommande(tx, "105", "PLANNING_VALIDE", "ar_preparation");
    const stockPosition = await tx.query<{ article_id: string; location_id: string; stock_level_id: string; magasin_id: string; emplacement_id: number }>(`
      SELECT article.id::text AS article_id, emplacement.location_id::text AS location_id,
             level.id::text AS stock_level_id, emplacement.magasin_id::text AS magasin_id,
             emplacement.id::bigint::int AS emplacement_id
      FROM public.articles_fabrique fabrique
      JOIN public.articles article ON article.id=fabrique.article_id AND NOT article.lot_tracking
      CROSS JOIN public.stock_levels level
      JOIN public.emplacements emplacement ON emplacement.location_id IS NOT NULL
      ORDER BY level.id, emplacement.id LIMIT 1`);
    const actor = await tx.query<{ id: number }>("SELECT id::int AS id FROM public.users ORDER BY id LIMIT 1");
    const customer = await tx.query<{ id: string }>("SELECT client_id::text AS id FROM public.clients ORDER BY client_id LIMIT 1");
    if (!stockPosition.rows[0] || !actor.rows[0] || !customer.rows[0]) {
      throw new Error("Fixture requires an article, stock location, actor and customer");
    }
    const otherArticle = await tx.query<{ id: string }>("SELECT id::text AS id FROM public.articles WHERE id<>$1::uuid ORDER BY id LIMIT 1", [stockPosition.rows[0].article_id]);
    const otherLot = await tx.query<{ id: string }>("SELECT id::text AS id FROM public.lots ORDER BY id LIMIT 1");
    const otherBatch = await tx.query<{ id: string }>("SELECT id::text AS id FROM public.stock_batches ORDER BY id LIMIT 1");
    if (!otherArticle.rows[0] || !otherLot.rows[0] || !otherBatch.rows[0]) throw new Error("Fixture requires a second article, lot and batch");
    await tx.query("UPDATE public.commande_client SET client_id=$2 WHERE id=$1", [orderId, customer.rows[0].id]);
    const line = await tx.query<{ id: string }>("INSERT INTO public.commande_ligne(commande_id,designation,quantite,unite,prix_unitaire_ht,article_id) VALUES($1,'Stock BL AR',5,'u',0,$2::uuid) RETURNING id::text AS id", [orderId, stockPosition.rows[0].article_id]);
    const reservation = await tx.query<{ id: string }>(`INSERT INTO public.stock_reservations(article_id,location_id,stock_level_id,commande_ligne_id,qty_reserved,source_type,source_id,status,created_by)
      VALUES($1::uuid,$2::uuid,$3::uuid,$4::bigint,5,'COMMANDE_LIGNE',$5::text,'ACTIVE',$6) RETURNING id::text AS id`, [stockPosition.rows[0].article_id, stockPosition.rows[0].location_id, stockPosition.rows[0].stock_level_id, line.rows[0].id, line.rows[0].id, actor.rows[0].id]);
    const delivery = await tx.query<{ id: string }>(`INSERT INTO public.bon_livraison(numero,client_id,commande_id,statut)
      VALUES($1,$2,$3,'READY') RETURNING id::text AS id`, [`BL-AR-GUARD-${orderId}`, customer.rows[0].id, orderId]);
    const deliveryLine = await tx.query<{ id: string }>(`INSERT INTO public.bon_livraison_ligne(bon_livraison_id,designation,quantite,unite,commande_ligne_id)
      VALUES($1::uuid,'Stock BL AR',5,'u',$2::bigint) RETURNING id::text AS id`, [delivery.rows[0].id, line.rows[0].id]);
    await tx.query(`INSERT INTO public.bon_livraison_ligne_allocations(
        bon_livraison_ligne_id,article_id,quantite,unite,reservation_id,magasin_id,emplacement_id,location_id,stock_level_id
      ) VALUES($1::uuid,$2::uuid,5,'u',$3::uuid,$4::uuid,$5::bigint,$6::uuid,$7::uuid)`, [
      deliveryLine.rows[0].id, stockPosition.rows[0].article_id, reservation.rows[0].id,
      stockPosition.rows[0].magasin_id, stockPosition.rows[0].emplacement_id,
      stockPosition.rows[0].location_id, stockPosition.rows[0].stock_level_id,
    ]);
    await tx.query(`UPDATE public.stock_reservations
      SET source_type='BON_LIVRAISON_LIGNE', source_id=$2::text, bon_livraison_ligne_id=$2::uuid
      WHERE id=$1::uuid`, [reservation.rows[0].id, deliveryLine.rows[0].id]);

    await expect(readiness.assertOrderArReady(tx, orderId)).resolves.toBeUndefined();

    await tx.query("UPDATE public.commande_ligne SET prix_unitaire_ht=20 WHERE id=$1::bigint", [line.rows[0].id]);
    await expect(readiness.assertOrderArReady(tx, orderId)).rejects.toMatchObject({ code: "COMMAND_AR_AMOUNTS_MISMATCH" });
    await tx.query("UPDATE public.commande_ligne SET prix_unitaire_ht=0 WHERE id=$1::bigint", [line.rows[0].id]);

    // A real shipping fee needs no stock coverage of its own. Its VAT still has to balance exactly.
    await tx.query("UPDATE public.commande_client SET shipping_fee_ht=8.50,shipping_fee_tax_rate_percent=5.5 WHERE id=$1", [orderId]);
    await syncCommandeAmounts(tx, String(orderId));
    await expect(readiness.assertOrderArReady(tx, orderId)).resolves.toBeUndefined();
    await tx.query("UPDATE public.commande_client SET total_ttc=8.96 WHERE id=$1", [orderId]);
    await expect(readiness.assertOrderArReady(tx, orderId)).rejects.toMatchObject({ code: "COMMAND_AR_AMOUNTS_MISMATCH" });
    await tx.query("UPDATE public.commande_client SET shipping_fee_ht=NULL,shipping_fee_tax_rate_percent=NULL WHERE id=$1", [orderId]);
    await syncCommandeAmounts(tx, String(orderId));

    // The cart can hold three out of five. The two unprepared units remain
    // reserved on this same row. A mismatched hold must still fail closed.
    await tx.query("UPDATE public.stock_reservations SET qty_prepared=3 WHERE id=$1::uuid", [reservation.rows[0].id]);
    await tx.query("UPDATE public.bon_livraison_ligne SET quantite=3 WHERE id=$1::uuid", [deliveryLine.rows[0].id]);
    await tx.query("UPDATE public.bon_livraison_ligne_allocations SET quantite=3 WHERE reservation_id=$1::uuid", [reservation.rows[0].id]);
    await expect(readiness.assertOrderArReady(tx, orderId)).resolves.toBeUndefined();
    await tx.query("UPDATE public.bon_livraison_ligne_allocations SET quantite=2 WHERE reservation_id=$1::uuid", [reservation.rows[0].id]);
    await expect(readiness.assertOrderArReady(tx, orderId)).rejects.toMatchObject({ code: "COMMAND_AR_COVERAGE_REQUIRED" });
    await tx.query("UPDATE public.stock_reservations SET qty_prepared=0 WHERE id=$1::uuid", [reservation.rows[0].id]);
    await tx.query("UPDATE public.bon_livraison_ligne SET quantite=5 WHERE id=$1::uuid", [deliveryLine.rows[0].id]);
    await tx.query("UPDATE public.bon_livraison_ligne_allocations SET quantite=4 WHERE reservation_id=$1::uuid", [reservation.rows[0].id]);
    await expect(readiness.assertOrderArReady(tx, orderId)).rejects.toMatchObject({ status: 409, code: "COMMAND_AR_COVERAGE_REQUIRED" });
    await tx.query("UPDATE public.bon_livraison_ligne_allocations SET quantite=5, article_id=$2::uuid WHERE reservation_id=$1::uuid", [reservation.rows[0].id, otherArticle.rows[0].id]);
    await expect(readiness.assertOrderArReady(tx, orderId)).rejects.toMatchObject({ status: 409, code: "COMMAND_AR_COVERAGE_REQUIRED" });
    await tx.query("UPDATE public.bon_livraison_ligne_allocations SET article_id=$2::uuid WHERE reservation_id=$1::uuid", [reservation.rows[0].id, stockPosition.rows[0].article_id]);
    await tx.query("UPDATE public.bon_livraison_ligne_allocations SET lot_id=$2::uuid, stock_batch_id=$3::uuid WHERE reservation_id=$1::uuid", [reservation.rows[0].id, otherLot.rows[0].id, otherBatch.rows[0].id]);
    await expect(readiness.assertOrderArReady(tx, orderId)).rejects.toMatchObject({ status: 409, code: "COMMAND_AR_COVERAGE_REQUIRED" });
    await tx.query("UPDATE public.bon_livraison_ligne_allocations SET lot_id=NULL, stock_batch_id=NULL WHERE reservation_id=$1::uuid", [reservation.rows[0].id]);
    await tx.query("UPDATE public.bon_livraison SET statut='CANCELLED' WHERE id=$1::uuid", [delivery.rows[0].id]);
    await expect(readiness.assertOrderArReady(tx, orderId)).rejects.toMatchObject({ status: 409, code: "COMMAND_AR_COVERAGE_REQUIRED" });
    await tx.query("UPDATE public.bon_livraison SET statut='READY' WHERE id=$1::uuid", [delivery.rows[0].id]);
    await expect(readiness.assertOrderArReady(tx, orderId)).resolves.toBeUndefined();

    await tx.query("DELETE FROM public.bon_livraison_ligne_allocations WHERE reservation_id=$1::uuid", [reservation.rows[0].id]);
    await expect(readiness.assertOrderArReady(tx, orderId)).rejects.toMatchObject({ status: 409, code: "COMMAND_AR_COVERAGE_REQUIRED" });
  });
});

afterAll(async () => {
  await appPool?.end();
  await harness?.end();
});
