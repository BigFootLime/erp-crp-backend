import { readOfDocumentTechnical } from "./of-document-technical.repository";
import type { OfRevisionRow } from "./of-versioning.repository";
import { readPhysicalPhaseQuantities } from "./physical-route.repository";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pool from "../../../config/database";
import { repoFindEntity } from "../../identification/identification.repository";
import { postBarHold } from "../../stock/repository/bar-hold.repository";
import { repoReleaseStockReservation } from "../../stock/repository/stock-reservation.repository";
import { repoCreateMovement, repoGetMovement, repoPostMovement } from "../../stock/repository/stock-movement-core.repository";
import { repoPreviewMovement, repoCompensateMovement } from "../../stock/repository/stock-movement-corrections.repository";
import { compensateMovementSchema } from "../../stock/validators/stock.validators";
import { proposedBarInventory, readMaterialBarInventoryTx } from "../../stock/repository/material-bar-inventory.repository";
import { postBarIsolation } from "../../stock/repository/bar-isolation.repository";
import { readBarIsolation } from "../../stock/repository/bar-isolation-read.repository";
import { applyLotQualityTx } from "../../stock/repository/stock-lots.repository";
import { createFixturePrison, createCuttingFixture, transaction, blankLength, stockLength } from "../../../__tests__/fixtures/cutting-yield.fixture";
import { svcGetTraceabilityChain, svcSearchTraceability } from "../../traceability/services/traceability-360.service";
import { findReturnBar, postBarReturn } from "../../stock/repository/material-bar-return.repository";
import { previewMaterialBarCompensationTx } from "../../stock/repository/material-bar-compensation.repository";
import { confirmOfScheduleTx } from "../../planning/repository/planning-confirmation.repository";
import { repoOpenSession, repoFindDeviceById, repoUpdateDevice } from "./station.repository";
import { readWorkshopProgress } from "./workshop-progress.repository";
import { repoWorkshopMonitor } from "./workshop-monitor.repository";
import { lastCutMaterial } from "./last-cut-material.repository";
import { receiptStillIntactSql } from "./receipt-print-safety";
import { confirmOfMaterial } from "./of-material-confirmation.repository";
import { assertMaterialReservationOriginTx } from "./of-material-policy.repository";
import { finishOperationPreviewSchema } from "../validators/production-execution.validators";
import { materialDebitSchema } from "../validators/of-material.validators";
import { readOperationReadinessTx } from "./operation-readiness.repository";
import { saveCutPlanTx } from "./of-cut-plan.repository";
import { debitOfMaterial } from "./of-material-debit.repository";
import { commandMaterialTransfer } from "./material-transfer.repository";
import { readMaterialTx } from "./of-material.repository";
import { repoStartExecution, repoPreviewFinishOperation, repoFinishOperation, repoTransitionSegment } from "./production-execution.repository";
import { repoUpdateOrdreFabrication, type AuditContext } from "./production.repository";

const database = "cerp_reception_of_2134_fixture";
function fixtureUrl(value: string | undefined, role: string) {
  if (!value || !URL.canParse(value)) return null;
  const url = new URL(value);
  return ["postgres:", "postgresql:"].includes(url.protocol) && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    && url.pathname === `/${database}` && url.username === role && !url.search && !url.hash ? url : null;
}
const appUrl = fixtureUrl(process.env.DATABASE_URL, "cerp_app");
const ownerUrl = fixtureUrl(process.env.CERP_RECEIPT_OF_TEST_OWNER_URL, "cerp_machining_owner");
const enabled = process.env.CERP_RECEIPT_OF_PROOF_PG_TEST === "1"
  && process.env.CERP_E2E_ISOLATED === "1"
  && appUrl !== null && ownerUrl !== null && appUrl.hostname === ownerUrl.hostname && appUrl.port === ownerUrl.port;

describe.skipIf(!enabled)("Découpe multi-pièces et transfert vers le tournage", () => {
  let owner: Pool;
  let actor: number;
  let audit: AuditContext;
  let seed: Awaited<ReturnType<typeof createCuttingFixture>>["seed"];
  let receiveBar: Awaited<ReturnType<typeof createCuttingFixture>>["receiveBar"];
  let prepare: Awaited<ReturnType<typeof createCuttingFixture>>["prepare"];

  beforeAll(async () => {
    owner = new Pool({ connectionString: ownerUrl!.href });
    const port = Number(appUrl!.port || "5432");
    for (const [connection, role] of [[owner, "cerp_machining_owner"], [pool, "cerp_app"]] as const) {
      const { rows: [identity] } = await connection.query(`
        SELECT current_database() AS database, current_user AS role, inet_server_port() AS port
      `);
      expect(identity).toEqual({ database, role, port });
    }
    ({ actor, audit, seed, receiveBar, prepare } = await createCuttingFixture(owner));
  });
  afterAll(async () => {
    await owner?.end();
    await pool.end();
  });

  it.each([true, false])("corrige une sortie de 1 250,5 mm une seule fois (réception directe %s)", async directReceipt => {
    const fixture = await createCuttingFixture(owner, { directReceipt });
    const f = await fixture.receiveBar(600, 4, false, 32);
    const line = { article_id: f.raw, lot_id: f.lot, qty: 1250.5, unite: "mm",
      src_magasin_id: f.place.magasin, src_emplacement_id: f.place.emplacement };
    const request = { movement_type: "OUT" as const, lines: [line], idempotency_key: randomUUID() };
    expect(await repoPreviewMovement(request)).toMatchObject({
      can_post: false, can_draft_with_bars: true, blockers: [{ code: "MATERIAL_BAR_MOVEMENT_REQUIRED" }],
    });
    const id = (await repoCreateMovement(request, fixture.audit)).movement.id;
    const selection = (await repoGetMovement(id, pool, true))!.bar_selection!;
    expect(selection).toMatchObject({ kind: "ISSUE", quantity_mm: 1250.5 });
    const read = () => readMaterialBarInventoryTx(pool, selection.batch_id);
    const inventory = await read();
    const [bar] = inventory.bars;
    const post = { material_bars: { kind: "ISSUE" as const, expectedVersion: inventory.version,
      bars: [{ barId: bar.id, quantityMm: 1250.5, expectedVersion: bar.version }] } };
    await expect(repoPostMovement(id, {}, fixture.audit, randomUUID())).rejects.toMatchObject({ code: "MATERIAL_BAR_MOVEMENT_REQUIRED" });
    expect((await read()).version).toBe(inventory.version);
    const key = randomUUID();
    const result = await repoPostMovement(id, post, fixture.audit, key);
    await repoPostMovement(id, post, fixture.audit, key);
    expect((await read()).bars).toMatchObject([{ id: bar.id, lengthMm: 4749.5 }]);
    const correction = compensateMovementSchema.parse({ body: {
      reason: "Retour de la matière intacte", expected_posted_at: result!.movement.posted_at,
    } }).body;
    const restoreKey = randomUUID();
    const reverse = (await repoCompensateMovement(id, correction, fixture.audit, restoreKey))!;
    expect((await repoCompensateMovement(id, correction, fixture.audit, restoreKey))?.movement.id).toBe(reverse.movement.id);
    expect(reverse.movement.reversal_of_id).toBe(id);
    expect((await repoGetMovement(reverse.movement.id, pool, true))?.bar_selection).toBeUndefined();
    const inverseKey = randomUUID();
    await repoPostMovement(reverse.movement.id, {}, fixture.audit, inverseKey);
    await repoPostMovement(reverse.movement.id, {}, fixture.audit, inverseKey);
    expect((await read()).bars).toMatchObject([{ id: bar.id, lengthMm: 6000 }]);
    expect(await repoPreviewMovement({ ...request, lines: [{ ...line, qty: 6000 }] }))
      .toMatchObject({ can_draft_with_bars: true });
    const consumption = await owner.query("SELECT qty_consumed::float8 AS qty FROM public.quality_control WHERE lot_id=$1", [f.lot]);
    expect(consumption.rows).toEqual(directReceipt ? [] : [{ qty: 0 }]);
  });

  it("réceptionne deux barres sans contrôle, en écarte une, déplace sa protection puis la libère seule", async () => {
    const direct = await createCuttingFixture(owner, { directReceipt:true, bars:2 });
    const { f } = await direct.prepare(105,35,3);
    const before = await readBarIsolation(f.lot);
    const [first, second] = before.bars;
    expect(before.bars.map(b => b.code)).toEqual([f.lotCode + "-1", f.lotCode + "-2"]);
    const selection = (view: typeof before) => {
      const current = view.bars.find(bar => bar.id === second.id)!;
      return { barId:second.id, batchId:current.batchId, sourceId:current.sourceId, expectedVersion:current.version,
        expectedLotVersion:view.lot.version, idempotencyKey:randomUUID(), reason:"Doute sur la section du rond" };
    };
    const command = { ...selection(before), action:"HOLD" as const };
    const receipts = await Promise.all([1,2].map(() => postBarHold(f.lot,command,direct.audit,false)));
    expect(receipts.map(r => r.replayed).sort()).toEqual([false,true]);
    await expect(postBarHold(f.lot, {...command,idempotencyKey:randomUUID()}, direct.audit, true)).rejects.toMatchObject({code:"BAR_HOLD_CHANGED"});
    const progress=(await readWorkshopProgress(pool,[f.ofId],"STATION")).get(f.operation)
    expect(progress).toMatchObject({unit:"BLANK",target:3,remaining:3,lots:[],transfers:[]})
    expect(progress?.reservedLotStatus).toBeUndefined()
    const held = await readBarIsolation(f.lot);
    expect(held.lot.status).toBe("LIBERE");
    expect(held.bars[0].quarantine).toBeNull();
    const protection = held.bars[1].quarantine!;
    expect(protection.reason).toBe(command.reason);
    await expect(repoFindEntity("STOCK_MATERIAL_BAR", second.id)).resolves.toMatchObject({status:"QUARANTAINE"});
    await expect(repoFindEntity("STOCK_MATERIAL_BAR", first.id)).resolves.toMatchObject({status:"LIBERE"});
    await expect(findReturnBar(second.code)).rejects.toMatchObject({code:"BAR_NOT_AVAILABLE"});
    await expect(repoReleaseStockReservation(protection.id, {expected_version:protection.version,reason:"Essai de retrait"}, direct.audit, randomUUID()))
      .rejects.toMatchObject({code:"BAR_QUARANTINE_PROTECTED"});
    const inventory = await readMaterialBarInventoryTx(pool, second.batchId);
    expect(() => proposedBarInventory(inventory, { expectedVersion:inventory.version, idempotencyKey:randomUUID(), reason:"Comptage du magasin",
      bars:[{id:first.id,lengthMm:3000,allocations:[{reservationId:protection.id,quantityMm:3000}]},
        {id:second.id,lengthMm:3000,allocations:[]}]})).toThrow("quarantaine");
    const fresh = await readMaterialTx(pool,f.ofId);
    const need = fresh.needs[0];
    const candidate = need.candidates.find(c => c.lot.id === f.lot)!;
    expect(candidate.lot).toMatchObject({ available:3000, qualityAvailable:3000, dimensions:{longueur_mm:3000, diametre_mm:22} });
    expect(candidate.reasons).toEqual([]);
    await confirmOfMaterial(f.ofId, { expectedVersion:fresh.version,idempotencyKey:randomUUID(),futureSelections:[],
      selections:[{needKey:f.source,batchId:first.batchId,quantity:3000}] }, direct.audit, true);
    const both = await readBarIsolation(f.lot);
    expect(both.bars[0].holds[0]).toMatchObject({ofId:f.ofId,reservedMm:3000});
    expect(both.bars[1].holds).toEqual([]);
    const prison = await createFixturePrison(owner,f.code);
    await postBarIsolation(f.lot,{ ...selection(both), action:"ISOLATE",destinationId:prison.id },direct.audit,true);
    const isolated = await readBarIsolation(f.lot);
    const away = isolated.bars.find(bar => bar.id === second.id)!;
    expect(away).toMatchObject({ inPrison:true, quarantine:{reason:command.reason}, lengthMm:3000 });
    await expect(postBarHold(f.lot,{...selection(isolated),action:"RELEASE"},direct.audit,true)).rejects.toMatchObject({code:"BAR_IN_PRISON"});
    await postBarIsolation(f.lot,{...selection(isolated),action:"RESTORE",destinationId:second.sourceId},direct.audit,true);
    const returned = await readBarIsolation(f.lot);
    expect(returned.bars[1].quarantine).toBeTruthy();
    await postBarHold(f.lot,{...selection(returned),action:"RELEASE",reason:"Section conforme après vérification"},direct.audit,true);
    const final = await readBarIsolation(f.lot);
    expect(final.bars[1]).toMatchObject({code:second.code, lengthMm:3000, inPrison:false, quarantine:null,holds:[]});
    expect(final.bars[0].holds[0].ofId).toBe(f.ofId);
    expect(final.history.slice(0,4).map(h=>h.type)).toEqual(["BAR_RELEASED","BAR_RESTORED","BAR_ISOLATED","BAR_HELD"]);
    const available = (await readMaterialTx(pool,f.ofId)).needs[0].candidates.find(c => c.lot.id === f.lot)!;
    expect(available.lot).toMatchObject({available:3000,qualityAvailable:3000});
  });

  it("isole une barre réservée sur décision explicite et exige une sortie de Prison avant libération", async () => {
    const { f, request } = await prepare(140, 35, 4);
    await confirmOfMaterial(f.ofId, request, audit, true);
    const change = (version: string, lot_status: "QUARANTAINE" | "LIBERE") =>
      transaction(pool, tx => applyLotQualityTx(tx, f.lot, { lot_status, reason:"Contrôle de la barre", expected_updated_at:new Date(version).toISOString() }, audit, randomUUID()), true);
    const before = await readBarIsolation(f.lot);
    const origin = before.bars[0];
    const prison = await createFixturePrison(owner, f.code);
    const move = { barId:origin.id, sourceId:origin.sourceId, batchId:origin.batchId, destinationId:prison.id, action:"ISOLATE" as const,
      expectedVersion:origin.version, expectedLotVersion:before.lot.version, reason:"Diamètre à confirmer", idempotencyKey:randomUUID() };
    await expect(postBarIsolation(f.lot, move, audit, true)).rejects.toMatchObject({code:"LOT_CHANGED"});
    await change(before.lot.version, "QUARANTAINE");
    const queue = await repoWorkshopMonitor({page:1,pageSize:5,q:f.code,state:"BLOCKED"});
    expect(queue.total).toBe(1);
    expect(queue.items[0]).toMatchObject({number:"OF-"+f.code,phase:10,executionId:null,
      state:"BLOCKED",cause:"QUARANTAINE",heldLot:{id:f.lot},
      quantities:{target:4,declared:0,remaining:4,unit:"BLANK"}});
    expect((await repoWorkshopMonitor({page:1,pageSize:1})).items[0].state).toBe("BLOCKED");
    expect((await readWorkshopProgress(pool,[f.ofId],"STATION")).get(f.operation))
      .toMatchObject({reservedLotStatus:"QUARANTAINE",unit:"BLANK",target:4,remaining:4,lots:[],transfers:[]})
    const held = await readBarIsolation(f.lot);
    expect(held.bars).toHaveLength(1);
    expect(held.bars[0].holds[0]).toMatchObject({releasable:true, reservedMm:4000, ofId:f.ofId});
    move.expectedLotVersion=held.lot.version;
    await expect(postBarIsolation(f.lot,{...move,destinationId:origin.sourceId},audit,true)).rejects.toMatchObject({code:"BAR_DESTINATION"});
    await expect(postBarIsolation(f.lot,move,audit,true)).rejects.toMatchObject({code:"BAR_RESERVATION_CHANGED"});
    const {id,version}=held.bars[0].holds[0];
    const release = {id,version};
    await expect(postBarIsolation(f.lot,{...move,release},audit,false)).rejects.toMatchObject({status:403});
    await expect(postBarIsolation(f.lot,{...move,release:{id,version:version+1}},audit,true)).rejects.toMatchObject({status:409});
    const results=await Promise.all([0,1].map(() => postBarIsolation(f.lot,{...move,release},audit,true)));
    expect(results.filter(result => !result.replayed)).toHaveLength(1);
    const isolated=await readBarIsolation(f.lot);
    expect(isolated.bars).toMatchObject([{id:origin.id,sourceId:prison.id,inPrison:true,holds:[],lengthMm:6000}]);
    expect(isolated.history[0]).toMatchObject({type:"BAR_ISOLATED",ofNumber:"OF-"+f.code,reason:move.reason});
    await expect(change(isolated.lot.version,"LIBERE")).rejects.toMatchObject({code:"BAR_IN_PRISON"});
    const back=isolated.bars[0];
    await postBarIsolation(f.lot,{...move,action:"RESTORE",destinationId:origin.sourceId,sourceId:prison.id,
      expectedLotVersion:isolated.lot.version,expectedVersion:back.version,batchId:back.batchId,idempotencyKey:randomUUID()},audit,true);
    const restored=await readBarIsolation(f.lot);
    expect(restored.lot.status).toBe("QUARANTAINE");
    expect(restored.bars).toMatchObject([{id:origin.id,code:origin.code,sourceId:origin.sourceId,inPrison:false,holds:[],lengthMm:6000}]);
    await expect(change(restored.lot.version,"LIBERE")).resolves.toBe(true);
    const final=await readBarIsolation(f.lot);
    expect(final.history.slice(0,4).map(h=>h.type)).toEqual(["QUALITY_STATUS_CHANGED","BAR_RESTORED","BAR_ISOLATED","QUALITY_STATUS_CHANGED"]);
    expect((await findReturnBar(origin.code)).lengthMm).toBe(6000);
    // Exercise the real print predicate against the IN, TRANSFER, OUT, IN
    // ledger. Missing an internal arrival must fail even with a full balance.
    const intact = receiptStillIntactSql("m", "l");
    const result = await pool.query(`WITH incomplete AS (
      SELECT * FROM public.stock_movements WHERE NOT (movement_type='IN' AND doc_type IS NOT DISTINCT FROM 'STOCK_TRANSFER_INTERNAL')
    )
    SELECT ${intact} AS routed, ${intact.replace(/public\.stock_movements/g,"incomplete")} AS missing_leg
      FROM public.lots l JOIN public.stock_movement_lines ml ON ml.lot_id=l.id
      JOIN public.stock_movements m ON m.id=ml.movement_id
      WHERE l.id=$1 AND m.movement_type='IN' AND m.doc_type IS DISTINCT FROM 'STOCK_TRANSFER_INTERNAL'`,[f.lot]);
    expect(result.rows).toEqual([{routed:true,missing_leg:false}]);
    expect((await pool.query("SELECT status FROM public.stock_reservations WHERE id=$1",[id])).rows[0].status).toBe("RELEASED");
    expect((await pool.query("SELECT SUM(qty_total)::int AS mm FROM public.stock_batches WHERE lot_id=$1",[f.lot])).rows[0].mm).toBe(6000);
  });

  it.each([false, true])("renumérote uniquement le reste de coupe et conserve sa filiation (numéro déjà affecté %s)", async occupied => {
    const { f, request, batchId } = await prepare(140, 35, 4, false, true);
    const lot = f.lotCode;
    const target = await seed(140, 35);
    await confirmOfMaterial(f.ofId, request, audit, true);
    await transaction(pool, tx => confirmOfScheduleTx(tx, f.ofId, actor), true);
    const start = await repoStartExecution({ body:{ of_id:f.ofId,operation_id:f.operation,activity_code:"PRODUCTION" },
      operatorUserId:actor,idempotencyKey:randomUUID(),audit,source:"ADAPTER" });
    const current = await readMaterialTx(pool, f.ofId);
    const active = current.needs[0].reservations[0];
    const parent = current.needs[0].barInventories![batchId].bars[0];
    expect(parent.code).toBe(lot + "-12");
    const quantity = 4 * blankLength;
    const yieldCount = { good: 4, scrap: 0 };
    await debitOfMaterial(f.ofId, materialDebitSchema.parse({
      expectedVersion:current.version,idempotencyKey:randomUUID(),operationId:f.operation,pointageId:start.id,
      ...yieldCount,scrapReason:null,note:"Débit de quatre bruts avant retour.",
      sources:[{reservationId:active.id,expectedVersion:active.row_version,quantity,yield:yieldCount,
        bars:[{barId:parent.id,expectedVersion:parent.version,quantity,yield:yieldCount}]}],successorOperationId:f.turning,
    }),audit);
    const historyOrder = (await owner.query("SELECT id::int, piece_technique_id, client_id FROM ordres_fabrication WHERE id=$1",[f.ofId])).rows[0];
    expect(await lastCutMaterial(pool,historyOrder)).toBeNull();
    expect(await lastCutMaterial(pool,{...historyOrder,id:f.ofId+1})).toMatchObject({
      order_id:f.ofId,number:"OF-"+f.code,articles:[{id:f.raw}],
    });
    expect(await lastCutMaterial(pool,{...historyOrder,id:f.ofId+1,piece_technique_id:randomUUID()})).toBeNull();
    if (occupied) await owner.query("UPDATE stock_received_bar_counters SET last_number=13 WHERE lot_id=$1", [f.lot]);
    const old = await findReturnBar(lot.slice(3) + "-12");
    expect(old).toMatchObject({ barId: parent.id, code: parent.code, newLabel: true, lengthMm: 2000, lotCode: lot });
    const body = { code: old.code, barId: parent.id, batchId, expectedVersion: old.expectedVersion,
      measuredMm: old.lengthMm, destinationId: target.place.emplacement, idempotencyKey: randomUUID() };
    await expect(postBarReturn({ ...body, measuredMm: 1500 }, audit)).rejects.toMatchObject({code:"BAR_CHANGED"});
    const results = await Promise.all([postBarReturn(body,audit), postBarReturn(body,audit)]);
    expect(results.map(x => x.replayed).sort()).toEqual([false,true]);
    const code = lot + (occupied ? "-14" : "-13");
    const child = await findReturnBar(code);
    expect(child).toMatchObject({newLabel: false, lengthMm: 2000, lotCode: lot, sourceId: body.destinationId});
    expect(child.barId).not.toBe(parent.id);
    for (const result of results) expect(result).toMatchObject({bar: {id:child.barId, code, parentCode:old.code, lotId:f.lot}});
    await expect(findReturnBar(old.code)).rejects.toMatchObject({code:"BAR_NOT_FOUND"});
    await expect(postBarReturn({...body,idempotencyKey:randomUUID()},audit)).rejects.toMatchObject({code:"BAR_NOT_FOUND"});
    const history = (await readMaterialTx(pool, f.ofId)).debits!;
    expect(history[0].bars).toMatchObject([{barId:parent.id, code:parent.code,
      returned:{id:child.barId, code, lengthMm:2000, reversed:false}}]);
    expect(await previewMaterialBarCompensationTx(pool, history[0].bars[0].returned.movementId)).toBe(true);
    const scope = { actorId: actor, role: audit.user_role, moduleGranted: true };
    for (const [term, id] of [[old.code, parent.id], [code, child.barId], [code.slice(3),child.barId]]) {
      const search = await svcSearchTraceability({ ...scope, term });
      expect(search.hits[0]).toMatchObject({ type: "material_bar", id });
      const trace = await svcGetTraceabilityChain({ ...scope, seed: {type:"material_bar", id}, maxDepth: 2 });
      expect(trace.nodes).toEqual(expect.arrayContaining([
        expect.objectContaining({ type:"material_bar", id: parent.id, code:old.code, qty:0, status:"Soldée" }),
        expect.objectContaining({ type:"material_bar", id: child.barId, code, qty:2000 }),
        expect.objectContaining({ type:"of", id:String(f.ofId) }),
        expect.objectContaining({ type:"lot", id:f.lot }),
        expect.objectContaining({ type:"stock_movement", id:history[0].bars[0].returned.movementId }),
      ]));
      expect(trace.edges).toEqual(expect.arrayContaining([
        expect.objectContaining({ relation:"BAR_REMAINDER", qty:2000, unit:"mm", proof_level:"proven" }),
        expect.objectContaining({ relation:"BAR_CUT_FOR", qty:4000, unit:"mm", proof_level:"proven" }),
      ]));
    }
    const balance = (await pool.query(`SELECT sum(b.qty_total)::float8 AS total,
      (SELECT sum(remaining_length_mm)::float8 FROM stock_material_bars WHERE id IN ($2,$3)) AS bars,
      (SELECT count(*)::int FROM stock_material_bars WHERE id IN ($2,$3) AND retired_at IS NULL) AS active
      FROM stock_batches b WHERE b.lot_id=$1`,[f.lot,parent.id,child.barId])).rows[0];
    expect(balance).toEqual({total:2000, bars:2000, active:1});
  });

  it.each([42, 38])("solde la barre à %i bruts sur 43 et ne réclame que le manque hors tolérance", async good => {
    const length = 139;
    const f = await receiveBar(43, 1, false, length);
    const plan = await readMaterialTx(pool, f.ofId, "launch-quantity");
    const batchId = plan.needs[0].candidates[0].lot.batchId;
    const barId = plan.needs[0].barInventories![batchId].bars[0].id;
    await transaction(pool, async tx => {
      await tx.query("SELECT id FROM public.ordres_fabrication WHERE id=$1 FOR UPDATE", [f.ofId]);
      await saveCutPlanTx(tx, f.ofId, 43, {version:plan.version, requestId:randomUUID(),
        lines:[{needKey:f.source,purchaseBars:0,bars:[{barId,blanks:43}]}]}, audit);
    }, true);
    expect((await readMaterialTx(pool, f.ofId)).needs[0]).toMatchObject({reviewed:true,reserved:43*length});
    await transaction(pool, tx => confirmOfScheduleTx(tx, f.ofId, actor), true);
    const started = await repoStartExecution({body:{of_id:f.ofId,operation_id:f.operation,activity_code:"PRODUCTION"},
      operatorUserId:actor,idempotencyKey:randomUUID(),audit,source:"ADAPTER"});
    const current = await readMaterialTx(pool, f.ofId);
    const active = current.needs[0].reservations[0];
    const bar = current.needs[0].barInventories![batchId].bars[0];
    const quantity = good * length;
    const discardedQuantity = stockLength - quantity;
    await debitOfMaterial(f.ofId, materialDebitSchema.parse({
      expectedVersion:current.version,idempotencyKey:randomUUID(),operationId:f.operation,pointageId:started.id,
      good, scrap:0, scrapReason:null, note:"Solde de barre de recette", successorOperationId:f.turning,
      sources:[{reservationId:active.id,expectedVersion:active.row_version,quantity,yield:{good,scrap:0},
        bars:[{barId:bar.id,expectedVersion:bar.version,quantity,yield:{good,scrap:0},
          barClosure:{discardedQuantity,acknowledgedLargeRemainder:discardedQuantity>=150}}]}],
    }),audit);
    const need = (await readMaterialTx(pool, f.ofId)).needs[0];
    expect(need.consumed).toBe(stockLength);
    expect(need.shortfallAccepted).toBe(good === 42);
    const revision = (await pool.query<OfRevisionRow>(
      "SELECT * FROM public.of_revisions WHERE of_id=$1 AND statut='ACTIVE'", [f.ofId])).rows[0];
    const { evidence } = await readOfDocumentTechnical(pool, f.ofId, revision);
    expect(evidence.debits).toMatchObject([{ actual: stockLength, cut: quantity, discarded: discardedQuantity }]);
    const chain = await svcGetTraceabilityChain({ actorId: actor, role: audit.user_role, moduleGranted: true,
      seed: {type:"material_bar", id:bar.id}, maxDepth: 2 });
    expect(chain.edges.filter(edge => edge.relation === "BAR_CUT_FOR")).toMatchObject([{
      qty: stockLength, unit:"mm", meta: { cut_mm: quantity, discarded_mm: discardedQuantity },
    }]);
    expect(need.missing).toBe(good === 42 ? 0 : (43-good)*length);
    const ready = await readOperationReadinessTx(pool,f.ofId);
    const cut = ready.operations.find(o=>o.id===f.operation)!;
    expect(cut.availableQuantity).toBe(0);
    if (good === 38) {
      expect(cut.blockers.map(b=>b.code)).toContain("QUANTITY_UNAVAILABLE");
      return;
    }
    expect(cut.blockers.map(b=>b.code)).toEqual(["QUANTITY_COMPLETE"]);
    const finish=finishOperationPreviewSchema.parse({body:{of_id:f.ofId,operation_id:f.operation,
      stop_active_segment:true,complete_operation:true}}).body;
    const preview=await repoPreviewFinishOperation({body:finish,operatorUserId:actor});
    expect(preview.already_declared.qty_good).toBe(42);
    await repoFinishOperation({body:{...finish,preview_hash:preview.preview_hash},operatorUserId:actor,
      idempotencyKey:randomUUID(),actorRole:audit.user_role,audit});
    const next=(await readOperationReadinessTx(pool,f.ofId)).operations.find(o=>o.id===f.turning);
    expect(next).toMatchObject({canStart:true,availableQuantity:42});
  });

  it("annule un OF sans perdre la barre réservée et conserve le stock si le planning bloque", async () => {
    const { f, request, batchId } = await prepare(140, 35, 4);
    const { reservedIds } = await confirmOfMaterial(f.ofId, request, audit, false);
    expect(reservedIds).toHaveLength(1);
    const cancel = () => repoUpdateOrdreFabrication({ id: f.ofId, patch: { statut: "ANNULE" }, audit });
    const readStock = async () => (await pool.query(`
      SELECT o.statut, r.status, r.qty_consumed::float8 AS consumed, b.qty_total::float8 AS total,
        b.qty_reserved::float8 AS reserved, h.remaining_length_mm::float8 AS held
      FROM public.stock_reservations r JOIN public.ordres_fabrication o ON o.id=r.of_id
      JOIN public.stock_batches b ON b.id=r.stock_batch_id
      JOIN public.stock_material_bar_reservations h ON h.reservation_id=r.id
      WHERE r.id=$1 AND b.id=$2`, [reservedIds[0], batchId])).rows[0];
    await expect(cancel()).rejects.toMatchObject({ code: "OF_CANCELLATION_COMMITMENTS", message: expect.stringContaining("planning") });
    expect(await readStock()).toMatchObject({ statut: "BROUILLON", status: "ACTIVE", total: stockLength, reserved: 4000, held: 4000 });
    await owner.query("UPDATE public.planning_events SET status='CANCELLED', archived_at=now(), archived_by=$2 WHERE of_id=$1", [f.ofId, actor]);
    await owner.query("UPDATE public.stock_reservations SET qty_prepared=1000 WHERE id=$1", [reservedIds[0]]);
    await expect(cancel()).rejects.toMatchObject({ code: "OF_CANCELLATION_COMMITMENTS", message: expect.stringContaining("préparée") });
    expect(await readStock()).toMatchObject({ statut: "BROUILLON", status: "ACTIVE", reserved: 4000, held: 4000 });
    await owner.query("UPDATE public.stock_reservations SET qty_prepared=0 WHERE id=$1", [reservedIds[0]]);
    await cancel();
    expect(await readStock()).toEqual({ statut: "ANNULE", status: "RELEASED", consumed: 0, total: stockLength, reserved: 0, held: 0 });
    await expect(transaction(pool, tx => assertMaterialReservationOriginTx(tx, f.ofId, undefined, f.lot, f.raw), false))
      .rejects.toMatchObject({ code: "MATERIAL_OF_CLOSED" });
  }, 45_000);

  it("exige la confirmation du débit partiel avant de démarrer sur trois bruts réservés", async () => {
    const { f, request } = await prepare(140, 35, 4);
    request.selections[0].quantity = 3 * blankLength;
    const partial = await confirmOfMaterial(f.ofId, request, audit, false);
    expect(partial.reservedIds).toHaveLength(1);
    await transaction(pool, tx => confirmOfScheduleTx(tx, f.ofId, actor), true);
    const ready = await readOperationReadinessTx(pool, f.ofId);
    const cut = ready.operations.find(o => o.id === f.operation)!;
    expect(cut).toMatchObject({ targetQuantity: 4, availableQuantity: 3, canStart: true });
    expect(cut.warnings).toEqual(expect.arrayContaining([expect.objectContaining({ code: "BLANK_SHORTFALL" })]));
    await expect(repoStartExecution({ body: { of_id: f.ofId, operation_id: f.operation, activity_code: "PRODUCTION" },
      operatorUserId: actor, idempotencyKey: randomUUID(), audit, source: "ADAPTER" }))
      .rejects.toMatchObject({ code: "OPERATION_WARNINGS_REQUIRED" });
    const execution = await repoStartExecution({
      body: { of_id: f.ofId, operation_id: f.operation, activity_code: "PRODUCTION",
        expected_readiness_version: ready.version, acknowledged_warning_codes: cut.warnings.map(warning => warning.code) },
      operatorUserId: actor, idempotencyKey: randomUUID(), audit, source: "ADAPTER",
    });
    expect(execution.id).toBeTruthy();
    const current = await readMaterialTx(pool, f.ofId);
    const need = current.needs[0], reservation = need.reservations[0];
    const bar = need.barInventories![reservation.stock_batch_id!].bars[0];
    const command = (good: number) => materialDebitSchema.parse({
      expectedVersion: current.version, idempotencyKey: randomUUID(), operationId: f.operation, pointageId: execution.id,
      good, scrap: 0, scrapReason: null, note: "Recette de débit partiel", varianceReason: "Recette de la limite en débit partiel", successorOperationId: f.turning,
      sources: [{ reservationId: reservation.id, expectedVersion: reservation.row_version, quantity: 3000, yield: { good, scrap: 0 },
        bars: [{ barId: bar.id, expectedVersion: bar.version, quantity: 3000, yield: { good, scrap: 0 } }] }],
    });
    await expect(debitOfMaterial(f.ofId, command(4), audit)).rejects.toMatchObject({ code: "MATERIAL_DEBIT_QUANTITY_EXCEEDED" });
    expect((await readMaterialTx(pool, f.ofId)).needs[0]).toMatchObject({ reserved: 3000, consumed: 0, missing: 1000 });
    const allowed = command(3);
    const debit = await debitOfMaterial(f.ofId, allowed, audit);
    expect((await debitOfMaterial(f.ofId, allowed, audit)).debitId).toBe(debit.debitId);
    const after = await readMaterialTx(pool, f.ofId);
    expect(after.needs[0]).toMatchObject({ consumed: 3000, missing: 1000 });
    expect(after.debits).toHaveLength(1);
    const operations = (await readOperationReadinessTx(pool, f.ofId)).operations;
    expect(operations.find(o => o.id === f.operation)).toMatchObject({ remainingQuantity: 1, availableQuantity: 0 });
    expect(operations.find(o => o.id === f.turning)?.availableQuantity).toBe(105);
    const monitor=await repoWorkshopMonitor({page:1,pageSize:10,q:f.code,state:"RUNNING"});
    expect(monitor.items).toHaveLength(1);
    expect(monitor.items[0].quantities).toMatchObject({target:4,declared:3,good:3,scrap:0,remaining:1,potentialPieces:105});
    expect((await readWorkshopProgress(pool,[f.ofId],"STATION")).get(f.operation))
      .toMatchObject({unit:"BLANK",target:4,remaining:1,lots:[],transfers:[]})
  }, 45_000);

  it("affecte la tablette avant le premier PIN, ferme sa session au changement et conserve le pointage", async () => {
    const id=randomUUID(), machine=randomUUID()
    const base={operator_home:null,assignment_mode:"MOBILE",machine_id:null} as const
    const cut={...base,operator_home:"CUTTING"} as const
    const fixed={operator_home:"WORKSHOP",assignment_mode:"FIXED",machine_id:machine} as const
    const assign=(patch:typeof fixed | typeof cut,expected:typeof base|typeof cut,home:"FIXED"|"CUTTING")=>
      repoUpdateDevice({id,actorUserId:actor,assignment:{home,machine_id:patch.machine_id,expected},patch})
    await expect(assign(fixed,base,"FIXED")).rejects.toMatchObject({code:"STATION_MACHINE_UNAVAILABLE"})
    expect(await repoFindDeviceById(id)).toBeNull()
    const tablet=await assign(cut,base,"CUTTING")
    expect(tablet).toMatchObject({...cut,id,status:"ACTIVE"})
    await owner.query(`INSERT INTO public.machines(id,code,name,type,status,is_available,machine_family_code,created_by,updated_by)
      VALUES($1,$2,'Affectation de recette','MILLING','ACTIVE',true,'F',$3,$3)`,[machine,`QA-PIN-${machine.slice(0,8)}`,actor])
    const f=await seed(140,35)
    const point=(await owner.query(`INSERT INTO production_pointages(of_id,operation_id,operator_user_id,time_type,activity_code,start_ts,created_by,updated_by)
      VALUES($1,$2,$3,'OPERATEUR','PRODUCTION',clock_timestamp(),$3,$3) RETURNING id`,[f.ofId,f.operation,actor])).rows[0]
    const open=()=>repoOpenSession({device:tablet,user_id:actor,machine_id:null,identification_method:"SSO",app_version:"APK recette"})
    const {session}=await open()
    const current=await assign(fixed,cut,"FIXED")
    expect(current).toMatchObject({...fixed,last_seen_app_version:"APK recette"})
    await expect(open()).rejects.toMatchObject({code:"STATION_ASSIGNMENT_CHANGED"})
    await expect(assign(cut,base,"CUTTING")).rejects.toMatchObject({code:"STATION_ASSIGNMENT_CHANGED"})
    expect((await owner.query("SELECT state,close_reason FROM operator_device_sessions WHERE id=$1",[session.id])).rows[0])
      .toEqual({state:"CLOSED",close_reason:"DEVICE_REASSIGNED"})
    const live=await repoOpenSession({device:current,user_id:actor,machine_id:machine,identification_method:"SSO"})
    await assign(fixed,cut,"FIXED")
    expect((await owner.query("SELECT state,machine_id FROM operator_device_sessions WHERE id=$1",[live.session.id])).rows[0])
      .toEqual({state:"ACTIVE",machine_id:machine})
    expect((await owner.query("SELECT status FROM production_pointages WHERE id=$1",[point.id])).rows[0].status).toBe("RUNNING")
  },30_000)

  it("retrouve une seule phase par chacun de ses opérateurs et postes, sans compter deux fois la production", async () => {
    const { f, request } = await prepare(140, 35, 4)
    await confirmOfMaterial(f.ofId, request, audit, true)
    await transaction(pool, tx=>confirmOfScheduleTx(tx,f.ofId,actor),true)
    const second = (await createCuttingFixture(owner)).actor
    const names = (await owner.query("SELECT username FROM users WHERE id=$1",[actor])).rows[0]
    const machines = [randomUUID(),randomUUID()]
    const points: string[]=[]
    for(const [i,user] of [actor,second].entries()) {
      await owner.query(`INSERT INTO public.machines(id,code,name,type,status,is_available,machine_family_code,workshop_zone,created_by,updated_by)
        VALUES($1,$2,'Machine de recette','MILLING','ACTIVE',true,'F',$3,$4,$4)`,
        [machines[i],`QA-TEAM-${machines[i].slice(0,8)}`,`ATELIER-${i}`,user])
      const row = await owner.query(`INSERT INTO production_pointages(of_id,operation_id,operator_user_id,machine_id,time_type,activity_code,start_ts,created_by,updated_by)
        VALUES($1,$2,$3,$4,'OPERATEUR','PRODUCTION',clock_timestamp(),$3,$3) RETURNING id`,[f.ofId,f.operation,user,machines[i]])
      points.push(row.rows[0].id)
    }
    const filters = {page:1,pageSize:5,q:names.username,station:"M:"+machines[0],workshop:"ATELIER-0"}
    const board = await repoWorkshopMonitor(filters)
    expect(board.items).toHaveLength(1)
    expect(board.counts.RUNNING).toBe(1)
    expect(board.items[0].executionId).toBe(points[1])
    expect(board.items[0].workers.map(worker=>worker.id)).toEqual(points)
    expect(board.items[0].quantities).toMatchObject({target:4,declared:0,remaining:4})
    expect(board.stations).toEqual(expect.arrayContaining(machines.map((id,i)=>expect.objectContaining({id:"M:"+id,workshop:"ATELIER-"+i}))))
    expect((await repoWorkshopMonitor({...filters,workshop:"ATELIER-1"})).items).toHaveLength(0)
    expect((await repoWorkshopMonitor({...filters,station:"M:"+machines[1],workshop:"ATELIER-1",q:f.code})).total).toBe(1)
  },45_000)

  it("pointe plusieurs OF, refuse un doublon et reprend une découpe terminée sans déclaration", async () => {
    const machine=randomUUID();
    await owner.query(`INSERT INTO public.machines(id,code,name,type,status,is_available,machine_family_code,created_by,updated_by)
      VALUES($1,$2,'Machine de recette','MILLING','ACTIVE',true,'F',$3,$3)`,[machine,`QA-OF-${machine.slice(0,8)}`,actor]);
    const start = async (activity="PRODUCTION") => {
      const { f, request } = await prepare(140, 35, 4);
      await confirmOfMaterial(f.ofId,request,audit,true);
      await transaction(pool, tx=>confirmOfScheduleTx(tx,f.ofId,actor),true);
      await owner.query("UPDATE of_operations SET machine_id=$2 WHERE id=$1",[f.operation,machine]);
      const body = {of_id:f.ofId,operation_id:f.operation,activity_code:activity,machine_id:machine};
      const pointage = await repoStartExecution({body,operatorUserId:actor,idempotencyKey:randomUUID(),audit,source:"ADAPTER"});
      return {f,body,pointage};
    };
    const a = await start(), b = await start("SETUP"), c = await start("CONTROL");
    const otherActor=(await owner.query("SELECT id FROM users WHERE id<>$1 AND status='Active' LIMIT 1",[actor])).rows[0].id;
    const other=await seed(140,35);
    await expect(owner.query(`INSERT INTO production_pointages(of_id,operation_id,operator_user_id,machine_id,time_type,activity_code,start_ts,created_by,updated_by)
      VALUES($1,$2,$3,$4,'OPERATEUR','PRODUCTION',now(),$3,$3)`,[other.ofId,other.operation,otherActor,machine]))
      .rejects.toMatchObject({code:"23P01",constraint:"production_pointages_machine_operator_no_overlap"});
    const active = async () => (await pool.query("SELECT id FROM production_pointages WHERE operator_user_id=$1 AND status='RUNNING'",[actor])).rows.map(r=>r.id);
    expect(await active()).toEqual(expect.arrayContaining([a.pointage.id,b.pointage.id,c.pointage.id]));
    await expect(repoStartExecution({body:b.body,operatorUserId:actor,idempotencyKey:randomUUID(),audit,source:"ADAPTER"}))
      .rejects.toMatchObject({status:409});
    const finish=finishOperationPreviewSchema.parse({body:{...a.body,stop_active_segment:true,complete_operation:true}}).body;
    await expect(repoPreviewFinishOperation({body:finish,operatorUserId:actor})).rejects.toMatchObject({code:"CUTTING_QUANTITY_REQUIRED"});
    expect(await active()).toContain(a.pointage.id);
    // Simulate the old empty finish without creating material or quantity evidence.
    await owner.query("UPDATE production_pointages SET end_ts=now(),status='DONE' WHERE id=$1",[a.pointage.id]);
    await owner.query("UPDATE of_operations SET status='DONE',ended_at=now() WHERE id=$1",[a.f.operation]);
    const ready=await readOperationReadinessTx(pool,a.f.ofId);
    expect(ready.operations.find(o=>o.id===a.f.operation)).toMatchObject({canReopenEmpty:true,canStart:false});
    const body={...a.body,reopen_empty_operation:true,expected_readiness_version:ready.version};
    const key=randomUUID();
    const restart=()=>repoStartExecution({body,operatorUserId:actor,idempotencyKey:key,audit,source:"ADAPTER"});
    const resumed=await restart();
    expect((await restart()).id).toBe(resumed.id);
    expect((await pool.query("SELECT status,ended_at FROM of_operations WHERE id=$1",[a.f.operation])).rows[0])
      .toEqual({status:"RUNNING",ended_at:null});
    expect(await active()).toEqual(expect.arrayContaining([resumed.id,b.pointage.id,c.pointage.id]));
    expect((await pool.query("SELECT 1 FROM production_quantity_declarations WHERE operation_id=$1",[a.f.operation])).rowCount).toBe(0);
    await repoTransitionSegment({id:b.pointage.id,kind:"PAUSE",body:{},audit,actorRole:audit.user_role,idempotencyKey:randomUUID()});
    expect(await active()).not.toContain(b.pointage.id);
    const incident=await repoTransitionSegment({id:c.pointage.id,kind:"INCIDENT",body:{activity_code:"WAIT_MATERIAL",
      reason:"Attente de la matière de recette",stops_machine:false},audit,actorRole:audit.user_role,idempotencyKey:randomUUID()});
    const resumedB=await repoTransitionSegment({id:b.pointage.id,kind:"RESUME",body:{activity_code:"PRODUCTION"},audit,
      actorRole:audit.user_role,idempotencyKey:randomUUID()});
    expect(await active()).toEqual(expect.arrayContaining([resumed.id,resumedB.id,incident.id]));
  }, 45_000);

  it("démarre le fraisage à 100 bruts sur 200 pendant la découpe et plafonne chaque déclaration aux transferts réels", async () => {
    const mill = await createCuttingFixture(owner);
    const {f,request,batchId} = await prepare(200, 1, 200, true, false, 30);
    await confirmOfMaterial(f.ofId, request, audit, true);
    await transaction(pool, tx => confirmOfScheduleTx(tx, f.ofId, actor), true);
    const first = await repoStartExecution({body:{of_id:f.ofId, operation_id:f.operation, activity_code:"PRODUCTION"},
      operatorUserId:actor, idempotencyKey:randomUUID(), audit, source:"ADAPTER"});
    const cut = async (good: number, reviewedVersion?: string) => {
      const current = await readMaterialTx(pool, f.ofId);
      const active = current.needs[0].reservations.find(item => item.status==="ACTIVE")!;
      const bar = current.needs[0].barInventories![batchId].bars[0];
      const qty = 30 * good;
      const body = materialDebitSchema.parse({
        expectedVersion:reviewedVersion ?? current.version, idempotencyKey:randomUUID(), operationId:f.operation, pointageId:first.id,
        good, scrap:0, scrapReason:null, note:"Bruts transmis en cours de découpe au fraisage.",
        sources:[{reservationId:active.id, expectedVersion:active.row_version, quantity:qty, yield:{good,scrap:0},
          bars:[{barId:bar.id, expectedVersion:bar.version, quantity:qty, yield:{good,scrap:0}}]}],
        successorOperationId:f.milling,
      });
      const result = await debitOfMaterial(f.ofId, body, audit);
      expect((await debitOfMaterial(f.ofId, body, audit)).debitId).toBe(result.debitId);
    };
    const read = async () => {
      const state=await readOperationReadinessTx(pool, f.ofId);
      return { machine:state.operations.find(op=>op.id===f.milling)!, saw:state.operations.find(op=>op.id===f.operation)!, version:state.version };
    };
    const post = async (operation_id:string, qty_good:number, complete:boolean, user:AuditContext) => {
      const body=finishOperationPreviewSchema.parse({body:{of_id:f.ofId, operation_id, qty_good,
        complete_operation:complete,stop_active_segment:complete}}).body;
      const preview=await repoPreviewFinishOperation({body,operatorUserId:user.user_id!});
      return repoFinishOperation({body:{...body,preview_hash:preview.preview_hash},operatorUserId:user.user_id!,
        idempotencyKey:randomUUID(), actorRole:user.user_role, audit:user});
    };
    const firstView = await readMaterialTx(pool, f.ofId);
    await cut(100);
    const secondView = await readMaterialTx(pool, f.ofId);
    const debitVersion = (review: typeof firstView) => review.debitVersions?.[f.operation] ?? review.version;
    expect(debitVersion(secondView)).not.toBe(debitVersion(firstView));
    const {machine, saw, version} = await read();
    expect(saw).toMatchObject({status:"RUNNING",processedQuantity:100,remainingQuantity:100});
    expect(machine).toMatchObject({canStart:true, availableQuantity:100, declarableQuantity:100, blockers:[]});
    expect(machine.warnings.map(item=>item.code)).toContain("PREDECESSOR_PARTIAL:"+f.operation);
    const second = await repoStartExecution({body:{of_id:f.ofId,operation_id:f.milling!,activity_code:"PRODUCTION",
      expected_readiness_version:version,acknowledged_warning_codes:machine.warnings.map(item=>item.code)},
      operatorUserId:mill.actor, idempotencyKey:randomUUID(), audit:mill.audit, source:"ADAPTER"});
    const segments = (await pool.query("SELECT id,operator_user_id FROM public.production_pointages WHERE of_id=$1 AND status='RUNNING'", [f.ofId])).rows;
    expect(segments).toHaveLength(2);
    expect(segments.map(row=>row.id)).toEqual(expect.arrayContaining([first.id,second.id]));
    expect(new Set(segments.map(row=>row.operator_user_id)).size).toBe(2);
    await expect(post(f.milling!,101,false,mill.audit)).rejects.toMatchObject({code:"OPERATION_QUANTITY_UNAVAILABLE"});
    await post(f.milling!,100,false,mill.audit);
    expect((await read()).machine).toMatchObject({status:"RUNNING",processedQuantity:100,availableQuantity:0});
    await expect(post(f.milling!,1,false,mill.audit)).rejects.toMatchObject({code:"OPERATION_QUANTITY_UNAVAILABLE"});
    const nextView = await readMaterialTx(pool, f.ofId);
    expect(nextView.version).not.toBe(secondView.version);
    await expect(cut(100, debitVersion(firstView))).rejects.toMatchObject({code:"MATERIAL_COVERAGE_CHANGED"});
    await cut(100, debitVersion(secondView));
    expect((await read()).machine).toMatchObject({status:"RUNNING",processedQuantity:100,availableQuantity:100});
    await post(f.operation,0,true,audit);
    await post(f.milling!,100,true,mill.audit);
    const after=await read();
    expect(after.saw).toMatchObject({status:"DONE",processedQuantity:200});
    expect(after.machine).toMatchObject({status:"DONE",processedQuantity:200});
    expect((await pool.query("SELECT released_quantity::int AS q FROM public.production_transfer_batches WHERE operation_id=$1 AND successor_operation_id=$2",[f.operation,f.milling])).rows).toEqual([{q:100},{q:100}]);
    expect((await readMaterialTx(pool,f.ofId)).needs[0].consumed).toBe(6000);
  }, 60000);

  it("démarre le tournage sans confirmation après 64 bonnes et 1 rebut de fraisage sur 65", async()=>{
    const {f,request,batchId}=await prepare(65,65,1,true);
    await confirmOfMaterial(f.ofId,request,audit,true);
    await transaction(pool, tx=>confirmOfScheduleTx(tx,f.ofId,actor),true);
    const start=(operation_id:string)=>repoStartExecution({
      body:{of_id:f.ofId,operation_id,activity_code:"PRODUCTION"},operatorUserId:actor,idempotencyKey:randomUUID(),audit,source:"ADAPTER"});
    const finish=async(operation_id:string,qty_good=0,qty_scrap=0)=>{
      const body=finishOperationPreviewSchema.parse({body:{of_id:f.ofId,operation_id,qty_good,qty_scrap,
        scrap_reason_code:qty_scrap?"COTES_HORS_TOLERANCE":null,complete_operation:true}}).body;
      const preview=await repoPreviewFinishOperation({body,operatorUserId:actor});
      await repoFinishOperation({body:{...body,preview_hash:preview.preview_hash},operatorUserId:actor,
        idempotencyKey:randomUUID(),actorRole:audit.user_role,audit});
    };
    const cut=await start(f.operation);
    const current=await readMaterialTx(pool,f.ofId);
    const active=current.needs[0].reservations[0];
    const bar=current.needs[0].barInventories![batchId].bars[0];
    await debitOfMaterial(f.ofId,materialDebitSchema.parse({
      expectedVersion:current.version,idempotencyKey:randomUUID(),operationId:f.operation,pointageId:cut.id,good:1,scrap:0,scrapReason:null,note:"Débit de la barre à fraiser.",
      sources:[{reservationId:active.id,expectedVersion:active.row_version,quantity:blankLength,
        yield:{good:1,scrap:0},bars:[{barId:bar.id,expectedVersion:bar.version,quantity:blankLength,yield:{good:1,scrap:0}}]}],
      successorOperationId:f.milling,
    }),audit);
    await finish(f.operation);
    await start(f.milling!);
    await finish(f.milling!,64,1);
    const next=(await readOperationReadinessTx(pool,f.ofId)).operations.find(o=>o.id===f.turning);
    expect(next).toMatchObject({canStart:true,warnings:[],availableQuantity:64,declarableQuantity:64});
    await start(f.turning);
    await expect(finish(f.turning,65)).rejects.toMatchObject({code:"OPERATION_QUANTITY_UNAVAILABLE"});
    await finish(f.turning,64);
    expect((await pool.query("SELECT good::int,scrap::int FROM production_operation_quantities WHERE operation_id=$1",[f.milling])).rows[0])
      .toEqual({good:64,scrap:1});
  },45_000);

  it.each([[140, 35, 4, 0, 140], [5, 35, 1, 0, 5], [50, 200, 1, 0, 55], [140, 35, 4, 1, 105]])(
    "OF de %i pièces à %i par brut, débit de %i dont %i rebuté, plafond %i", async (finished, perBlank, blanks, scrap, ceiling) => {
      const good = blanks - scrap;
      const { f, request, batchId } = await prepare(finished, perBlank, blanks);
      const held=await confirmOfMaterial(f.ofId,request,audit,true);
      expect(held.reservedIds).toHaveLength(1);
      expect((await confirmOfMaterial(f.ofId,request,audit,true)).reservedIds).toEqual(held.reservedIds);
      expect(held.materialNeedIds).toHaveLength(0);
      expect(await transaction(pool, tx=>confirmOfScheduleTx(tx,f.ofId,actor),true)).toEqual({kind:"CONFIRMED"});
      const ready=await readOperationReadinessTx(pool,f.ofId);
      const cutting=ready.operations.find(o=>o.id===f.operation)!;
      expect(cutting).toMatchObject({targetQuantity:blanks,availableQuantity:blanks,canStart:true,blockers:[]});
      const planned=await readPhysicalPhaseQuantities(pool,[f.ofId, f.ofId]);
      expect(planned.get(f.operation)).toEqual({target:blanks,blank:true});
      expect(planned.get(f.turning)).toEqual({target:finished,blank:false});
      expect(ready.operations.find(o=>o.id===f.turning)?.availableQuantity).toBe(0);
      const started=await repoStartExecution({body:{of_id:f.ofId,operation_id:f.operation,activity_code:"PRODUCTION"},
        operatorUserId:actor,idempotencyKey:randomUUID(),audit,source:"ADAPTER"});
      const current=await readMaterialTx(pool,f.ofId);
      const active=current.needs[0].reservations[0];
      const bar=current.needs[0].barInventories![batchId].bars[0];
      const command=materialDebitSchema.parse({
        expectedVersion:current.version,idempotencyKey:randomUUID(),operationId:f.operation,pointageId:started.id,
        good,scrap,scrapReason:scrap ? "DEFAUT_MATIERE" : null,note:"Débit réel de bruts de recette pour le tournage.",
        sources:[{reservationId:active.id,expectedVersion:active.row_version,quantity:blanks*blankLength,
          yield:{good,scrap},bars:[{barId:bar.id,expectedVersion:bar.version,quantity:blanks*blankLength,
            yield:{good,scrap}}]}],successorOperationId:blanks > 1 ? null : f.turning,
      });
      const debit=await debitOfMaterial(f.ofId,command,audit);
      expect((await debitOfMaterial(f.ofId,command,audit)).debitId).toBe(debit.debitId);
      if (blanks > 1) {
        const downstream = async () => (await readOperationReadinessTx(pool, f.ofId)).operations.find(o => o.id === f.turning)!;
        expect(await downstream()).toMatchObject({ canStart: false, availableQuantity: 0 });
        const transfer = async (quantity: number) => commandMaterialTransfer(f.ofId, {
          expectedVersion: (await readMaterialTx(pool, f.ofId)).version, idempotencyKey: randomUUID(),
          debitId: debit.debitId, successorOperationId: f.turning, quantity,
          action: "RELEASE", reason: "Transfert partiel vers le tournage de recette.",
        }, audit);
        await transfer(1);
        const firstTransfer=await repoWorkshopMonitor({page:1,pageSize:5,q:f.code});
        expect(firstTransfer.items[0].quantities?.transfers).toEqual([{phase:20,sent:1,released:1,resulting:perBlank}]);
        expect(await downstream()).toMatchObject({ canStart: true, availableQuantity: perBlank, declarableQuantity: perBlank });
        await expect(transfer(good)).rejects.toMatchObject({ code: "MATERIAL_TRANSFER_QUANTITY_EXCEEDED" });
        await transfer(good - 1);
      }
      const finish=finishOperationPreviewSchema.parse({body:{of_id:f.ofId,operation_id:f.operation,
        stop_active_segment:true,complete_operation:true}}).body;
      const preview=await repoPreviewFinishOperation({body:finish,operatorUserId:actor});
      expect(preview).toMatchObject({remaining_after:0,already_declared:{qty_good:good,qty_scrap:scrap},final_operation:false});
      const done=await repoFinishOperation({body:{...finish,preview_hash:preview.preview_hash},operatorUserId:actor,
        idempotencyKey:randomUUID(),actorRole:audit.user_role,audit});
      expect(done).toMatchObject({declaration_id:null,operation_status:"DONE"});
      const board=await repoWorkshopMonitor({page:1,pageSize:10,q:f.code});
      expect(board.total).toBe(1);
      expect(board.items[0]).toMatchObject({executionId:started.id,number:"OF-"+f.code,phase:10,orderTarget:finished,
        quantities:{unit:"BLANK",target:blanks,declared:blanks,good,scrap,remaining:0,potentialPieces:good*perBlank,
          transfers:[{phase:20,sent:good,released:good,resulting:good*perBlank}],lots:[{id:f.lot}]}})
      const after=await readOperationReadinessTx(pool,f.ofId);
      const turning=after.operations.find(o=>o.id===f.turning)!;
      expect(turning.warnings).toEqual([]);
      expect(after.operations.find(o=>o.id===f.operation)?.canReopenEmpty).toBe(false);
      expect(turning).toMatchObject({targetQuantity:finished,availableQuantity:Math.min(finished, good*perBlank),declarableQuantity:ceiling,canStart:true});
      const record=(await pool.query(`SELECT o.quantite_bonne::float8 AS finished, o.quantite_rebut::float8 AS scrap,
        b.remaining_length_mm::float8 AS remaining, r.qty_consumed::float8 AS consumed,
        (SELECT sum(released_quantity)::float8 FROM public.production_transfer_batches WHERE operation_id=$4) AS transferred,
        (SELECT count(*)::int FROM public.production_material_debits WHERE of_id=o.id) AS debits,
        (SELECT count(*)::int FROM public.of_receipts WHERE of_id=o.id) AS receipts
        FROM public.ordres_fabrication o JOIN public.stock_material_bars b ON b.id=$2
        JOIN public.stock_reservations r ON r.id=$3 WHERE o.id=$1`,[f.ofId,bar.id,active.id,f.operation])).rows[0];
      expect(record).toEqual({finished:0,scrap:0,remaining:stockLength-blanks*blankLength,consumed:blanks*blankLength,
        transferred:good,debits:1,receipts:0});
      console.info(JSON.stringify({finished,perBlank,blanks,quantityKind:cutting.quantityKind,turningAvailable:turning.availableQuantity,
        turningCeiling:turning.declarableQuantity,record}));
    },45_000,
  );
});
