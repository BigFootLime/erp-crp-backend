import { executeClientForecastCommand } from "../../client/services/client-contract-forecast.service";
import { createPilotFixtureArticle } from "../../../__tests__/fixtures/demand-pilot.fixture";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pool from "../../../config/database";
import { importDemand } from "./demand-ingest.repository";
import { decideDemand, getDemand } from "./demand-pilot.repository";
import { processDemandMaterialization } from "../services/demand-pilot-materialization.service";
import { prepareFirmDraft } from "../services/demand-pilot-firm-draft.service";

const url = new URL(
  process.env.DATABASE_URL ?? "postgres://localhost/no_database",
);
const enabled =
  process.env.CERP_E2E_ISOLATED === "1" &&
  process.env.CERP_DEMAND_MATERIALIZATION_POSTGRES_TEST === "1" &&
  ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
  url.pathname === "/cerp_test";
const prefix = `MAT-${randomUUID()}`;
const clientId = "MFP";
let actor = 0,
  articleId = randomUUID(),
  contractId = "",
  lineId = "";

const row = (schedule: string, needDate: string, sourceVersion = "W1") => ({
  external_site: `${prefix}-SITE`,
  external_order_key: "ORDER",
  external_line_key: schedule,
  external_schedule_key: "S1",
  source_version: sourceVersion,
  source_as_of:
    sourceVersion === "W1" ? "2027-01-01T00:00:00Z" : "2027-01-08T00:00:00Z",
  article_code: prefix,
  article_id: articleId,
  contract_reference: prefix,
  unit: "U",
  kind: "FORECAST" as const,
  quantity: 10,
  need_date: needDate,
  quantity_basis: "REMAINING" as const,
});

describe.skipIf(!enabled)(
  "demand materialization on isolated seeded PostgreSQL",
  () => {
    beforeAll(async () => {
      actor = Number(
        (
          await pool.query(
            "SELECT id FROM public.users WHERE is_superadmin LIMIT 1",
          )
        ).rows[0].id,
      );
      await pool.query(
        "INSERT INTO public.clients(client_id,client_code,company_name) VALUES($1::text,$1::text,'Forecast PG isolated') ON CONFLICT(client_id) DO NOTHING",
        [clientId],
      );
      const tx = await pool.connect();
      let version: string;
      try {
        await tx.query("BEGIN");
        ({ version } = await createPilotFixtureArticle(
          tx,
          clientId,
          actor,
          articleId,
          prefix,
        ));
        await tx.query("COMMIT");
      } catch (e) {
        await tx.query("ROLLBACK");
        throw e;
      } finally {
        tx.release();
      }
      const technical = {
        root_article_id: articleId,
        unit_id: (
          await pool.query("SELECT id FROM public.units WHERE code='u'")
        ).rows[0].id,
        version_id: version,
      };
      contractId = randomUUID();
      lineId = randomUUID();
      await pool.query(
        `INSERT INTO public.client_contracts(id,client_id,reference,title,status,created_by,updated_by)
      VALUES($1,$2,$3,'Materialization isolated test','ACTIVE',$4,$4)`,
        [contractId, clientId, prefix, actor],
      );
      await pool.query(
        `INSERT INTO public.client_contract_lines(id,contract_id,article_id,root_article_id,replenishment_qty,unit_id,configured_code,configured_designation,configured_indice,configured_piece_technique_version_id)
      VALUES($1,$2,$3,$4,1,$5,$6,'Materialization isolated test','A',$7)`,
        [
          lineId,
          contractId,
          articleId,
          technical.root_article_id,
          technical.unit_id,
          prefix,
          technical.version_id,
        ],
      );
    });
    afterAll(async () => {
      await pool.end();
    });
    it("aggregates accepted schedules, removes the old month on a move, and is replay-safe", async () => {
      const initial = await importDemand({
        clientId,
        rows: [row("A", "2027-02-08"), row("B", "2027-02-18")],
        actor: { userId: actor },
        idempotencyKey: randomUUID(),
      });
      expect(initial.created).toBe(2);
      const initialRows = (
        await pool.query(
          "SELECT id FROM demand_pilot_revisions WHERE import_id=$1 ORDER BY external_line_key",
          [initial.import_id],
        )
      ).rows;
      for (const item of initialRows) {
        const demand = await getDemand(clientId, item.id);
        await decideDemand({
          clientId,
          id: demand.id,
          expectedVersion: demand.revision_no,
          action: "ACCEPT",
          actor: { userId: actor },
          idempotencyKey: randomUUID(),
        });
        await processDemandMaterialization(demand.id);
      }
      for (let i = 0; i < 50; i++) {
        const states = (
          await pool.query(
            `SELECT j.status FROM public.demand_pilot_materialization_jobs j JOIN public.demand_pilot_revisions r ON r.id=j.revision_id WHERE r.client_id=$1`,
            [clientId],
          )
        ).rows;
        if (states.length === 2 && states.every((row) => row.status === "DONE"))
          break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      let forecasts = await pool.query(
        `SELECT month::text,quantity::text FROM public.client_contract_forecasts WHERE contract_line_id=$1 ORDER BY month`,
        [lineId],
      );
      expect(
        forecasts.rows,
        JSON.stringify(
          (
            await pool.query(
              "SELECT j.status,j.last_error FROM public.demand_pilot_materialization_jobs j JOIN public.demand_pilot_revisions r ON r.id=j.revision_id WHERE r.client_id=$1",
              [clientId],
            )
          ).rows,
        ),
      ).toEqual([{ month: "2027-02-01", quantity: "20.000" }]);

      const second = await importDemand({
        clientId,
        rows: [
          {
            ...row("A", "2027-03-08", "W2"),
            source_as_of: "2027-01-02T00:00:00Z",
          },
        ],
        actor: { userId: actor },
        idempotencyKey: randomUUID(),
      });
      const moved = await getDemand(
        clientId,
        (
          await pool.query(
            "SELECT id FROM demand_pilot_revisions WHERE import_id=$1",
            [second.import_id],
          )
        ).rows[0].id,
      );
      await decideDemand({
        clientId,
        id: moved.id,
        expectedVersion: moved.revision_no,
        action: "ACCEPT",
        actor: { userId: actor },
        idempotencyKey: randomUUID(),
      });
      await processDemandMaterialization(moved.id);
      for (let i = 0; i < 50; i++) {
        const state = (
          await pool.query(
            "SELECT status FROM public.demand_pilot_materialization_jobs WHERE revision_id=$1::uuid",
            [moved.id],
          )
        ).rows[0]?.status;
        if (state === "DONE") break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(await processDemandMaterialization(moved.id)).toEqual({
        skipped: true,
      });
      forecasts = await pool.query(
        `SELECT month::text,quantity::text FROM public.client_contract_forecasts WHERE contract_line_id=$1 ORDER BY month`,
        [lineId],
      );
      expect(forecasts.rows).toEqual([
        { month: "2027-02-01", quantity: "10.000" },
        { month: "2027-03-01", quantity: "10.000" },
      ]);
      const firm=await importDemand({clientId,rows:[{...row("A","2027-03-08","W3"),source_as_of:"2027-01-15T00:00:00Z",kind:"FIRM",quantity:4}],
        actor:{userId:actor},idempotencyKey:randomUUID()});
      const revision=(await pool.query("SELECT id FROM public.demand_pilot_revisions WHERE import_id=$1",[firm.import_id])).rows[0].id;
      await prepareFirmDraft({client_id:clientId,revision_ids:[revision],lines:[{
        revision_id:revision,designation:"Conversion partielle",prix_unitaire_ht:12,taux_tva:20,remise_ligne:0
      }]},actor,randomUUID());
      const residual=await pool.query(`SELECT cov.converted_quantity::float8 converted,cov.remaining_quantity::float8 remaining
        FROM public.v_client_contract_forecast_coverage cov JOIN public.client_contract_forecasts f ON f.id=cov.forecast_id
        WHERE f.contract_line_id=$1 AND f.month='2027-03-01'`,[lineId]);
      expect(residual.rows[0]).toEqual({converted:4,remaining:6});
    }, 30000);
    it.each([
      { month: "2027-05", cancelled: true, expected: "DONE" },
      { month: "2027-06", cancelled: false, expected: "REVIEW" },
    ])("handles an external month with cancelled=$cancelled and preserves its history", async ({ month, cancelled, expected }) => {
      const audit = {
        user_id: actor, ip: null, user_agent: null, device_type: null, os: null, browser: null,
        path: "test-forecast-ownership", page_key: "demand-pilot", client_session_id: null,
      };
      const contract = (await pool.query("SELECT version FROM public.client_contracts WHERE id=$1", [contractId])).rows[0];
      const saved = await executeClientForecastCommand(clientId, contractId, {
        action: "SAVE", month, expected_contract_version: contract.version,
        expected_version: null, contract_line_id: lineId, quantity: 12,
        delivery_due: month + "-02", estimate_date: month + "-02", reason: "Prévision hors pilote",
      }, randomUUID(), audit);
      const forecast = saved.result.forecast;
      if (cancelled) {
        await executeClientForecastCommand(clientId, contractId, {
          action: "CANCEL", expected_contract_version: contract.version, forecast_id: forecast.id,
          expected_version: forecast.version, reason: "Prévision abandonnée",
        }, randomUUID(), audit);
      }
      const batch = await importDemand({
        clientId, rows: [{ ...row("OUT-" + month, month + "-12"), external_site: prefix + "-" + month, quantity: 16 }],
        actor: {userId: actor}, idempotencyKey: randomUUID(),
      });
      const {id} = (await pool.query(
        "SELECT id FROM public.demand_pilot_revisions WHERE import_id=$1", [batch.import_id],
      )).rows[0];
      const demand = await getDemand(clientId, id);
      await decideDemand({
        clientId, id, expectedVersion: demand.revision_no, action: "ACCEPT",
        actor: { userId: actor }, idempotencyKey: randomUUID(),
      });
      if (cancelled) {
        await processDemandMaterialization(id);
      } else {
        // A background worker may already have set REVIEW.
        const decision = await processDemandMaterialization(id).catch((error: unknown) => {
          expect(error).toMatchObject({code: "DEMAND_PILOT_FORECAST_OWNERSHIP"});
          return {skipped: true};
        });
        expect(decision).toEqual({skipped: true});
      }
      await expect.poll(async () => (await pool.query(
        "SELECT status FROM public.demand_pilot_materialization_jobs WHERE revision_id=$1", [id],
      )).rows[0]?.status).toBe(expected);
      expect(await processDemandMaterialization(id)).toEqual({ skipped: true });
      const result = await pool.query(
        `SELECT f.id, f.status, f.quantity::float8 AS quantity, f.version,
          EXISTS (SELECT 1 FROM public.demand_pilot_forecast_bindings b WHERE b.forecast_id=f.id) AS bound
        FROM public.client_contract_forecasts f WHERE f.contract_line_id=$1 AND f.month=$2`,
        [lineId, month + "-01"],
      );
      expect(result.rows).toEqual([{
        id: forecast.id, status: "ACTIVE", quantity: cancelled ? 16 : 12,
        version: forecast.version + (cancelled ? 2 : 0), bound: cancelled,
      }]);
      const {rows} = await pool.query(
        `SELECT action, previous_snapshot->>'status' AS previous
           FROM public.client_contract_forecast_events WHERE forecast_id=$1`,
        [forecast.id],
      );
      expect(rows).toHaveLength(cancelled ? 3 : 1);
      if (cancelled) expect(rows).toEqual(expect.arrayContaining([
        {action: "CANCEL", previous: "ACTIVE"}, {action: "SAVE", previous: "CANCELLED"},
      ]));
    }, 30000);
  },
);
