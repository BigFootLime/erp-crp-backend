import { getDemand, listDemand } from "./demand-pilot.repository";
import { createPilotFixtureArticle } from "../../../__tests__/fixtures/demand-pilot.fixture";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pool from "../../../config/database";
import { importDemand } from "./demand-ingest.repository";
import { prepareFirmDraft } from "../services/demand-pilot-firm-draft.service";

const url = new URL(
  process.env.DATABASE_URL ?? "postgres://localhost/no_database",
);
const isolated =
  process.env.CERP_DEMAND_POSTGRES_TEST === "1" &&
  process.env.CERP_E2E_ISOLATED === "1" &&
  ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
  url.pathname === "/cerp_test";
const client = "DFT",
  article = randomUUID(),
  code = `DFD-${randomUUID().slice(0, 8)}`;
let actor = 0;
const source = (
  line: string,
  site: string = code,
  order: string = "ORDER-A",
) => ({
  external_site: site,
  external_order_key: order,
  external_line_key: line,
  external_schedule_key: "SCH",
  source_version: "W1",
  source_as_of: "2027-01-04T09:00:00Z",
  kind: "FIRM" as const,
  quantity: 10,
  unit: "U",
  quantity_basis: "REMAINING" as const,
  need_date: "2027-02-08",
  article_code: code,
});

describe.skipIf(!isolated)("Firm draft against loopback PostgreSQL", () => {
  beforeAll(async () => {
    actor = (
      await pool.query(
        "SELECT id FROM public.users WHERE is_superadmin LIMIT 1",
      )
    ).rows[0].id;
    await pool.query(
      "INSERT INTO public.clients(client_id,client_code,company_name) VALUES($1,$2,'Draft PG isolated') ON CONFLICT(client_id) DO NOTHING",
      [client, client],
    );
    const tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      await createPilotFixtureArticle(tx, client, actor, article, code);
      await tx.query("COMMIT");
    } catch (e) {
      await tx.query("ROLLBACK");
      throw e;
    } finally {
      tx.release();
    }
  });
  afterAll(async () => pool.end());
  it("creates one tracked canonical multi-line draft and replays the intent", async () => {
    const imported = await importDemand({
      clientId: client,
      rows: [source("10"), source("20")],
      completeSnapshot: false,
      actor: { userId: actor },
      idempotencyKey: randomUUID(),
    });
    const rows = (
      await pool.query<any>(
        "SELECT id::text FROM public.demand_pilot_revisions WHERE import_id=$1::uuid ORDER BY external_line_key",
        [imported.import_id],
      )
    ).rows;
    const body = {
      client_id: client,
      revision_ids: rows.map((r) => r.id),
      lines: rows.map((r: any, i: number) => ({
        revision_id: r.id,
        designation: `Ligne ${i + 1}`,
        prix_unitaire_ht: 12.5,
        taux_tva: 20,
        remise_ligne: 0,
      })),
    };
    const intent = randomUUID();
    const created = await prepareFirmDraft(body, actor, intent);
    expect(created.replayed).toBe(false);
    expect(created.commande_id).toBeTypeOf("number");
    const draft = await pool.query("SELECT code_client FROM public.commande_client WHERE id=$1", [created.commande_id]);
    expect(draft.rows[0].code_client).toBe("ORDER-A");
    const replay = await prepareFirmDraft(body, actor, intent);
    expect(replay).toMatchObject({
      replayed: true,
      commande_id: created.commande_id,
    });
    const tracked = await pool.query(
      "SELECT 1 FROM public.demand_pilot_firm_draft_lines WHERE revision_id=ANY($1::uuid[])",
      [rows.map((r: any) => r.id)],
    );
    expect(tracked.rowCount).toBe(2);
    const count = await pool.query(
      "SELECT count(*)::int count FROM public.commande_ligne WHERE commande_id=$1::bigint",
      [created.commande_id],
    );
    expect(count.rows[0].count).toBe(2);
  });

  it("prevents a second order for bound schedules, including inherited revisions and mixed selections", async () => {
    const site = code + "-BOUND";
    const order = "EXT-" + randomUUID().slice(0, 8);
    await pool.query(
      `WITH c AS (
          INSERT INTO public.commande_client(numero,client_id) VALUES($1,$2) RETURNING id
        ), l AS (
          INSERT INTO public.commande_ligne(commande_id,article_id,quantite)
          SELECT id,$3,7 FROM c RETURNING id,commande_id
        ), f AS (
          INSERT INTO public.affaire(commande_id,nom)
          SELECT id,'Livraison fixture AR' FROM c RETURNING id,commande_id
        ), a AS (
          INSERT INTO public.commande_ligne_affaire_allocation(commande_id,commande_ligne_id,livraison_affaire_id,qty_ordered,qty_remaining)
          SELECT l.commande_id,l.id,f.id,7,7 FROM l JOIN f USING(commande_id) RETURNING *
        ), d AS (
          INSERT INTO public.documents_clients(document_name) VALUES('AR fixture') RETURNING id
        ), ar AS (
          INSERT INTO public.commande_ar_log(commande_id,document_id,status,sent_at,ar_series_number,version_number,ar_reference)
          SELECT c.id,d.id,'SENT',now(),c.id,1,$1 FROM c,d RETURNING id,commande_id
        ), r AS (
          INSERT INTO public.delivery_promise_roots(allocation_id,commande_id,line_id,affaire_id,ar_id,initial_quantity,initial_due_date,initial_snapshot)
          SELECT a.id,a.commande_id,a.commande_ligne_id,a.livraison_affaire_id,ar.id,7,'2030-05-17','{}'
          FROM a JOIN ar USING(commande_id) RETURNING id
        ), p AS (
          INSERT INTO public.delivery_promise_parts(root_id,quantity,due_date)
          SELECT id,7,'2030-05-17' FROM r
        ), b AS (
          INSERT INTO public.demand_pilot_firm_binding_scopes(client_id,external_site,external_order_key,external_line_key,external_schedule_key,promise_root_id,article_id,created_by_user_id)
          SELECT $2,$4,$1,'10','SCH',id,$3,$5 FROM r
        ) SELECT id FROM r`,
      [order, client, article, site, actor],
    );
    const revise = async (version: number) => {
      const imported = await importDemand({
        clientId: client,
        rows: ["10", "20"].map((line) => ({
          ...source(line, site, order),
          source_version: "W" + version,
          source_as_of: "2027-01-0" + version + "T09:00:00Z",
          need_date: "2027-02-0" + version,
        })),
        completeSnapshot: false,
        actor: { userId: actor },
        idempotencyKey: randomUUID(),
      });
      const rows = await pool.query<{ id: string }>(
        "SELECT id::text FROM public.demand_pilot_revisions WHERE import_id=$1::uuid ORDER BY external_line_key",
        [imported.import_id],
      );
      expect(rows.rows).toHaveLength(2);
      return rows.rows.map((r) => r.id);
    };
    const prepare = (ids: string[]) => prepareFirmDraft({
      client_id: client, revision_ids: ids, lines: ids.map((revision_id) => ({
        revision_id, designation: "Échéance liée", prix_unitaire_ht: 12.5, taux_tva: 20, remise_ligne: 0,
      })),
    }, actor, randomUUID());
    const initial = await revise(1);
    const bound = { code: "DEMAND_FIRM_ALREADY_BOUND", status: 409 };
    await expect(prepare([initial[0]])).rejects.toMatchObject(bound);
    const newer = await revise(2);
    const detail = await getDemand(client, newer[0]);
    expect(detail.firm_bound).toBe(true);
    const inbox = await listDemand({ clientId: client, kind: "FIRM", page: 1, pageSize: 200 });
    expect(inbox.data.find((item) => item.id === newer[0])?.firm_bound).toBe(true);
    expect(inbox.data.find((item) => item.id === newer[1])?.firm_bound).toBe(false);
    await expect(prepare(newer)).rejects.toMatchObject(bound);
    await expect(prepare([newer[0]])).rejects.toMatchObject(bound);
    const count = await pool.query(
      "SELECT count(*)::int AS n FROM public.demand_pilot_firm_drafts WHERE client_id=$1 AND external_site=$2",
      [client, site],
    );
    expect(count.rows[0].n).toBe(0);
  });
});
