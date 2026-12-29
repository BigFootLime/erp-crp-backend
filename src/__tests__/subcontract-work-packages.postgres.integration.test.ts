import { repoFetchNeighborsBatched } from "../module/traceability/repository/traceability-neighbors.repository";
import { svcGetTraceabilityChain, svcSearchTraceability } from "../module/traceability/services/traceability-360.service";
import { svcGetAsbuiltPreview, svcGenerateAsbuiltPack, svcResolveAsbuiltDocument } from "../module/asbuilt/services/asbuilt.service";
import { assertLotNotIsolated } from "../module/stock/repository/bar-release-guard";
import { repoCreateDerogation, repoTransitionDerogation } from "../module/qualite/repository/quality-360.repository";
import { repoCreateNonConformityDisposition, repoGetNonConformity, repoPatchNonConformity, repoUpdateNonConformityStatus } from "../module/qualite/repository/qualite.repository";
import { randomUUID } from "node:crypto";
import { assertReceiptReleaseAvailable, lockReceiptReleaseScope } from "../module/receptions/repository/receipt-quality-release.repository";
import { createFixturePrison, transaction } from "./fixtures/cutting-yield.fixture";
import { subcontractRouteFixture } from "./fixtures/subcontract-route.fixture";
import pool from "../config/database";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { hydrateExternalPlanning } from "../module/planning/repository/planning-external.repository";
import type { CentralTask } from "../module/planning/types/planning-central.types";
import { readProcessingLine } from "../module/receptions/repository/receipt-processing.repository";
import { readReceiptReturnControl,recordReceiptReturnControl } from "../module/receptions/repository/receipt-return-control.repository";
import { recordSupplierSubcontractControl } from "../module/receptions/repository/receipt-subcontract-supplier.repository";
import { supplierSubcontractReturnControlSchema } from "../module/receptions/validators/receipt-processing.validators";
import { bindReceiptSubcontract, readReceiptSubcontract } from "../module/receptions/repository/receipt-subcontract.repository";
import { transferSubcontractReturn } from "../module/subcontract/subcontract-flow.service";
import { readSubcontractFlows } from "../module/subcontract/subcontract-flow.repository";
import { errorHandler } from "../middlewares/errorHandler";

const integrationUrl = process.env.SUBCONTRACT_WORK_PACKAGES_TEST_DATABASE_URL;
const target = new URL(integrationUrl || "http://disabled");
const authorized = process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_EMAIL_SINK === "1"
  && process.env.CERP_E2E_MANAGED_STACK === "1" && target.port === process.env.CERP_E2E_DB_PORT
  && target.hostname === "127.0.0.1" && Number(target.port)>=49152 && target.pathname === "/cerp_test"
  && ["cerp_e2e","cerp_machining_owner"].includes(target.username)
  && target.protocol === "postgresql:" && !target.search && !target.hash && integrationUrl === process.env.DATABASE_URL;
const suite = integrationUrl ? describe : describe.skip;

// Use an already migrated, synthetic instance. Never drop or truncate a schema.
suite("#626 subcontract work packages: PostgreSQL custody invariants", () => {
  let app: express.Express;
  let ids: Awaited<ReturnType<typeof subcontractRouteFixture>>;
  beforeAll(async () => {
    if (!authorized) throw new Error("Instance PostgreSQL isolée et collecteur de courriels requis.");
    const verified = await pool.query(`SELECT current_database() AS db, current_user AS actor,
      to_regclass('public.cerp_local_dev_seeded') IS NULL AS disposable,
      EXISTS(SELECT 1 FROM public.users WHERE username='E2E_OPERATOR') AS test_fixture,
      to_regclass('public.subcontract_purchase_origins') IS NOT NULL AS ready`);
    expect(verified.rows[0]).toMatchObject({db:"cerp_test",actor:target.username,disposable:true,test_fixture:true,ready:true});
    const subcontractRouter = (await import("../module/subcontract/subcontract.routes")).default;
    app = express();
    app.use(express.json());
    // This is the real router mounted at its production prefix. The test identity
    // intentionally does not grant the account/module override, so its route RBAC
    // guard remains part of the exercised surface.
    app.use((req: any, _res, next) => { req.user = { id: ids.actor, role: req.header("x-test-role") ?? "Production Achat" }; next(); });
    app.use("/api/v1/subcontract-work-packages", subcontractRouter);
    app.use(errorHandler);
  }, 60_000);

  afterAll(async () => { if (authorized) await pool.end(); });

  function createPackage() {
    return request(app).post("/api/v1/subcontract-work-packages").send({
      supplier_order_line_id: ids.line, of_operation_id: ids.operation, ged_evidence_document_id: ids.evidence, unit: "U", qty_planned: 10,
    });
  }

  function postReturn(packageId:string, lot:string, qty:number, key=randomUUID()) {
    return request(app).post(`/api/v1/subcontract-work-packages/${packageId}/returns`)
      .set("Idempotency-Key", key).send({ lot_id: lot, unit: "U", qty });
  }

  it("enforces mounted-route RBAC, creates exactly the canonical package, and replays a ledger key", async () => {
    ids = await subcontractRouteFixture();
    const denied = await createPackage().set("x-test-role", "Employee");
    expect(denied.status).toBe(403);

    const created = await createPackage();
    expect(created.status,JSON.stringify(created.body)).toBe(201);
    expect(created.body).toMatchObject({ supplier_order_line_id: ids.line, of_operation_id: ids.operation, ged_evidence_document_id: ids.evidence, status: "SENT" });
    const packageId = created.body.id as string;
    // The immutable package points to the original evidence. It must not grant a second GED parent.
    expect((await pool.query("SELECT ged_evidence_document_id FROM public.subcontract_work_packages WHERE id=$1",[packageId])).rows[0]).toEqual({ged_evidence_document_id:ids.evidence});
    expect((await pool.query("SELECT 1 FROM public.ged_document_links WHERE document_id=$1 AND entity_type='SUBCONTRACT_WORK_PACKAGE'",[ids.evidence])).rowCount).toBe(0);
    expect((await createPackage()).status).toBe(200);
    const key=randomUUID();

    const body = { lot_id: ids.issueLot, unit: "U", qty: 10 };
    const first = await request(app).post(`/api/v1/subcontract-work-packages/${packageId}/issues`).set("Idempotency-Key", key).send(body);
    const replay = await request(app).post(`/api/v1/subcontract-work-packages/${packageId}/issues`).set("Idempotency-Key", key).send(body);
    expect(first.status,JSON.stringify(first.body)).toBe(201);
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ ledger_event_id: first.body.ledger_event_id, idempotent_replay: true });
    expect((await pool.query("SELECT count(*)::int AS count FROM public.subcontract_work_package_ledger WHERE package_id=$1",[packageId])).rows[0].count).toBe(1);

    const second=await subcontractRouteFixture(false);
    const other=await request(app).post("/api/v1/subcontract-work-packages").send({
      supplier_order_line_id:second.line,of_operation_id:second.operation,ged_evidence_document_id:second.evidence,unit:"U",qty_planned:3,
    });
    expect(other.status).toBe(201);

    const badId = await postReturn("-".repeat(36),ids.issueLot,1);
    expect.soft(badId.status).toBe(422);
    const foreign = await second.received(1);
    const otherReturn = await postReturn(packageId,foreign.lot,1);
    expect.soft(otherReturn.status).toBe(409);
    expect.soft(otherReturn.body.code).toBe("SUBCONTRACT_RETURN_RECEIPT_MISMATCH");
    const own = await ids.received(5);
    const partial = await postReturn(packageId,own.lot,4);
    expect.soft(partial.status).toBe(409);
    expect.soft(partial.body.code).toBe("SUBCONTRACT_RETURN_RECEIPT_MISMATCH");

    const missingFilter = await request(app).get("/api/v1/subcontract-work-packages");
    const invalidFilter = await request(app).get("/api/v1/subcontract-work-packages?of_id=0");
    expect(missingFilter.status).toBe(422);
    expect(invalidFilter.status).toBe(422);
    expect(missingFilter.body.code).toBe("SUBCONTRACT_OF_FILTER_REQUIRED");
    expect(invalidFilter.body.code).toBe("SUBCONTRACT_OF_FILTER_REQUIRED");
    const board = await request(app).get(`/api/v1/subcontract-work-packages?of_id=${ids.of}`);
    expect(board.status).toBe(200);
    expect(board.body).toMatchObject({ of_id: ids.of, work_packages: [expect.objectContaining({ id: packageId, ledger_event_count: 1 })] });
    expect(board.body.work_packages).toHaveLength(1);
    expect(Number(board.body.work_packages[0].issued_qty)).toBe(10);
    expect(Number(board.body.work_packages[0].returned_qty)).toBe(0);
    expect(Number(board.body.work_packages[0].custody_open_qty)).toBe(10);
    expect(board.body.work_packages[0].ledger).toHaveLength(1);
    expect(board.body.work_packages[0].ledger[0]).toMatchObject({ event_type: "ISSUE", lot_id: ids.issueLot, qty: 10, unit: "U" });
  });

  it("reconciles an existing receipt with the exact dispatch without registering a second return",async()=>{
    ids=await subcontractRouteFixture();
    const created=await createPackage();
    expect(created.status).toBe(201);
    const packageId=created.body.id;
    const issued=await request(app).post(`/api/v1/subcontract-work-packages/${packageId}/issues`)
      .set("Idempotency-Key",randomUUID()).send({lot_id:ids.issueLot,unit:"U",qty:10});
    expect(issued.status).toBe(201);
    const {lot,receipt,receiptLine}=await ids.received(3);
    const other=await ids.received(2);
    const registered=await postReturn(packageId,lot,3);
    expect(registered.status,JSON.stringify(registered.body)).toBe(201);
    const repeated=await postReturn(packageId,lot,3);
    expect.soft(repeated.status).toBe(409);
    expect.soft(repeated.body.code).toBe("SUBCONTRACT_RETURN_ALREADY_REGISTERED");
    expect.soft((await readReceiptSubcontract(pool,other.receiptLine))?.returns).toHaveLength(0);
    const command={idempotencyKey:randomUUID(),expectedVersion:1,
      origins:[{issueEventId:issued.body.ledger_event_id,quantity:3}]};
    await expect.soft(bindReceiptSubcontract(receipt,receiptLine,command,ids.audit))
      .rejects.toMatchObject({status:409,code:"SUBCONTRACT_RETURN_ALREADY_REGISTERED"});
    const reconciliation={...command,idempotencyKey:randomUUID(),returnEventId:registered.body.ledger_event_id};
    await bindReceiptSubcontract(receipt,receiptLine,reconciliation,ids.audit);
    await bindReceiptSubcontract(receipt,receiptLine,reconciliation,ids.audit);
    const state=await readReceiptSubcontract(pool,receiptLine);
    expect(state?.links).toHaveLength(1);
    expect(state?.links[0]).toMatchObject({source_lot_id:ids.issueLot,of_operation_id:ids.operation,quantity:3,
      return_event_id:registered.body.ledger_event_id,issue_event_id:issued.body.ledger_event_id});
    expect(state?.returns).toHaveLength(0);
    const [flow]=await readSubcontractFlows(pool,[ids.operation]);
    expect(flow).toMatchObject({packageId,issued:10,returned:3,returns:[expect.objectContaining({lotId:lot,quantity:3,transferable:0})]});
  });

  it("plans the outstanding pieces, the last physical departure and then the promised date without releasing any pieces",async()=>{
    ids=await subcontractRouteFixture();
    const created=await createPackage();
    expect(created.status).toBe(201);
    const packageId=created.body.id;
    const dispatch=(qty:number)=>request(app).post(`/api/v1/subcontract-work-packages/${packageId}/issues`)
      .set("Idempotency-Key",randomUUID()).send({lot_id:ids.issueLot,unit:"U",qty});
    expect((await dispatch(4)).status).toBe(201);
    const clock=await pool.query(`
      SELECT d::date::text AS day,
        (d::date+time '08:00') AT TIME ZONE 'Europe/Paris' AS start,
        (d::date+time '16:00') AT TIME ZONE 'Europe/Paris' AS finish,
        (d::date+1)::timestamp AT TIME ZONE 'Europe/Paris' AS next_day
      FROM generate_series((now() AT TIME ZONE 'Europe/Paris')::date + 1,
        (now() AT TIME ZONE 'Europe/Paris')::date + 28,interval '1 day') d
      WHERE extract(isodow FROM d)<6 ORDER BY d`);
    const work=clock.rows;
    const calendar=(await pool.query(`INSERT INTO public.programmation_calendars(code,label,day_start,day_end,created_by)
      VALUES($1,'Traitement de recette','08:00','16:00',$2) RETURNING id`,["EXT-"+randomUUID().slice(-9),ids.actor])).rows[0].id;
    await pool.query(`INSERT INTO public.subcontract_supplier_calendars(supplier_id,calendar_id) VALUES($1,$2)`,[ids.supplier,calendar]);
    await pool.query(`INSERT INTO public.programmation_calendar_closures(calendar_id,start_date,end_date,reason,created_by)
      VALUES($1,$2,$2,'Fermeture de recette',$3)`,[calendar,work[0].day,ids.actor]);
    const project=async()=>{
      const task={id:"op:"+ids.operation,operationId:ids.operation,ofId:ids.of,view:"external",quantity:10,
        committed:{start:work[5].start.toISOString(),end:work[6].finish.toISOString()},commitment:"COMMITTED",version:"1",blockers:[]} as unknown as CentralTask;
      await hydrateExternalPlanning(pool,[task],[],[],new Date().toISOString(),work[17].finish.toISOString());
      expect(task).toMatchObject({good:0,released:0,commitment:"STARTED",quantity:10});
      expect(task.external?.issues).toEqual([]);
      return task;
    };
    const first=await project();
    expect(first.external?.fullReadyAt).toBe(work[8].finish.toISOString());
    expect(first.external?.packages[0]).toMatchObject({issued:4,returned:0,leadDays:3,leadBasis:"WORKING"});
    expect((await dispatch(6)).status).toBe(201);
    const second=await project();
    expect(second.external?.packages[0]?.lastDepartedAt).not.toBe(first.external?.packages[0]?.departedAt);
    expect(second.actual?.start).toBe(first.actual?.start);
    expect(second.external?.fullReadyAt).toBe(work[3].finish.toISOString());
    await pool.query("UPDATE public.commande_fournisseur SET date_promesse=$1 WHERE id=$2",[work[8].day,ids.order]);
    expect((await project()).external?.fullReadyAt).toBe(work[8].next_day.toISOString());
    await pool.query("UPDATE public.commande_fournisseur_ligne SET date_promesse=$1 WHERE id=$2",[work[9].day,ids.line]);
    const promised=await project();
    expect(promised.external?.fullReadyAt).toBe(work[9].next_day.toISOString());
    expect(promised.procurementWarnings).toContainEqual(expect.stringContaining("avant le retour promis"));
  });

  it("keeps a supplier receipt open while documents are missing and does not allow inspection with read access",async()=>{
    ids=await subcontractRouteFixture(true,"SUPPLIER");
    const {receipt,receiptLine}=await ids.received(10);
    const pending=await readReceiptReturnControl(receipt,receiptLine,false);
    expect(pending).toMatchObject({supplierMaterial:{quantity:10,accepted:false,
      requiredDocuments:[{kind:"BON_LIVRAISON"},{kind:"CERTIFICAT_CONFORMITE"},{kind:"CERTIFICAT_MATIERE"}]},canRecord:false,
      validationBlock:{code:"SUBCONTRACT_RETURN_DOCUMENTS_REQUIRED",
      details:{documentCodes:["BON_LIVRAISON","CERTIFICAT_CONFORMITE","CERTIFICAT_MATIERE"]}}});
    const line=await readProcessingLine(pool,receiptLine);
    expect(line).toMatchObject({stage:"TO_CONTROL",accepted:0,transferred:0,stocked:0});
  });

  async function partialWithPlan() {
    ids=await subcontractRouteFixture(true,"CRP",true);
    const created=await createPackage();
    expect(created.status,JSON.stringify(created.body)).toBe(201);
    const issued=await request(app).post(`/api/v1/subcontract-work-packages/${created.body.id}/issues`)
      .set("Idempotency-Key",randomUUID()).send({lot_id:ids.issueLot,unit:"U",qty:10});
    expect(issued.status,JSON.stringify(issued.body)).toBe(201);
    const received=await ids.received(6);
    return {...received,issueId:issued.body.ledger_event_id as string};
  }

  it("requires the actual dispatch on a CRP subcontract with a frozen plan even if there is no machining before it",async()=>{
    const {receiptLine}=await partialWithPlan();
    const before=await readProcessingLine(pool,receiptLine);
    expect(before.subcontract).toMatchObject({linked:false,options:[expect.objectContaining({available:10})]});
    expect(before.stage).toBe("BLOCKED");
    expect(before.missingReceiptDocuments).toEqual(["BON_LIVRAISON","CERTIFICAT_CONFORMITE"]);
  });

  it("checks a partial CRP subcontract against the frozen departure without requiring a treatment certificate",async()=>{
    const {receipt,receiptLine,issueId,documents}=await partialWithPlan();
    await bindReceiptSubcontract(receipt,receiptLine,{idempotencyKey:randomUUID(),expectedVersion:1,
      origins:[{issueEventId:issueId,quantity:6}]},ids.audit);
    const pending=await readReceiptReturnControl(receipt,receiptLine,true,true);
    expect(pending).toMatchObject({canRecord:true,sources:[expect.objectContaining({issueId,quantity:6,
      proofStatus:"NOT_APPLICABLE",remainingWithSupplier:4})],validationBlock:{code:"SUBCONTRACT_RETURN_DOCUMENTS_REQUIRED",
      details:{documentCodes:["BON_LIVRAISON","CERTIFICAT_CONFORMITE"]}}});
    const actor={...ids.audit,role:ids.audit.user_role,request_id:null};
    const command={idempotencyKey:randomUUID(),expectedVersion:pending.version,sourceIssueId:issueId,
      appearance:"OK" as const,verdict:"CONFORME" as const,measurements:[]};
    const save=()=>recordReceiptReturnControl(receipt,receiptLine,command,actor);
    await expect(save()).rejects.toMatchObject({status:409,code:"SUBCONTRACT_RETURN_DOCUMENTS_REQUIRED"});
    await documents();
    const result=await save();
    expect(result).toMatchObject({releasedQuantity:6});
    expect(await save()).toMatchObject({idempotent_replay:true});
    const line=await readProcessingLine(pool,receiptLine);
    expect(line).toMatchObject({accepted:6,transferred:6,stocked:0});
    const [flow]=await readSubcontractFlows(pool,[ids.operation]);
    expect(flow).toMatchObject({issued:10,returned:6});
  });

  it("uses only identical line and article units on an old receipt and keeps the disposal limit separate",async()=>{
    ids=await subcontractRouteFixture(false);
    const {receiptLine}=await ids.received(6,{unit:"U",stockUnit:null,coefficient:null});
    const unknown=await ids.received(1,{unit:"kg",stockUnit:null,coefficient:null});
    const known=await ids.received(1,{unit:"kg",stockUnit:"u",coefficient:2});
    await transaction(pool,async tx=>{
      const old=await lockReceiptReleaseScope(tx,receiptLine);
      expect(old).toMatchObject({id:receiptLine,quantity:6});
      await expect.soft(assertReceiptReleaseAvailable(tx,old,6,"u")).resolves.toBeUndefined();
      await expect.soft(assertReceiptReleaseAvailable(tx,old,6,"mm")).rejects.toMatchObject({code:"RECEIPT_RELEASE_UNIT_MISMATCH"});
      await expect.soft(assertReceiptReleaseAvailable(tx,old,7,"u")).rejects.toMatchObject({code:"RECEIPT_RELEASE_DISPOSED_QUANTITY"});
      const incompatible=await lockReceiptReleaseScope(tx,unknown.receiptLine);
      expect(incompatible).toBeTruthy();
      await expect.soft(assertReceiptReleaseAvailable(tx,incompatible,1,"kg")).rejects.toMatchObject({code:"RECEIPT_RELEASE_UNIT_MISMATCH"});
      const converted=await lockReceiptReleaseScope(tx,known.receiptLine);
      expect(converted).toMatchObject({id:known.receiptLine,quantity:2,unit:"u"});
      await expect(assertReceiptReleaseAvailable(tx,converted,2,"U")).resolves.toBeUndefined();
    },false);
  });

  async function isolateOne() {
    const {receipt,receiptLine,issueId,documents}=await partialWithPlan();
    await bindReceiptSubcontract(receipt,receiptLine,{idempotencyKey:randomUUID(),expectedVersion:1,
      origins:[{issueEventId:issueId,quantity:6}]},ids.audit);
    const pending=await readReceiptReturnControl(receipt,receiptLine,true,true);
    const actor={...ids.audit,role:ids.audit.user_role,request_id:null};
    await createFixturePrison(pool,"ST-"+randomUUID().slice(0,8));
    const command={idempotencyKey:randomUUID(),expectedVersion:pending.version,sourceIssueId:issueId,
      appearance:"NOK" as const,verdict:"NON_CONFORME" as const,measurements:[],quantityGood:5,goodAppearanceConfirmed:true,
      disposition:"SUPPLIER_NC" as const,comment:"Une pièce présente une rayure sur la face de référence."};
    const save=()=>recordReceiptReturnControl(receipt,receiptLine,command,actor);
    await expect(save()).rejects.toMatchObject({status:409,code:"SUBCONTRACT_RETURN_DOCUMENTS_REQUIRED",
      details:{documentCodes:["BON_LIVRAISON","CERTIFICAT_CONFORMITE"]}});
    await documents();
    const result=await save();
    expect(result).toMatchObject({releasedQuantity:5,quantityIsolated:1,nonConformityId:expect.any(String)});
    expect(await save()).toMatchObject({idempotent_replay:true});
    const line=await readProcessingLine(pool,receiptLine);
    expect(line).toMatchObject({accepted:5,transferred:5,stocked:0,openNc:1});
    const isolated=await pool.query(`SELECT e.location_type,b.qty_total::int AS quantity,b.qty_reserved::int AS reserved
      FROM public.non_conformity nc JOIN public.stock_batches b ON b.lot_id=nc.lot_id
      JOIN public.stock_levels s ON s.id=b.stock_level_id JOIN public.emplacements e ON e.location_id=s.location_id
      WHERE nc.id=$1 AND b.qty_total>0`,[result.nonConformityId]);
    expect(isolated.rows).toEqual([{location_type:"QUARANTINE",quantity:1,reserved:0}]);
    const audit=ids.audit;
    return { id: String(result.nonConformityId), audit, receiptLine, receipt };
  }

  async function checkIsolatedFile(nc: NonNullable<Awaited<ReturnType<typeof repoGetNonConformity>>>, decision:string, movement:string){
    const preview=await svcGetAsbuiltPreview(nc.lot_id!,{role:"Responsable Qualité"});
    expect.soft(preview.ofs).toMatchObject([{id:nc.of!.id,numero:nc.of!.numero,link_kind:"SUBCONTRACT_RETURN",source_nc_id:nc.id,remaining_isolated_qty:0}]);
    expect.soft(preview.checks.has_of_link).toBe(true);
    expect.soft(preview.non_conformities).toMatchObject([{id:nc.id,qty:1,unit:"U",
      dispositions:[{type:decision,qty:1,unit:"U",movement_id:movement,movement_no:expect.stringMatching(/^SM-/)}]}]);
    expect.soft(preview.enrichment?.production_receipts).toHaveLength(0);
    expect.soft(preview.enrichment?.controls).toHaveLength(0);
    expect.soft(preview.coverage_warnings?.map(w=>w.code)).not.toEqual(expect.arrayContaining(["NO_PRODUCTION_LINK"]));
    expect.soft(preview.coverage_warnings?.map(w=>w.code)).not.toContain("NO_PRODUCTION_RECEIPT");
    expect.soft(preview.enrichment?.stock_movements.map(m=>m.movement_id)).toContain(movement);
    const neighbors=(type:"non_conformity"|"stock_movement",id:string,direction:"upstream"|"downstream",asOf:string|null=null) =>
      repoFetchNeighborsBatched([{type,id}],direction,{asOf,lateralOn:"downstream"});
    const inbound=preview.enrichment!.stock_movements.find(item=>item.movement_type==="IN")!.movement_id;
    const link={from:{type:"non_conformity",id:nc.id},to:{type:"stock_movement",id:movement},
      relation:"MOVED_BY",qty:1,unit:"U",proof_level:"proven"};
    expect.soft((await neighbors("non_conformity",nc.id,"downstream")).filter(item=>item.to.type==="stock_movement")).toMatchObject([link]);
    expect.soft((await neighbors("stock_movement",movement,"upstream")).filter(item=>item.from.type==="non_conformity")).toMatchObject([link]);
    const entry={from:{type:"stock_movement",id:inbound},to:{type:"non_conformity",id:nc.id},relation:"AFFECTED_BY_NC",
      qty:1,unit:"U",proof_level:"proven"};
    expect.soft((await neighbors("non_conformity",nc.id,"upstream")).filter(item=>item.from.type==="stock_movement")).toMatchObject([entry]);
    expect.soft((await neighbors("stock_movement",inbound,"downstream")).filter(item=>item.to.type==="non_conformity")).toMatchObject([entry]);
    const before=(await pool.query("SELECT (posted_at-INTERVAL '1 microsecond')::text AS stamp FROM public.stock_movements WHERE id=$1",[movement])).rows[0].stamp;
    expect.soft((await neighbors("non_conformity",nc.id,"downstream",before)).filter(item=>item.to.type==="stock_movement")).toHaveLength(0);
    return preview;
  }

  it("archives one recoverable dossier under concurrent requests, linked only to the same lot",async()=>{
    const {id,audit}=await isolateOne();
    const nc=(await repoGetNonConformity(id))!;
    const role="Responsable Qualité";
    const lotId=nc.lot_id!;
    await repoCreateNonConformityDisposition({id,audit,body:{disposition_type:"SCRAP",qty:1,unite:"U",idempotency_key:randomUUID()}});
    const {mkdtemp,readFile,readdir,rm}=await import("node:fs/promises");
    const {join,basename}=await import("node:path");
    const {tmpdir}=await import("node:os");
    const {createHash}=await import("node:crypto");
    const dir=await mkdtemp(join(tmpdir(),"cerp-pdf-nc-"));
    vi.stubEnv("CERP_DOCUMENTS_ROOT",dir);
    try {
      const body={commentaire:"Archives de recette fictive",idempotency_key:randomUUID()};
      const make=(request=body)=>svcGenerateAsbuiltPack({lotId,actorUserId:audit.user_id,role,body:request});
      const [first,again]=await Promise.all([make(),make()]);
      expect.soft(again).toEqual(first);
      expect.soft(await make()).toEqual(first);
      const preview=await svcGetAsbuiltPreview(lotId,{role});
      expect.soft(preview.pack_versions).toHaveLength(1);
      expect.soft(await readdir(join(dir,"asbuilt"))).toEqual([first.pdf_document_id+".pdf"]);
      expect.soft(await readdir(join(dir,"asbuilt-staging"))).toEqual([]);
      const path=await svcResolveAsbuiltDocument({lotId,documentId:first.pdf_document_id});
      const file=await readFile(path.filePath);
      const archive=(await pool.query("SELECT pdf_sha256,summary_json FROM public.asbuilt_pack_versions WHERE id=$1",[first.asbuilt_version_id])).rows[0];
      expect(archive.pdf_sha256).toBe(createHash("sha256").update(file).digest("hex"));
      expect(archive.summary_json.links.nc_dispositions).toMatchObject([{nc_id:id,quantity:1}]);
      await expect(svcResolveAsbuiltDocument({lotId:randomUUID(),documentId:first.pdf_document_id})).rejects.toMatchObject({status:404});
      await expect(make({...body,commentaire:"Autre dossier"})).rejects.toMatchObject({status:409,code:"ASBUILT_IDEMPOTENCY_CONFLICT"});
      const scope={actorId:audit.user_id,role,moduleGranted:true};
      const docName=preview.pack_versions[0].pdf_document_name!;
      expect.soft(docName).toBe("DOSSIER_"+preview.lot.lot_code+"_V1.pdf");
      const byFile=await svcSearchTraceability({...scope,term:docName});
      expect.soft(byFile.hits).toMatchObject([{type:"asbuilt_pack",id:first.asbuilt_version_id,code:docName}]);
      expect.soft(JSON.stringify(byFile)).not.toContain(first.pdf_document_id);
      const restricted=await svcSearchTraceability({...scope,role:"Atelier",moduleGranted:false,term:docName});
      expect(restricted.hits).toEqual([]);
      const beforeRelease=await svcSearchTraceability({...scope,term:preview.lot.lot_code});
      expect.soft(beforeRelease.hits[0]).toMatchObject({type:"lot",id:lotId});
      const start={type:"lot" as const,id:lotId};
      const graph=await svcGetTraceabilityChain({...scope,seed:start,maxDepth:2});
      const pack=graph.nodes.find(item=>item.type==="asbuilt_pack");
      expect(pack).toMatchObject({id:first.asbuilt_version_id,meta:{lot_id:lotId,pdf_document_id:first.pdf_document_id,version:"1"}});
      // In the legacy role-only path, "Atelier" may see archive versions but
      // does not hold a full account module grant or access to the files.
      const readOnly=await svcGetTraceabilityChain({...scope,moduleGranted:false,role:"Atelier",seed:start,maxDepth:2});
      expect(readOnly.nodes.find(n=>n.id===first.asbuilt_version_id)?.meta).toMatchObject({version:"1",lot_id:lotId});
      expect(JSON.stringify(readOnly)).not.toContain(first.pdf_document_id);
      const hidden=await svcGetAsbuiltPreview(lotId,{role:"Atelier"});
      expect(hidden.pack_versions[0]).toMatchObject({pdf_document_id:null,pdf_document_name:null,generated_by:null,signataire_user_id:null});
      const back=await svcGetTraceabilityChain({...scope,seed:{type:"asbuilt_pack",id:first.asbuilt_version_id},direction:"upstream",maxDepth:1});
      expect(back.nodes.some(node=>node.type==="lot" && node.id===lotId)).toBe(true);
      const fresh=await make({...body,idempotency_key:randomUUID()});
      expect(fresh.version).toBe(2);
      expect((await readFile(path.filePath)).equals(file)).toBe(true);
      expect(await readdir(join(dir,"asbuilt-staging"))).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      if(basename(dir).startsWith("cerp-pdf-nc-")) await rm(dir,{recursive:true,force:true});
    }
  });

  it.each(["SCRAP","RETURN_SUPPLIER"] as const)("reconciles one posted %s with the supplier isolation and refuses a second exit",async type=>{
    const {id,audit,receiptLine,receipt}=await isolateOne();
    const nc = await repoGetNonConformity(id);
    expect(nc?.subcontract_receipt_origin).toMatchObject({receiptId:receipt,receiptLineId:receiptLine,isolatedQty:1,remainingQty:1,originQty:6});
    await expect(assertLotNotIsolated(pool,nc!.lot_id!)).rejects.toMatchObject({status:409,code:"SUBCONTRACT_ISOLATION_RELEASE"});
    const decision={id,audit,body:{disposition_type:type,qty:1,unite:"u",idempotency_key:randomUUID()}};
    const [first,again]=await Promise.all([repoCreateNonConformityDisposition(decision),repoCreateNonConformityDisposition(decision)]);
    expect(first).toMatchObject({id:again.id,qty:1,stock_movement_id:expect.any(String)});
    await expect(repoCreateNonConformityDisposition({...decision,body:{...decision.body,idempotency_key:randomUUID()}})).rejects.toMatchObject({status:409});
    const control=await readReceiptReturnControl(receipt,receiptLine,true,true);
    expect(control.sources[0]?.recorded).toMatchObject({quantityGood:5,quantityIsolated:1,quarantineRemainingQuantity:0,nonConformityId:id});
    expect(await readProcessingLine(pool,receiptLine)).toMatchObject({accepted:5,transferred:5,stocked:0,openNc:1,isolatedForSupplierNc:0,stage:"DONE"});
    const movement=await pool.query(`SELECT m.reason_code,m.qty::float8 AS qty,m.status,b.qty_total::float8 AS physical,
        b.qty_depreciated::float8 AS scrapped,(b.qty_total-b.qty_depreciated-b.qty_reserved)::float8 AS remaining
      FROM public.stock_movements m JOIN public.stock_batches b ON b.id=m.stock_batch_id WHERE m.id=$1`,[first.stock_movement_id]);
    expect(movement.rows).toEqual([{reason_code:type==="SCRAP"?"NC_SCRAP":"NC_RETURN_SUPPLIER",qty:1,status:"POSTED",physical:type==="SCRAP"?1:0,scrapped:type==="SCRAP"?1:0,remaining:0}]);
    expect((await repoGetNonConformity(id))?.subcontract_receipt_origin).toMatchObject({receiptId:receipt,remainingQty:0,isolatedQty:1});
    expect(await repoPatchNonConformity({id,audit,body:{note:"Décision enregistrée",patch:{root_cause:"Rayure pendant le transport",status:"CLOSED"}}})).toMatchObject({status:"CLOSED"});
    const preview=await checkIsolatedFile(nc!,type,first.stock_movement_id!);
    expect.soft(preview.non_conformities[0]).toMatchObject({status:"CLOSED",root_cause:"Rayure pendant le transport"});
    expect(await readProcessingLine(pool,receiptLine)).toMatchObject({accepted:5,transferred:5,stocked:0,openNc:0});
    expect((await readSubcontractFlows(pool,[ids.operation]))[0]).toMatchObject({issued:10,returned:6});
  });

  it.each(["fraction","unit","release","hold","close","detach","reset","lot","reference","location","as-is","operation"])("protects the original supplier isolation against a wrong %s",async problem=>{
    const {id,audit,receiptLine,receipt}=await isolateOne();
    const base={id,audit};
    const action=()=>{
      if(problem==="operation")return repoPatchNonConformity({...base,body:{note:"Écart",patch:{of_operation_id:null}}});
      if(problem==="close")return repoUpdateNonConformityStatus({...base,body:{status:"CLOSED"}});
      if(problem==="detach")return repoPatchNonConformity({...base,body:{note:"Écart",patch:{reception_ligne_id:null}}});
      if(problem==="lot")return repoPatchNonConformity({...base,body:{note:"Écart",patch:{lot_id:ids.issueLot}}});
      if(problem==="reference")return repoPatchNonConformity({...base,body:{note:"Écart",patch:{reference:"NC-REC-"+randomUUID().slice(0,8)}}});
      if(problem==="reset")return repoPatchNonConformity({...base,body:{note:"Écart",patch:{status:"CLOSED"}}});
      return repoCreateNonConformityDisposition({...base,body:{
        ...(problem==="location"?{src_emplacement_id:2147483647}:{}),
        disposition_type:problem==="as-is"?"USE_AS_IS":problem==="release"?"RELEASE":problem==="hold"?"HOLD":"SCRAP",
        qty:problem==="fraction"?0.5:1,unite:problem==="unit"?"kg":"u",idempotency_key:randomUUID()}});
    };
    await expect(action()).rejects.toMatchObject({status:expect.any(Number),code:expect.stringMatching(/^SUBCONTRACT_/)});
    const control=await readReceiptReturnControl(receipt,receiptLine,true,true);
    expect(control.sources[0]?.recorded).toMatchObject({quantityGood:5,quantityIsolated:1,quarantineRemainingQuantity:1,nonConformityId:id});
    const state=await pool.query(`SELECT nc.status,l.lot_status,b.qty_total::float8 AS quantity FROM public.non_conformity nc JOIN public.lots l ON l.id=nc.lot_id
      JOIN public.stock_batches b ON b.lot_id=l.id WHERE nc.id=$1`,[id]);
    expect(state.rows).toEqual([{status:"OPEN",lot_status:"QUARANTAINE",quantity:1}]);
  });

  it("does not approve a concession on isolated returns without a customer agreement",async()=>{
    const {id,audit,receiptLine}=await isolateOne();
    const nc=(await repoGetNonConformity(id))!;
    const actor={...audit,role:"Responsable Qualité",request_id:null};
    const quality=(await pool.query("SELECT id::int FROM public.users WHERE username='E2E_OF_QUALITY' AND id<>$1",[actor.user_id])).rows[0];
    const draft=await repoCreateDerogation({actor,body:{derogation_type:"CONCESSION",
      non_conformity_id:id,client_id:nc.of?.client_id ?? nc.client_id,of_id:nc.of!.id,lot_id:nc.lot_id,
      requirement:"Aspect visuel",deviation:"Rayure isolée",max_qty:1,unite:nc.subcontract_receipt_origin!.unit}});
    const submitted=await repoTransitionDerogation({actor,id:draft.id,body:{target_status:"SUBMITTED",expected_updated_at:new Date(draft.updated_at).toISOString()}});
    await expect(repoTransitionDerogation({actor:{...actor,user_id:quality.id},id:draft.id,body:{
      target_status:"APPROVED",expected_updated_at:new Date(submitted!.updated_at).toISOString()
    }})).rejects.toMatchObject({status:422,code:"SUBCONTRACT_CONCESSION_AGREEMENT_REQUIRED"});
    expect((await pool.query("SELECT status,approved_by FROM public.quality_derogation WHERE id=$1",[draft.id])).rows[0])
      .toEqual({status:"SUBMITTED",approved_by:null});
    expect(await readProcessingLine(pool,receiptLine)).toMatchObject({accepted:5,transferred:5,isolatedForSupplierNc:1});
  });

  it("keeps a supplier defect visible and transfers one concession only after distinct quality approval",async()=>{
    const {id,audit,receiptLine,receipt}=await isolateOne();
    const nc=await repoGetNonConformity(id);
    const origin=nc!.subcontract_receipt_origin!;
    const role="Responsable Qualité";
    const actor={...audit,role,request_id:null};
    const quality=(await pool.query("SELECT id::int FROM public.users WHERE username IN('E2E_QUALITY','E2E_OF_QUALITY') AND id<>$1 ORDER BY id LIMIT 1",[actor.user_id])).rows[0];
    expect(quality?.id).toBeGreaterThan(0);
    const reviewer={...actor,user_id:quality.id};
    const client=nc?.of?.client_id ?? nc?.client_id;
    expect(client).toBeTruthy();
    const draft=await repoCreateDerogation({actor,body:{derogation_type:"CONCESSION",
      non_conformity_id:id,client_id:client,of_id:nc!.of!.id,lot_id:nc!.lot_id,requirement:"Aspect visuel",deviation:"Rayure isolée",
      max_qty:1,unite:origin.unit,customer_agreement_reference:"ACCORD-RECETTE-FICTIF"}});
    expect(draft).toMatchObject({status:"DRAFT",consumed_qty:0,non_conformity_id:id});
    const submitted=await repoTransitionDerogation({actor,id:draft.id,body:{target_status:"SUBMITTED",expected_updated_at:new Date(draft.updated_at).toISOString()}});
    const approve={target_status:"APPROVED" as const,expected_updated_at:new Date(submitted!.updated_at).toISOString()};
    await expect(repoTransitionDerogation({actor,id:draft.id,body:approve})).rejects.toMatchObject({status:403,code:"QUALITY_SEPARATION_OF_DUTIES"});
    expect(await readProcessingLine(pool,receiptLine)).toMatchObject({accepted:5,transferred:5,stocked:0,openNc:1});
    const permit=()=>repoTransitionDerogation({actor:reviewer,id:draft.id,body:approve});
    const result=await permit();
    expect(result).toMatchObject({status:"CONSUMED",consumed_qty:1,approved_by:quality.id,
      treatment_return_release:{quantity:1,destination:"NEXT_OPERATION"}});
    expect(await permit()).toMatchObject({treatment_return_release:result!.treatment_return_release});
    const after=await readReceiptReturnControl(receipt,receiptLine,true,true);
    expect(after.sources[0]?.recorded).toMatchObject({quantityGood:5,quantityIsolated:1,quarantineRemainingQuantity:0,
      nonConformityId:id,nextOperationQuantity:6,verdict:"NON_CONFORME"});
    const flow=(await readSubcontractFlows(pool,[ids.operation]))[0];
    expect(flow).toMatchObject({issued:10,returned:6,released:6,transferred:5,custody:4});
    expect(flow.returns).toMatchObject([{quantity:6,released:6,transferable:1,isolated:0,customerAccepted:1}]);
    expect.soft(await readProcessingLine(pool,receiptLine)).toMatchObject({accepted:6,transferred:5,stocked:0,openNc:1,isolatedForSupplierNc:0,customerAccepted:1});
    const body={action:"RELEASE" as const,return_id:origin.originId,successor_operation_id:ids.successor,quantity:1,
      expected_version:flow.version,reason:"Transfert après accord client"};
    const key=randomUUID();
    await expect(transferSubcontractReturn(flow.packageId,{...body,quantity:2},audit,randomUUID())).rejects.toMatchObject({code:"SUBCONTRACT_TRANSFER_QUANTITY_EXCEEDED"});
    await transferSubcontractReturn(flow.packageId,body,audit,key);
    await transferSubcontractReturn(flow.packageId,body,audit,key);
    expect(await readProcessingLine(pool,receiptLine)).toMatchObject({accepted:6,transferred:6,stocked:0,openNc:1,customerAccepted:1,stage:"DONE",treatmentExitProven:true});
    const file=await checkIsolatedFile(nc!,"USE_AS_IS",result!.treatment_return_release!.quarantineOutboundMovementId);
    expect.soft(file.enrichment?.derogations.map(item=>item.code)).toEqual([draft.code]);
    expect.soft(file.non_conformities[0]).toMatchObject({dispositions:[{derogation_code:draft.code}]});
    expect((await repoGetNonConformity(id))?.dispositions).toMatchObject([{disposition_type:"USE_AS_IS",qty:1,stock_movement_id:expect.any(String)}]);
    expect((await readSubcontractFlows(pool,[ids.operation]))[0]).toMatchObject({issued:10,returned:6,released:6,transferred:6,custody:4});
  });

  it("admits a supplier's own material against the three receipt documents without inventing a CRP dispatch",async()=>{
    ids=await subcontractRouteFixture(true,"SUPPLIER");
    const {lot,receipt,receiptLine,documents}=await ids.received(10);
    const before=await readProcessingLine(pool,receiptLine);
    expect(before.subcontract).toMatchObject({supplierMaterial:true,linked:false,options:[]});
    expect.soft(before.blocking).not.toContainEqual(expect.stringMatching(/Rattachez le retour|départ de pièces/));
    expect(before.stage).toBe("TO_CONTROL");
    expect(before.missingReceiptDocuments).toEqual(["BON_LIVRAISON","CERTIFICAT_CONFORMITE","CERTIFICAT_MATIERE"]);
    const pending=await readReceiptReturnControl(receipt,receiptLine,true,true);
    expect(pending).toMatchObject({supplierMaterial:{quantity:10,accepted:false},canRecord:true,
      validationBlock:{code:"SUBCONTRACT_RETURN_DOCUMENTS_REQUIRED",
      details:{documentCodes:["BON_LIVRAISON","CERTIFICAT_CONFORMITE","CERTIFICAT_MATIERE"]}}});
    const command=supplierSubcontractReturnControlSchema.parse({
      idempotencyKey:randomUUID(),expectedVersion:before.version,materialProvider:"SUPPLIER",
      documentsVerified:true,quantity:10,appearance:"OK",successorId:ids.successor});
    const actor={...ids.audit,role:ids.audit.user_role,request_id:null};
    const save=()=>recordSupplierSubcontractControl(receipt,receiptLine,command,actor);
    await expect(save()).rejects.toMatchObject({status:409,code:"SUBCONTRACT_RETURN_DOCUMENTS_REQUIRED"});
    await documents();
    const accepted=await save();
    expect(accepted).toMatchObject({accepted:true,completed:true,destination:"NEXT_OPERATION",quantity:10});
    expect(await save()).toEqual(accepted);
    const after=await readProcessingLine(pool,receiptLine);
    expect(after.subcontract).toMatchObject({supplierMaterial:true,linked:true,links:[]});
    expect(after).toMatchObject({stage:"DONE",transferred:10,stocked:0});
    expect((await pool.query("SELECT lot_status FROM public.lots WHERE id=$1",[lot])).rows[0]).toEqual({lot_status:"LIBERE"});
    expect((await pool.query(`SELECT quantity::int,successor_operation_id FROM public.production_transfer_batches
      WHERE supplier_subcontract_receipt_line_id=$1`,[receiptLine])).rows).toEqual([{quantity:10,successor_operation_id:ids.successor}]);
    expect((await pool.query("SELECT 1 FROM public.subcontract_work_packages WHERE of_operation_id=$1",[ids.operation])).rowCount).toBe(0);
  });

  it("serializes two return sessions, prevents over-return, preserves an append-only ledger, and blocks finalisation while custody is open", async () => {
    ids = await subcontractRouteFixture();
    const created = await createPackage();
    expect(created.status,JSON.stringify(created.body)).toBe(201);
    const packageId = created.body.id as string;
    expect((await request(app).post(`/api/v1/subcontract-work-packages/${packageId}/issues`).set("Idempotency-Key", randomUUID()).send({ lot_id: ids.issueLot, unit: "U", qty: 10 })).status).toBe(201);
    const {lot} = await ids.received(6);

    const keys=[randomUUID(),randomUUID()] as const;
    const [left, right] = await Promise.all([
      postReturn(packageId,lot,6,keys[0]),
      postReturn(packageId,lot,6,keys[1]),
    ]);
    expect([left.status, right.status].sort(),JSON.stringify([left.body,right.body])).toEqual([201, 409]);
    expect([left.body.code, right.body.code]).toContain("SUBCONTRACT_OVER_RETURN");
    const replay=await postReturn(packageId,lot,6,left.status===201?keys[0]:keys[1]);
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({idempotent_replay:true,ledger_event_id:(left.status===201?left:right).body.ledger_event_id});
    const repeated=await postReturn(packageId,lot,4);
    expect.soft(repeated.status).toBe(409);
    expect.soft(repeated.body.code).toBe("SUBCONTRACT_RETURN_ALREADY_REGISTERED");
    const ledger = await pool.query("SELECT event_type,qty FROM public.subcontract_work_package_ledger WHERE package_id=$1 ORDER BY created_at", [packageId]);
    expect(ledger.rows).toHaveLength(2);
    expect(ledger.rows.map((row) => [row.event_type, Number(row.qty)])).toEqual(expect.arrayContaining([["ISSUE", 10], ["RETURN", 6]]));

    const close = await request(app).post(`/api/v1/subcontract-work-packages/${packageId}/close`).send({ expected_row_version: 1, reason: "Should remain blocked" });
    expect(close.status).toBe(409);
    expect(close.body.code).toBe("SUBCONTRACT_CUSTODY_OPEN");
    await expect(pool.query("DELETE FROM public.subcontract_work_package_ledger WHERE package_id=$1", [packageId])).rejects.toMatchObject({ code: "55000" });
    await expect(pool.query("UPDATE public.subcontract_work_package_ledger SET qty=1 WHERE package_id=$1", [packageId])).rejects.toMatchObject({ code: "55000" });
  });
});
