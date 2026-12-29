import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import pool from "../../../config/database";
import { seedWorkbenchStock } from "../../../__tests__/fixtures/production-workbench.fixture";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import { readMaterialBarInventoryTx, writeMaterialBarInventoryTx } from "./material-bar-inventory.repository";
import { findReturnBar, postBarReturn } from "./material-bar-return.repository";
import { barReturnCommand } from "../validators/material-bars.validators";

const url = new URL(process.env.DATABASE_URL || "postgres://localhost/off");
const isolated = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_BAR_RETURN_POSTGRES === "1"
  && process.env.CERP_DEMAND_POSTGRES_TEST === "1" && url.hostname === "127.0.0.1"
  && url.pathname === "/cerp_test" && url.username === "cerp_e2e";

describe.skipIf(!isolated)("Retour physique de barre", () => {
  afterAll(() => pool.end());
  it.each([149, 150, 1200])("vérifie la limite et le transfert de %i mm sans double crédit ni nouvelle identité de lot", async length => {
    const article = randomUUID(), id = randomUUID(), code = "RET-" + article.slice(0, 8);
    const audit = { user_id: (await pool.query("SELECT id::int FROM public.users WHERE status='Active' LIMIT 1")).rows[0].id,
      ip:null, user_agent:null, device_type:null, os:null, browser:null, path:null, page_key:null, client_session_id:null };
    await pool.query(`INSERT INTO public.articles(id,root_article_id,version_number,plan_index,code,designation,
      unite,article_category,status,stock_managed,lot_tracking,family_code)
      VALUES($1,$1,1,1,$2,$2,'mm','matiere','VALIDE',true,true,'RO')`,[article,code]);
    await pool.query("INSERT INTO public.articles_matiere(article_id,family_code,barre_a_decouper) VALUES($1,'RO',true)",[article]);
    const seed = { article, code, audit, piece:null, version:null };
    const options = { withQuality:false, stockUnit:"mm", warehouseCode:"NEW-MP", technicalVersionId:null };
    const stock = await seedWorkbenchStock(seed, length, "LIBERE", options);
    const target = await seedWorkbenchStock({...seed, code:code+"-B"}, 0, "LIBERE", options);
    const destinationId = (await pool.query("SELECT id::int FROM public.emplacements WHERE location_id=$1",[target.location])).rows[0].id;
    const label = await withRealtimeOutboxTransaction(await pool.connect(), async tx => {
      const current = await readMaterialBarInventoryTx(tx, stock.batch);
      const key = randomUUID();
      await writeMaterialBarInventoryTx(tx,current,{expectedVersion:current.version,idempotencyKey:key,
        reason:"Barre mesurée après coupe",bars:[{id,lengthMm:length,allocations:[]}]},audit.user_id,key);
      return (await tx.query("SELECT receipt_bar_code AS code FROM public.stock_material_bars WHERE id=$1",[id])).rows[0].code;
    });
    expect(label).toMatch(/^MP-[0-9]{4,}-1$/);
    if (length < 150) {
      await expect(findReturnBar(label)).rejects.toMatchObject({code: "BAR_NOT_AVAILABLE"});
      const record = (await pool.query("SELECT row_version,stock_batch_id FROM public.stock_material_bars WHERE id=$1",[id])).rows[0];
      await expect(postBarReturn({ code:label,barId:id,batchId:record.stock_batch_id,expectedVersion:record.row_version,
        measuredMm:length,destinationId,idempotencyKey:randomUUID() },audit)).rejects.toMatchObject({code:"BAR_NOT_AVAILABLE"});
      expect((await pool.query("SELECT qty_total::float8 AS total FROM public.stock_batches WHERE id=$1",[stock.batch])).rows[0].total).toBe(length);
      return;
    }
    const bar = await findReturnBar(label);
    const body = barReturnCommand.parse({code:label,barId:bar.barId,batchId:bar.batchId,expectedVersion:bar.expectedVersion,
      measuredMm:length,destinationId,idempotencyKey:randomUUID()});
    await expect(postBarReturn({...body,measuredMm:1250},audit)).rejects.toMatchObject({status:409});
    await expect(postBarReturn({...body,destinationId:bar.sourceId},audit)).rejects.toMatchObject({status:422});
    const results = await Promise.all([postBarReturn(body,audit),postBarReturn(body,audit)]);
    expect(results.map(x=>x.replayed).sort()).toEqual([false,true]);
    expect(await findReturnBar(label)).toMatchObject({barId:id,lengthMm:length,sourceId:destinationId,lotCode:bar.lotCode});
    await expect(postBarReturn({...body,idempotencyKey:randomUUID()},audit)).rejects.toMatchObject({status:409});
    const tally = (await pool.query(`SELECT sum(qty_total)::float8 AS total,
      sum(qty_total) FILTER (WHERE id=$1)::float8 AS source FROM public.stock_batches WHERE lot_id=$2`,[stock.batch,stock.lot])).rows[0];
    expect(tally).toEqual({total:length,source:0});
  });
});
