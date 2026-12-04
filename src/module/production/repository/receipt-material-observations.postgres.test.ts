import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import pool from "../../../config/database";
import { createPilotFixtureArticle, createPilotFixtureClient } from "../../../__tests__/fixtures/demand-pilot.fixture";
import { confirmOfScheduleTx } from "../../planning/repository/planning-confirmation.repository";
import { readOperationalLotQualityEligibility } from "../../qualite/repository/quality-operational-gate.repository";
import { recordReceiptOperatorControl } from "../../receptions/repository/receipt-operator-control.repository";
import { packReceipt, readProcessingLine } from "../../receptions/repository/receipt-processing.repository";
import { repoCreateStockReceipt } from "../../receptions/repository/receptions.repository";
import { operatorControlSchema } from "../../receptions/validators/receipt-processing.validators";
import { repoCreateStockReservation } from "../../stock/repository/stock-reservation.repository";
import { materialDebitSchema } from "../validators/of-material.validators";
import { readMaterialReservationAvailabilityTx } from "./material-reservation-availability.repository";
import { assertMaterialOperationStartTx, readOperationReadinessTx } from "./operation-readiness.repository";
import { readOfDossierTx } from "./of-dossier.repository";
import { debitOfMaterial } from "./of-material-debit.repository";
import { configureOfMaterial, readMaterialTx } from "./of-material.repository";
import { repoStartExecution, repoStopExecution } from "./production-execution.repository";
import type { AuditContext } from "./production.repository";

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
const dimensions = { longueur_mm: 56, largeur_mm: 37, epaisseur_mm: 1 };
const lotQuantity = 50;

async function transaction<T>(databasePool: Pool, work: (tx: PoolClient) => Promise<T>, commit: boolean): Promise<T> {
  const tx = await databasePool.connect();
  try {
    await tx.query("BEGIN");
    const result = await work(tx);
    await tx.query(commit ? "COMMIT" : "ROLLBACK");
    return result;
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally { tx.release(); }
}

describe.skipIf(!enabled)("contrôle réception de la matière réservée à un OF", () => {
  let owner: Pool;
  let actor: number;
  let audit: AuditContext;

  beforeAll(async () => {
    owner = new Pool({ connectionString: ownerUrl!.href });
    const port = Number(appUrl!.port || "5432");
    for (const [connection, role] of [[owner, "cerp_machining_owner"], [pool, "cerp_app"]] as const) {
      const { rows: [identity] } = await connection.query(`
        SELECT current_database() AS database, current_user AS role, inet_server_port() AS port
      `);
      expect(identity).toEqual({ database, role, port });
    }
    const username = `recipe-${randomUUID().slice(0, 12)}`;
    actor = (await owner.query(`INSERT INTO public.users(username,password,role,status,email)
      SELECT $1,'DISABLED_TEST_CREDENTIAL',role,'Active',$2 FROM public.users
      WHERE is_superadmin AND status='Active' ORDER BY id LIMIT 1 RETURNING id`, [username, `${username}@example.invalid`])).rows[0].id;
    await owner.query(`INSERT INTO public.user_role_assignments(user_id,role_key,assigned_by)
      SELECT u.id,r.role_key,u.id FROM public.users u JOIN public.app_roles r ON r.role_key=u.role::text AND r.is_active
      WHERE u.id=$1 ON CONFLICT DO NOTHING`, [actor]);
    audit = { user_id: actor, user_role: "Administrateur Systeme et Reseau", ip: null, user_agent: "Recette PostgreSQL isolée",
      device_type: null, os: null, browser: null, path: "/fixture/of", page_key: "production", client_session_id: null };
    await owner.query("UPDATE public.app_feature_flags SET enabled=true WHERE key='PRODUCTION_MATERIAL_WORKFLOW'");
    await owner.query(`INSERT INTO public.production_cost_center_rates(cf_id,taux_horaire,devise,date_effet,source,created_by)
      SELECT id,50,'EUR',CURRENT_DATE,'Taux fictif de recette',$1 FROM public.centres_frais c
      WHERE c.statut='ACTIF' AND c.archived_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM public.production_cost_center_rates r WHERE r.cf_id=c.id AND r.date_effet<=CURRENT_DATE
          AND (r.date_fin IS NULL OR r.date_fin>=CURRENT_DATE) AND r.taux_horaire>0 AND NULLIF(btrim(r.source),'') IS NOT NULL)`, [actor]);
    expect((await owner.query("SELECT prerequisite_code FROM public.fn_business_prerequisite_status_v2('PRODUCTION') WHERE NOT ready")).rows).toEqual([]);
  });
  afterAll(async () => {
    await owner?.end();
    await pool.end();
  });

  async function seed() {
    return transaction(owner, async tx => {
      const supplier = randomUUID(), raw = randomUUID(), receipt = randomUUID(), line = randomUUID(), lot = randomUUID();
      const order = randomUUID(), orderLine = randomUUID(), location = randomUUID();
      const code = `REC-CQ-${raw.slice(0, 7)}`, designation = "PLAT/TOLE 5754 37x1x56 mm de recette";
      await tx.query("INSERT INTO public.fournisseurs(id,code,nom) VALUES($1,$2,'Fournisseur de recette')", [supplier, code]);
      await tx.query(`INSERT INTO public.articles(id,root_article_id,version_number,plan_index,code,designation,article_type,unite,article_category,status,
        commercial_scope,internal_reference,is_sold,stock_managed,lot_tracking,family_code,created_by,updated_by)
        VALUES($1,$1,1,1,$2,$3,'PURCHASED','u','matiere','VALIDE','CRP',$2,false,true,true,'matiere_premiere',$4,$4)`,
      [raw, code, designation, actor]);
      await tx.query(`INSERT INTO public.stock_nuances(code,norme_usa,designation,designation_principale) VALUES('5754','5754','Aluminium 5754','USA')
        ON CONFLICT (code) DO NOTHING`);
      await tx.query(`INSERT INTO public.articles_matiere(article_id,family_code,nuance_id,barre_a_decouper,longueur_mm,largeur_mm,epaisseur_mm)
        SELECT $1,'PL',n.id,false,$2,$3,$4 FROM public.stock_nuances n WHERE n.code='5754'`,
      [raw, dimensions.longueur_mm, dimensions.largeur_mm, dimensions.epaisseur_mm]);
      await tx.query("INSERT INTO public.receptions_fournisseurs(id,reception_no,fournisseur_id,status,created_by,updated_by) VALUES($1,$2,$3,'OPEN',$4,$4)",
        [receipt, `RF-${code}`, supplier, actor]);
      await tx.query("INSERT INTO public.lots(id,article_id,lot_code,lot_status,created_by,updated_by) VALUES($1,$2,$3,'QUARANTAINE',$4,$4)",
        [lot, raw, `MP-${code}`, actor]);
      await tx.query("INSERT INTO public.commande_fournisseur(id,code,fournisseur_id,statut) VALUES($1,$2,$3,'ENVOYEE')",
        [order, `BCF-${code}`, supplier]);
      await tx.query(`INSERT INTO public.commande_fournisseur_ligne(id,commande_id,type,designation,quantite,article_id,unite,unite_stock,coef_conversion,exigences_qualite)
        VALUES($1,$2,'MATIERE',$3,50,$4,'u','u',1,$5::jsonb)`,
      [orderLine, order, designation, raw, JSON.stringify([{ type: "SPECIFICATION", obligatoire: true, valeur: "5754" }])]);
      await tx.query(`INSERT INTO public.reception_fournisseur_lignes(id,reception_id,line_no,article_id,commande_fournisseur_ligne_id,
        qty_received,unite,lot_id,stock_unit,stock_conversion_coef,created_by,updated_by,receipt_quality_required,stock_managed,processing_policy)
        VALUES($1,$2,1,$3,$4,50,'u',$5,'u',1,$6,$6,true,true,'STANDARD')`, [line, receipt, raw, orderLine, lot, actor]);
      await tx.query(`INSERT INTO public.locations(id,warehouse_id,code,description)
        SELECT $1,id,$2,'Emplacement temporaire de recette' FROM public.warehouses WHERE code='NEW-MP'`, [location, code]);
      const place = (await tx.query(`INSERT INTO public.emplacements(magasin_id,code,name,location_id)
        SELECT m.id,$2,'Emplacement temporaire de recette',l.id FROM public.locations l
        JOIN public.magasins m ON m.warehouse_id=l.warehouse_id WHERE l.id=$1 AND m.code='NEW-MP'
        RETURNING magasin_id::text AS magasin,id::int AS emplacement`, [location, code])).rows[0];
      expect(place).toBeDefined();

      const output = randomUUID(), operation = randomUUID(), source = randomUUID(), revision = randomUUID();
      const client = await createPilotFixtureClient(tx, "Y", code);
      const tech = await createPilotFixtureArticle(tx, client, actor, output, `PT-${code}`);
      const snapshot = {
        piece: { id: tech.piece, code },
        version: { id: tech.version, manufacturing_mode: "SIMPLE" },
        operations: [{ id: operation, phase: 10, type_operation: "DECOUPE", tp: 0, tf_unit: 0.01, qte: 1, coef: 1 }],
        preparation_evidence: { purchases: [{ id: source, article_id: raw, type_achat: "MATIERE", designation, quantite: 1,
          unite_prix: "u", phase: 10, quantite_pieces: 1, pu_achat: 1 }] },
      };
      const snapshotHash = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
      const ofId = (await tx.query(`INSERT INTO public.ordres_fabrication(numero,client_id,article_id,piece_technique_id,piece_technique_version_id,
        quantite_lancee,statut,technical_readiness,technical_snapshot,technical_snapshot_sha256,technical_snapshot_at,created_by,updated_by)
        VALUES($1,$2,$3,$4,$5,50,'BROUILLON','VALIDATED',$6::jsonb,$7,now(),$8,$8) RETURNING id::int`,
      [`OF-${code}`, client, output, tech.piece, tech.version, JSON.stringify(snapshot), snapshotHash, actor])).rows[0].id as number;
      await tx.query("UPDATE public.ordres_fabrication SET root_of_id=id WHERE id=$1", [ofId]);
      await tx.query(`INSERT INTO public.of_technical_snapshots(of_id,piece_technique_version_id,snapshot,snapshot_sha256,created_by)
        VALUES($1,$2,$3::jsonb,$4,$5)`, [ofId, tech.version, JSON.stringify(snapshot), snapshotHash, actor]);
      await tx.query(`INSERT INTO public.of_revisions(id,of_id,revision_rank,revision_code,statut,snapshot,snapshot_sha256,activated_at)
        VALUES($1,$2,0,'R00','ACTIVE',$3::jsonb,$4,now())`, [revision, ofId, JSON.stringify(snapshot), snapshotHash]);
      await tx.query(`INSERT INTO public.of_operations(id,of_id,revision_id,phase,designation,status)
        VALUES($1,$2,$3,10,'Découpe matière de recette','TODO')`, [operation, ofId, revision]);
      const poste = randomUUID();
      await tx.query("INSERT INTO public.postes(id,code,label,is_active) VALUES($1,$2,'Découpe de recette',true)", [poste, code]);
      const slot = await tx.query(`INSERT INTO public.planning_events
        (id,of_id,of_operation_id,poste_id,status,title,start_ts,end_ts,created_by,updated_by)
        VALUES(gen_random_uuid(),$1,$2,$3,'PLANNED','Créneau fictif',now()+interval '1 day',now()+interval '25 hours',$4,$4)`,
      [ofId, operation, poste, actor]);
      expect(slot.rowCount).toBe(1);
      const dossier = await readOfDossierTx(tx, ofId);
      await tx.query(`INSERT INTO public.of_dossier_validations(of_id,source_hash,planning_revision,evidence,decided_by)
        SELECT $1,$2,revision,'{}'::jsonb,$3 FROM public.planning_central_settings WHERE singleton`, [ofId, dossier.sourceHash, actor]);
      return { ofId, raw, lot, receipt, line, source, operation, place, code, piece: tech.piece };
    }, true);
  }

  type Fixture = Awaited<ReturnType<typeof seed>>;
  async function attachMaterialDocuments(f: Fixture) {
    const directory = await mkdtemp(join(tmpdir(), "cerp-receipt-of-"));
    const files: string[] = [];
    onTestFinished(async () => {
      for (const path of files) await unlink(path);
      await rmdir(directory);
    });
    for (const kind of ["BON_LIVRAISON", "CERTIFICAT_MATIERE"]) {
      const name = `${kind}-${f.code}.txt`;
      const path = join(directory, name);
      const bytes = Buffer.from(`Document fictif de recette PostgreSQL : ${kind} ${f.code}`);
      await writeFile(path, bytes, { flag: "wx" });
      files.push(path);
      await owner.query(`INSERT INTO public.reception_fournisseur_documents
        (reception_id,reception_line_id,document_type,original_name,stored_name,storage_path,mime_type,size_bytes,sha256,created_by)
        VALUES($1,$2,$3,$4,$4,$5,'text/plain',$6,$7,$8)`,
      [f.receipt, kind === "BON_LIVRAISON" ? null : f.line, kind, name, path, bytes.length,
        createHash("sha256").update(bytes).digest("hex"), actor]);
    }
  }

  async function recordControl(f: Fixture, postDirectly: boolean, length = 56) {
    if (postDirectly) await attachMaterialDocuments(f);
    const line = await readProcessingLine(pool, f.line, f.receipt);
    expect(line.operatorControl).toMatchObject({ kind: "MP", grade: "5754", stockTogether: true });
    const recorded: Record<string, number> = { Longueur: length, Largeur: 37, "Épaisseur": 1, "Diamètre": 37 };
    return recordReceiptOperatorControl(f.receipt, f.line, operatorControlSchema.parse({
      expectedVersion: line.version, idempotencyKey: randomUUID(), kind: "MP", verdict: "CONFORME",
      grade: { value: "5754", confirmed: true },
      measurements: line.operatorControl!.dimensions.map(({ label }) => ({ label, valueMm: recorded[label], confirmed: true })),
      ...(postDirectly ? {
        inspection: { appearance: "OK", quantity: lotQuantity },
        stock: { magasinId: f.place.magasin, emplacementId: f.place.emplacement },
      } : {}),
    }), audit);
  }

  async function reserveForOf(f: Fixture, lotId: string) {
    await configureOfMaterial(f.ofId, f.source, {
      expectedVersion: (await readMaterialTx(pool, f.ofId)).version,
      idempotencyKey: randomUUID(),
      configuration: { operationId: f.operation, requirements: { grade: "5754", condition: null, ownerClientId: null,
        dimensions, certificates: [], manualChecks: [] }, supplyMode: "PURCHASE",
        debitRule: { form: "UNIT", stockUnit: "u", unitsPerBlank: 1, kerfPerBlank: 0, yieldValidated: true, piecesPerBlank: 1 },
        allowPartial: false, supplierId: null, destinationId: null },
    }, audit);
    const material = await readMaterialTx(pool, f.ofId);
    const need = material.needs.find(item => item.key === f.source)!;
    expect(need.id).toBeTruthy();
    return repoCreateStockReservation({
      article_id: f.raw, magasin_id: f.place.magasin, emplacement_id: f.place.emplacement,
      lot_id: lotId, qty: lotQuantity, source: { source_type: "OF", of_id: f.ofId }, reason: "Réservation de recette",
    }, audit, randomUUID(), undefined, need.id!);
  }

  it("uses only the current compliant receipt evidence and then starts and debits the correctly reserved units", async () => {
    const f = await seed();
    const control = await recordControl(f, true);
    expect(control).toMatchObject({ released: 50, held: 0, unit: "u" });
    expect(control.stockMovementId).toBeTruthy();
    const { rows: [receipt] } = await pool.query(`
      SELECT l.material_properties, m.status, m.movement_type, c.status AS quality_status, c.result AS quality_result
      FROM public.lots l JOIN public.quality_control c ON c.lot_id=l.id
      JOIN public.reception_fournisseur_stock_receipts p ON p.reception_line_id=c.reception_ligne_id
      JOIN public.stock_movements m ON m.id=p.stock_movement_id WHERE l.id=$1 AND c.id=$2
    `, [f.lot, control.controlId]);
    expect(receipt).toMatchObject({ material_properties: null, status: "POSTED", movement_type: "IN", quality_status: "VALIDATED", quality_result: "OK" });
    const reservation = await reserveForOf(f, f.lot);

    async function readCoverage(tx: Pick<PoolClient, "query">) {
      const coverage = await readMaterialTx(tx, f.ofId);
      const availability = await readMaterialReservationAvailabilityTx(tx, coverage);
      const operation = (await readOperationReadinessTx(tx, f.ofId, coverage, availability)).operations.find(op => op.id === f.operation)!;
      return { coverage, available: availability.get(f.source)!, operation };
    }

    const beforePlanning = await readCoverage(pool);
    expect(beforePlanning.available).toMatchObject({ usable: 50, blockers: [] });
    expect(beforePlanning.operation).toMatchObject({ canStart: false, availableQuantity: 50,
      blockers: [{ code: "PLANNING_CONFIRMATION_REQUIRED" }] });
    await expect(transaction(pool, tx => assertMaterialOperationStartTx(tx, f.ofId, f.operation), false))
      .rejects.toMatchObject({ code: "OPERATION_NOT_READY" });
    expect(await transaction(pool, tx => confirmOfScheduleTx(tx, f.ofId, actor), true)).toEqual({ kind: "CONFIRMED" });
    expect((await readCoverage(pool)).operation).toMatchObject({ canStart: true, availableQuantity: 50, blockers: [] });

    await transaction(owner, async tx => {
      await tx.query(`UPDATE public.lots SET material_properties='{"grade":"5083","dimensions":{"largeur_mm":20}}'::jsonb
        WHERE id=$1`, [f.lot]);
      const conflict = await readCoverage(tx);
      expect(conflict.available.usable).toBe(0);
      expect(conflict.available.blockers).toEqual(expect.arrayContaining([
        "Nuance non vérifiée ou incompatible.", "Dimension largeur_mm insuffisante ou non vérifiée.",
      ]));
      expect(conflict.operation.canStart).toBe(false);
    }, false);

    async function newerControl(tx: PoolClient, lotId: string, outcome: "OK" | "NOK") {
      const id = randomUUID();
      const accepted = outcome === "OK";
      await tx.query(`INSERT INTO public.quality_control(id,reference,control_type,status,result,controlled_by,created_by,updated_by,
        validated_by,validation_date,source_type,source_id,trigger_type,lot_id,article_id,unite,qty_population,qty_controlled,qty_conforming,
        qty_released,qty_held,verdict,operator_receipt_control,control_date,piece_technique_id)
        VALUES($1,$2,'RECEPTION',$3,$4,$5,$5,$5,$5,now(),'LOT',$6::text,'RECEPTION',$6::uuid,$7,'u',50,50,$8::numeric,$8::numeric,50-$8::numeric,$9,false,
          now()+interval '1 minute',$10)`, [id, `CQ-REC-${id.slice(0, 7)}`, accepted ? "VALIDATED" : "REJECTED",
        outcome, actor, lotId, f.raw, accepted ? 50 : 0, accepted ? "CONFORME" : "NON_CONFORME", f.piece]);
      return id;
    }
    for (const outcome of ["OK", "NOK"] as const) {
      await transaction(owner, async tx => {
        const newer = await newerControl(tx, f.lot, outcome);
        const quality = await readOperationalLotQualityEligibility({ client: tx, lotId: f.lot, qty: 0, unit: "u", purpose: "RESERVE" });
        expect(quality.evidence.control_ids).toEqual([newer]);
        const status = await readCoverage(tx);
        expect(status.available.usable).toBe(0);
        expect(status.operation.canStart).toBe(false);
        expect(status.coverage.needs[0].candidates.find(candidate => candidate.lot.id === f.lot)?.lot.grade).toBeNull();
      }, false);
    }
    await transaction(owner, async tx => {
      const other = randomUUID();
      await tx.query("INSERT INTO public.lots(id,article_id,lot_code,lot_status,created_by,updated_by) VALUES($1,$2,$3,'LIBERE',$4,$4)",
        [other, f.raw, `Autre-${f.code}`, actor]);
      await newerControl(tx, other, "OK");
      await tx.query("UPDATE public.stock_batches SET lot_id=$2 WHERE lot_id=$1", [f.lot, other]);
      await tx.query("UPDATE public.stock_reservations SET lot_id=$2 WHERE lot_id=$1 AND of_id=$3", [f.lot, other, f.ofId]);
      const unrelated = await readCoverage(tx);
      expect(unrelated.available.usable).toBe(0);
      expect(unrelated.operation.canStart).toBe(false);
      expect(unrelated.coverage.needs[0].candidates.find(candidate => candidate.lot.id === other)?.lot.grade).toBeNull();
    }, false);

    const started = await repoStartExecution({
      body: { of_id: f.ofId, operation_id: f.operation, activity_code: "PRODUCTION" },
      operatorUserId: actor, idempotencyKey: randomUUID(), audit, source: "ADAPTER",
    });
    expect(started.id).toBeTruthy();
    try {
      const running = await readCoverage(pool);
      expect(running.operation).toMatchObject({ status: "RUNNING", canStart: true, availableQuantity: 50 });
      const active = running.coverage.needs[0].reservations[0];
      expect(active.id).toBe(reservation.reservation.id);
      const command = materialDebitSchema.parse({
        expectedVersion: running.coverage.version, idempotencyKey: randomUUID(), operationId: f.operation,
        good: 50, scrap: 0, scrapReason: null, note: "Débit de recette après réception contrôlée.",
        sources: [{ reservationId: active.id, expectedVersion: active.row_version, quantity: 50, yield: { good: 50, scrap: 0 } }],
        successorOperationId: null,
      });
      const debit = await debitOfMaterial(f.ofId, command, audit);
      expect(debit.consumed).toMatchObject([{ reservationId: active.id, quantity: 50 }]);
      expect((await debitOfMaterial(f.ofId, command, audit)).debitId).toBe(debit.debitId);
      expect((await readCoverage(pool)).operation).toMatchObject({ availableQuantity: 0, remainingQuantity: 0 });
    } finally {
      await repoStopExecution({ id: started.id, body: {}, actorRole: audit.user_role, idempotencyKey: randomUUID(), audit });
    }
    console.info(JSON.stringify({ database, lot: f.code, receiptPosted: true, storedProperties: false,
      usableBeforePlanning: 50, planningBlockedIndependently: true, usableAfterPlanning: 50,
      conflictsBlocked: ["explicit properties", "superseded control", "NOK", "different lot"],
      start: true, debited: 50, replayKeptDebit: true }));
  }, 45_000);

  it("inherits the measured dimension, distinct from its nominal value, on the same-article packed portion", async () => {
    const f = await seed();
    await owner.query(`UPDATE public.commande_fournisseur_ligne SET exigences_qualite=exigences_qualite
      || '[{"type":"SPECIFICATION","obligatoire":true,"valeur":"longueur_mm : 56 mm minimum"}]'::jsonb
      WHERE id=(SELECT commande_fournisseur_ligne_id FROM public.reception_fournisseur_lignes WHERE id=$1)`, [f.line]);
    const measuredLength = 56.125;
    const control = await recordControl(f, false, measuredLength);
    expect(control).toMatchObject({ released: 50, held: 0, unit: "u" });
    expect(control.stockMovementId).toBeUndefined();
    // Arrange the legacy packaging workflow on the same source article. The
    // regular packing and stock commands create the sub-lot and its genealogy.
    await owner.query(`UPDATE public.reception_fournisseur_lignes SET processing_policy='PIECES_CONTROLE_EMBALLAGE',stock_article_id=article_id
      WHERE id=$1`, [f.line]);
    const directory = await mkdtemp(join(tmpdir(), "cerp-receipt-of-"));
    const file = join(directory, "fixture-delivery.txt");
    const bytes = Buffer.from("Bon de livraison fictif du test PostgreSQL.");
    await writeFile(file, bytes, { flag: "wx" });
    try {
      await owner.query(`INSERT INTO public.reception_fournisseur_documents(reception_id,document_type,original_name,stored_name,storage_path,
        mime_type,size_bytes,sha256,created_by) VALUES($1,'BON_LIVRAISON','fixture-delivery.txt','fixture-delivery.txt',$2,'text/plain',$3,$4,$5)`,
      [f.receipt, file, bytes.length, createHash("sha256").update(bytes).digest("hex"), actor]);
      const line = await readProcessingLine(pool, f.line, f.receipt);
      await packReceipt(f.receipt, f.line, { expectedVersion: line.version, idempotencyKey: randomUUID(),
        quantity: 50, packaging: "Carton de recette", packageCount: 1 }, audit);
      const movement = await repoCreateStockReceipt(f.receipt, f.line, {
        qty: 50, dst_magasin_id: f.place.magasin, dst_emplacement_id: f.place.emplacement,
      }, audit, randomUUID());
      expect(movement?.posted.movement.status).toBe("POSTED");
      const { rows: [portion] } = await pool.query(`SELECT p.stock_lot_id::text AS lot,p.source_lot_id::text AS source,l.material_properties
        FROM public.reception_stock_portions p JOIN public.lots l ON l.id=p.stock_lot_id WHERE p.receipt_line_id=$1`, [f.line]);
      expect(portion).toMatchObject({ source: f.lot, material_properties: null });
      expect(portion.lot).not.toBe(f.lot);
      await reserveForOf(f, portion.lot);

      const coverage = await readMaterialTx(pool, f.ofId);
      const lot = coverage.needs[0].candidates.find(candidate => candidate.lot.id === portion.lot)?.lot;
      expect(lot).toMatchObject({ grade: "5754", dimensions: { ...dimensions, longueur_mm: measuredLength } });
      expect((await readMaterialReservationAvailabilityTx(pool, coverage)).get(f.source)?.usable).toBe(50);
      const { rows: [point] } = await pool.query(`SELECT measured_value::float8 AS measured, nominal_value::float8 AS nominal
        FROM public.quality_control_points WHERE quality_control_id=$1 AND characteristic='Longueur'`, [control.controlId]);
      expect(point).toEqual({ measured: measuredLength, nominal: 56 });
      console.info(JSON.stringify({ database, portionReceivedAndPosted: true, sameArticleAndSourceLine: true,
        usable: 50, measuredLength, nominalLength: 56 }));
    } finally {
      await unlink(file);
      await rmdir(directory);
    }
  }, 45_000);

  it("does not use a newer catalog thickness as a missing observation on an older received lot", async () => {
    const f = await seed();
    // The historical profile required a diameter, not a thickness. The
    // observed evidence stays untouched when the article definition changes.
    await owner.query(`UPDATE public.articles_matiere SET family_code='RO',diametre_mm=37,largeur_mm=NULL,epaisseur_mm=NULL
      WHERE article_id=$1`, [f.raw]);
    const control = await recordControl(f, true);
    expect(control.stockMovementId).toBeTruthy();
    expect((await pool.query(`SELECT characteristic FROM public.quality_control_points WHERE quality_control_id=$1 AND characteristic='Épaisseur'`,
      [control.controlId])).rows).toEqual([]);
    await owner.query(`UPDATE public.articles_matiere SET family_code='PL',diametre_mm=NULL,largeur_mm=37,epaisseur_mm=1
      WHERE article_id=$1`, [f.raw]);
    await reserveForOf(f, f.lot);
    const material = await readMaterialTx(pool, f.ofId);
    const lot = material.needs[0].candidates.find(candidate => candidate.lot.id === f.lot)?.lot;
    expect(lot).toMatchObject({ grade: "5754", dimensions: { longueur_mm: 56, diametre_mm: 37 } });
    expect(lot?.dimensions).not.toHaveProperty("epaisseur_mm");
    const availability = await readMaterialReservationAvailabilityTx(pool, material);
    expect(availability.get(f.source)).toMatchObject({ usable: 0,
      blockers: expect.arrayContaining(["Dimension epaisseur_mm insuffisante ou non vérifiée."]) });
    console.info(JSON.stringify({ database, missingThicknessNotInferred: true, nominalThicknessNowPresent: 1, usable: 0 }));
  }, 45_000);
});
