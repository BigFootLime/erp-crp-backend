import { repoRefuseIndex } from "./index-refusal.repository";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { repoReusePreparationStock } from "./preparation-stock-reuse.repository";
import { reconcileReleasedConsolidationLot, repoCreateOfReceipt } from "./production-receipts.repository";
import { createRecursiveOrdresFabrication } from "../domain/of-generation";
import { synchronizeDraftChildrenTx } from "./preparation-children.repository";
import { repoFinalizeVersion } from "../../pieces-techniques/repository/finalize-version.repository";
import { repoCreateNextVersion } from "../../pieces-techniques/repository/versions.repository";
import { repoSaveProgrammingTask } from "./preparation-actions.repository";
import { afterAll, beforeAll, describe, it, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { PLANNED_OPERATION_DURATION_MINUTES_SQL } from "../domain/planned-operation-duration";
import pool from "../../../config/database";
import { repoCreateGammeOperation, repoUpdateGammeOperation } from "../../gammes/repository/gamme-operations.repository";
import { getOperationReadiness } from "./operation-readiness.repository";
import { repoProductionWorklist } from "./production-worklist.repository";
import { readOfDeliveryAffairs } from './of-document-commercial.repository';
import { reserveProducedDeliveryDemands } from './receipt-delivery-reservations.repository';
import { orderMaterialPurchaseNeeds, saveMaterialPurchaseNeedTx } from "../../commande-fournisseur/repository/material-purchasing.repository";
import { createMaterialDraftsTx } from '../../commande-fournisseur/repository/commande-fournisseur.repository';
import { withRealtimeOutboxTransaction } from '../../../shared/realtime/realtime-outbox-transaction';
import {
  evaluateOfPreparation,
  repoSavePreparationDecisions,
  repoReviewPreparationStock,
  repoSelectPreparationVersion,
} from "./production-preparation.repository";
import { repoGenerateSelfInspection } from "./self-inspection.repository";
import { repoCompleteOfDossier, repoOfDossier } from "./of-dossier.repository";
import { configureOfMaterial, getOfMaterial } from "./of-material.repository";
import { confirmOfMaterial } from "./of-material-confirmation.repository";
import { commandCustomerMaterial } from "./customer-material.repository";
import { repoCreateStockReceipt } from "../../receptions/repository/receptions.repository";
import { repoCreateEmplacement } from "../../stock/repository/stock-locations.repository";
import { repoCreateLivraisonFromReservations, repoListPreparationCart, repoVerifyPreparationLot } from "../../livraisons/repository/livraisons.repository";
import { repoListDeliveryAffairs } from "../../livraisons/repository/delivery-affairs.repository";
import { repoGetLivraisonShipmentPreview } from "../../livraisons/repository/livraisons-shipment.repository";
import { repoGetDeliveryQualityRelease } from "../../livraisons/repository/quality-release.repository";
import { qualitySha256 } from "../../qualite/domain/quality-policy";
import { createEmplacementSchema } from "../../stock/validators/stock.validators";
import {
  repoCreateExecution, repoCreatePlan, repoDecideExecution, repoPreviewExecution,
  repoPreviewVerdict, repoRecordMeasurements, repoTransitionPlan,
} from "../../qualite/repository/quality-360.repository";
import { createPlanSchema, measurementInputSchema } from "../../qualite/validators/quality-360.validators";
import { readCentralDependencies } from '../../planning/repository/planning-central.repository';
import { applicableProgram, type OperationContext } from '../../terminals/repository/terminal-dossier.repository';
import {
  repoCreateOrdreFabrication,
  repoGetOrdreFabrication,
  repoSubmitOfTechnicalPreparation,
  repoValidateOfTechnicalPreparation,
} from "./production.repository";
import {
  repoCreateConsolidation,
  repoPreviewConsolidation,
  repoGetConsolidation,
  repoDissolveConsolidation,
} from "./production-consolidation.repository";
import {
  seedProductionWorkbenchFixture,
  seedWorkbenchStock,
} from "../../../__tests__/fixtures/production-workbench.fixture";
const workbenchDatabase = new URL(process.env.DATABASE_URL ?? "postgresql://127.0.0.1/off");
const managedPort = process.env.CERP_E2E_DB_PORT ?? "55432";
const isolated = process.env.CERP_E2E_ISOLATED === "1" && (
  process.env.DATABASE_URL === "postgresql://cerp_712@127.0.0.1:55432/cerp_test" ||
  (process.env.CERP_WORKBENCH_POSTGRES_TEST === "1" && process.env.CERP_E2E_MANAGED_STACK === "1" &&
    workbenchDatabase.hostname === "127.0.0.1" && workbenchDatabase.port === managedPort &&
    workbenchDatabase.username === "cerp_e2e" && workbenchDatabase.pathname === "/cerp_test")
);
async function prepareFixture(
  f: Awaited<ReturnType<typeof seedProductionWorkbenchFixture>>,
) {
  let e = await evaluateOfPreparation(pool, f.ids[0]);
  const decisions = {
    material: f.manufacturingMode === "ASSEMBLY"
      ? { mode: "NOT_REQUIRED" as const, reason: "Montage de sous-pièces fabriquées" }
      : { mode: "REQUIRED" as const },
    treatment: {
      mode: "NOT_REQUIRED" as const,
      reason: "Aucun traitement prévu",
    },
    subcontract: {
      mode: "NOT_REQUIRED" as const,
      reason: "Fabrication interne",
    },
    programming: {
      mode: "NONE" as const,
      reason: "Opération manuelle de démonstration",
    },
  };
  await repoSavePreparationDecisions(
    f.ids[0],
    {
      expected_updated_at: e.of.updated_at,
      version_id: f.version,
      expected_version: e.profile_version,
      decisions,
    },
    f.audit,
  );
  for (const id of f.ids.slice(0, 2)) {
    e = await evaluateOfPreparation(pool, id);
    e = await repoReviewPreparationStock(
      id,
      {
        expected_updated_at: e.of.updated_at,
        source_hash: e.stock_hash,
        reason: "Aucun stock de démonstration disponible",
      },
      f.audit,
    );
    e = await repoGenerateSelfInspection(id, e.of.updated_at, f.audit);
    await repoSubmitOfTechnicalPreparation({
      id,
      body: { expected_updated_at: e.of.updated_at },
      audit: f.audit,
    });
    e = await evaluateOfPreparation(pool, id);
    await repoValidateOfTechnicalPreparation({
      id,
      body: { expected_updated_at: e.of.updated_at },
      audit: f.audit,
    });
  }
}
async function prepareConsolidationMaterial(
  f: Awaited<ReturnType<typeof seedProductionWorkbenchFixture>>,
) {
  const initial = await getOfMaterial(f.ids[0]);
  if (!initial.enabled) throw Error("Material workflow required by the isolated fixture");
  const article = initial.needs[0].articleId!;
  const stock = await seedWorkbenchStock({ ...f, code: `${f.code}-MP` }, 35, "LIBERE", {
    articleId: article, stockUnit: "kg", warehouseCode: "NEW-MP", technicalVersionId: null,
  });
  expect((await pool.query(`SELECT b.id FROM public.stock_batches b
    JOIN public.stock_levels s ON s.id=b.stock_level_id
    JOIN public.lots l ON l.id=b.lot_id
    JOIN public.emplacements e ON e.location_id=s.location_id
    WHERE b.id=$1::uuid AND l.article_id=$2::uuid`, [stock.batch, article])).rowCount).toBe(1);
  for (const id of f.ids.slice(0, 2)) {
    let material = await getOfMaterial(id);
    if (!material.enabled) throw Error("Material workflow required by the isolated fixture");
    const needKey = material.needs[0].key;
    await configureOfMaterial(id, needKey, {
      expectedVersion: material.version, idempotencyKey: randomUUID(),
      configuration: {
        operationId: material.operations[0].id,
        requirements: { grade: null, condition: null, ownerClientId: null, dimensions: {}, certificates: [], manualChecks: [] },
        supplyMode: "PURCHASE", supplierId: null, destinationId: null, allowPartial: false,
        debitRule: { form: "UNIT", stockUnit: "kg", unitsPerBlank: 1, kerfPerBlank: 0, yieldValidated: true },
      },
    }, f.audit);
    material = await getOfMaterial(id);
    if (!material.enabled) throw Error("Material workflow required by the isolated fixture");
    expect(material.needs[0].blockers).toEqual([]);
    const candidate = material.needs[0].candidates.find(c => c.lot.batchId === stock.batch);
    expect(candidate?.reasons).toEqual([]);
    expect(candidate?.available).toBeGreaterThanOrEqual(material.needs[0].required);
    const confirmed = await confirmOfMaterial(id, {
      expectedVersion: material.version, idempotencyKey: randomUUID(),
      selections: [{ needKey, batchId: stock.batch, quantity: material.needs[0].required }],
      futureSelections: [],
    }, f.audit, false);
    expect(confirmed.coverage.needs[0].reserved).toBe(material.needs[0].required);
  }
  return stock;
}
async function seedCuttingFixture() {
  const f = await seedProductionWorkbenchFixture();
  await pool.query(
    "UPDATE public.pieces_techniques_operations SET type_operation='DECOUPE',designation='Découpe' WHERE gamme_id=$1",
    [f.gamme],
  );
  return f;
}


describe.skipIf(!isolated)(
  "Production workbench — real isolated PostgreSQL",
  () => {
    let fixture: Awaited<ReturnType<typeof seedProductionWorkbenchFixture>>;
    beforeAll(async () => {
      fixture = await seedCuttingFixture();
      await pool.query("UPDATE public.app_feature_flags SET enabled=true WHERE key='PRODUCTION_MATERIAL_WORKFLOW'");
    });
    afterAll(async () => {
      await pool.end();
    });
    it.each([[0,0],[4,0],[0,5]])("allocates released index rework once and keeps only excess free (first %i, lost %i)",async(first,lost)=>{
      const f=await seedProductionWorkbenchFixture({indexImpact:true});
      const parent=f.ids[0],version=randomUUID();
      await pool.query(`INSERT INTO public.piece_technique_versions(id,piece_technique_id,indice,plan_reference,statut,is_current,date_revision,version_interne,code_metier,code_metier_normalise,created_at)
        VALUES($1,$2,'0',$3,'OBSOLETE',false,now()-interval '90 days',2,$3,$3,now()-interval '90 days')`,[version,f.piece,f.code+"-OLD"]);
      const input=await seedWorkbenchStock({...f,version},13,"LIBERE",{scope:"OLD"});
      const [{ id: order }] = (await pool.query(`INSERT INTO public.commande_client(numero,client_id,order_type,delivery_prepayment_requirement)
        VALUES($1,'901','FERME','NOT_REQUIRED') RETURNING id::text`, [`${f.code}-RECEPTION`])).rows;
      const [{ id: line }] = (await pool.query(`INSERT INTO public.commande_ligne(commande_id,code_piece,designation,article_id,quantite,delai_client)
        VALUES($1,$2,'Support de recette',$3::uuid,10,'2030-12-04') RETURNING id::text`, [order,f.code,f.article])).rows;
      const [{ id: affair }] = (await pool.query(`INSERT INTO public.affaire(reference,client_id,commande_id,type_affaire,statut,date_ouverture)
        VALUES($1,'901',$2,'livraison','OUVERTE','2030-11-30') RETURNING id::text`, [`${f.code}-LIV`,order])).rows;
      await pool.query(`INSERT INTO public.commande_ligne_affaire_allocation(commande_id,commande_ligne_id,article_ref_id,
        livraison_affaire_id,qty_ordered,qty_to_produce) VALUES($1,$2,$3::uuid,$4,10,10)`, [order,line,f.article,affair]);
      await pool.query("UPDATE public.ordres_fabrication SET commande_id=$2,commande_ligne_id=$3,affaire_id=$4 WHERE id=$1",[parent,order,line,affair]);
      const before=await evaluateOfPreparation(pool,parent);
      const cmd={disposition:"INDEX_REWORK" as const,minutes:90,reason:"Reprise dimensionnelle",visa:true as const,
        expected_updated_at:before.of.updated_at,source_hash:before.stock_hash,routing_hash:before.source_hash,
        idempotency_key:randomUUID(),version_id:version,batches:[{id:input.batch,quantity:13}]};
      const response=await repoRefuseIndex(parent,cmd,f.audit);
      const ofId=response.index_rework!.child;
      expect((await repoRefuseIndex(parent,cmd,f.audit)).index_rework!.child).toBe(ofId);
      await prepareFixture({...f,ids:[ofId]});
      const dossier = await repoOfDossier(ofId);
      if (!dossier.enabled) throw Error("Expected an isolated workbench dossier");
      await repoCompleteOfDossier(ofId, { expectedVersion: dossier.version, idempotencyKey: randomUUID() }, f.audit);
      await pool.query("UPDATE public.of_operations SET status='DONE', ended_at=now() WHERE of_id=$1 AND status::text<>'CANCELLED'", [ofId]);
      const ready=(await pool.query("UPDATE public.ordres_fabrication SET statut='TERMINE',quantite_bonne=13-$2::numeric,quantite_rebut=$2::numeric WHERE id=$1 RETURNING updated_at::text",[ofId,lost])).rows[0];
      const locationIds = new Map<string, string>();
      const previousDestinations = (await pool.query(
        "SELECT to_jsonb(d) AS row FROM public.stock_lane_destinations d WHERE lane IN ('FREE','DELIVERY','ASSEMBLY')",
      )).rows.map(({ row }) => row);
      try {
        for (const [lane, suffix] of [["FREE", "LIB"], ["DELIVERY", "DEL"], ["ASSEMBLY", "ASM"]]) {
          const { location } = await seedWorkbenchStock({ ...f, code: `${f.code}-${suffix}` }, 0, "QUARANTAINE", { withQuality: false });
          await pool.query(`UPDATE public.emplacements SET location_type='STORAGE', is_active=true, allow_inbound=true, allow_outbound=true
            WHERE location_id=$1::uuid`, [location]);
          await pool.query(`INSERT INTO public.stock_lane_locations(location_id,lane,updated_by) VALUES($1::uuid,$2,$3)`,
            [location,lane,f.audit.user_id]);
          await pool.query(`INSERT INTO public.stock_lane_destinations(location_id,lane,updated_by) VALUES($1::uuid,$2,$3)
            ON CONFLICT(lane) DO UPDATE SET location_id=EXCLUDED.location_id, updated_by=EXCLUDED.updated_by`,
            [location,lane,f.audit.user_id]);
          locationIds.set(lane, location);
        }


        const command = {
          of_id: ofId, idempotency_key: randomUUID(), audit: f.audit,
          body: { article_id: f.article, qty_ok: 13-first-lost, qty_scrap: 0, qty_rework: 0, unite: "u",
            lot_mode: "NEW", quality_status: "LIBERE", receipt_inspection: "CONFORME",
            expected_of_updated_at: ready.updated_at } as const,
        };
        await expect(repoCreateOfReceipt({ ...command, body: {
          ...command.body, receipt_inspection: undefined, location_id: locationIds.get("FREE"),
        } })).rejects.toMatchObject({ code: "QUALITY_RECEIPT_RELEASE_REQUIRES_CONTROL" });
        if(first){
          const partial={...command,idempotency_key:randomUUID(),body:{...command.body,qty_ok:first}};
          const firstReceipt=await repoCreateOfReceipt(partial);
          expect(firstReceipt.auto_reserved_qty).toBe(first);
          expect((await repoCreateOfReceipt(partial)).lot_id).toBe(firstReceipt.lot_id);
          expect((await evaluateOfPreparation(pool,parent)).ready).toBe(false);
          const refreshed=(await pool.query("SELECT updated_at::text FROM public.ordres_fabrication WHERE id=$1",[ofId])).rows[0];
          command.body={...command.body,expected_of_updated_at:refreshed.updated_at};
        }
        const result = await repoCreateOfReceipt(command);
        if(lost) expect(result).toMatchObject({quality_status:"LIBERE",auto_reserved_qty:8,available_qty:0})
        else expect(result).toMatchObject({ quality_status: "LIBERE", auto_reserved_qty: 10-first, available_qty: 3, non_conformity_id: null,
          lane_distribution: { physical_routing_applied: true, destinations: expect.arrayContaining([
            expect.objectContaining({ lane: "DELIVERY", quantity: String(10-first), location_id: locationIds.get("DELIVERY") }),
            expect.objectContaining({ lane: "FREE", quantity: "3", location_id: locationIds.get("FREE") }),
          ]) } });
        expect((await repoCreateOfReceipt(command)).lot_id).toBe(result.lot_id);
        const summary=(await pool.query("SELECT statut,quantite_lancee::float8 remaining,technical_preparation->>'stock_reuse_quantity' qty FROM public.ordres_fabrication WHERE id=$1",[parent])).rows[0];
        expect(summary).toMatchObject(lost?{statut:"BROUILLON",remaining:2,qty:"8"}:{statut:"ANNULE",qty:"10"});
      } finally {
        await pool.query(`DELETE FROM public.stock_lane_destinations WHERE location_id=ANY($1::uuid[])`, [[...locationIds.values()]]);
        await pool.query(
          "INSERT INTO public.stock_lane_destinations SELECT * FROM jsonb_populate_recordset(NULL::public.stock_lane_destinations, $1::jsonb) ON CONFLICT(lane) DO NOTHING",
          [JSON.stringify(previousDestinations)],
        );
      }
    });
    it("routes an inspected production receipt immediately and only sends a deviation to Quality", async () => {
      const f = await seedProductionWorkbenchFixture();
      await prepareFixture(f);
      const [ofId, deviationOfId] = f.ids;
      const dossier = await repoOfDossier(ofId);
      if (!dossier.enabled) throw Error("Expected an isolated workbench dossier");
      await repoCompleteOfDossier(ofId, { expectedVersion: dossier.version, idempotencyKey: randomUUID() }, f.audit);
      await pool.query("UPDATE public.of_operations SET status='DONE', ended_at=now() WHERE of_id=$1 AND status::text<>'CANCELLED'", [ofId]);

      const [{ id: order }] = (await pool.query(`INSERT INTO public.commande_client(numero,client_id,order_type,delivery_prepayment_requirement)
        VALUES($1,'901','FERME','NOT_REQUIRED') RETURNING id::text`, [`${f.code}-RECEPTION`])).rows;
      await pool.query(`INSERT INTO public.commande_historique(commande_id,user_id,nouveau_statut)
        VALUES($1,$2,'PRODUCTION_TERMINEE')`, [order,f.audit.user_id]);
      const orderStatus = async () => (await pool.query(`SELECT nouveau_statut FROM public.commande_historique
        WHERE commande_id=$1 ORDER BY date_action DESC,id DESC LIMIT 1`, [order])).rows[0].nouveau_statut;
      const [{ id: line }] = (await pool.query(`INSERT INTO public.commande_ligne(commande_id,code_piece,designation,article_id,quantite,delai_client)
        VALUES($1,$2,'Support de recette',$3::uuid,1,'2030-12-04') RETURNING id::text`, [order,f.code,f.article])).rows;
      const [{ id: affair }] = (await pool.query(`INSERT INTO public.affaire(reference,client_id,commande_id,type_affaire,statut,date_ouverture)
        VALUES($1,'901',$2,'livraison','OUVERTE','2030-11-30') RETURNING id::text`, [`${f.code}-LIV`,order])).rows;
      await pool.query(`INSERT INTO public.commande_ligne_affaire_allocation(commande_id,commande_ligne_id,article_ref_id,
        livraison_affaire_id,qty_ordered,qty_to_produce) VALUES($1,$2,$3::uuid,$4,1,1)`, [order,line,f.article,affair]);
      const ready = (await pool.query(`UPDATE public.ordres_fabrication SET statut='TERMINE',quantite_bonne=6,
        commande_id=$2,commande_ligne_id=$3,affaire_id=$4 WHERE id=$1 RETURNING updated_at::text`, [ofId,order,line,affair])).rows[0];
      const locationIds = new Map<string, string>();
      const previousDestinations = (await pool.query(
        "SELECT to_jsonb(d) AS row FROM public.stock_lane_destinations d WHERE lane IN ('FREE','DELIVERY','ASSEMBLY')",
      )).rows.map(({ row }) => row);
      try {
        for (const [lane, suffix] of [["FREE", "LIB"], ["DELIVERY", "DEL"], ["ASSEMBLY", "ASM"]]) {
          const { location } = await seedWorkbenchStock({ ...f, code: `${f.code}-${suffix}` }, 0, "QUARANTAINE", { withQuality: false });
          await pool.query(`UPDATE public.emplacements SET location_type='STORAGE', is_active=true, allow_inbound=true, allow_outbound=true
            WHERE location_id=$1::uuid`, [location]);
          await pool.query(`INSERT INTO public.stock_lane_locations(location_id,lane,updated_by) VALUES($1::uuid,$2,$3)`,
            [location,lane,f.audit.user_id]);
          await pool.query(`INSERT INTO public.stock_lane_destinations(location_id,lane,updated_by) VALUES($1::uuid,$2,$3)
            ON CONFLICT(lane) DO UPDATE SET location_id=EXCLUDED.location_id, updated_by=EXCLUDED.updated_by`,
            [location,lane,f.audit.user_id]);
          locationIds.set(lane, location);
        }


        const command = {
          of_id: ofId, idempotency_key: randomUUID(), audit: f.audit,
          body: { article_id: f.article, qty_ok: 4, qty_scrap: 0, qty_rework: 0, unite: "u",
            lot_mode: "NEW", quality_status: "LIBERE", receipt_inspection: "CONFORME",
            expected_of_updated_at: ready.updated_at } as const,
        };
        await expect(repoCreateOfReceipt({ ...command, body: {
          ...command.body, receipt_inspection: undefined, location_id: locationIds.get("FREE"),
        } })).rejects.toMatchObject({ code: "QUALITY_RECEIPT_RELEASE_REQUIRES_CONTROL" });
        const result = await repoCreateOfReceipt(command);
        expect(await orderStatus()).toBe("PRODUCTION_TERMINEE");
        expect(result).toMatchObject({ quality_status: "LIBERE", auto_reserved_qty: 1, available_qty: 3, non_conformity_id: null,
          lane_distribution: { physical_routing_applied: true, destinations: expect.arrayContaining([
            expect.objectContaining({ lane: "DELIVERY", quantity: "1", location_id: locationIds.get("DELIVERY") }),
            expect.objectContaining({ lane: "FREE", quantity: "3", location_id: locationIds.get("FREE") }),
          ]) } });
        await expect(repoCreateOfReceipt(command)).resolves.toMatchObject({ lot_id: result.lot_id, idempotent_replay: true });
        const balances = await pool.query(`SELECT level.location_id::text, batch.qty_total::int, batch.qty_reserved::int
          FROM public.stock_batches batch JOIN public.stock_levels level ON level.id=batch.stock_level_id
          WHERE batch.lot_id=$1::uuid AND batch.qty_total>0 ORDER BY batch.qty_total`, [result.lot_id]);
        expect(balances.rows).toEqual([
          { location_id: locationIds.get("DELIVERY"), qty_total: 1, qty_reserved: 1 },
          { location_id: locationIds.get("FREE"), qty_total: 3, qty_reserved: 0 },
        ]);
        const controls = await pool.query(`SELECT verdict,qty_released::int FROM public.quality_control WHERE lot_id=$1::uuid`, [result.lot_id]);
        expect(controls.rows).toEqual([{ verdict: "CONFORME", qty_released: 4 }]);

        expect(result.reservation_id).toBeTruthy();
        const scope = { commande_id: Number(order), page: 1, pageSize: 10 };
        const affairs = await repoListDeliveryAffairs({ ...scope, q: "", state: "ALL" });
        expect(affairs.items).toMatchObject([{
          can_prepare: true, available_qty: 1, preparable_reservation_ids: [result.reservation_id],
        }]);
        expect(affairs.items[0]).not.toHaveProperty("usable_reserved_qty");
        const readCoverage = async () => (await repoListDeliveryAffairs({
          ...scope, q: "", state: "ALL", with_coverage: "1",
        })).items[0];
        expect(await readCoverage()).toMatchObject({ reserved_qty: 1, usable_reserved_qty: 1 });
        const readyScope = { ...scope, delivery_lane_only: true };
        expect((await repoListPreparationCart(readyScope)).items).toMatchObject([
          { reservation_id: result.reservation_id, deliverable_qty: 1 },
        ]);
        await pool.query("UPDATE public.emplacements SET allow_outbound=false WHERE location_id=$1", [locationIds.get("DELIVERY")]);
        try {
          expect(await readCoverage()).toMatchObject({ reserved_qty: 1, usable_reserved_qty: 0 });
          expect((await repoListPreparationCart(readyScope)).total).toBe(0);
        } finally {
          await pool.query("UPDATE public.emplacements SET allow_outbound=true WHERE location_id=$1", [locationIds.get("DELIVERY")]);
        }
        const cart = await repoListPreparationCart(scope);
        expect(cart.items).toMatchObject([{ reservation_id: result.reservation_id, deliverable_qty: 1 }]);
        expect(cart.items[0]).not.toHaveProperty("remaining_qty");
        // Legacy affairs can retain their launch status after technical validation.
        await pool.query("UPDATE public.affaire SET delivery_readiness_state='WAITING_TECHNICAL' WHERE id=$1", [affair]);
        expect((await repoListPreparationCart(scope)).total).toBe(0);
        expect((await repoListDeliveryAffairs({ ...scope, q: "", state: "ALL" })).items).toMatchObject([{ can_prepare: false }]);
        expect(await readCoverage()).toMatchObject({ can_prepare: false, usable_reserved_qty: 1 });
        const latest = (await pool.query("SELECT updated_at::text FROM public.ordres_fabrication WHERE id=$1", [ofId])).rows[0];
        const finalReceipt = { ...command, idempotency_key: randomUUID(), body: {
          ...command.body, qty_ok: 2, expected_of_updated_at: latest.updated_at,
        } };
        await expect(repoCreateOfReceipt(finalReceipt)).resolves.toMatchObject({ quality_status: "LIBERE", available_qty: 2 });
        expect(await orderStatus()).toBe("PRET_LIVRAISON");
        await expect(repoCreateOfReceipt(finalReceipt)).resolves.toMatchObject({ idempotent_replay: true });
        const transitions = await pool.query(`SELECT count(*)::int AS count FROM public.commande_historique
          WHERE commande_id=$1 AND nouveau_statut='PRET_LIVRAISON'`, [order]);
        expect(transitions.rows[0].count).toBe(1);

        for (const state of ["WAITING_TECHNICAL", "PARTIALLY_AVAILABLE"]) {
          await pool.query("UPDATE public.affaire SET delivery_readiness_state=$2 WHERE id=$1", [affair, state]);
          expect((await repoListDeliveryAffairs({ ...scope, q: "", state: "ALL" })).items)
            .toMatchObject([{ can_prepare: true, preparable_reservation_ids: [result.reservation_id] }]);
          expect((await repoListPreparationCart(scope)).items)
            .toMatchObject([{ reservation_id: result.reservation_id, deliverable_qty: 1 }]);
        }
        // One released unit is already in the delivery lane. The other 39 still need production.
        await pool.query("UPDATE public.commande_ligne SET quantite=40 WHERE id=$1", [line]);
        await pool.query("UPDATE public.commande_ligne_affaire_allocation SET qty_ordered=40,qty_to_produce=40 WHERE commande_ligne_id=$1", [line]);
        await pool.query("UPDATE public.ordres_fabrication SET commande_id=$2,commande_ligne_id=$3,affaire_id=$4 WHERE id=$1", [deviationOfId,order,line,affair]);
        const preparable = () => repoListDeliveryAffairs({ ...scope, q: "", state: "ALL", preparable: "1", pageSize: 1 });
        expect(await preparable()).toMatchObject({total:1,items:[{available_qty:1, remaining_qty:40}]});
        expect((await repoListPreparationCart({ ...scope, include_balance: true, include_units: true })).items)
          .toMatchObject([{ reservation_id: result.reservation_id, deliverable_qty: 1, remaining_qty: 40 }]);
        const partial = async () => (await repoListDeliveryAffairs({ ...scope, q: "", state: "ALL" })).items[0];
        for (const state of ["PARTIALLY_AVAILABLE", "WAITING_STOCK"]) {
          await pool.query("UPDATE public.affaire SET delivery_readiness_state=$2 WHERE id=$1", [affair, state]);
          expect(await partial()).toMatchObject({ requested_qty: 40, reserved_qty: 1, remaining_qty: 40,
            can_prepare: true, available_qty: 1, preparable_reservation_ids: [result.reservation_id] });
          expect((await repoListPreparationCart(scope)).items).toMatchObject([{ reservation_id: result.reservation_id, deliverable_qty: 1 }]);
        }
        const changeLane = (lane: string) => pool.query("UPDATE public.stock_lane_locations SET lane=$2 WHERE location_id=$1", [locationIds.get("DELIVERY"),lane]);
        try {
          await changeLane("FREE");
          expect(await partial()).toMatchObject({ can_prepare: true, available_qty: 1 });
          expect((await repoListPreparationCart(scope)).total).toBe(1);
          expect((await repoListPreparationCart(readyScope)).total).toBe(0);
          await changeLane("ASSEMBLY");
          expect(await partial()).toMatchObject({ can_prepare: false, available_qty: 0 });
          expect((await repoListPreparationCart(scope)).total).toBe(0);
        } finally {
          await changeLane("DELIVERY");
        }
        await pool.query("UPDATE public.lots SET expiry_at=current_date-2 WHERE id=$1", [result.lot_id]);
        try {
          expect(await readCoverage()).toMatchObject({ reserved_qty: 1, usable_reserved_qty: 0 });
          expect(await partial()).toMatchObject({ can_prepare: false, reserved_qty: 1, available_qty: 0 });
          expect((await repoListPreparationCart(scope)).total).toBe(0);
        } finally {
          await pool.query("UPDATE public.lots SET expiry_at=NULL WHERE id=$1", [result.lot_id]);
        }
        await pool.query("UPDATE public.emplacements SET allow_outbound=false WHERE location_id=$1", [locationIds.get("DELIVERY")]);
        try {
          expect(await partial()).toMatchObject({ can_prepare: false, reserved_qty: 1, available_qty: 0, preparable_reservation_ids: [] });
          expect(await preparable()).toMatchObject({ total:0, items:[] });
          expect((await repoListPreparationCart(scope)).total).toBe(0);
        } finally {
          await pool.query("UPDATE public.emplacements SET allow_outbound=true WHERE location_id=$1", [locationIds.get("DELIVERY")]);
        }
        await expect(repoVerifyPreparationLot({
          reservation_id: result.reservation_id!, qty: 1, scanned_lot_code: result.lot_code + "9",
        }, f.audit.user_id)).rejects.toMatchObject({ status:409, code:"LOT_SCAN_MISMATCH" });
        expect((await repoListPreparationCart(scope)).items[0].verified_qty).toBe(0);
        await repoVerifyPreparationLot({
          reservation_id: result.reservation_id!, qty: 1, scanned_lot_code: result.lot_code,
        }, f.audit.user_id);
        const delivery = await repoCreateLivraisonFromReservations({
          body: { items: [{ reservation_id: result.reservation_id!, qty: 1 }] },
          user_id: f.audit.user_id, idempotency_key: randomUUID(),
        });
        expect((await pool.query("SELECT statut FROM public.bon_livraison WHERE id=$1", [delivery.id])).rows)
          .toEqual([{ statut: "READY" }]);
        expect((await repoListPreparationCart(scope)).total).toBe(0);
        expect(await partial()).toMatchObject({ can_prepare: false, remaining_qty: 40, shipped_qty: 0, prepared_qty: 1 });
        expect(await readCoverage()).toMatchObject({ usable_reserved_qty: 1, reserved_qty: 1, shipped_qty: 0 });
        const preview = await repoGetLivraisonShipmentPreview(delivery.id);
        expect(preview?.reliquats).toMatchObject([{
          quantity_ordered: 40, quantity_remaining_before_shipment: 40,
          quantity_in_shipment: 1, quantity_remaining_after_shipment: 39,
        }]);
        expect(preview?.can_ship).toBe(false);
        expect(preview?.blockers.map(blocker => blocker.code)).toEqual(expect.arrayContaining([
          "CUSTOMER_ACKNOWLEDGEMENT_REQUIRED", "DOCUMENT_PACK_REQUIRED",
        ]));
        await pool.query("UPDATE public.ordres_fabrication SET commande_id=NULL,commande_ligne_id=NULL,affaire_id=NULL WHERE id=$1", [deviationOfId]);
        const decision = (await pool.query(`
          SELECT d.id::text FROM public.quality_release_decision d
          JOIN public.quality_control c ON c.id=d.quality_control_id
          WHERE c.lot_id=$1::uuid AND c.trigger_type='RECEPTION'`, [result.lot_id])).rows[0];
        const deliveryQuality = await repoGetDeliveryQualityRelease(delivery.id);
        expect(deliveryQuality).toMatchObject({
          state: "READY",
          targets: [expect.objectContaining({ lot_id: result.lot_id, qty_allowed: 1, release_decision_id: decision.id })],
        });
        const tx = await pool.connect();
        try {
          await tx.query("BEGIN");
          const replacedPolicy = await tx.query(`
            UPDATE public.quality_delivery_release_policy SET status='SUPERSEDED'
            WHERE code='SOL05-DELIVERY-RELEASE' AND status='ACTIVE'`);
          expect(replacedPolicy.rowCount).toBe(1);
          expect(await repoGetDeliveryQualityRelease(delivery.id, tx)).toMatchObject({
            state: "UNKNOWN",
            reasons: [expect.objectContaining({ code: "QUALITY_POLICY_MISSING" })],
          });
          const rules = {
            schema: "cerp.quality.delivery-release-policy.v2",
            engine: "CERP_QUALITY_ELIGIBILITY_V1",
            aggregate_scope: "ALL_DELIVERY_ALLOCATIONS",
            derogation_mode: "FORBIDDEN",
            required_control_triggers: ["LOT_RELEASE"],
            require_independent_decider: true,
            required_documents: [],
          };
          await tx.query(`
            INSERT INTO public.quality_delivery_release_policy
              (code,version,label,status,justification,rules,rules_sha256,signature_reference,document_reference,
               signed_by,signed_at,activated_by,activated_at,valid_from,created_by,updated_by)
            VALUES('SOL05-RECEIPT-STRICT',1,'Politique stricte de recette','ACTIVE','Fixture locale isolée',
              $1::jsonb,$2,'SIGNATURE-FICTIVE','DOCUMENT-FICTIF',$3,now(),$3,now(),now(),$3,$3)`,
          [JSON.stringify(rules), qualitySha256(rules), f.audit.user_id]);
          const strictDeliveryQuality = await repoGetDeliveryQualityRelease(delivery.id, tx);
          expect(strictDeliveryQuality).toMatchObject({
            state: "BLOCKED",
            targets: [expect.objectContaining({ qty_allowed: 0, release_decision_id: null })],
            reasons: expect.arrayContaining([expect.objectContaining({ code: "QUALITY_PLAN_REQUIRED" })]),
          });
        } finally {
          await tx.query("ROLLBACK");
          tx.release();
        }

        const deviationOf = (await pool.query(`UPDATE public.ordres_fabrication SET statut='TERMINE',quantite_bonne=2
          WHERE id=$1 RETURNING updated_at::text`, [deviationOfId])).rows[0];
        const deviation = await repoCreateOfReceipt({ ...command, of_id: deviationOfId, idempotency_key: randomUUID(), body: {
          ...command.body, qty_ok: 2, location_id: locationIds.get("FREE"), receipt_inspection: "NON_CONFORME",
          quality_status: "QUARANTAINE", quality_reason: "Cote hors tolérance", expected_of_updated_at: deviationOf.updated_at,
        } });
        expect(deviation).toMatchObject({ quality_status: "QUARANTAINE", auto_reserved_qty: 0, available_qty: 0,
          non_conformity_id: expect.any(String), lane_distribution: null });
        const incident = await pool.query(`SELECT description,status::text FROM public.non_conformity WHERE id=$1::uuid AND lot_id=$2::uuid`,
          [deviation.non_conformity_id,deviation.lot_id]);
        expect(incident.rows).toEqual([{ description: "Cote hors tolérance", status: "OPEN" }]);
      } finally {
        await pool.query(`DELETE FROM public.stock_lane_destinations WHERE location_id=ANY($1::uuid[])`, [[...locationIds.values()]]);
        await pool.query(
          "INSERT INTO public.stock_lane_destinations SELECT * FROM jsonb_populate_recordset(NULL::public.stock_lane_destinations, $1::jsonb) ON CONFLICT(lane) DO NOTHING",
          [JSON.stringify(previousDestinations)],
        );
      }
    });
    it("shows explicit material requests before a canonical need exists without changing worklist coverage", async () => {
      const f = await seedProductionWorkbenchFixture();
      const ofId = f.ids[0];
      const read = async () => {
        const page = await repoProductionWorklist({q:f.code, queue:"ALL", kind:"ALL", page:1, pageSize:25});
        return (page.items as Array<{id:number; material_state:string}>).find(item => item.id === ofId)!;
      };
      const before = await read();
      expect(before).toMatchObject({material_purchase_requested:false, material_customer_pending:false, material_order_pending:false});
      const {rows:[need]} = await pool.query(`INSERT INTO public.material_purchase_needs
        (of_id,source_ref,article_id,snapshot,created_by,updated_by)
        SELECT $1,a.id,a.article_id,jsonb_build_object('technicalVersion',$2::text),$3,$3
        FROM public.pieces_techniques_achats a WHERE a.piece_technique_version_id=$2::uuid AND a.type_achat='MATIERE'
        RETURNING id,source_ref,article_id`, [ofId,f.version,f.audit.user_id]);
      for (const [status, version, expected] of [
        ["OPEN", f.version, true], ["RFQ", f.version, true], ["RFQ", randomUUID(), false], ["WITHDRAWN", f.version, false],
      ] as const) {
        await pool.query("UPDATE public.material_purchase_needs SET status=$2,snapshot=jsonb_build_object('technicalVersion',$3::text) WHERE id=$1",
          [need.id,status,version]);
        expect(await read()).toMatchObject({material_purchase_requested:expected, material_state:before.material_state});
      }
      const supplier = (await pool.query<{id:string}>("SELECT id::text FROM public.fournisseurs WHERE code='E2E-FOURN-001'")).rows[0].id;
      const request = await withRealtimeOutboxTransaction(await pool.connect(), tx =>
        saveMaterialPurchaseNeedTx(tx, {
          needId:null, sourceRef:need.source_ref, ofId, articleId:need.article_id, designation:"Matière de recette",
          supplierId:supplier, currency:"EUR", destinationId:null, unit:"kg", quantity:10, assigned:5, price:10, due:null,
          requirements:[], operation:"Découpe", technicalVersion:f.version,
        }, f.audit));
      await orderMaterialPurchaseNeeds([request], supplier, f.audit);
      const allocation = await pool.query(`SELECT r.status,r.need_id,b.material_need_id,b.quantite_couverte::float AS quantity
        FROM public.material_purchase_needs r
        JOIN public.commande_fournisseur_ligne l ON l.commande_id=r.order_id
        JOIN public.commande_fournisseur_ligne_besoin b ON b.ligne_id=l.id AND b.besoin_ref=r.source_ref::text
        WHERE r.id=$1`, [request]);
      expect(allocation.rows).toEqual([{status:"ORDERED", need_id:null, material_need_id:null, quantity:5}]);
      expect(await read()).toMatchObject({material_purchase_requested:false, material_order_pending:true,
        material_customer_pending:false, material_state:before.material_state});
      await pool.query("UPDATE public.commande_fournisseur_ligne_besoin SET annule=true WHERE besoin_of_id=$1 AND besoin_ref=$2",
        [ofId,need.source_ref]);
      expect(await read()).toMatchObject({material_order_pending:false, material_state:before.material_state});
    });
    it("shows customer material only for a sent or announced call, including a partial supply", async () => {
      const f = await seedCuttingFixture();
      await prepareFixture(f);
      const id = f.ids[0];
      const material = await getOfMaterial(id);
      if (!material.enabled) throw new Error("Le parcours matière doit être activé.");
      await configureOfMaterial(id,material.needs[0].key,{expectedVersion:material.version,idempotencyKey:randomUUID(),configuration:{
        operationId:material.operations[0].id,requirements:{grade:null,condition:null,ownerClientId:"901",dimensions:{},certificates:[],manualChecks:[]},
        supplyMode:"CUSTOMER",allowPartial:false,supplierId:null,destinationId:null,
        debitRule:{form:"UNIT",stockUnit:"kg",unitsPerBlank:10,kerfPerBlank:0,yieldValidated:true},
      }},f.audit);
      const {rows:[call]} = await pool.query(`INSERT INTO public.of_customer_material_calls
        (need_id,client_id,quantity,unit,requirements,note,created_by,updated_by)
        SELECT id,'901',1,unit,requirements,'Appel fictif partiel',$2,$2 FROM public.of_material_needs
        WHERE of_id=$1 AND need_kind='MATIERE' AND superseded_at IS NULL RETURNING id`, [id,f.audit.user_id]);
      for (const [status, expected] of [["PREPARED",false],["SENT",true],["ANNOUNCED",true],["CANCELLED",false]] as const) {
        await pool.query("UPDATE public.of_customer_material_calls SET status=$2 WHERE id=$1",[call.id,status]);
        const page = await repoProductionWorklist({q:f.code,queue:"MATERIAL_TO_SUPPLY",kind:"ALL",page:1,pageSize:25});
        expect(page.items).toEqual(expect.arrayContaining([expect.objectContaining({id,material_state:"TO_SUPPLY",
          material_customer_pending:expected, material_purchase_requested:false, material_order_pending:false})]));
      }
    });
    it("selects the stocked alternative of a frozen purchase and keeps it after confirmation", async () => {
      const f=await seedProductionWorkbenchFixture()
      const id=f.ids[0], alternative=randomUUID()
      await pool.query(`INSERT INTO public.articles(id,code,designation,article_type,unite,lot_tracking,is_active,article_category,stock_managed,family_code,root_article_id,version_number,plan_index,status,is_sold,row_version,traceability)
        VALUES($1::uuid,$2,'PL-7075-T651-FT','PURCHASED','kg',true,true,'matiere',true,'matiere_premiere',$1::uuid,1,1,'VALIDE',false,1,'{"no_certificate":true,"no_heat_number":true}')`,[alternative,'FT-'+alternative.slice(0,8)])
      const primary=(await pool.query("UPDATE public.pieces_techniques_achats SET alternative_article_ids=ARRAY[$2::uuid] WHERE piece_technique_version_id=$1 AND type_achat='MATIERE' RETURNING article_id",[f.version,alternative])).rows[0].article_id
      await pool.query("UPDATE public.pieces_techniques_operations SET type_operation='DECOUPE',designation='Découpe' WHERE gamme_id=$1",[f.gamme])
      await prepareFixture(f)
      const read=async()=>{const data=await getOfMaterial(id);if(!data.enabled)throw Error('Disabled');return data}
      expect((await read()).needs[0].articleId).toBe(primary)
      const stock=await seedWorkbenchStock({...f,code:f.code+'-FT'},35,'LIBERE',{articleId:alternative,stockUnit:'kg',warehouseCode:'NEW-MP',technicalVersionId:null})
      const available=await read()
      expect(available.needs).toHaveLength(1)
      expect(available.needs[0]).toMatchObject({articleId:alternative,primaryArticleId:primary,traceability:{no_certificate:true}})
      const needKey=available.needs[0].key
      await configureOfMaterial(id,needKey,{expectedVersion:available.version,idempotencyKey:randomUUID(),configuration:{
        operationId:available.operations[0].id,requirements:{grade:null,condition:null,ownerClientId:null,dimensions:{},certificates:[],manualChecks:[]},
        supplyMode:'PURCHASE',allowPartial:false,supplierId:null,destinationId:null,
        debitRule:{form:'UNIT',stockUnit:'kg',unitsPerBlank:1,kerfPerBlank:0,yieldValidated:true}
      }},f.audit)
      const configured=await read()
      await confirmOfMaterial(id,{expectedVersion:configured.version,idempotencyKey:randomUUID(),selections:[{needKey,batchId:stock.batch,quantity:configured.needs[0].required}],futureSelections:[]},f.audit,false)
      await seedWorkbenchStock({...f,code:f.code+'-LAM'},35,'LIBERE',{articleId:primary,stockUnit:'kg',warehouseCode:'NEW-MP',technicalVersionId:null})
      expect((await read()).needs[0]).toMatchObject({articleId:alternative,reserved:configured.needs[0].required})
    })
    it("reserves only an eligible OLD customer opening without manufacturing quality evidence", async () => {
      const fixture = await seedProductionWorkbenchFixture();
      await pool.query("UPDATE public.pieces_techniques_operations SET type_operation='DECOUPE',designation='Découpe' WHERE gamme_id=$1",[fixture.gamme])
      await prepareFixture(fixture);
      const [ofId, otherOfId] = fixture.ids;
      const material = await getOfMaterial(ofId);
      if (!material.enabled) throw new Error("Le parcours matière doit être activé.");
      const need = material.needs[0];
      if (!need.articleId || !material.clientId) throw new Error("La matière et son client sont requis.");
      const key = (version: string) => ({ expectedVersion: version, idempotencyKey: randomUUID() });
      const configured = await configureOfMaterial(ofId, need.key, {
        ...key(material.version), configuration: {
          operationId: material.operations[0].id,
          requirements: { grade: null, condition: null, ownerClientId: material.clientId, dimensions: {}, certificates: [], manualChecks: ["Vérification qualité"] },
          supplyMode: "CUSTOMER", allowPartial: false, supplierId: null, destinationId: null,
          debitRule: { form: "UNIT", stockUnit: "kg", unitsPerBlank: 1, kerfPerBlank: 0, yieldValidated: true },
        },
      }, fixture.audit);
      const {repoCreateHistoricalImport} = await import("../../stock/repository/stock-historical-openings.repository");
      const open = (status: "LIBERE" | "QUARANTAINE",owner=material.clientId!) => repoCreateHistoricalImport({
        kind:"MP", article_id:need.articleId!, quantity:configured.needs[0].required, unite:"kg",
        traceability:{no_certificate:true,no_heat_number:true}, lot_number:randomUUID(),
        historical_shelf:"OLD-TEST", historical_lot_status:status, owner_client_id:owner,
      },fixture.audit,randomUUID());
      const accepted = await open("LIBERE");
      const quarantined = await open("QUARANTAINE");
    const another=(await pool.query<{client_id:string}>(`INSERT INTO public.clients(client_id,client_code,company_name)
      SELECT n::text,'V22-'||n,'V22 autre propriétaire' FROM generate_series(600,999) n
      WHERE NOT EXISTS (SELECT 1 FROM public.clients WHERE client_id=n::text OR client_code='V22-'||n)
      LIMIT 1 RETURNING client_id`)).rows[0].client_id;
    const foreign = await open("LIBERE",another);
      const preview = await getOfMaterial(ofId);
      if (!preview.enabled) throw new Error("Missing coverage");
      const expected = preview.needs[0].candidates.find(c=>c.lot.id===accepted.lot_id);
      const blocked = preview.needs[0].candidates.find(c=>c.lot.id===quarantined.lot_id);
      expect(blocked?.reasons.length).toBeGreaterThan(0);
      expect(blocked?.lot.oldCustomerOpening).not.toBe(true);
    const wrongOwner=preview.needs[0].candidates.find(c=>c.lot.id===foreign.lot_id);
    expect(wrongOwner?.lot.oldCustomerOpening).not.toBe(true);
    expect(wrongOwner?.reasons).toContain("Propriété client incompatible.");
    await expect(confirmOfMaterial(ofId,{...key(preview.version), selections:[{needKey:need.key,batchId:wrongOwner!.lot.batchId,quantity:preview.needs[0].required}],futureSelections:[]},fixture.audit,false)).rejects.toMatchObject({status:expect.any(Number)});
      expect(expected?.lot.oldCustomerOpening).toBe(true);
      expect(expected?.reasons).toEqual([]);
      const command = {...key(preview.version), selections: [{needKey:need.key,batchId:expected!.lot.batchId,quantity:preview.needs[0].required}], futureSelections:[]};
      const result = await confirmOfMaterial(ofId,command,fixture.audit,false);
      expect(result.coverage.needs[0].reserved).toBe(preview.needs[0].required);
      expect((await pool.query("SELECT 1 FROM public.quality_control WHERE lot_id=$1",[accepted.lot_id])).rowCount).toBe(0);
    });

    it("sends customer material only once with a local mail sink and retries explicit refusal", async () => {
      const fixture = await seedProductionWorkbenchFixture();
      await pool.query("UPDATE public.pieces_techniques_operations SET type_operation='DECOUPE',designation='Découpe' WHERE gamme_id=$1",[fixture.gamme])
      await prepareFixture(fixture);
      const [ofId, otherOfId] = fixture.ids;
      const material = await getOfMaterial(ofId);
      if (!material.enabled) throw new Error("Le parcours matière doit être activé.");
      const need = material.needs[0];
      if (!need.articleId || !material.clientId) throw new Error("La matière et son client sont requis.");
      const key = (version: string) => ({ expectedVersion: version, idempotencyKey: randomUUID() });
      const configured = await configureOfMaterial(ofId, need.key, {
        ...key(material.version), configuration: {
          operationId: material.operations[0].id,
          requirements: { grade: null, condition: null, ownerClientId: material.clientId, dimensions: {}, certificates: [], manualChecks: [] },
          supplyMode: "CUSTOMER", allowPartial: false, supplierId: null, destinationId: null,
          debitRule: { form: "UNIT", stockUnit: "kg", unitsPerBlank: 1, kerfPerBlank: 0, yieldValidated: true },
        },
      }, fixture.audit);
      const date = new Date().toISOString().slice(0, 10);
      const note = "Réception de bruts pour une recette fictive";
      const prepared = await commandCustomerMaterial(ofId, {
        ...key(configured.version), action: "PREPARE", needKey: need.key, quantity: 2, needDate: date, note,
      }, fixture.audit);
      const callId = prepared.coverage.customerCalls[0].id;
      const { previewMaterialMail,sendMaterialMail }=await import("./customer-material-mail.repository");
      const { createServer }=await import("node:http");
      const { env }=process;
      const original={...env};
      const requests:string[]=[];
      const sink=createServer((req,res)=>{
        let payload="";
        req.on("data",chunk=>{payload+=chunk.toString()});
        req.on("end",()=>{
          requests.push(payload);
          res.writeHead(requests.length===1 ? 422 : 200,{"content-type":"application/json"});
          res.end(JSON.stringify(requests.length===1?{error:"refus fictif"}:{id:"sink-v22"}));
        });
      });
      await new Promise<void>((resolve, reject) => { sink.once("error", reject); sink.listen(0, "127.0.0.1", resolve); });
      try {
        const addr=sink.address();
        if (!addr || typeof addr==="string") throw Error("local sink unavailable");
        Object.assign(env,{RESEND_API_BASE_URL:"http://127.0.0.1:"+addr.port,RESEND_API_KEY:"fake-local",
          RESEND_FROM:"atelier@example.local",CERP_E2E_MANAGED_STACK:"1",CERP_E2E_EMAIL_SINK:"1"});
        await pool.query("UPDATE public.clients SET email='client@example.local' WHERE client_id=$1",[material.clientId]);
        const preview=await previewMaterialMail(ofId,callId);
        expect(preview.recipients).toContain("client@example.local");
        expect(preview.message).toContain("2 kg");
        const mail={...key(preview.version),callId,recipient:"client@example.local",subject:preview.subject,message:preview.message+"\nEssai <local>"};
        await expect(sendMaterialMail(ofId,{...mail,recipient:"inconnu@example.local"},fixture.audit)).rejects.toMatchObject({code:"MATERIAL_MAIL_CHANGED"});
        expect(requests).toHaveLength(0);
        expect(await sendMaterialMail(ofId,mail,fixture.audit)).toMatchObject({state:"FAILED"});
        expect((await previewMaterialMail(ofId,callId)).history[0]?.state).toBe("FAILED");
        const retry={...mail,...key(preview.version)};
        await Promise.all([sendMaterialMail(ofId,retry,fixture.audit),sendMaterialMail(ofId,retry,fixture.audit)]);
        expect((await sendMaterialMail(ofId,retry,fixture.audit))).toMatchObject({state:"SENT",replayed:true});
        expect(requests).toHaveLength(2);
        expect(JSON.parse(requests[1])).toMatchObject({to:["client@example.local"],text:mail.message,html:expect.stringContaining("&lt;local&gt;")});
        const after=await previewMaterialMail(ofId,callId);
        expect(after.history.map(item=>item.state)).toEqual(["SENT","FAILED"]);
        expect(after.eligible).toBe(false);
        await expect(sendMaterialMail(ofId,{...mail,...key(after.version)},fixture.audit)).rejects.toMatchObject({code:"MATERIAL_MAIL_CHANGED"});
        expect(requests).toHaveLength(2);
      } finally {
        sink.close();
        for(const name of ["RESEND_API_BASE_URL","RESEND_API_KEY","RESEND_FROM","CERP_E2E_MANAGED_STACK","CERP_E2E_EMAIL_SINK"]){
          if(original[name]===undefined)delete env[name];else env[name]=original[name];
        }
      }
    });

    it("reserves released customer material from a call exactly once", async () => {
      const fixture = await seedProductionWorkbenchFixture();
      await pool.query("UPDATE public.pieces_techniques_operations SET type_operation='DECOUPE',designation='Découpe' WHERE gamme_id=$1",[fixture.gamme])
      await prepareFixture(fixture);
      const [ofId, otherOfId] = fixture.ids;
      const material = await getOfMaterial(ofId);
      if (!material.enabled) throw new Error("Le parcours matière doit être activé.");
      const need = material.needs[0];
      if (!need.articleId || !material.clientId) throw new Error("La matière et son client sont requis.");
      const key = (version: string) => ({ expectedVersion: version, idempotencyKey: randomUUID() });
      const configured = await configureOfMaterial(ofId, need.key, {
        ...key(material.version), configuration: {
          operationId: material.operations[0].id,
          requirements: { grade: null, condition: null, ownerClientId: material.clientId, dimensions: {}, certificates: [], manualChecks: [] },
          supplyMode: "CUSTOMER", allowPartial: false, supplierId: null, destinationId: null,
          debitRule: { form: "UNIT", stockUnit: "kg", unitsPerBlank: 1, kerfPerBlank: 0, yieldValidated: true },
        },
      }, fixture.audit);
      const date = new Date().toISOString().slice(0, 10);
      const note = "Réception de bruts pour une recette fictive";
      const prepared = await commandCustomerMaterial(ofId, {
        ...key(configured.version), action: "PREPARE", needKey: need.key, quantity: 2, needDate: date, note,
      }, fixture.audit);
      const callId = prepared.coverage.customerCalls[0].id;
      await expect(commandCustomerMaterial(ofId, {
        ...key(prepared.coverage.version), callId, traceability:{no_certificate:true,no_heat_number:true}, action: "RECEIVE", quantity: 2, date, reference: "BL-CLIENT-FICTIF", note,
      }, fixture.audit)).rejects.toMatchObject({ code: "CUSTOMER_MATERIAL_SEND_REQUIRED" });
      const sent = await commandCustomerMaterial(ofId, {
        ...key(prepared.coverage.version), callId, action: "SENT", reference: "APPEL-CLIENT-FICTIF", note,
      }, fixture.audit);
      const receive = {
        ...key(sent.coverage.version), callId, traceability:{no_certificate:true,no_heat_number:true}, action: "RECEIVE" as const, quantity: 2, date, reference: "BL-CLIENT-FICTIF", note,
      };
      const { reception, coverage } = await commandCustomerMaterial(ofId, receive, fixture.audit);
      if (!reception) throw new Error("La réception de brut client n’a pas été créée.");
      expect((await commandCustomerMaterial(ofId, receive, fixture.audit)).reception).toEqual(reception);
      expect(coverage.customerCalls[0]).toMatchObject({ received: 2, transferred: 0 });

      const warehouse = (await pool.query<{ id: string }>("SELECT id::text FROM public.magasins WHERE code='NEW-MP'")).rows[0];
      const place = await repoCreateEmplacement(warehouse.id, createEmplacementSchema.shape.body.parse({ code: fixture.code }), fixture.audit);
      if (!place) throw new Error("L’emplacement de recette n’a pas été créé.");
      const stock = { qty: 2, unite: "kg", dst_magasin_id: warehouse.id, dst_emplacement_id: place.id };
      await expect(repoCreateStockReceipt(reception.receptionId, reception.lineId, stock, fixture.audit, randomUUID()))
        .rejects.toMatchObject({ code: "LOT_NOT_RELEASED" });

      const actor = { ...fixture.audit, role: "SuperAdmin", request_id: "recette-brut-client" };
      const sampling = { rule: "LOT" };
      const draft = await repoCreatePlan({ actor, idempotencyKey: randomUUID(), body: createPlanSchema.shape.body.parse({
        label: "Contrôle du brut client fictif", trigger_type: "RECEPTION", article_id: need.articleId, sampling,
        characteristics: [{ characteristic_key: "ASPECT", position: 1, label: "Aspect conforme", characteristic_type: "VISUAL",
          value_kind: "BOOLEAN", criticality: "MAJOR", expected_boolean: true, trigger: "RECEPTION", sampling }],
      }) });
      const review = await repoTransitionPlan({ id: draft.plan.id, actor, body: { expected_updated_at: new Date(draft.plan.updated_at).toISOString(), target_status: "IN_REVIEW" } });
      if (!review) throw new Error("Le plan de contrôle n’a pas été soumis.");
      await repoTransitionPlan({ id: draft.plan.id, actor, body: { expected_updated_at: new Date(review.plan.updated_at).toISOString(), target_status: "PUBLISHED" } });
      const source = { source_type: "LOT" as const, source_id: reception.lotId, lot_id: reception.lotId, article_id: need.articleId,
        trigger: "RECEPTION" as const, reception_ligne_id: reception.lineId, population: 2, unite: "kg" };
      const preview = await repoPreviewExecution(source);
      const execution = await repoCreateExecution({ actor, body: { ...source, preview_sha256: preview.snapshot_sha256 }, idempotencyKey: randomUUID() });
      const measured = await repoRecordMeasurements({ id: execution.id, actor, body: {
        expected_updated_at: new Date(execution.updated_at).toISOString(), measurements: [measurementInputSchema.parse({ characteristic_key: "ASPECT", sample_no: 1, value_boolean: true })],
      } });
      const verdict = await repoPreviewVerdict(execution.id);
      if (!measured || !verdict) throw new Error("Le contrôle de recette n’a pas été mesuré.");
      await repoDecideExecution({ id: execution.id, actor, idempotencyKey: randomUUID(), body: {
        expected_updated_at: new Date(measured.updated_at).toISOString(), preview_sha256: verdict.preview_sha256,
        object_type: "LOT", object_id: reception.lotId, decision: "FULL", qty: 2, unite: "kg",
        justification: "Contrôle conforme des deux kilos du lot fictif.",
      } });

      const stockKey = randomUUID();
      const posted = await repoCreateStockReceipt(reception.receptionId, reception.lineId, stock, fixture.audit, stockKey);
      expect(posted?.stock_movement_id).toBeTruthy();
      expect((await repoCreateStockReceipt(reception.receptionId, reception.lineId, stock, fixture.audit, stockKey))?.stock_movement_id)
        .toBe(posted?.stock_movement_id);
      const reservations = await pool.query(`SELECT r.of_id::int, r.qty_reserved::float8, l.client_proprietaire_id
        FROM public.of_customer_material_receipt_transfers t JOIN public.stock_reservations r ON r.id=t.reservation_id
        JOIN public.stock_batches b ON b.id=r.stock_batch_id JOIN public.lots l ON l.id=b.lot_id
        WHERE t.call_id=$1`, [callId]);
      expect(reservations.rows).toEqual([{ of_id: ofId, qty_reserved: 2, client_proprietaire_id: material.clientId }]);
      expect(await getOfMaterial(ofId)).toMatchObject({ needs: [expect.objectContaining({ reserved: 2 })] });
      expect(await getOfMaterial(otherOfId)).toMatchObject({ needs: [expect.objectContaining({ reserved: 0 })] });
    });
    it('allocates another OF against the remaining supplier line and moves it to waiting', async () => {
      const f=await seedCuttingFixture();
      await prepareFixture(f);
      const supplier=(await pool.query<{id:string}>(`SELECT id::text FROM public.fournisseurs WHERE code='E2E-FOURN-001'`)).rows[0].id;
      for(const [id,perPiece] of [[f.ids[0],200],[f.ids[1],100]]){
        const initial=await getOfMaterial(id);
        if(!initial.enabled) throw new Error('Le parcours matière doit être activé.');
        await configureOfMaterial(id,initial.needs[0].key,{expectedVersion:initial.version,idempotencyKey:randomUUID(),configuration:{
          operationId:initial.operations[0].id,requirements:{grade:null,condition:null,ownerClientId:null,dimensions:{},certificates:[],manualChecks:[]},
          supplyMode:'PURCHASE',allowPartial:false,supplierId:supplier,destinationId:null,
          debitRule:{form:'UNIT',stockUnit:'kg',unitsPerBlank:perPiece,kerfPerBlank:0,yieldValidated:true},
        }},f.audit);
      }
      const first=await getOfMaterial(f.ids[0]);
      if(!first.enabled) throw new Error('Le parcours matière doit être activé.');
      const source=first.needs[0];
      const commands=await withRealtimeOutboxTransaction(await pool.connect(),tx=>createMaterialDraftsTx(tx,[{
        needId:source.id,sourceRef:source.key,ofId:f.ids[0],articleId:source.articleId!,designation:source.designation,
        supplierId:supplier,currency:'EUR',destinationId:null,unit:'kg',quantity:12000,assigned:2000,price:10,due:null,
        requirements:[],operation:source.operationLabel!,
      }],f.audit));
      const second=await getOfMaterial(f.ids[1]);
      if(!second.enabled) throw new Error('Le parcours matière doit être activé.');
      expect(second).toMatchObject({dossierStatus:'COMPLETE',needs:[expect.objectContaining({futureSupplies:[expect.objectContaining({available:10000,automatic:true})]})]});
      const confirmed=await confirmOfMaterial(f.ids[1],{expectedVersion:second.version,idempotencyKey:randomUUID(),selections:[],futureSelections:[],
        existingPurchasesReviewed:false,automaticFutureAllocation:true},f.audit,true);
      expect(confirmed.commands).toEqual([]);
      expect(confirmed.futureAssigned).toEqual([expect.objectContaining({quantity:2000})]);
      expect((await pool.query(`SELECT o.quantite::int AS ordered,sum(b.quantite_couverte)::int AS assigned
        FROM public.commande_fournisseur_ligne o JOIN public.commande_fournisseur_ligne_besoin b ON b.ligne_id=o.id
        WHERE o.commande_id=$1::uuid AND NOT b.annule GROUP BY o.id`,[commands[0].id])).rows).toEqual([{ordered:12000,assigned:4000}]);
      const waiting=await repoProductionWorklist({q:f.code,queue:'MATERIAL_WAITING',kind:'ALL',page:1,pageSize:25});
      expect(waiting.items).toEqual(expect.arrayContaining([expect.objectContaining({id:f.ids[1],material_state:'WAITING',material_purchase_requested:false,
        material_order_pending:true,material_customer_pending:false})]));
    });
    it('groups a second delivery into the surplus of a planned OF without changing its quantity, slot or material', async () => {
      const f=await seedProductionWorkbenchFixture();
      await prepareFixture(f);
      const [recipient,producer]=f.ids;
      for (const [id,required] of [[recipient,8],[producer,12]]) {
        const order=(await pool.query<{id:string}>(`INSERT INTO public.commande_client(numero,client_id,order_type)
          VALUES($1,'901','FERME') RETURNING id::text`,[`${f.code}-CMD-${id}`])).rows[0].id;
        const line=(await pool.query<{id:string}>(`INSERT INTO public.commande_ligne(commande_id,code_piece,designation,article_id,quantite,delai_client)
          VALUES($1,$2,'Support', $3::uuid,$4,'2030-12-04') RETURNING id::text`,[order,f.code,f.article,required])).rows[0].id;
        const affair=(await pool.query<{id:string}>(`INSERT INTO public.affaire(reference,client_id,commande_id,type_affaire,statut,date_ouverture)
          VALUES($1,'901',$2,'livraison','OUVERTE','2030-11-30') RETURNING id::text`,[`${f.code}-AFF-${id}`,order])).rows[0].id;
        await pool.query(`INSERT INTO public.commande_ligne_affaire_allocation(commande_id,commande_ligne_id,article_ref_id,
          livraison_affaire_id,qty_ordered,qty_to_produce) VALUES($1,$2,$3::uuid,$4,$5,$5)`,[order,line,f.article,affair,required]);
        await pool.query('UPDATE public.ordres_fabrication SET commande_id=$2,commande_ligne_id=$3,affaire_id=$4 WHERE id=$1',[id,order,line,affair]);
      }
      const poste=randomUUID();
      await pool.query("INSERT INTO public.postes(id,code,label,is_active) VALUES($1::uuid,$2,'Planification de recette',true)",[poste,`${f.code}-SITE`]);
      const slot=(await pool.query(`INSERT INTO public.planning_events(id,of_id,of_operation_id,poste_id,title,start_ts,end_ts,allow_overlap,created_by)
        SELECT gen_random_uuid(),$1,op.id,$2::uuid,'Surplus en recette',now()+interval '1 day',now()+interval '1 day 9 hours',true,$3
        FROM public.of_operations op WHERE op.of_id=$1 RETURNING id::text,start_ts::text,end_ts::text`,[producer,poste,f.audit.user_id])).rows[0];
      const openOrders=await pool.query('SELECT count(*)::int AS total FROM public.commande_fournisseur');
      const worklist=await repoProductionWorklist({q:f.code,queue:'MATERIAL_TO_SUPPLY',kind:'ALL',page:1,pageSize:25});
      expect(worklist.items).toEqual(expect.arrayContaining([expect.objectContaining({id:producer,material_state:'TO_SUPPLY'})]));
      const rows=(await pool.query<{of_id:number;expected_updated_at:string}>(`SELECT id::int AS of_id,updated_at::text AS expected_updated_at
        FROM public.ordres_fabrication WHERE id=ANY($1::bigint[])`,[[recipient,producer]])).rows;
      const request={sources:rows,surplus_quantity:0,producer_of_id:producer,reason:'Absorber le second besoin sur le lot prévu'};
      const demandLine=(await pool.query<{id:number}>(`SELECT commande_ligne_id::int AS id FROM public.ordres_fabrication WHERE id=$1`,[recipient])).rows[0].id;
      await pool.query('UPDATE public.commande_ligne_affaire_allocation SET qty_to_produce=9 WHERE commande_ligne_id=$1',[demandLine]);
      await expect(repoPreviewConsolidation(request)).rejects.toMatchObject({code:'CONSOLIDATION_EXISTING_SURPLUS',message:expect.stringContaining('Quantité disponible')});
      await pool.query('UPDATE public.commande_ligne_affaire_allocation SET qty_to_produce=8 WHERE commande_ligne_id=$1',[demandLine]);
      const preview=await repoPreviewConsolidation(request);
      expect(preview).toMatchObject({quantity:20,demand_quantity:20,surplus_quantity:0,existing_producer:{free:8}});
      const command={request,preview_hash:preview.preview_hash,idempotency_key:randomUUID()};
      const [first,second]=await Promise.all([repoCreateConsolidation(command,f.audit),repoCreateConsolidation(command,f.audit)]);
      expect(first.id).toBe(second.id);
      const numbers = (await pool.query<{id:number;numero:string}>("SELECT id::int,numero FROM public.ordres_fabrication WHERE id=ANY($1::bigint[])", [[recipient,producer]])).rows;
      const covered = await repoProductionWorklist({q:numbers.find(o=>o.id===recipient)!.numero,queue:"COVERED",kind:"ALL",page:1,pageSize:25});
      expect(covered.items).toEqual([expect.objectContaining({id:recipient,covered_by_of_id:producer,
        covered_by_of_numero:numbers.find(o=>o.id===producer)!.numero,covered_by_validated:true})]);
      expect([first,second].filter(result=>result.idempotent_replay)).toHaveLength(1);
      expect((await pool.query('SELECT quantite_lancee::int FROM public.ordres_fabrication WHERE id=$1',[producer])).rows[0].quantite_lancee).toBe(20);
      expect((await pool.query('SELECT id::text,start_ts::text,end_ts::text FROM public.planning_events WHERE of_id=$1',[producer])).rows).toEqual([slot]);
      expect((await pool.query('SELECT count(*)::int AS total FROM public.commande_fournisseur')).rows).toEqual(openOrders.rows);
      expect(await readOfDeliveryAffairs(pool,producer)).toEqual(expect.arrayContaining([
        expect.objectContaining({source_of_id:recipient,quantity:8,of_share_quantity:8,due_date:'2030-12-04',confirmed:false}),
        expect.objectContaining({source_of_id:producer,quantity:12,of_share_quantity:12,due_date:'2030-12-04',confirmed:false}),
      ]));
      const ready=(await pool.query<{updated_at:string}>(`UPDATE public.ordres_fabrication SET statut='TERMINE',quantite_bonne=20
        WHERE id=$1 RETURNING updated_at::text`,[producer])).rows[0];
      const stock=await seedWorkbenchStock({...f,code:`${f.code}-FIN`},20);
      const result=await repoCreateOfReceipt({of_id:producer,idempotency_key:randomUUID(),audit:f.audit,body:{
        article_id:f.article,qty_ok:13,qty_scrap:0,qty_rework:0,unite:'u',location_id:stock.location,
        lot_mode:'EXISTING',lot_id:stock.lot,quality_status:'LIBERE',expected_of_updated_at:ready.updated_at,
      }});
      expect(result.reserved_qty).toBe(13);
      expect((await pool.query(`SELECT of_id::int,qty_reserved::float8 FROM public.stock_reservations
        WHERE lot_id=$1::uuid AND status='ACTIVE' ORDER BY of_id`,[stock.lot])).rows).toEqual([
        {of_id:recipient,qty_reserved:1},{of_id:producer,qty_reserved:12},
      ]);
      const demand=(await pool.query<{line_id:number;affair_id:number}>(`SELECT commande_ligne_id::int AS line_id,affaire_id::int AS affair_id
        FROM public.ordres_fabrication WHERE id=$1`,[recipient])).rows[0];
      const extra=await seedWorkbenchStock({...f,code:`${f.code}-LIBRE`},6);
      await withRealtimeOutboxTransaction(await pool.connect(),tx=>reserveProducedDeliveryDemands(tx,{
        article_id:f.article,commande_ligne_id:demand.line_id,livraison_affaire_id:demand.affair_id,qty_ok:6,
        location_id:extra.location,stock_level_id:extra.level,stock_batch_id:extra.batch,lot_id:extra.lot,actor_user_id:f.audit.user_id,
      }));
      const latest=(await pool.query<{updated_at:string}>('SELECT updated_at::text FROM public.ordres_fabrication WHERE id=$1',[producer])).rows[0];
      const remainder=await repoCreateOfReceipt({of_id:producer,idempotency_key:randomUUID(),audit:f.audit,body:{
        article_id:f.article,qty_ok:7,qty_scrap:0,qty_rework:0,unite:'u',location_id:stock.location,
        lot_mode:'EXISTING',lot_id:stock.lot,quality_status:'LIBERE',expected_of_updated_at:latest.updated_at,
      }});
      expect(remainder).toMatchObject({reserved_qty:1,available_qty:6});
      const borrowed=(await pool.query<{total:number}>(`SELECT received_quantity::float8 AS total
        FROM public.production_consolidation_allocations WHERE consolidation_id=$1::uuid`,[first.id])).rows[0];
      expect(borrowed.total).toBe(2);
    });
    it("activates a draft and its first applicable version in one transaction", async () => {
      const f = await seedProductionWorkbenchFixture({draft:true});
      await pool.query("UPDATE public.pieces_techniques SET statut='DRAFT',en_fabrication=false WHERE id=$1", [f.piece]);
      const state = async () => (await pool.query(`
        SELECT p.statut AS piece,v.statut AS version,v.updated_at::text AS updated
        FROM public.pieces_techniques p JOIN public.piece_technique_versions v ON p.id=v.piece_technique_id
        WHERE v.id=$1`, [f.version])).rows[0];
      const before = await state();
      const confirmation = {expected_updated_at:before.updated, expected_applicable_version_id:null};
      await expect(repoFinalizeVersion(f.piece, f.version, {...confirmation, expected_updated_at:"stale"}, f.audit))
        .rejects.toMatchObject({code:"CONCURRENT_MODIFICATION"});
      expect(await state()).toEqual(before);
      const result = await repoFinalizeVersion(f.piece, f.version, confirmation, f.audit);
      expect(result.version.statut).toBe("APPLICABLE");
      expect(await state()).toMatchObject({piece:"ACTIVE",version:"APPLICABLE"});
    });
    it("keeps the normal program when editing or removing the occasional program", async () => {
      const f = await seedProductionWorkbenchFixture();
      await pool.query("UPDATE public.gammes SET statut='BROUILLON' WHERE id=$1", [f.gamme]);
      const op = await repoCreateGammeOperation(f.gamme, {
        numero_operation: 20, type_operation: "FRAISAGE", designation: "Fraisage", cf_id: f.cf,
        machine_family_code: "F", numero_programme: "0012", programme_ponctuel: "0099",
        temps_preparation_minutes: 10, temps_unitaire_minutes: 5,
      }, f.audit);
      expect(op).toMatchObject({numero_programme:"0012",programme_ponctuel:"0099"});
      const updated = await repoUpdateGammeOperation(f.gamme, op.id, {
        expected_updated_at: op.updated_at, programme_ponctuel: "0100",
      }, f.audit);
      expect(updated).toMatchObject({numero_programme:"0012",programme_ponctuel:"0100"});
      const cleared = await repoUpdateGammeOperation(f.gamme, op.id, {
        expected_updated_at: updated.updated_at, programme_ponctuel: null,
      }, f.audit);
      expect(cleared).toMatchObject({numero_programme:"0012",programme_ponctuel:null});
    });
    it("freezes both program references for new OFs and exposes part identity and predecessor quantities", async () => {
      const f = await seedProductionWorkbenchFixture();
      await pool.query("UPDATE public.pieces_techniques_operations SET numero_programme='0012',programme_ponctuel='0099' WHERE gamme_id=$1", [f.gamme]);
      await pool.query(`INSERT INTO public.pieces_techniques_operations
        (piece_technique_id,gamme_id,phase,ordre,designation,type_operation,cf_id,machine_family_code,coef,tp,tf_unit,qte,taux_horaire,temps_fabrication,temps_total,cout_mo)
        VALUES($1,$2,20,20,'Contrôle','CONTROLE',$3,'F',1,0.1,0.25,1,50,0.25,0.35,17.5)`, [f.piece, f.gamme, f.cf]);
      await prepareFixture(f);
      await pool.query("UPDATE public.pieces_techniques_operations SET programme_ponctuel='0100' WHERE gamme_id=$1 AND phase=10", [f.gamme]);
      const identity = {plan_reference:f.code, indice_externe:"A", designation_piece:"Pièce de démonstration préparation intégrée"};
      for (const id of f.ids.slice(0, 2)) {
        const detail = await repoGetOrdreFabrication({id});
        expect(detail?.operations[0]).toMatchObject({...identity, numero_programme:"0012", programme_ponctuel:"0099"});
        expect(detail?.operations[1]).toMatchObject({...identity, programme_ponctuel:null});
        const readiness = await getOperationReadiness(id);
        if (!readiness.enabled) throw new Error("Missing operation readiness");
        expect(readiness.operations[0]).toMatchObject({...identity, programme_ponctuel:"0099", predecessorGoodQuantity:null, predecessorGoods:[]});
        expect(readiness.operations[1]).toMatchObject({...identity, predecessorGoodQuantity:0,
          predecessorGoods:[{id:detail?.operations[0].id, label:"Fraisage", good:0}]});
      }
    });
    it("selects a draft revision without partially attaching an immutable OF snapshot", async () => {
      const f = await seedProductionWorkbenchFixture();
      const id = f.ids[0];
      const revision = await repoCreateNextVersion(f.piece, f.version, {
        indice: "A",
        plan_version: "02",
        type_changement: "EVOLUTION",
        raison_changement: "Compléter le dossier de recette sans modifier les OF figés",
        client_requirement_confirmed: true,
      }, f.audit);
      const before = await evaluateOfPreparation(pool, id);
      const foreign = await seedProductionWorkbenchFixture();
      await expect(repoSelectPreparationVersion(id, {
        expected_updated_at: before.of.updated_at,
        version_id: foreign.version,
      }, f.audit)).rejects.toMatchObject({ status: 422, code: "OF_VERSION_CONFLICT" });
      // A draft selection must not partially attach a physical reference: only
      // a complete technical snapshot may be attached by preparation.
      await expect(pool.query("UPDATE public.ordres_fabrication SET piece_technique_version_id=$2::uuid WHERE id=$1", [id, f.version]))
        .rejects.toMatchObject({ code: "55000" });
      const selected = await repoSelectPreparationVersion(id, {
        expected_updated_at: before.of.updated_at,
        version_id: revision.id,
      }, f.audit);
      expect(selected.of.version_id).toBe(revision.id);
      expect(selected.sources.version?.statut).toBe("BROUILLON");
      const row = (await pool.query(`SELECT piece_technique_version_id,technical_snapshot,
        technical_snapshot_sha256,technical_snapshot_at,technical_preparation->>'selected_version_id' AS selected,
        technical_preparation->>'version_selection_mode' AS mode
        FROM public.ordres_fabrication WHERE id=$1`, [id])).rows[0];
      expect(row).toMatchObject({ piece_technique_version_id: null, technical_snapshot: null,
        technical_snapshot_sha256: null, technical_snapshot_at: null, selected: revision.id, mode: "MANUAL" });
      expect((await pool.query("SELECT is_current FROM public.piece_technique_versions WHERE id=$1", [f.version])).rows[0].is_current).toBe(true);
      await expect(repoSelectPreparationVersion(id, {
        expected_updated_at: before.of.updated_at,
        version_id: f.version,
      }, f.audit)).rejects.toMatchObject({ status: 409, code: "CONCURRENT_MODIFICATION" });
      await expect(repoSelectPreparationVersion(id, {
        expected_updated_at: selected.of.updated_at,
        version_id: foreign.version,
      }, f.audit)).rejects.toMatchObject({ status: 409, code: "OF_DOSSIER_PINNED" });
      await expect(repoSelectPreparationVersion(id, {
        expected_updated_at: selected.of.updated_at,
        version_id: f.version,
      }, f.audit)).rejects.toMatchObject({ status: 409, code: "OF_DOSSIER_PINNED" });
      await prepareFixture(foreign);
      const frozen = await evaluateOfPreparation(pool, foreign.ids[0]);
      await expect(repoSelectPreparationVersion(foreign.ids[0], {
        expected_updated_at: frozen.of.updated_at,
        version_id: foreign.version,
      }, foreign.audit)).rejects.toMatchObject({ status: 409, code: "TECHNICAL_SNAPSHOT_FROZEN" });
    });
    it("applies the initial migration with populated OF rows and deferred constraints", async () => {
      await pool.query("UPDATE public.ordres_fabrication SET planning_wait_started_at=NULL WHERE id=$1", [fixture.ids[0]]);
      const sql = readFileSync(resolve(process.cwd(), "db/patches/20260905_production_preparation_consolidation_01.sql"), "utf8")
        .replace(/^BEGIN;$/m, "").replace(/^COMMIT;$/m, "");
      const tx = await pool.connect();
      try {
        await tx.query("BEGIN");
        await tx.query(sql);
        await tx.query("SET CONSTRAINTS ALL IMMEDIATE");
        const result = await tx.query("SELECT planning_wait_started_at=created_at AS backfilled FROM public.ordres_fabrication WHERE id=$1", [fixture.ids[0]]);
        expect(result.rows[0].backfilled).toBe(true);
      } finally {
        await tx.query("ROLLBACK");
        tx.release();
      }
    });
    it("completes before planning and adds inspection and programming evidence without rewriting the frozen product", async () => {
      const f = await seedProductionWorkbenchFixture({ qualityDraft: true });
      const id = f.ids[0];
      let e = await evaluateOfPreparation(pool, id);
      e = await repoSavePreparationDecisions(id, {
        expected_updated_at: e.of.updated_at,
        version_id: f.version,
        expected_version: e.profile_version,
        decisions: {
          material: { mode: "REQUIRED" },
          treatment: { mode: "NOT_REQUIRED", reason: "Aucun traitement prévu" },
          subcontract: { mode: "NOT_REQUIRED", reason: "Fabrication interne" },
        },
      }, f.audit);
      expect(e.ready).toBe(false);
      expect(e.items.find(item => item.key === "stock_compatibility")).toMatchObject({required:true,status:"MISSING"});
      e = await repoReviewPreparationStock(id, {
        expected_updated_at: e.of.updated_at, source_hash: e.stock_hash,
        reason: "Quantité à fabriquer confirmée sur le premier OF sans stock réutilisable",
      }, f.audit);
      expect(e.ready).toBe(true);
      expect(e.warnings.map(item => item.key)).toEqual(expect.arrayContaining(["quality", "programming", "self_inspection"]));
      await repoSubmitOfTechnicalPreparation({ id, body: { expected_updated_at: e.of.updated_at }, audit: f.audit });
      e = await evaluateOfPreparation(pool, id);
      await repoValidateOfTechnicalPreparation({ id, body: { expected_updated_at: e.of.updated_at }, audit: f.audit });
      e = await evaluateOfPreparation(pool, id);
      const frozenHash = e.of.technical_snapshot_sha256;
      const dossier = await repoOfDossier(id);
      if (!dossier.enabled) throw Error("Material workflow required by the isolated fixture");
      expect(dossier.operations.every(operation => !operation.planned)).toBe(true);
      const complete = await repoCompleteOfDossier(id, { expectedVersion: dossier.version, idempotencyKey: randomUUID() }, f.audit);
      expect(complete.status).toBe("COMPLETE");
      const worklist = { q: e.of.numero, kind: "ALL" as const, page: 1, pageSize: 10 };
      expect(await repoProductionWorklist({ ...worklist, queue: "READY" })).toMatchObject({
        counts: { READY: 1, PREPARATION: 0 }, items: [expect.objectContaining({ id, queue: "READY" })],
      });
      const invalidated = await pool.query(`UPDATE public.of_dossier_validations SET invalidated_at=now(),
        invalidation_reason='Retour en préparation sur la fixture' WHERE of_id=$1 AND invalidated_at IS NULL`, [id]);
      expect(invalidated.rowCount).toBe(1);
      const toRevalidate = await repoOfDossier(id);
      if (!toRevalidate.enabled) throw new Error("The dossier is required for this test");
      expect(toRevalidate).toMatchObject({ status: "REVALIDATION_REQUIRED", sourceHash: complete.sourceHash });
      expect(await repoProductionWorklist({ ...worklist, queue: "PREPARATION" })).toMatchObject({
        counts: { READY: 0, PREPARATION: 1 }, items: [expect.objectContaining({ id, queue: "PREPARATION" })],
      });
      const revalidated = await repoCompleteOfDossier(id, { expectedVersion: toRevalidate.version, idempotencyKey: randomUUID() }, f.audit);
      expect(revalidated).toMatchObject({ status: "COMPLETE", sourceHash: complete.sourceHash });
      expect((await evaluateOfPreparation(pool, id)).of.technical_snapshot_sha256).toBe(frozenHash);
      expect(await repoProductionWorklist({ ...worklist, queue: "READY" })).toMatchObject({
        counts: { READY: 1, PREPARATION: 0 }, items: [expect.objectContaining({ id, queue: "READY" })],
      });
      await pool.query("UPDATE public.ordres_fabrication SET statut='PLANIFIE' WHERE id=$1", [id]);
      await pool.query("UPDATE public.quality_control_plan SET status='PUBLISHED',published_at=now(),published_by=$2 WHERE id=$1::uuid", [f.quality, f.audit.user_id]);
      const liveDossier = await repoOfDossier(id);
      expect(liveDossier.enabled && liveDossier.warnings.map(item=>item.key)).not.toContain('quality');
      e = await evaluateOfPreparation(pool, id);
      e = await repoGenerateSelfInspection(id, e.of.updated_at, f.audit);
      expect(e.sheet?.state).toBe("READY");
      expect(e.of.technical_preparation?.execution_quality?.quality_plan?.id).toBe(f.quality);
      expect(e.programming_assignment_allowed).toBe(true);
      e = await repoSaveProgrammingTask(id, {
        expected_updated_at: e.of.updated_at,
        assignee_id: f.audit.user_id,
        estimated_hours: 2,
        study_hours: 0.75,
        status: "DONE",
        program_reference: `${f.code}-CN`,
      }, f.audit);
      expect(e.programming_task?.status).toBe("DONE");
      expect(e.programming_task).toMatchObject({estimated_hours:2, study_hours:0.75});
      const taskId = e.programming_task!.id;
      const op = (await pool.query('SELECT id::text,phase FROM public.of_operations WHERE of_id=$1 ORDER BY phase LIMIT 1',[id])).rows[0];
      expect(await readCentralDependencies(pool)).toEqual(expect.arrayContaining([expect.objectContaining({predecessorId:`version-program:${taskId}`,successorId:`op:${op.id}`})]));
      const terminalContext:OperationContext={...e.of, of_id:id, operation_id:op.id, phase:op.phase, machine_id:null,
        designation:'Fraisage',status:'TODO',piece_technique_version_id:f.version,technical_snapshot:e.of.technical_snapshot??null};
      const terminalProgram = await applicableProgram(terminalContext);
      expect(terminalProgram.reference).toBe(`${f.code}-CN`);
      expect(e.of.technical_snapshot_sha256).toBe(frozenHash);
      expect(e.sheet?.state).toBe("READY");
      const stillComplete = await repoOfDossier(id);
      expect(stillComplete.enabled && stillComplete.status).toBe("COMPLETE");
      // The second OF owns a different late task without changing the first.
      const secondId=f.ids[1];
      let second=await evaluateOfPreparation(pool,secondId);
      second=await repoReviewPreparationStock(secondId, {
        expected_updated_at:second.of.updated_at, source_hash:second.stock_hash,
        reason:"Quantité à fabriquer confirmée pour le second OF sans stock réutilisable",
      }, f.audit);
      await repoSubmitOfTechnicalPreparation({id:secondId,body:{expected_updated_at:second.of.updated_at},audit:f.audit});
      second=await evaluateOfPreparation(pool,secondId);
      await repoValidateOfTechnicalPreparation({id:secondId,body:{expected_updated_at:second.of.updated_at},audit:f.audit});
      second=await evaluateOfPreparation(pool,secondId);
      expect(second.programming_task).toBeNull();
      second=await repoSaveProgrammingTask(secondId,{expected_updated_at:second.of.updated_at,assignee_id:f.audit.user_id,
        estimated_hours:3,status:'TODO'},f.audit);
      expect(second.programming_task?.id).not.toBe(taskId);
      expect((await evaluateOfPreparation(pool,id)).programming_task?.program_reference).toBe(`${f.code}-CN`);
      const tx=await pool.connect();
      try {
        await tx.query('BEGIN');
        await tx.query("UPDATE public.of_dossier_validations SET invalidated_at=now(),invalidation_reason='Test isolé' WHERE of_id=$1",[id]);
        await expect(tx.query("UPDATE public.of_operations SET status='RUNNING' WHERE id=$1",[op.id])).rejects.toThrow('OF_DOSSIER_REQUIRED');
      } finally {await tx.query('ROLLBACK');tx.release();}
    });
    it("offers and accepts secondary programming roles but rejects unassigned or inactive users", async () => {
      const f = await seedProductionWorkbenchFixture();
      const username = `E2E712-PROGRAMMER-${randomUUID()}`;
      const user = (await pool.query("INSERT INTO public.users(username,password,role,status,email) VALUES($1,'DISABLED_TEST_CREDENTIAL','Employee','Active',$2) RETURNING id", [username, `${username}@example.invalid`])).rows[0].id;
      let e = await evaluateOfPreparation(pool, f.ids[0]);
      const input = () => ({ expected_updated_at: e.of.updated_at, assignee_id: user, estimated_hours: 2, status: "TODO" as const });
      expect(e.programmers).not.toEqual(expect.arrayContaining([expect.objectContaining({id:user})]));
      await expect(repoSaveProgrammingTask(f.ids[0], input(), f.audit)).rejects.toMatchObject({code:"PROGRAMMER_REQUIRED"});
      await pool.query("INSERT INTO public.user_role_assignments(user_id,role_key) VALUES($1,'Programmation')", [user]);
      e = await evaluateOfPreparation(pool, f.ids[0]);
      expect(e.programmers).toEqual(expect.arrayContaining([expect.objectContaining({id:user})]));
      await repoSaveProgrammingTask(f.ids[0], input(), f.audit);
      const f2 = await seedProductionWorkbenchFixture();
      await pool.query("UPDATE public.users SET status='Inactive' WHERE id=$1", [user]);
      const inactive = await evaluateOfPreparation(pool, f2.ids[0]);
      expect(inactive.programmers).not.toEqual(expect.arrayContaining([expect.objectContaining({id:user})]));
      await expect(repoSaveProgrammingTask(f2.ids[0], {...input(),expected_updated_at:inactive.of.updated_at}, f2.audit)).rejects.toMatchObject({code:"PROGRAMMER_REQUIRED"});
    });
    it("returns the same active population in counters and unfiltered total", async () => {
      const result = await repoProductionWorklist({
        q: "",
        kind: "ALL",
        queue: "ALL",
        page: 1,
        pageSize: 100,
      });
      expect(Number(result.total)).toBe((result.counts as { ALL: number }).ALL);
      expect(Array.isArray(result.items)).toBe(true);
    });
    it("matches the correct client and linked article despite separators", async () => {
      const {repoListProductionReferencePieces: search,repoListProductionReferencePieceVersions: versions}=await import("./production-references.repository");
      const f = await seedProductionWorkbenchFixture({draft:true});
      const suffix = f.code.split("-").pop()!;
      const code = "000-137 "+suffix;
      const linked = f.code;
      await pool.query("UPDATE public.pieces_techniques SET code_piece=$1 WHERE id=$2", [code,f.piece]);
      const matches=async(q:string,client_id="901")=>(await search({q,client_id,limit:10})).items.map(item=>item.id);
      expect(await matches(code)).toEqual([f.piece]);
      expect(await matches("000137-"+suffix)).toEqual([f.piece]);
      expect(await matches("000 137 "+suffix)).toEqual([f.piece]);
      expect(await matches(linked.toLowerCase())).toEqual([f.piece]);
      expect(await matches(linked.replace(/-/g,""))).toEqual([f.piece]);
      expect(await matches(linked,"902")).toEqual([]);
      expect(await matches("000137-"+suffix,"902")).toEqual([]);
      expect(await matches(linked.slice(0,-1))).toEqual([]);
      expect(await matches("Pièce de démonstration préparation intégrée")).not.toHaveLength(0);
      expect((await versions(f.piece)).items.map(v=>v.id)).toContain(f.version);
      const other = await seedProductionWorkbenchFixture({draft:true});
      await pool.query("UPDATE public.pieces_techniques SET code_piece=$1 WHERE id=$2", ["000137-"+suffix,other.piece]);
      expect((await matches("000137"+suffix)).sort()).toEqual([f.piece,other.piece].sort());
      expect(await matches("%_")).toEqual([]);
      expect(await matches(" - ")).not.toContain(f.piece);
      await pool.query("UPDATE public.articles SET is_active=false WHERE id=$1", [f.article]);
      expect(await matches(linked)).toEqual([]);
    });
    it("evaluates real draft definitions and stock without invented evidence", async () => {
      expect(fixture.ids).toHaveLength(5);
      for (const id of fixture.ids) {
        const result = await evaluateOfPreparation(pool, id);
        expect(result.items.map(item => item.key)).toEqual([
          "index", "plan", "manufacturing_plan", "documents", "material", "treatment", "subcontract", "structure",
          "routing", "quality", "programming", "stock_compatibility", "self_inspection", "procurement", "resources",
        ]);
        expect(result.items).toEqual(expect.arrayContaining([
          expect.objectContaining({ key: "index", status: "READY" }),
          expect.objectContaining({ key: "plan", required: true, status: "READY" }),
          expect.objectContaining({ key: "manufacturing_plan", status: "NOT_REQUIRED" }),
          expect.objectContaining({ key: "documents", status: "READY" }),
          expect.objectContaining({ key: "material", required: true, status: "READY" }),
          expect.objectContaining({ key: "routing", required: true, status: "READY" }),
          expect.objectContaining({ key: "quality", status: "READY" }),
          expect.objectContaining({ key: "programming" }),
          expect.objectContaining({ key: "stock_compatibility" }),
          expect.objectContaining({ key: "self_inspection" }),
        ]));
        expect(result.items).not.toEqual(expect.arrayContaining([
          expect.objectContaining({ key: "consumables" }),
        ]));
        expect(result.source_hash).toMatch(/^[a-f0-9]{64}$/);
        expect(result.stock_hash).toMatch(/^[a-f0-9]{64}$/);
      }
      expect(
        (await evaluateOfPreparation(pool, fixture.ids[0])).shared_impact
          .mutable_of_ids,
      ).toEqual(expect.arrayContaining(fixture.ids));
    });
    it("preserves a manually created draft's priority, dates and notes", async () => {
      const f = await seedProductionWorkbenchFixture({ draft: true });
      const created = await repoCreateOrdreFabrication({
        body: {
          piece_technique_id: f.piece,
          piece_technique_version_id: f.version,
          client_id: "901",
          quantite_lancee: 7,
          priority: "HIGH",
          statut: "BROUILLON",
          date_lancement_prevue: "2026-09-10",
          date_fin_prevue: "2026-09-20",
          notes: "Échéance impérative de démonstration",
        },
        audit: f.audit,
      });
      const row = (
        await pool.query(
          "SELECT priority::text,date_lancement_prevue::text,date_fin_prevue::text,notes,technical_snapshot_sha256 FROM public.ordres_fabrication WHERE id=$1",
          [created.id],
        )
      ).rows[0];
      expect(row).toMatchObject({
        priority: "HIGH",
        date_lancement_prevue: "2026-09-10",
        date_fin_prevue: "2026-09-20",
        notes: "Échéance impérative de démonstration",
        technical_snapshot_sha256: null,
      });
    });
    it("materializes draft assembly children once and reconciles changed quantities transactionally", async () => {
      const child = await seedProductionWorkbenchFixture({ draft: true });
      const assembly = await seedProductionWorkbenchFixture({
        draft: true,
        child,
      });
      const tx = await pool.connect();
      await tx.query("BEGIN");
      try {
        const generated = await createRecursiveOrdresFabrication(tx, {
          source_type: "MANUAL",
          commande_id: null,
          commande_numero: null,
          commande_ligne_id: null,
          livraison_affaire_id: null,
          client_id: "901",
          root_article_id: assembly.article,
          root_piece_technique_id: assembly.piece,
          root_pinned_version_id: assembly.version,
          qty_to_produce: 7,
          user_id: assembly.audit.user_id,
        });
        expect(generated.ofs).toHaveLength(2);
        const sub = generated.ofs.find((o) => o.parent_of_id !== null)!;
        expect(sub.operations_count).toBe(0);
        const first = (
          await tx.query(
            "SELECT quantite_lancee::float8 AS qty,technical_snapshot_sha256 FROM public.ordres_fabrication WHERE id=$1",
            [sub.id],
          )
        ).rows[0];
        expect(first.qty).toBe(14);
        expect(first.technical_snapshot_sha256).toBeNull();
        await synchronizeDraftChildrenTx(
          tx,
          generated.root_of_id,
          assembly.audit.user_id,
        );
        expect(
          Number(
            (
              await tx.query(
                "SELECT count(*) FROM public.ordres_fabrication WHERE parent_of_id=$1",
                [generated.root_of_id],
              )
            ).rows[0].count,
          ),
        ).toBe(1);
        await tx.query(
          "UPDATE public.pieces_techniques_nomenclature SET quantite=3 WHERE parent_piece_technique_version_id=$1::uuid",
          [assembly.version],
        );
        await synchronizeDraftChildrenTx(
          tx,
          generated.root_of_id,
          assembly.audit.user_id,
        );
        expect(
          (
            await tx.query(
              "SELECT quantite_lancee::float8 AS qty FROM public.ordres_fabrication WHERE id=$1",
              [sub.id],
            )
          ).rows[0].qty,
        ).toBe(21);
        expect(
          (
            await tx.query(
              "SELECT required_qty::float8 AS qty FROM public.of_component_requirements WHERE consuming_of_id=$1",
              [generated.root_of_id],
            )
          ).rows[0].qty,
        ).toBe(21);
        // A catalogue purchase may sit next to a manufactured BOM line. The
        // generated requirement keeps its identity and purchase during edits.
        const purchased = (await tx.query<{ id: string }>(`
          INSERT INTO public.pieces_techniques_achats(piece_technique_id,piece_technique_version_id,
            phase,nom,designation,type_achat,article_id,quantite,unite_prix)
          VALUES($1::uuid,$2::uuid,20,'Entretoise','Entretoise','COMPOSANT_CATALOGUE',$3::uuid,1,'u')
          RETURNING id::text`, [assembly.piece,assembly.version,child.article])).rows[0];
        const saved = (await tx.query<{ id: string }>(`
          INSERT INTO public.of_component_requirements(consuming_of_id,parent_piece_technique_id,
            parent_piece_technique_version_id,component_kind,component_article_id,structure_path,
            quantity_per_parent,required_qty,shortage_qty,action,created_by,purchase_requirement)
          SELECT id,piece_technique_id,$2::uuid,'PURCHASED',$3::uuid,structure_path||'/purchase:'||$4::text,
            1,7,7,'PURCHASE',$5,jsonb_build_object('quantity',7,'designation','Entretoise','article_id',$3::uuid)
          FROM public.ordres_fabrication WHERE id=$1 RETURNING id::text`,
          [generated.root_of_id,assembly.version,child.article,purchased.id,assembly.audit.user_id])).rows[0];
        await synchronizeDraftChildrenTx(tx, generated.root_of_id, assembly.audit.user_id);
        await tx.query("UPDATE public.pieces_techniques_achats SET quantite=2 WHERE id=$1::uuid",[purchased.id]);
        await synchronizeDraftChildrenTx(tx, generated.root_of_id, assembly.audit.user_id);
        const after = await tx.query(`SELECT id::text,status,required_qty::float8 AS qty,(purchase_requirement->>'quantity')::float8 AS purchase
          FROM public.of_component_requirements WHERE consuming_of_id=$1 AND component_kind='PURCHASED'`,[generated.root_of_id]);
        expect(after.rows).toEqual([{id:saved.id,status:'OPEN',qty:14,purchase:14}]);
      } finally {
        await tx.query("ROLLBACK");
        tx.release();
      }
    });
    it("saves programming and common decisions atomically and rejects a stale profile", async () => {
      const f = await seedProductionWorkbenchFixture();
      let e = await evaluateOfPreparation(pool, f.ids[0]);
      const input = {
        expected_updated_at: e.of.updated_at,
        expected_profile_version: e.profile_version,
        assignee_id: f.audit.user_id,
        estimated_hours: 2,
        study_hours: 0.5,
        status: "TODO" as const,
        decisions: {
          material: {
            mode: "NOT_REQUIRED" as const,
            reason: "Matière fournie",
          },
        },
      };
      e = await repoSaveProgrammingTask(f.ids[0], input, f.audit);
      expect(e.decisions.material?.reason).toBe("Matière fournie");
      expect(e.programming_task?.estimated_hours).toBe(2);
      expect((await evaluateOfPreparation(pool, f.ids[1])).programming_task).toMatchObject({estimated_hours:2,study_hours:0.5});
      await expect(
        repoSaveProgrammingTask(
          f.ids[1],
          {
            ...input,
            expected_updated_at: (await evaluateOfPreparation(pool, f.ids[1]))
              .of.updated_at,
            expected_task_updated_at: e.programming_task!.updated_at,
          },
          f.audit,
        ),
      ).rejects.toMatchObject({ code: "CONCURRENT_MODIFICATION" });
      expect(
        (await evaluateOfPreparation(pool, f.ids[1])).programming_task
          ?.estimated_hours,
      ).toBe(2);
    });
    it("creates real surplus assembly components and restores the original requirements on dissolution", async () => {
      const child = await seedProductionWorkbenchFixture({ draft: true });
      const assembly = await seedProductionWorkbenchFixture({ child });
      await prepareFixture(assembly);
      const sources = await Promise.all(
        assembly.ids.slice(0, 2).map(async (of_id) => ({
          of_id,
          expected_updated_at: (await evaluateOfPreparation(pool, of_id)).of
            .updated_at,
        })),
      );
      const request = {
        sources,
        surplus_quantity: 5,
        reason: "Assemblage et stock supplémentaire",
      };
      const preview = await repoPreviewConsolidation(request);
      const group = await repoCreateConsolidation(
        {
          request,
          preview_hash: preview.preview_hash,
          idempotency_key: randomUUID(),
        },
        assembly.audit,
      );
      const reqs = (
        await pool.query(
          "SELECT consuming_of_id,component_of_id,required_qty::float8 FROM public.of_component_requirements WHERE consuming_of_id=$1 AND status::text<>'CANCELLED'",
          [group.producer_of_id],
        )
      ).rows;
      expect(reqs).toHaveLength(3);
      expect(reqs.reduce((sum, r) => sum + r.required_qty, 0)).toBe(70);
      expect(reqs.every((r) => r.component_of_id)).toBe(true);
      const extras = (
        await pool.query(
          "SELECT surplus_of_ids FROM public.production_consolidations WHERE id=$1::uuid",
          [group.id],
        )
      ).rows[0].surplus_of_ids;
      expect(extras).toHaveLength(1);
      const details = await repoGetConsolidation(group.id);
      await repoDissolveConsolidation(
        group.id,
        {
          expected_updated_at: details.producer_updated_at,
          reason: "Restitution des besoins initiaux",
        },
        assembly.audit,
      );
      expect(
        (
          await pool.query(
            "SELECT statut FROM public.ordres_fabrication WHERE id=$1",
            [extras[0]],
          )
        ).rows[0].statut,
      ).toBe("ANNULE");
      expect(
        Number(
          (
            await pool.query(
              "SELECT sum(required_qty) AS qty FROM public.of_component_requirements WHERE consuming_of_id=ANY($1::bigint[]) AND status::text<>'CANCELLED'",
              [assembly.ids.slice(0, 2)],
            )
          ).rows[0].qty,
        ),
      ).toBe(60);
    });
    it.each([
      {
        scope: "NEW" as const,
        withQuality: true,
        status: "LIBERE",
        error: null,
      },
      {
        scope: "OLD" as const,
        withQuality: false,
        status: "LIBERE",
        error: null,
      },
      {
        scope: "NEW" as const,
        withQuality: false,
        status: "LIBERE",
        error: "QUALITY_NOT_ELIGIBLE",
      },
      {
        scope: "OLD" as const,
        withQuality: false,
        status: "QUARANTAINE",
        error: "STOCK_REUSE_QUANTITY",
      },
    ])(
      "reserves the exact component demand once with scope=$scope quality=$withQuality status=$status",
      async (policy) => {
        const child = await seedProductionWorkbenchFixture();
        const parent = await seedProductionWorkbenchFixture({
          draft: true,
          child,
          componentQuantity: 1,
        });
        const tx = await pool.connect();
        await tx.query("BEGIN");
        let childId: number;
        try {
          await synchronizeDraftChildrenTx(
            tx,
            parent.ids[2],
            parent.audit.user_id,
          );
          childId = Number(
            (
              await tx.query(
                "SELECT id FROM public.ordres_fabrication WHERE parent_of_id=$1",
                [parent.ids[2]],
              )
            ).rows[0].id,
          );
          await tx.query("COMMIT");
        } catch (e) {
          await tx.query("ROLLBACK");
          throw e;
        } finally {
          tx.release();
        }
        const previousVersion = randomUUID();
        await pool.query(
          `INSERT INTO public.piece_technique_versions(id,piece_technique_id,indice,plan_reference,statut,is_current,date_revision,version_interne,code_metier,code_metier_normalise) VALUES($1::uuid,$2::uuid,'0',$3,'BROUILLON',false,now()-interval '90 days',2,$3,$3)`,
          [previousVersion, child.piece, child.code + "-OLD"],
        );
        const stock = await seedWorkbenchStock(
          { ...child, version: previousVersion },
          8,
          policy.status,
          policy,
        );
        let e = await evaluateOfPreparation(pool, childId!);
        expect(e.stock_candidates.some((l) => l.lot_id === stock.lot)).toBe(
          policy.status === "LIBERE",
        );
        const input = {
          expected_updated_at: e.of.updated_at,
          source_hash: e.stock_hash,
          lot_id: stock.lot,
          stock_batch_id: stock.batch,
          quantity: 3,
          disposition: "REUSE" as const,
          justification: "Compatibilité dimensionnelle vérifiée",
          approval_reference: "Validation technique E2E-712",
          idempotency_key: randomUUID(),
        };
        if (policy.error) {
          await expect(
            repoReusePreparationStock(childId!, input, child.audit),
          ).rejects.toMatchObject({ code: policy.error });
          expect(
            (await evaluateOfPreparation(pool, childId!)).of.quantite_lancee,
          ).toBe(8);
          expect(
            (
              await pool.query(
                "SELECT id FROM public.stock_reservations WHERE lot_id=$1::uuid",
                [stock.lot],
              )
            ).rows,
          ).toHaveLength(0);
          return;
        }
        e = await repoReusePreparationStock(childId!, input, child.audit);
        expect(e.of.quantite_lancee).toBe(5);
        e = await repoReusePreparationStock(childId!, input, child.audit);
        expect(e.of.quantite_lancee).toBe(5);
        const sync = await pool.connect();
        await sync.query("BEGIN");
        try {
          await synchronizeDraftChildrenTx(
            sync,
            parent.ids[2],
            parent.audit.user_id,
          );
          expect(
            Number(
              (
                await sync.query(
                  "SELECT quantite_lancee FROM public.ordres_fabrication WHERE id=$1",
                  [childId!],
                )
              ).rows[0].quantite_lancee,
            ),
          ).toBe(5);
          await sync.query("COMMIT");
        } catch (error) {
          await sync.query("ROLLBACK");
          throw error;
        } finally {
          sync.release();
        }
        const reservation = (
          await pool.query(
            "SELECT qty_reserved::float8,source_scope,of_component_requirement_id FROM public.stock_reservations WHERE lot_id=$1::uuid",
            [stock.lot],
          )
        ).rows;
        expect(reservation).toHaveLength(1);
        expect(reservation[0].qty_reserved).toBe(3);
        expect(reservation[0].source_scope).toBe(policy.scope);
        expect(reservation[0].of_component_requirement_id).toBeTruthy();
        expect(
          (
            await pool.query(
              "SELECT piece_technique_version_id::text FROM public.lots WHERE id=$1::uuid",
              [stock.lot],
            )
          ).rows[0].piece_technique_version_id,
        ).toBe(previousVersion);
        e = await evaluateOfPreparation(pool, childId!);
        e = await repoReusePreparationStock(
          childId!,
          {
            ...input,
            expected_updated_at: e.of.updated_at,
            source_hash: e.stock_hash,
            quantity: 5,
            idempotency_key: randomUUID(),
          },
          child.audit,
        );
        expect(e.of.statut).toBe("ANNULE");
        const fullCover = await pool.connect();
        await fullCover.query("BEGIN");
        try {
          await synchronizeDraftChildrenTx(
            fullCover,
            parent.ids[2],
            parent.audit.user_id,
          );
          expect(
            (
              await fullCover.query(
                "SELECT id FROM public.ordres_fabrication WHERE parent_of_id=$1 AND statut<>'ANNULE'",
                [parent.ids[2]],
              )
            ).rows,
          ).toHaveLength(0);
          expect(
            Number(
              (
                await fullCover.query(
                  "SELECT sum(qty_reserved) AS quantity FROM public.stock_reservations WHERE lot_id=$1::uuid AND status='ACTIVE'",
                  [stock.lot],
                )
              ).rows[0].quantity,
            ),
          ).toBe(8);
          const preserved = await fullCover.query(
            "SELECT status, component_of_id::int AS child FROM public.of_component_requirements WHERE consuming_of_id=$1 AND status<>'CANCELLED'",
            [parent.ids[2]],
          );
          expect(preserved.rows).toEqual([{ status: "COVERED", child: childId! }]);
          await fullCover.query("SAVEPOINT change_need");
          await fullCover.query(
            "UPDATE public.pieces_techniques_nomenclature SET quantite=0.5 WHERE parent_piece_technique_version_id=$1 AND child_piece_technique_version_id=$2",
            [parent.version, child.version],
          );
          await expect(synchronizeDraftChildrenTx(fullCover, parent.ids[2], parent.audit.user_id))
            .rejects.toMatchObject({ code: "COMPONENT_STOCK_RESERVED" });
          await fullCover.query("ROLLBACK TO SAVEPOINT change_need");
          await fullCover.query("COMMIT");
        } catch (error) {
          await fullCover.query("ROLLBACK");
          throw error;
        } finally {
          fullCover.release();
        }
      },
    );
    it.each([0, 5])("aggregates same-location material holds with %i surplus and restores unchanged allocations", async (surplus) => {
      const f = await seedCuttingFixture();
      await prepareFixture(f);
      const stock = await prepareConsolidationMaterial(f);
      const sources = await Promise.all(f.ids.slice(0, 2).map(async (of_id) => ({
        of_id, expected_updated_at: (await evaluateOfPreparation(pool, of_id)).of.updated_at,
      })));
      const request = { sources, surplus_quantity: surplus, reason: "Same material lot and location regression" };
      const preview = await repoPreviewConsolidation(request);
      const group = await repoCreateConsolidation({ request, preview_hash: preview.preview_hash, idempotency_key: randomUUID() }, f.audit);
      const hold = (await pool.query(`SELECT producer_reservation_id::text,transferred_qty::float8,surplus_qty::float8
        FROM public.production_consolidation_material_holds WHERE consolidation_id=$1::uuid`, [group.id])).rows;
      expect(hold).toHaveLength(1);
      expect(hold[0]).toMatchObject({ transferred_qty: 30, surplus_qty: surplus });
      const counters = async () => (await pool.query(`SELECT b.qty_reserved::float8 AS batch,s.qty_reserved::float8 AS level
        FROM public.stock_batches b JOIN public.stock_levels s ON s.id=b.stock_level_id WHERE b.id=$1::uuid`, [stock.batch])).rows[0];
      expect(await counters()).toEqual({ batch: 30 + surplus, level: 30 + surplus });
      await pool.query('UPDATE public.stock_reservations SET qty_prepared=1 WHERE id=$1::uuid', [hold[0].producer_reservation_id]);
      const dissolve = async () => repoDissolveConsolidation(group.id, {
        reason: "Restore source allocation",
        expected_updated_at: (await evaluateOfPreparation(pool, group.producer_of_id)).of.updated_at,
      }, f.audit);
      await expect(dissolve()).rejects.toMatchObject({ status: 409 });
      expect((await repoGetConsolidation(group.id)).state).toBe('ACTIVE');
      expect(await counters()).toEqual({ batch: 30 + surplus, level: 30 + surplus });
      await pool.query('UPDATE public.stock_reservations SET qty_prepared=0 WHERE id=$1::uuid', [hold[0].producer_reservation_id]);
      await dissolve();
      expect(await counters()).toEqual({ batch: 30, level: 30 });
      const restored = (await pool.query(`SELECT old.id::text AS original_id,old.status AS original_status,
        replacement.id::text AS replacement_id,replacement.of_id::int,replacement.status,replacement.qty_reserved::float8,
        t.source_reserved_qty::float8 AS original,
        jsonb_build_object('article',old.article_id,'location',old.location_id,'lot',old.lot_id,
          'batch',old.stock_batch_id,'of',old.of_id,'need',old.material_need_id,
          'sourceType',old.source_type,'sourceId',old.source_id,'expiresAt',old.expires_at) AS original_identity,
        jsonb_build_object('article',replacement.article_id,'location',replacement.location_id,'lot',replacement.lot_id,
          'batch',replacement.stock_batch_id,'of',replacement.of_id,'need',replacement.material_need_id,
          'sourceType',replacement.source_type,'sourceId',replacement.source_id,'expiresAt',replacement.expires_at) AS replacement_identity
        FROM public.production_consolidation_material_transfers t
        JOIN public.stock_reservations old ON old.id=t.reservation_id
        JOIN public.production_consolidation_reservation_restorations lineage ON lineage.consolidation_id=t.consolidation_id AND lineage.original_reservation_id=t.reservation_id
        JOIN public.stock_reservations replacement ON replacement.id=lineage.replacement_reservation_id
        WHERE t.consolidation_id=$1::uuid ORDER BY replacement.of_id`, [group.id])).rows;
      expect(restored.map(r => ({ qty: r.qty_reserved, original: r.original, original_status: r.original_status, active: r.status }))).toEqual([
        { qty: 10, original: 10, original_status: 'RELEASED', active: 'ACTIVE' }, { qty: 20, original: 20, original_status: 'RELEASED', active: 'ACTIVE' },
      ]);
      expect(restored.every(r => r.original_id !== r.replacement_id)).toBe(true);
      expect(new Set(restored.map(r => r.replacement_id)).size).toBe(2);
      expect(restored.map(r => r.of_id)).toEqual(f.ids.slice(0, 2));
      for (const row of restored) expect(row.replacement_identity).toEqual(row.original_identity);
      await expect(pool.query(`UPDATE public.production_consolidation_reservation_restorations
        SET restored_at=restored_at WHERE consolidation_id=$1::uuid`, [group.id])).rejects.toMatchObject({ code: '23514' });
      await expect(pool.query(`DELETE FROM public.production_consolidation_reservation_restorations
        WHERE consolidation_id=$1::uuid`, [group.id])).rejects.toMatchObject({ code: '23514' });
      await expect(dissolve()).resolves.toEqual({ id: group.id, state: 'DISSOLVED', idempotent_replay: true });
      expect((await pool.query(`SELECT count(*)::int AS count
        FROM public.production_consolidation_reservation_restorations WHERE consolidation_id=$1::uuid`, [group.id])).rows[0].count).toBe(2);
      expect(await counters()).toEqual({ batch: 30, level: 30 });
      expect((await pool.query('SELECT status FROM public.stock_reservations WHERE id=$1::uuid', [hold[0].producer_reservation_id])).rows[0].status).toBe('RELEASED');
    });
    it("allocates quarantined receipts only after release and never duplicates the physical stock entry", async () => {
      const f = await seedCuttingFixture();
      await prepareFixture(f);
      await prepareConsolidationMaterial(f);
      const sources = await Promise.all(
        f.ids.slice(0, 2).map(async (of_id) => ({
          of_id,
          expected_updated_at: (await evaluateOfPreparation(pool, of_id)).of
            .updated_at,
        })),
      );
      const request = {
        sources,
        surplus_quantity: 5,
        reason: "Réception différée après libération qualité",
      };
      const preview = await repoPreviewConsolidation(request);
      const group = await repoCreateConsolidation(
        {
          request,
          preview_hash: preview.preview_hash,
          idempotency_key: randomUUID(),
        },
        f.audit,
      );
      const stock = await seedWorkbenchStock(f, 35, "QUARANTAINE");
      const movement = randomUUID();
      const tx = await pool.connect();
      await tx.query("BEGIN");
      try {
        await tx.query(
          "UPDATE public.stock_levels SET qty_total=0 WHERE id=$1::uuid",
          [stock.level],
        );
        await tx.query(
          "UPDATE public.stock_batches SET qty_total=0 WHERE id=$1::uuid",
          [stock.batch],
        );
        await tx.query(
          `INSERT INTO public.stock_movements(id,movement_no,movement_type,status,article_id,stock_level_id,stock_batch_id,qty,source_document_type,source_document_id,posted_at,posted_by) VALUES($1::uuid,$2,'IN','POSTED',$3::uuid,$4::uuid,$5::uuid,35,'OF',$6,now(),$7)`,
          [
            movement,
            f.code,
            f.article,
            stock.level,
            stock.batch,
            String(group.producer_of_id),
            f.audit.user_id,
          ],
        );
        await tx.query(
          `INSERT INTO public.of_receipts(of_id,actor_user_id,idempotency_key,request_hash,request_payload,result_payload,expected_of_updated_at,qty_ok,quality_status,quality_reason,location_id,lot_id,stock_level_id,stock_batch_id,stock_movement_id)
        VALUES($1,$2,$3,$4,'{}','{}',now(),35,'QUARANTAINE','Attente de libération qualité',$5::uuid,$6::uuid,$7::uuid,$8::uuid,$9::uuid)`,
          [
            group.producer_of_id,
            f.audit.user_id,
            randomUUID(),
            "a".repeat(64),
            stock.location,
            stock.lot,
            stock.level,
            stock.batch,
            movement,
          ],
        );
        await reconcileReleasedConsolidationLot(tx, stock.lot, f.audit.user_id);
        expect(
          Number(
            (
              await tx.query(
                "SELECT sum(received_quantity) AS qty FROM public.production_consolidation_allocations WHERE consolidation_id=$1::uuid",
                [group.id],
              )
            ).rows[0].qty,
          ),
        ).toBe(0);
        await tx.query(
          "UPDATE public.lots SET lot_status='LIBERE' WHERE id=$1::uuid",
          [stock.lot],
        );
        await tx.query(
          "UPDATE public.quality_control SET qty_released=10 WHERE id=$1::uuid",
          [stock.quality],
        );
        await reconcileReleasedConsolidationLot(tx, stock.lot, f.audit.user_id);
        await reconcileReleasedConsolidationLot(tx, stock.lot, f.audit.user_id);
        expect(
          Number(
            (
              await tx.query(
                "SELECT sum(received_quantity) AS qty FROM public.production_consolidation_allocations WHERE consolidation_id=$1::uuid",
                [group.id],
              )
            ).rows[0].qty,
          ),
        ).toBe(10);
        await tx.query(
          "UPDATE public.quality_control SET qty_released=35 WHERE id=$1::uuid",
          [stock.quality],
        );
        await reconcileReleasedConsolidationLot(tx, stock.lot, f.audit.user_id);
        await reconcileReleasedConsolidationLot(tx, stock.lot, f.audit.user_id);
        expect(
          Number(
            (
              await tx.query(
                "SELECT sum(received_quantity) AS qty FROM public.production_consolidation_allocations WHERE consolidation_id=$1::uuid",
                [group.id],
              )
            ).rows[0].qty,
          ),
        ).toBe(30);
        expect(
          Number(
            (
              await tx.query(
                "SELECT count(*) FROM public.production_consolidation_receipt_allocations WHERE movement_id=$1::uuid",
                [movement],
              )
            ).rows[0].count,
          ),
        ).toBe(2);
        expect(
          Number(
            (
              await tx.query(
                "SELECT qty_total FROM public.stock_batches WHERE id=$1::uuid",
                [stock.batch],
              )
            ).rows[0].qty_total,
          ),
        ).toBe(35);
        expect(
          Number(
            (
              await tx.query(
                "SELECT count(*) FROM public.stock_movements WHERE id=$1::uuid",
                [movement],
              )
            ).rows[0].count,
          ),
        ).toBe(1);
      } finally {
        await tx.query("ROLLBACK");
        tx.release();
      }
    });
    it("prepares shared evidence, generates PDF, freezes sources, consolidates once and restores demand", async () => {
      const id = fixture.ids[0];
      let e = await evaluateOfPreparation(pool, id);
      const decisions = {
        material: {
          mode: "REQUIRED" as const,
        },
        treatment: {
          mode: "NOT_REQUIRED" as const,
          reason: "Aucun traitement prévu",
        },
        subcontract: {
          mode: "NOT_REQUIRED" as const,
          reason: "Fabrication interne",
        },
        programming: {
          mode: "NONE" as const,
          reason: "Opération manuelle de démonstration",
        },
      };
      await repoSavePreparationDecisions(
        id,
        {
          expected_updated_at: e.of.updated_at,
          version_id: fixture.version,
          expected_version: e.profile_version,
          decisions,
        },
        fixture.audit,
      );
      for (const ofId of fixture.ids.slice(0, 2)) {
        e = await evaluateOfPreparation(pool, ofId);
        expect(e.shared_ready).toBe(true);
        e = await repoReviewPreparationStock(
          ofId,
          {
            expected_updated_at: e.of.updated_at,
            source_hash: e.stock_hash,
            reason: "Aucun stock dans cette fixture",
          },
          fixture.audit,
        );
        e = await repoGenerateSelfInspection(
          ofId,
          e.of.updated_at,
          fixture.audit,
        );
        expect(e.ready).toBe(true);
        expect(e.sheet?.state).toBe("READY");
        await repoSubmitOfTechnicalPreparation({
          id: ofId,
          body: { expected_updated_at: e.of.updated_at },
          audit: fixture.audit,
        });
        e = await evaluateOfPreparation(pool, ofId);
        await repoValidateOfTechnicalPreparation({
          id: ofId,
          body: { expected_updated_at: e.of.updated_at },
          audit: fixture.audit,
        });
        e = await evaluateOfPreparation(pool, ofId);
        expect(e.ready).toBe(true);
        expect(e.of.technical_readiness).toBe("VALIDATED");
      }
      const materialStock = await prepareConsolidationMaterial(fixture);
      const sources = await Promise.all(
        fixture.ids.slice(0, 2).map(async (of_id) => ({
          of_id,
          expected_updated_at: (await evaluateOfPreparation(pool, of_id)).of
            .updated_at,
        })),
      );
      const request = {
        sources,
        surplus_quantity: 5,
        reason: "Démonstration : besoins confirmés et cinq pièces de stock",
      };
      const preview = await repoPreviewConsolidation(request);
      expect(preview.quantity).toBe(35);
      if (!preview.workload) throw new Error('Le regroupement doit calculer la nouvelle charge.');
      const input = {
        request,
        preview_hash: preview.preview_hash,
        idempotency_key: randomUUID(),
      };
      expect(preview.workload.producer_minutes).toBe(531);
      expect(preview.workload.separate_minutes).toBe(462);
      const results = await Promise.all([
        repoCreateConsolidation(input, fixture.audit),
        repoCreateConsolidation(input, fixture.audit),
      ]);
      const group = results[0];
      expect(results[1].producer_of_id).toBe(group.producer_of_id);
      expect(results.filter((r) => r.idempotent_replay)).toHaveLength(1);
      const transferred = (await pool.query(`SELECT t.reservation_id::text AS id,r.of_id::int,r.source_id,
        r.material_need_id::text,t.source_of_id::int,t.source_need_id::text,t.source_reserved_qty::text,
        s.status AS source_status,s.qty_reserved::text AS source_quantity
        FROM public.production_consolidation_material_transfers t
        JOIN public.stock_reservations r ON r.id=t.producer_reservation_id
        JOIN public.stock_reservations s ON s.id=t.reservation_id
        WHERE t.consolidation_id=$1::uuid ORDER BY t.source_of_id`, [group.id])).rows;
      expect(transferred).toHaveLength(2);
      for (const reservation of transferred) {
        expect(reservation.of_id).toBe(group.producer_of_id);
        expect(reservation.source_id).toBe(String(group.producer_of_id));
        expect(reservation.material_need_id).not.toBe(reservation.source_need_id);
        expect(reservation.source_status).toBe('RELEASED');
        expect(reservation.source_quantity).toBe(reservation.source_reserved_qty);
      }
      const materialHolds = (await pool.query(`SELECT transferred_qty::float8,surplus_qty::float8
        FROM public.production_consolidation_material_holds WHERE consolidation_id=$1::uuid`,[group.id])).rows;
      expect(materialHolds).toEqual([{transferred_qty:30,surplus_qty:5}]);
      expect(Number((await pool.query('SELECT qty_reserved FROM public.stock_batches WHERE id=$1::uuid',[materialStock.batch])).rows[0].qty_reserved)).toBe(35);
      const producer = await evaluateOfPreparation(pool, group.producer_of_id);
      expect(producer.ready).toBe(true);
      expect(producer.sheet?.id).not.toBe(e.sheet?.id);
      const operations = (
        await pool.query(
          `SELECT op.qte::float8,${PLANNED_OPERATION_DURATION_MINUTES_SQL} AS minutes FROM public.of_operations op JOIN public.ordres_fabrication o ON o.id=op.of_id WHERE op.of_id=$1`,
          [group.producer_of_id],
        )
      ).rows;
      expect(operations[0].qte).toBe(1);
      expect(operations[0].minutes).toBe(531);
      await expect(
        pool.query(
          `UPDATE public.ordres_fabrication SET quantite_lancee=99 WHERE id=$1`,
          [group.producer_of_id],
        ),
      ).rejects.toThrow("CONSOLIDATION_QUANTITY_LOCKED");
      await expect(
        pool.query(
          `UPDATE public.ordres_fabrication SET statut='PLANIFIE' WHERE id=$1`,
          [id],
        ),
      ).rejects.toThrow("OF_COVERED_BY_CONSOLIDATION");
      const poste = randomUUID();
      const dossier = await repoOfDossier(group.producer_of_id);
      if (!dossier.enabled) throw Error("Material workflow required by the isolated fixture");
      await repoCompleteOfDossier(group.producer_of_id, {
        expectedVersion: dossier.version,
        idempotencyKey: randomUUID(),
      }, fixture.audit);
      await pool.query(
        "INSERT INTO public.postes(id,code,label,is_active) VALUES($1::uuid,$2,'Poste de recette préparation',true)",
        [poste, fixture.code],
      );
      const event = (
        await pool.query(
          `INSERT INTO public.planning_events(id,of_id,of_operation_id,poste_id,title,start_ts,end_ts,allow_overlap,created_by) SELECT gen_random_uuid(),$1,op.id,$2::uuid,'Recette du producteur',now()+interval '1 day',now()+interval '1 day 9 hours',true,$3 FROM public.of_operations op WHERE op.of_id=$1 RETURNING id::text`,
          [group.producer_of_id, poste, fixture.audit.user_id],
        )
      ).rows;
      expect(event).toHaveLength(1);
      const planned = await repoProductionWorklist({
        q: producer.of.numero,
        queue: "PLANNED",
        kind: "ALL",
        page: 1,
        pageSize: 25,
      });
      expect(planned.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: group.producer_of_id,
            planning_state: "COMPLETE",
            overdue: false,
            queue: "PLANNED",
          }),
        ]),
      );
      const engagedDetails = await repoGetConsolidation(group.id);
      await expect(
        repoDissolveConsolidation(
          group.id,
          {
            expected_updated_at: engagedDetails.producer_updated_at,
            reason: "Dissolution interdite pendant planning",
          },
          fixture.audit,
        ),
      ).rejects.toMatchObject({ code: "CONSOLIDATION_ENGAGED" });
      await pool.query(
        "UPDATE public.planning_events SET status='CANCELLED' WHERE id=$1::uuid",
        [event[0].id],
      );
      const unplanned = await repoProductionWorklist({
        q: producer.of.numero,
        queue: "READY",
        kind: "ALL",
        page: 1,
        pageSize: 25,
      });
      expect(unplanned.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: group.producer_of_id,
            queue: "READY",
            overdue: false,
          }),
        ]),
      );
      const details = await repoGetConsolidation(group.id);
      await repoDissolveConsolidation(
        group.id,
        {
          expected_updated_at: details.producer_updated_at,
          reason: "Restitution de démonstration",
        },
        fixture.audit,
      );
      expect((await repoGetConsolidation(group.id)).state).toBe("DISSOLVED");
      const restored = (await pool.query(`SELECT r.id::text,lineage.original_reservation_id::text AS original_id,
        old.status AS original_status,r.of_id::int,r.source_id,r.material_need_id::text,r.status,r.qty_reserved::text
        FROM public.production_consolidation_reservation_restorations lineage
        JOIN public.stock_reservations old ON old.id=lineage.original_reservation_id
        JOIN public.stock_reservations r ON r.id=lineage.replacement_reservation_id
        WHERE lineage.original_reservation_id=ANY($1::uuid[]) AND lineage.consolidation_id=$2::uuid ORDER BY r.of_id`,
        [transferred.map(r => r.id), group.id])).rows;
      expect(restored).toHaveLength(2);
      for (const reservation of restored) {
        const source = transferred.find(r => r.id === reservation.original_id)!;
        expect(reservation.id).not.toBe(reservation.original_id);
        expect(reservation.original_status).toBe('RELEASED');
        expect(reservation.of_id).toBe(source.source_of_id);
        expect(reservation.source_id).toBe(String(source.source_of_id));
        expect(reservation.material_need_id).toBe(source.source_need_id);
        expect(reservation.status).toBe('ACTIVE');
        expect(reservation.qty_reserved).toBe(source.source_reserved_qty);
      }
      expect(Number((await pool.query('SELECT qty_reserved FROM public.stock_batches WHERE id=$1::uuid',[materialStock.batch])).rows[0].qty_reserved)).toBe(30);
      expect(
        Number(
          (
            await pool.query(
              `SELECT count(*) FROM public.production_consolidation_allocations WHERE source_of_id=ANY($1::bigint[]) AND state='ACTIVE'`,
              [fixture.ids],
            )
          ).rows[0].count,
        ),
      ).toBe(0);
    });
  },
);
