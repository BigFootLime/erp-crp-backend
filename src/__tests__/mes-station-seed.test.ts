import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import pool from "../config/database";
import { applyLotQualityTx } from "../module/stock/repository/stock-lots.repository";
import { randomUUID } from "node:crypto";
import { confirmOfScheduleTx } from "../module/planning/repository/planning-confirmation.repository";
import { confirmOfMaterial } from "../module/production/repository/of-material-confirmation.repository";
import { readOperationReadinessTx } from "../module/production/repository/operation-readiness.repository";
import { blankLength, createFixturePrison, createCuttingFixture, transaction } from "./fixtures/cutting-yield.fixture";

// Opt-in SOL-05 seed. Only the ephemeral harness has this owner, port and output root.
it.runIf(process.env.CERP_E2E_MES_FIXTURE === "1")("prépare les OF pour la recette MES sur la pile jetable", async () => {
  const url = new URL(process.env.DATABASE_URL!);
  expect(process.env.CERP_E2E_ISOLATED).toBe("1");
  expect(process.env.CERP_E2E_MANAGED_STACK).toBe("1");
  expect(process.env.CERP_E2E_EMAIL_SINK).toBe("1");
  expect([url.protocol, url.hostname, url.username, url.pathname, url.search, url.hash]).toEqual(
    ["postgresql:", "127.0.0.1", "cerp_e2e", "/cerp_test", "", ""]);
  expect(url.port).toBe(process.env.CERP_E2E_DB_PORT);
  expect(Number(url.port)).toBeGreaterThan(1024);
  const output = join(process.env.CERP_E2E_RUN_ROOT!, "mes-orders.json");
  try {
    expect((await pool.query(`SELECT current_database() db, current_user AS owner,
      EXISTS (SELECT 1 FROM public.users WHERE username='E2E_OPERATOR') AS seeded,
      to_regclass('public.cerp_local_dev_seeded') IS NULL AS disposable`)).rows[0])
      .toEqual({ db: "cerp_test", owner: "cerp_e2e", seeded: true, disposable: true });
    const { prepare, actor, audit } = await createCuttingFixture(pool, { assignedResources:true, directReceipt:true });
    const orders = [];
    for (const kind of ["partial", "full", "scrap", "quality", "milling", "stale", "prison", "recheck", "overlap"]) {
      const milling = kind === "milling";
      const { f, request } = kind === "overlap" ? await prepare(200, 1, 200, true, false, 30, true) : milling ? await prepare(65, 65, 1, true) : await prepare(140, 35, 4, false, kind === "full");
      const partial = kind === "partial" || kind === "stale";
      if (partial) request.selections[0].quantity = 3 * blankLength;
      await confirmOfMaterial(f.ofId, request, audit, !partial);
      await transaction(pool, tx => confirmOfScheduleTx(tx, f.ofId, actor), true);
      const prison = kind === "prison" ? await createFixturePrison(pool, f.code) : undefined;
      const held = ["quality","prison","recheck"].includes(kind);
      if (held) {
        const lot = (await pool.query("SELECT updated_at FROM public.lots WHERE id=$1", [f.lot])).rows[0];
        await transaction(pool, tx => applyLotQualityTx(tx, f.lot, {
          lot_status:"QUARANTAINE", expected_updated_at: new Date(lot.updated_at).toISOString(),
          reason:"Diamètre à vérifier avant la découpe",
        }, audit, randomUUID()), true);
      }
      const ready = await readOperationReadinessTx(pool, f.ofId);
      const cut = ready.operations.find(op => op.id === f.operation)!;
      expect(cut.canStart).toBe(!held);
      if (partial) expect(cut.availableQuantity).toBe(3);
      orders.push({ kind, prison, origin:f.code, machine:f.machine, machineCode:f.machineCode, poste:f.poste, lotId: f.lot, lotCode:f.lotCode, id: f.ofId, numero: "OF-" + f.code, cut: f.operation, milling: f.milling, turn: f.turning });
    }
    const receipt = await createCuttingFixture(pool, { directReceipt:true, bars:2 });
    const { f } = await receipt.prepare(105,35,3);
    const prison = await createFixturePrison(pool,f.code);
    orders.push({kind:"twoBars",prison, origin:f.code,machine:f.machine,machineCode:f.machineCode, poste:f.poste,
      lotId:f.lot,lotCode:f.lotCode,id:f.ofId,numero:"OF-"+f.code,cut:f.operation,milling:f.milling,turn:f.turning});
    await writeFile(output, JSON.stringify(orders, null, 2), { flag: "wx" });
  } finally { await pool.end(); }
}, 90_000);
