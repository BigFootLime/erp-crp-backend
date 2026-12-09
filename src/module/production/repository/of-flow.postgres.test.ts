import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pool from "../../../config/database";
import { listOfQuerySchema } from "../validators/production.validators";
import { repoListOrdresFabrication } from "./production.repository";
import { ofReceiptStateSql } from "./of-flow.sql";
import { noOpenDeliveryProduction, completedDeliveryLine } from "../../livraisons/repository/urgent-reservation.sql";

const dbName = "cerp_of_flow_fixture";
const url = new URL(process.env.DATABASE_URL ?? "postgresql://127.0.0.1/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" && url.hostname === "127.0.0.1"
  && /^\d{5}$/.test(url.port) && url.pathname === "/" + dbName && url.username === "cerp_of_flow_owner";

it("keeps the production status and the flow filter independent", () => {
  expect(listOfQuerySchema.parse({ statut: "EN_COURS", flow_stage: "ACTIVE" }))
    .toMatchObject({ statut: "EN_COURS", flow_stage: "ACTIVE" });
  expect(listOfQuerySchema.safeParse({ flow_stage: "TERMINE" }).success).toBe(false);
});

describe.skipIf(!isolated)("OF list on disposable PostgreSQL", () => {
  beforeAll(async () => {
    const identity = await pool.query("SELECT current_database() AS db, current_user AS actor, current_setting('cluster_name') AS cluster");
    expect(identity.rows).toEqual([{ db: dbName, actor: "cerp_of_flow_owner", cluster: dbName }]);
    await pool.query(`
      CREATE TYPE movement_type AS ENUM ('IN','OUT');
      CREATE TYPE of_status AS ENUM ('EN_COURS','EN_PAUSE','TERMINE','ANNULE','CLOTURE');
      CREATE TABLE ordres_fabrication(
        id bigint PRIMARY KEY, numero text, statut of_status, commande_ligne_id bigint, quantite_bonne numeric, quantite_lancee numeric DEFAULT 12,
        quantite_rebut numeric DEFAULT 2, piece_technique_id int DEFAULT 1, affaire_id bigint, commande_id bigint,
        parent_of_id bigint, root_of_id bigint, generation_batch_id uuid, generation_level int, source_bom_line_id uuid,
        structure_path text, quantity_per_parent numeric, quantity_cumulative numeric, client_id text, production_group_id uuid,
        priority text, date_lancement_prevue date, date_fin_prevue date, updated_at timestamptz, technical_readiness text
      );
      CREATE TABLE pieces_techniques(id int, code_piece text, designation text);
      CREATE TABLE clients(client_id text, company_name text);
      CREATE TABLE production_group(id uuid, code text);
      CREATE TABLE of_operations(of_id bigint, status text, revision_id int);
      CREATE TABLE of_revisions(id int, statut text);
      CREATE TABLE of_preplan_dossier_revisions(revision_id int);
      CREATE TABLE of_receipts(of_id bigint, qty_ok numeric, stock_movement_id int, lot_id int);
      CREATE TABLE stock_movements(id int, status text, movement_type movement_type, source_document_type text, source_document_id text, qty numeric);
      CREATE TABLE of_output_lots(of_id bigint, lot_id int);
      CREATE TABLE delivery_urgency_recoveries(recovery_of_id bigint);
      INSERT INTO pieces_techniques VALUES (1,'P','Pièce fictive');
      INSERT INTO ordres_fabrication(id,numero,statut,quantite_bonne) VALUES
        (1,'A','EN_COURS',10), (2,'B','TERMINE',10), (3,'C','EN_PAUSE',10), (4,'D','CLOTURE',10),
        (5,'E','TERMINE',10), (6,'F','ANNULE',10), (7,'G','TERMINE',0), (8,'H','TERMINE',10),
        (9,'I','EN_COURS',10), (10,'J','TERMINE',10);
      INSERT INTO of_revisions VALUES (1,'ACTIVE'),(2,'OBSOLETE');
      INSERT INTO of_operations SELECT id,'DONE',NULL FROM ordres_fabrication WHERE id <> 8;
      INSERT INTO of_operations VALUES (1,'READY',1),(3,'TODO',2),(4,'TODO',2);
      INSERT INTO of_receipts VALUES (3,4,1,1),(4,4,2,2),(4,6,3,2),(5,10,4,3),(9,10,5,4),(10,10,6,5),(10,1,7,5);
      INSERT INTO of_output_lots VALUES (3,1),(4,2),(5,3),(9,4),(10,5);
      INSERT INTO stock_movements SELECT stock_movement_id,'POSTED','IN','OF',of_id::text,qty_ok FROM of_receipts
        WHERE stock_movement_id <> 7;
      UPDATE stock_movements SET source_document_id='999' WHERE id=4;
      UPDATE ordres_fabrication SET commande_id=id;
    `);
  });
  afterAll(async () => { await pool.end(); });

  const list = (filters: Record<string, unknown>) =>
    repoListOrdresFabrication(listOfQuerySchema.parse({ sortBy: "numero", sortDir: "asc", ...filters }));

  it("requires a nonempty finished route and valid receipts covering all good pieces", async () => {
    const result = await list({});
    expect(result.items.map(item => item.flow_stage)).toEqual([
      "ACTIVE", "STOCK", "STOCK", "DONE", "STOCK", "ACTIVE", "STOCK", "ACTIVE", "DONE", "STOCK",
    ]);
    expect(result.items[3]).toMatchObject({ total_ops: 1, done_ops: 1, statut: "CLOTURE" });
    expect((await list({ flow_stage: "ACTIVE", statut: "EN_COURS" })).items.map(item => item.id)).toEqual([1]);
    expect((await list({ flow_stage: "DONE" })).items.map(item => item.id)).toEqual([4, 9]);
  });

  it("counts the whole filtered result before slicing a page", async () => {
    const result = await list({ flow_stage: "STOCK", page: 2, pageSize: 2 });
    expect(result.total).toBe(5);
    expect(result.items.map(item => item.id)).toEqual([5, 7]);
  });

  it("uses the same receipt evidence for the closure guard", async () => {
    expect((await pool.query(ofReceiptStateSql("$1::bigint"), [10])).rows)
      .toEqual([{ received_qty_ok: 10, invalid_receipt_count: 1 }]);
  });

  it("allows delivery preparation after complete receipt even before administrative closure", async () => {
    for (const alias of ["command", "cc"] as const) {
      const rows = await pool.query(`
        SELECT ${alias}.id FROM (VALUES (1), (3), (9)) AS ${alias}(id)
        WHERE ${noOpenDeliveryProduction(alias)} ORDER BY 1
      `);
      // 1 still has an operation to run, 3 only received 4/10, 9 is fully stocked.
      expect(rows.rows).toEqual([{ id: 9 }]);
    }
  });

  it("rechecks an old technical hold against the completed line and its validated dossier", async () => {
    const tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      await tx.query("UPDATE ordres_fabrication SET commande_ligne_id=12, technical_readiness='VALIDATED'");
      for (const alias of ["command", "cc"] as const) {
        const scope = alias === "command" ? "allocation" : "a";
        const read = async () => (await tx.query(`
          SELECT ${alias}.id FROM (VALUES (1),(3),(4),(5),(9),(10),(11)) AS ${alias}(id)
          CROSS JOIN (VALUES (12)) AS ${scope}(commande_ligne_id)
          WHERE ${completedDeliveryLine(alias)} ORDER BY 1
        `)).rows;
        expect(await read()).toEqual([{ id: 4 }, { id: 9 }]);
        await tx.query("UPDATE ordres_fabrication SET technical_readiness=NULL WHERE id=4");
        await tx.query("UPDATE ordres_fabrication SET commande_ligne_id=13 WHERE id=9");
        expect(await read()).toEqual([]);
        await tx.query("UPDATE ordres_fabrication SET commande_ligne_id=12, technical_readiness='VALIDATED'");
      }
    } finally {
      await tx.query("ROLLBACK");
      tx.release();
    }
  });

  it("keeps other unfinished OFs blocking unless they replace borrowed stock", async () => {
    const tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      await tx.query("UPDATE ordres_fabrication SET commande_id=9 WHERE id=3");
      const read = async () => (await tx.query(`
        SELECT ${noOpenDeliveryProduction("cc")} AS ready FROM (VALUES (9)) AS cc(id)
      `)).rows[0].ready;
      expect(await read()).toBe(false);
      await tx.query("INSERT INTO delivery_urgency_recoveries VALUES (3)");
      expect(await read()).toBe(true);
    } finally {
      await tx.query("ROLLBACK");
      tx.release();
    }
  });
});
