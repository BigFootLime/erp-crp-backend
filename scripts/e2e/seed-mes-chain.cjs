// A fresh, private SOL-05 stack. Only this fixture can run before the first
// order. All receipts, decisions, pointages and invoices are made through UI.
const { readFileSync }=require("node:fs")
const { join }=require("node:path")
const { Client }=require("pg")
const { seedPlan }=require("./seed-ged-plan.cjs")
const env=process.env
const url=new URL(env.DATABASE_URL || "http://invalid")
const port=Number(env.CERP_E2E_DB_PORT)
if(!["CERP_E2E_ISOLATED","CERP_E2E_MANAGED_STACK","CERP_E2E_EMAIL_SINK","CERP_E2E_MES_CHAIN"].every(k=>env[k]==="1")
  || !Number.isInteger(port) || port<1024 || port>65535 || url.port!==String(port)
  || !["postgres:","postgresql:"].includes(url.protocol) || url.hostname!=="127.0.0.1" || url.search || url.hash
  || url.username!=="cerp_e2e" || url.pathname!=="/cerp_test") throw Error("Managed local SOL-05 stack required")

async function seed(){
  const db=new Client({connectionString:url.href})
  await db.connect()
  try {
    await db.query("BEGIN")
    await db.query("SET LOCAL lock_timeout='3s'")
    const target=await db.query("SELECT current_user='cerp_e2e' AND current_database()='cerp_test' AND inet_server_port()=5432 AS isolated")
    if (!target.rows[0].isolated) throw Error("Unexpected database")
    await db.query(readFileSync(join(__dirname,"seed-mes-chain.sql"),"utf8"))
    for (const index of ["91","92"]) {
      await seedPlan(db, {
        prefix: "590000"+index, label: "MES-"+index, parentType: "PIECE_TECHNIQUE_VERSION",
        parentId: "53000000-0000-4000-8000-0000000000"+index, role: "PLAN_CLIENT",
      })
    }
    const proof=await db.query(`SELECT count(*) FROM public.stock_lane_destinations d JOIN public.locations l
      ON l.id=d.location_id WHERE l.code IN ('REC-IHM-LIV','REC-IHM-LIBRE','REC-IHM-ASM')`)
    if (Number(proof.rows[0].count)!==3) throw Error("Missing SOL-05 lane")
    await db.query("COMMIT")
    console.log("SOL-05 supplier order, technical data, assemblies and lanes prepared.")
  } catch(error) {
    await db.query("ROLLBACK")
    throw error
  } finally {await db.end()}
}
seed().catch(error=>{console.error(error.message);process.exitCode=1})
