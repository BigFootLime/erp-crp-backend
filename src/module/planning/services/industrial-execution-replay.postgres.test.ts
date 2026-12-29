import { createHash, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as transactions from "./industrial-runs.service";
import pool from "../../../config/database";
import { executeIndustrialProposals } from "./industrial-proposal-execution.service";
import type { AuditContext } from "../repository/planning.repository";

const target = new URL(process.env.DATABASE_URL ?? "postgres://localhost/off");
const isolated =
  process.env.CERP_E2E_ISOLATED === "1" &&
  process.env.CERP_DEMAND_POSTGRES_TEST === "1" &&
  target.pathname === "/cerp_test" &&
  ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);

describe.skipIf(!isolated)(
  "Industrial execution receipts on isolated PostgreSQL",
  () => {
    const runId = randomUUID(),
      prefix = randomUUID();
    const command = { proposal_indexes: [0], request_key: prefix + "-AxB" };
    let audit: AuditContext;

    beforeAll(async () => {
      const actor = (
        await pool.query(
          "SELECT id FROM public.users WHERE is_superadmin ORDER BY id LIMIT 1",
        )
      ).rows[0].id;
      audit = {
        user_id: actor,
        role: "superadmin",
        ip: null,
        user_agent: null,
        device_type: null,
        os: null,
        browser: null,
        path: null,
        page_key: null,
        client_session_id: null,
      };
      await pool.query(`INSERT INTO public.clients(client_id,client_code,company_name)
      VALUES ('IRQ','IRQ','Recette décisions industrielles') ON CONFLICT (client_id) DO NOTHING`);
      await pool.query(
        `INSERT INTO public.industrial_plan_runs(id,client_id,start,label,capacity_percent,status,created_by)
      VALUES($1,'IRQ',current_date,'Recette historique',100,'READY',$2)`,
        [runId, actor],
      );
      const hash = createHash("sha256")
        .update(JSON.stringify({ runId, command }))
        .digest("hex");
      await pool.query(
        `INSERT INTO public.industrial_proposal_executions(
      run_id,proposal_index,action,status,request_key,request_hash,source_digest,reason,created_by)
      VALUES($1,0,'REVIEW','REVIEW',$2,$3,'historical','Contrôle historique',$4)`,
        [runId, command.request_key + ":0", hash, actor],
      );
    });
    afterAll(() => pool.end());

    it("laisse finir le recalcul d’atelier puis rend la main même si la file n’avance plus", async () => {
      const tx = await pool.connect();
      const query = vi.spyOn(pool,"query").mockImplementation(tx.query.bind(tx) as typeof pool.query);
      try {
        await tx.query("BEGIN");
        await tx.query("UPDATE public.industrial_plan_runs SET status='QUEUED',created_at=now() WHERE id=$1",[runId]);
        await tx.query("UPDATE public.app_feature_flags SET enabled=true WHERE key='PRODUCTION_MATERIAL_WORKFLOW'");
        await tx.query("UPDATE public.planning_forecast_state SET last_error=NULL WHERE singleton");
        await tx.query(`INSERT INTO public.planning_recalculation_jobs(entity_table,entity_id,source_revision)
          SELECT 'commande_fournisseur',$1,revision FROM public.planning_central_settings WHERE singleton`,[randomUUID()]);
        await tx.query("SET LOCAL ROLE cerp_app");
        expect(await transactions.industrialRunById(runId)).toMatchObject({status:"QUEUED",awaiting_capacity:true});
        expect(await transactions.processIndustrialRun({waitForForecast:true})).toBe(false);
        await tx.query("RESET ROLE");
        await tx.query("UPDATE public.industrial_plan_runs SET created_at=now()-interval '36 seconds' WHERE id=$1",[runId]);
        expect(await transactions.industrialRunById(runId)).toMatchObject({awaiting_capacity:false});
        await tx.query("UPDATE public.industrial_plan_runs SET created_at=now() WHERE id=$1",[runId]);
        await tx.query("UPDATE public.planning_forecast_state SET last_error='UNAVAILABLE' WHERE singleton");
        expect(await transactions.industrialRunById(runId)).toMatchObject({awaiting_capacity:false});
        await tx.query("UPDATE public.planning_forecast_state SET last_error=NULL WHERE singleton");
        await tx.query("UPDATE public.app_feature_flags SET enabled=false WHERE key='PRODUCTION_MATERIAL_WORKFLOW'");
        expect(await transactions.industrialRunById(runId)).toMatchObject({awaiting_capacity:false});
        await tx.query("UPDATE public.app_feature_flags SET enabled=true WHERE key='PRODUCTION_MATERIAL_WORKFLOW'");
        await tx.query("UPDATE public.planning_recalculation_jobs SET processed_at=now() WHERE processed_at IS NULL");
        expect(await transactions.industrialRunById(runId)).toMatchObject({awaiting_capacity:false});
      } finally {
        query.mockRestore();
        await tx.query("ROLLBACK");
        tx.release();
      }
    });

    it("relit la décision avec les seuls droits de lecture et ajout de l’application", async () => {
      const tx = await pool.connect();
      const transaction = vi.spyOn(transactions,"industrialTx").mockImplementationOnce(work => work(tx));
      try {
        await tx.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
        await tx.query("SET LOCAL ROLE cerp_app");
        const access = (await tx.query("SELECT has_table_privilege('public.industrial_proposal_executions','UPDATE') AS editable")).rows[0];
        expect(access.editable).toBe(false);
        await expect(executeIndustrialProposals(runId, command, audit)).resolves.toMatchObject({
          replayed:true, outcomes:[{status:"REVIEW", proposal_index:0, reason:"Contrôle historique"}],
        });
      } finally {
        transaction.mockRestore();
        await tx.query("ROLLBACK");
        tx.release();
      }
    });

    it("rereads the committed receipt after a concurrent execution lock timed out", async () => {
      const timeout = Object.assign(new Error("lock timeout"), { code: "55P03" });
      const transaction = vi.spyOn(transactions, "industrialTx").mockRejectedValueOnce(timeout);
      try {
        await expect(executeIndustrialProposals(runId, command, audit)).resolves.toMatchObject({ replayed: true });
        expect(transaction).toHaveBeenCalledTimes(2);
        transaction.mockClear().mockRejectedValue(timeout);
        await expect(executeIndustrialProposals(runId, command, audit))
          .rejects.toMatchObject({ status: 409, code: "INDUSTRIAL_EXECUTION_BUSY" });
        expect(transaction).toHaveBeenCalledTimes(3);
        const other = Object.assign(new Error("unrelated"), { code: "42703" });
        transaction.mockClear().mockRejectedValue(other);
        await expect(executeIndustrialProposals(runId, command, audit)).rejects.toBe(other);
        expect(transaction).toHaveBeenCalledTimes(1);
      } finally {
        transaction.mockRestore();
      }
    });

    it("replays a committed decision only on the exact actor and request key", async () => {
      await expect(
        executeIndustrialProposals(runId, command, audit),
      ).resolves.toMatchObject({ replayed: true });
      await expect(
        executeIndustrialProposals(
          runId,
          { ...command, proposal_indexes: [1] },
          audit,
        ),
      ).rejects.toMatchObject({ code: "INDUSTRIAL_EXECUTION_KEY_CONFLICT" });
      for (const key of [prefix + "-A_B", prefix + "-A%", prefix + "-AxB:0"]) {
        await expect(
          executeIndustrialProposals(
            runId,
            { ...command, request_key: key },
            audit,
          ),
        ).rejects.toMatchObject({ code: "PLAN_NOT_VALIDATED" });
      }
      await expect(
        executeIndustrialProposals(runId, command, { ...audit, user_id: -1 }),
      ).rejects.toMatchObject({ code: "PLAN_NOT_VALIDATED" });
    });
  },
);
