import { randomUUID } from "node:crypto"
import { afterAll, describe, expect, it } from "vitest"
import pool from "../../config/database"
import { repoCreateAccountingMapping } from "./accounting-export.repository"
import { createAccountingMappingSchema } from "./accounting-export.validators"

const isolated = process.env.CERP_ACCOUNTING_ACTIVATION_TEST === "1" && process.env.CERP_E2E_ISOLATED === "1"

describe.runIf(isolated)("Accounting mapping activation", () => {
  afterAll(async () => { await pool.end() })

  it("serializes first activations on an empty period and preserves the winning receipt", async () => {
    const user = await pool.query<{ id:number }>("SELECT id::int FROM public.users WHERE username='E2E_ACCOUNTANT'")
    const actor = { userId:user.rows[0]!.id, requestId:randomUUID(), path:"/integration/accounting-exports" }
    const activate = (n:number) => repoCreateAccountingMapping({
      actor,
      idempotencyKey: actor.requestId + "-mapping-" + n,
      input:createAccountingMappingSchema.parse({
        version_code:"TEST-"+actor.requestId+"-"+n, adapter_code:"GENERIC_DELIMITED_V1",
        effective_from:"2024-01-01", effective_to:"2024-12-31", activate:true,
        config:{
          delimiter:";", sales_journal:"VE", credit_journal:"AV",
          sales_account_by_tax:{"20":"707000"}, vat_output_account_by_tax:{"20":"445710"},
        },
      }),
    })
    // Synchronize first writes without locking the read used to check the period.
    const barrier = await pool.connect()
    let resultPair: Promise<PromiseSettledResult<Awaited<ReturnType<typeof activate>>>[]>
    try {
      await barrier.query("BEGIN")
      await barrier.query("LOCK TABLE public.accounting_export_mapping_versions IN SHARE MODE")
      resultPair = Promise.allSettled([activate(1),activate(2)])
      for (let i=0; i<80; i++) {
        await barrier.query("SELECT pg_stat_clear_snapshot()")
        const { rows } = await barrier.query<{count:number}>(`SELECT count(*)::int AS count FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock' AND (
            query ILIKE '%accounting_export_mapping_versions%' OR query ILIKE '%pg_advisory_xact_lock%')`)
        if (rows[0]!.count >= 2) break
        await new Promise(resolve => setTimeout(resolve,10))
      }
    } finally {
      await barrier.query("ROLLBACK")
      barrier.release()
    }
    const settled = await resultPair
    expect(settled.filter(result=>result.status==="fulfilled")).toHaveLength(1)
    expect(settled.find(result=>result.status==="rejected")).toMatchObject({
      reason: { code:"ACCOUNTING_MAPPING_PERIOD_OVERLAP" },
    })
    const winner = settled.findIndex(result=>result.status==="fulfilled")
    const success = settled[winner]!
    if (success.status !== "fulfilled") throw new Error("Missing activation")
    expect(await activate(winner+1)).toMatchObject({ id:success.value.id, idempotent_replay:true })
  })
})
