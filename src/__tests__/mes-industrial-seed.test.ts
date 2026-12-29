import { randomUUID } from "node:crypto"
import { afterAll, expect, it } from "vitest"
import pool from "../config/database"
import { seedIndustrialBuyFixture } from "./fixtures/industrial-buy.fixture"

const url = new URL(process.env.DATABASE_URL || "http://invalid")
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1"
  && process.env.CERP_E2E_EMAIL_SINK === "1" && process.env.CERP_E2E_CBN_FIXTURE === "1"
  && url.protocol === "postgresql:" && url.username === "cerp_e2e" && url.hostname === "127.0.0.1"
  && url.port === process.env.CERP_E2E_DB_PORT && Number(url.port) > 1024
  && url.pathname === "/cerp_test" && !url.search && !url.hash

afterAll(async () => { if (isolated) await pool.end() })
it.skipIf(!isolated)("crée une demande ferme avec un composant acheté sur l’instance de recette", async () => {
  const unique = randomUUID()
  const actor = (await pool.query("SELECT id FROM public.users WHERE is_superadmin AND status='Active' ORDER BY id LIMIT 1")).rows[0]
  expect(actor?.id).toBeTruthy()
  const {clientId,componentArticleCode,supplierId} = await seedIndustrialBuyFixture(actor.id, unique, "CBN-DEMO", 3)
  const code = "SUP-" + unique.slice(0,8)
  const supplier = (await pool.query("SELECT code FROM public.fournisseurs WHERE id=$1", [supplierId])).rows[0]
  expect(supplier.code).toBe(code)
  console.info("CERP_E2E_CBN_DEMAND=" + [clientId,componentArticleCode,code,supplierId].join("|"))
})
