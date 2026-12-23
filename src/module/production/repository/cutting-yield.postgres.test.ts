import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool, type PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import pool from "../../../config/database";
import { createPilotFixtureArticle, createPilotFixtureClient } from "../../../__tests__/fixtures/demand-pilot.fixture";
import { confirmOfScheduleTx } from "../../planning/repository/planning-confirmation.repository";
import { confirmOfMaterial } from "./of-material-confirmation.repository";
import { assertMaterialReservationOriginTx } from "./of-material-policy.repository";
import { recordReceiptOperatorControl } from "../../receptions/repository/receipt-operator-control.repository";
import { readProcessingLine } from "../../receptions/repository/receipt-processing.repository";
import { repoCreateStockReceipt } from "../../receptions/repository/receptions.repository";
import { operatorControlSchema } from "../../receptions/validators/receipt-processing.validators";
import { finishOperationPreviewSchema } from "../validators/production-execution.validators";
import { materialDebitSchema } from "../validators/of-material.validators";
import { readOperationReadinessTx } from "./operation-readiness.repository";
import { readOfDossierTx } from "./of-dossier.repository";
import { saveCutPlanTx } from "./of-cut-plan.repository";
import { debitOfMaterial } from "./of-material-debit.repository";
import { commandMaterialTransfer } from "./material-transfer.repository";
import { configureOfMaterial, readMaterialTx } from "./of-material.repository";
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
const blankLength = 1000;
const stockLength = 6000;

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

describe.skipIf(!enabled)("Découpe multi-pièces et transfert vers le tournage", () => {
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

  async function seed(finished: number, perBlank: number, withMilling = false, length = blankLength) {
    return transaction(owner, async tx => {
      const supplier = randomUUID(), raw = randomUUID(), receipt = randomUUID(), line = randomUUID(), lot = randomUUID();
      const order = randomUUID(), orderLine = randomUUID(), location = randomUUID();
      const code = `REC-CQ-${raw.slice(0, 7)}`, designation = "Rond 5754 diamètre 22 mm de recette";
      await tx.query("INSERT INTO public.fournisseurs(id,code,nom) VALUES($1,$2,'Fournisseur de recette')", [supplier, code]);
      await tx.query(`INSERT INTO public.articles(id,root_article_id,version_number,plan_index,code,designation,article_type,unite,article_category,status,
        commercial_scope,internal_reference,is_sold,stock_managed,lot_tracking,family_code,created_by,updated_by)
        VALUES($1,$1,1,1,$2,$3,'PURCHASED','mm','matiere','VALIDE','CRP',$2,false,true,true,'matiere_premiere',$4,$4)`,
      [raw, code, designation, actor]);
      await tx.query(`INSERT INTO public.stock_nuances(code,norme_usa,designation,designation_principale) VALUES('5754','5754','Aluminium 5754','USA')
        ON CONFLICT (code) DO NOTHING`);
      await tx.query(`INSERT INTO public.articles_matiere(article_id,family_code,nuance_id,barre_a_decouper,longueur_barre_source_mm,diametre_mm)
        SELECT $1,'RO',n.id,true,$2,22 FROM public.stock_nuances n WHERE n.code='5754'`,
      [raw, stockLength]);
      await tx.query("INSERT INTO public.receptions_fournisseurs(id,reception_no,fournisseur_id,status,created_by,updated_by) VALUES($1,$2,$3,'OPEN',$4,$4)",
        [receipt, `RF-${code}`, supplier, actor]);
      await tx.query("INSERT INTO public.lots(id,article_id,lot_code,lot_status,created_by,updated_by) VALUES($1,$2,$3,'QUARANTAINE',$4,$4)",
        [lot, raw, `MP-${code}`, actor]);
      await tx.query("INSERT INTO public.commande_fournisseur(id,code,fournisseur_id,statut) VALUES($1,$2,$3,'ENVOYEE')",
        [order, `BCF-${code}`, supplier]);
      await tx.query(`INSERT INTO public.commande_fournisseur_ligne(id,commande_id,type,designation,quantite,article_id,unite,unite_stock,coef_conversion,exigences_qualite)
        VALUES($1,$2,'MATIERE',$3,6000,$4,'mm','mm',1,$5::jsonb)`,
      [orderLine, order, designation, raw, JSON.stringify([{ type: "SPECIFICATION", obligatoire: true, valeur: "5754" }])]);
      await tx.query(`INSERT INTO public.reception_fournisseur_lignes(id,reception_id,line_no,article_id,commande_fournisseur_ligne_id,
        qty_received,unite,lot_id,stock_unit,stock_conversion_coef,created_by,updated_by,receipt_quality_required,stock_managed,processing_policy)
        VALUES($1,$2,1,$3,$4,6000,'mm',$5,'mm',1,$6,$6,true,true,'STANDARD')`, [line, receipt, raw, orderLine, lot, actor]);
      await tx.query(`INSERT INTO public.locations(id,warehouse_id,code,description)
        SELECT $1,id,$2,'Emplacement temporaire de recette' FROM public.warehouses WHERE code='NEW-MP'`, [location, code]);
      const place = (await tx.query(`INSERT INTO public.emplacements(magasin_id,code,name,location_id)
        SELECT m.id,$2,'Emplacement temporaire de recette',l.id FROM public.locations l
        JOIN public.magasins m ON m.warehouse_id=l.warehouse_id WHERE l.id=$1 AND m.code='NEW-MP'
        RETURNING magasin_id::text AS magasin,id::int AS emplacement`, [location, code])).rows[0];
      expect(place).toBeDefined();

      const milling = withMilling ? randomUUID() : null;
      const turning = randomUUID(), output = randomUUID(), operation = randomUUID(), source = randomUUID(), revision = randomUUID();
      const client = await createPilotFixtureClient(tx, "Y", code);
      const tech = await createPilotFixtureArticle(tx, client, actor, output, `PT-${code}`);
      const snapshot = {
        piece: { id: tech.piece, code },
        version: { id: tech.version, manufacturing_mode: "SIMPLE" },
        operations: [{ id: operation, phase: 10, type_operation: "DECOUPE", tp: 0, tf_unit: 0.01, qte: 1, coef: 1 },
          ...(milling ? [{id:milling,phase:15,type_operation:"FRAISAGE",numero_programme:"TEST",tp:0,tf_unit:0.01,qte:1,coef:1}] : []),
          { id: turning, phase: 20, type_operation: "TOURNAGE", numero_programme:"TEST", tp: 0, tf_unit: 0.01, qte: 1, coef: 1 }],
        preparation_evidence: { purchases: [{ id: source, article_id: raw, type_achat: "MATIERE", designation, quantite: 1,
          unite_prix: "mm", phase: 10, quantite_pieces: perBlank, longueur_mm: length, pu_achat: 1 }] },
      };
      const snapshotHash = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
      const ofId = (await tx.query(`INSERT INTO public.ordres_fabrication(numero,client_id,article_id,piece_technique_id,piece_technique_version_id,
        quantite_lancee,statut,technical_readiness,technical_snapshot,technical_snapshot_sha256,technical_snapshot_at,created_by,updated_by)
        VALUES($1,$2,$3,$4,$5,$9,'BROUILLON','VALIDATED',$6::jsonb,$7,now(),$8,$8) RETURNING id::int`,
      [`OF-${code}`, client, output, tech.piece, tech.version, JSON.stringify(snapshot), snapshotHash, actor, finished])).rows[0].id as number;
      await tx.query("UPDATE public.ordres_fabrication SET root_of_id=id WHERE id=$1", [ofId]);
      await tx.query(`INSERT INTO public.of_technical_snapshots(of_id,piece_technique_version_id,snapshot,snapshot_sha256,created_by)
        VALUES($1,$2,$3::jsonb,$4,$5)`, [ofId, tech.version, JSON.stringify(snapshot), snapshotHash, actor]);
      await tx.query(`INSERT INTO public.of_revisions(id,of_id,revision_rank,revision_code,statut,snapshot,snapshot_sha256,activated_at)
        VALUES($1,$2,0,'R00','ACTIVE',$3::jsonb,$4,now())`, [revision, ofId, JSON.stringify(snapshot), snapshotHash]);
      await tx.query(`INSERT INTO public.of_operations(id,of_id,revision_id,phase,designation,status)
        VALUES($1,$2,$3,10,'Découpe matière de recette','TODO')`, [operation, ofId, revision]);
      await tx.query(`INSERT INTO public.of_operations(id,of_id,revision_id,phase,designation,status)
        VALUES($1,$2,$3,20,'Tournage de recette','TODO')`, [turning, ofId, revision]);
      const poste = randomUUID();
      await tx.query("INSERT INTO public.postes(id,code,label,is_active) VALUES($1,$2,'Découpe de recette',true)", [poste, code]);
      const slot = await tx.query(`INSERT INTO public.planning_events
        (id,of_id,of_operation_id,poste_id,status,title,start_ts,end_ts,created_by,updated_by)
        VALUES(gen_random_uuid(),$1,$2,$3,'PLANNED','Créneau fictif',now()+interval '1 day',now()+interval '25 hours',$4,$4)`,
      [ofId, operation, poste, actor]);
      expect(slot.rowCount).toBe(1);
      await tx.query(`INSERT INTO public.planning_events
        (id,of_id,of_operation_id,poste_id,status,title,start_ts,end_ts,created_by,updated_by)
        VALUES(gen_random_uuid(),$1,$2,$3,'PLANNED','Tournage fictif',now()+interval '26 hours',now()+interval '27 hours',$4,$4)`,
      [ofId, turning, poste, actor]);
      if (milling) {
        await tx.query(`INSERT INTO public.of_operations(id,of_id,revision_id,phase,designation,status)
          VALUES($1,$2,$3,15,'Fraisage de recette','TODO')`, [milling,ofId,revision]);
        await tx.query(`INSERT INTO public.planning_events
          (id,of_id,of_operation_id,poste_id,status,title,start_ts,end_ts,created_by,updated_by)
          VALUES(gen_random_uuid(),$1,$2,$3,'PLANNED','Fraisage fictif',now()+interval '25 hours',now()+interval '26 hours',$4,$4)`,
          [ofId,milling,poste,actor]);
      }
      const dossier = await readOfDossierTx(tx, ofId);
      await tx.query(`INSERT INTO public.of_dossier_validations(of_id,source_hash,planning_revision,evidence,decided_by)
        SELECT $1,$2,revision,'{}'::jsonb,$3 FROM public.planning_central_settings WHERE singleton`, [ofId, dossier.sourceHash, actor]);
      return { milling, turning, ofId, raw, lot, receipt, line, source, operation, place, code, piece: tech.piece };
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


  async function receiveBar(finished: number, perBlank: number, withMilling: boolean, length: number) {
      const f = await seed(finished, perBlank, withMilling, length);
      await attachMaterialDocuments(f);
      const line = await readProcessingLine(pool, f.line, f.receipt);
      const control = await recordReceiptOperatorControl(f.receipt, f.line, operatorControlSchema.parse({
        expectedVersion: line.version, idempotencyKey: randomUUID(), kind: "MP", verdict: "CONFORME",
        grade: { value: "5754", confirmed: true },
        measurements: [{label:"Longueur",valueMm:stockLength,confirmed:true},{label:"Diamètre",valueMm:22,confirmed:true}],
      }), audit);
      expect(control).toMatchObject({released:stockLength,held:0,unit:"mm"});
      await repoCreateStockReceipt(f.receipt, f.line, {qty:stockLength, unite:"mm",
        dst_magasin_id:f.place.magasin, dst_emplacement_id:f.place.emplacement,
        material_bars:[{lengthMm:stockLength,count:1}]}, audit, randomUUID());
      return f;
  }

  async function prepare(finished: number, perBlank: number, blanks: number, withMilling = false) {
      const f = await receiveBar(finished, perBlank, withMilling, blankLength);
      const first = await readMaterialTx(pool,f.ofId);
      expect(first.cuttingOperationIds).toEqual([f.operation]);
      const proposal=first.needs[0].configurationProposal;
      expect(proposal.debitRule).toMatchObject({form:"BAR",stockUnit:"mm",unitsPerBlank:blankLength,piecesPerBlank:perBlank});
      await configureOfMaterial(f.ofId,f.source,{
        expectedVersion:first.version,idempotencyKey:randomUUID(),
        configuration:{operationId:f.operation,requirements:proposal.requirements,supplyMode:"PURCHASE",
          debitRule:proposal.debitRule!,allowPartial:false,supplierId:null,destinationId:null},
      },audit);
      const configured = await readMaterialTx(pool,f.ofId);
      const need=configured.needs[0];
      expect(need.blockers).toEqual([]);
      expect(need.required).toBe(blanks*blankLength);
      expect(need.candidates[0].reasons).toEqual([]);
      const batchId=need.candidates[0].lot.batchId;
      const request={expectedVersion:configured.version,idempotencyKey:randomUUID(),futureSelections:[],
        selections:[{needKey:f.source,batchId,quantity:blanks*blankLength}]};
      return { f, request, batchId };
  }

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
    expect((await readMaterialTx(pool, f.ofId)).needs[0]).toMatchObject({ reserved: 3000, consumed: 0, missing: 1000 });
  }, 45_000);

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
