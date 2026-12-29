import { generateStockLotCode } from "../../shared/codes/stock-lot-code.service";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool, type PoolClient } from "pg";
import { expect, onTestFinished } from "vitest";
import pool from "../../config/database";
import { createPilotFixtureArticle, createPilotFixtureClient } from "./demand-pilot.fixture";
import { recordReceiptOperatorControl } from "../../module/receptions/repository/receipt-operator-control.repository";
import { readProcessingLine } from "../../module/receptions/repository/receipt-processing.repository";
import { repoCreateLotForLine, repoCreateStockReceipt } from "../../module/receptions/repository/receptions.repository";
import { operatorControlSchema } from "../../module/receptions/validators/receipt-processing.validators";
import { readOfDossierTx } from "../../module/production/repository/of-dossier.repository";
import { configureOfMaterial, readMaterialTx } from "../../module/production/repository/of-material.repository";
import type { AuditContext } from "../../module/production/repository/production.repository";

export const blankLength = 1000;
export const stockLength = 6000;

export async function transaction<T>(databasePool: Pool, work: (tx: PoolClient) => Promise<T>, commit: boolean): Promise<T> {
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

export async function createFixturePrison(owner: Pool, code: string) {
  const existing = (await owner.query<{id:number;code:string}>(`
    SELECT e.id::int,e.code FROM public.emplacements e JOIN public.magasins m ON m.id=e.magasin_id
    WHERE e.location_type='QUARANTINE' AND e.is_active AND m.is_active AND e.allow_inbound AND e.allow_outbound
    ORDER BY e.id LIMIT 2`)).rows
  if (existing.length > 1) throw new Error("Plusieurs prisons dans la base de recette. Utilisez une pile isolée neuve.")
  if (existing.length) return existing[0]
  return (await owner.query<{ id:number; code:string }>(`WITH loc AS (
    INSERT INTO public.locations(id,warehouse_id,code,description)
    SELECT gen_random_uuid(),id,$1,'Prison fictive' FROM public.warehouses WHERE code='NEW-MP' RETURNING id,warehouse_id)
    INSERT INTO public.emplacements(magasin_id,code,name,location_id,location_type,allow_inbound,allow_outbound)
    SELECT m.id,$1,'Prison fictive',l.id,'QUARANTINE',true,true FROM loc l
    JOIN public.magasins m ON m.warehouse_id=l.warehouse_id WHERE m.code='NEW-MP'
    RETURNING id::int,code`, ['Q-' + code])).rows[0];
}

export async function createCuttingFixture(owner: Pool, options: { assignedResources?: boolean; directReceipt?: boolean; bars?: 1 | 2 | 3; pairedCommonNumber?: string; externalAfterCut?: boolean } = {}) {
  const username = `recipe-${randomUUID().slice(0, 12)}`;
  const actor = (await owner.query(`INSERT INTO public.users(username,password,role,status,email)
    SELECT $1,'DISABLED_TEST_CREDENTIAL',role,'Active',$2 FROM public.users
    WHERE is_superadmin AND status='Active' ORDER BY id LIMIT 1 RETURNING id`, [username, `${username}@example.invalid`])).rows[0].id;
  await owner.query(`INSERT INTO public.user_role_assignments(user_id,role_key,assigned_by)
    SELECT u.id,r.role_key,u.id FROM public.users u JOIN public.app_roles r ON r.role_key=u.role::text AND r.is_active
    WHERE u.id=$1 ON CONFLICT DO NOTHING`, [actor]);
  const audit: AuditContext = { user_id: actor, user_role: "Administrateur Systeme et Reseau", ip: null, user_agent: "Recette PostgreSQL isolée",
    device_type: null, os: null, browser: null, path: "/fixture/of", page_key: "production", client_session_id: null };
  await owner.query("UPDATE public.app_feature_flags SET enabled=true WHERE key='PRODUCTION_MATERIAL_WORKFLOW'");
  await owner.query(`INSERT INTO public.production_cost_center_rates(cf_id,taux_horaire,devise,date_effet,source,created_by)
    SELECT id,50,'EUR',CURRENT_DATE,'Taux fictif de recette',$1 FROM public.centres_frais c
    WHERE c.statut='ACTIF' AND c.archived_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM public.production_cost_center_rates r WHERE r.cf_id=c.id AND r.date_effet<=CURRENT_DATE
        AND (r.date_fin IS NULL OR r.date_fin>=CURRENT_DATE) AND r.taux_horaire>0 AND NULLIF(btrim(r.source),'') IS NOT NULL)`, [actor]);
  expect((await owner.query("SELECT prerequisite_code FROM public.fn_business_prerequisite_status_v2('PRODUCTION') WHERE NOT ready")).rows).toEqual([]);

  async function seed(finished: number, perBlank: number, withMilling = false, length = blankLength, priorBars = false, operatorZones=false) {
    return transaction(owner, async tx => {
      const supplier = randomUUID(), raw = randomUUID(), receipt = randomUUID(), line = randomUUID(), lot: string = randomUUID();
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
      const lotCode = options.directReceipt ? "" : await generateStockLotCode(tx, "matiere");
      if (!options.directReceipt) {
      await tx.query("INSERT INTO public.lots(id,article_id,lot_code,lot_status,created_by,updated_by) VALUES($1,$2,$3,'QUARANTAINE',$4,$4)",
        [lot, raw, lotCode, actor]);
      if (priorBars) {
        // This fictitious lot has already used the first 11 numbers.
        await tx.query("INSERT INTO public.stock_received_bar_counters(lot_id,last_number) VALUES ($1,11)", [lot]);
      }
      }
      await tx.query("INSERT INTO public.commande_fournisseur(id,code,fournisseur_id,statut) VALUES($1,$2,$3,'ENVOYEE')",
        [order, `BCF-${code}`, supplier]);
      await tx.query(`INSERT INTO public.commande_fournisseur_ligne(id,commande_id,type,designation,quantite,article_id,unite,unite_stock,coef_conversion,exigences_qualite)
        VALUES($1,$2,'MATIERE',$3,6000,$4,'mm','mm',1,$5::jsonb)`,
      [orderLine, order, designation, raw, JSON.stringify([{ type: "SPECIFICATION", obligatoire: true, valeur: "5754" }])]);
      await tx.query(`INSERT INTO public.reception_fournisseur_lignes(id,reception_id,line_no,article_id,commande_fournisseur_ligne_id,
        qty_received,unite,lot_id,stock_unit,stock_conversion_coef,created_by,updated_by,receipt_quality_required,stock_managed,processing_policy)
        VALUES($1,$2,1,$3,$4,6000,'mm',$5,'mm',1,$6,$6,true,true,'STANDARD')`, [line, receipt, raw, orderLine, options.directReceipt ? null : lot, actor]);
      await tx.query(`INSERT INTO public.locations(id,warehouse_id,code,description)
        SELECT $1,id,$2,'Emplacement temporaire de recette' FROM public.warehouses WHERE code='NEW-MP'`, [location, code]);
      const place = (await tx.query(`INSERT INTO public.emplacements(magasin_id,code,name,location_id)
        SELECT m.id,$2,'Emplacement temporaire de recette',l.id FROM public.locations l
        JOIN public.magasins m ON m.warehouse_id=l.warehouse_id WHERE l.id=$1 AND m.code='NEW-MP'
        RETURNING magasin_id::text AS magasin,id::int AS emplacement`, [location, code])).rows[0];
      expect(place).toBeDefined();

      if (withMilling && options.externalAfterCut) throw new Error("La phase 15 ne peut porter qu’une prestation.")
      const external = options.externalAfterCut ? randomUUID() : null
      const milling = withMilling ? randomUUID() : null;
      const turning = randomUUID(), output = randomUUID(), operation = randomUUID(), source = randomUUID(), revision = randomUUID();
      if (options.pairedCommonNumber) expect(options.pairedCommonNumber).toMatch(/^E2E-PAIRE-COMMUN-[A-F0-9]{8}$/);
      const client = options.pairedCommonNumber ? "901" : await createPilotFixtureClient(tx, "Y", code);
      const tech = await createPilotFixtureArticle(tx, client, actor, output, `PT-${code}`);
      const snapshot = {
        piece: { id: tech.piece, code },
        version: { id: tech.version, manufacturing_mode: "SIMPLE" },
        operations: [{ id: operation, phase: 10, type_operation: "DECOUPE", tp: 0, tf_unit: 0.01, qte: 1, coef: 1 },
          ...(external ? [{ id:external,phase:15,type_operation:"SOUS_TRAITANCE",designation:"Traitement externe de recette",tp:0,tf_unit:0,qte:1,coef:1 }] : []),
          ...(milling ? [{id:milling,phase:15,type_operation:"FRAISAGE",numero_programme:"TEST",tp:0,tf_unit:0.01,qte:1,coef:1}] : []),
          { id: turning, phase: 20, type_operation: operatorZones ? "EMBALLAGE" : "TOURNAGE", numero_programme:operatorZones?null:"TEST", tp: 0, tf_unit: 0.01, qte: 1, coef: 1 }],
        preparation_evidence: { purchases: [{ id: source, article_id: raw, type_achat: "MATIERE", designation, quantite: 1,
          unite_prix: "mm", phase: 10, quantite_pieces: perBlank, longueur_mm: length, pu_achat: 1 }] },
      };
      const snapshotHash = createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
      const ofId = (await tx.query(`INSERT INTO public.ordres_fabrication(numero,client_id,article_id,piece_technique_id,piece_technique_version_id,
        quantite_lancee,statut,technical_readiness,technical_snapshot,technical_snapshot_sha256,technical_snapshot_at,created_by,updated_by)
        VALUES($1,$2,$3,$4,$5,$9,'BROUILLON','VALIDATED',$6::jsonb,$7,now(),$8,$8) RETURNING id::int`,
      [options.pairedCommonNumber ?? `OF-${code}`, client, output, tech.piece, tech.version, JSON.stringify(snapshot), snapshotHash, actor, finished])).rows[0].id as number;
      await tx.query("UPDATE public.ordres_fabrication SET root_of_id=id WHERE id=$1", [ofId]);
      await tx.query(`INSERT INTO public.of_technical_snapshots(of_id,piece_technique_version_id,snapshot,snapshot_sha256,created_by)
        VALUES($1,$2,$3::jsonb,$4,$5)`, [ofId, tech.version, JSON.stringify(snapshot), snapshotHash, actor]);
      await tx.query(`INSERT INTO public.of_revisions(id,of_id,revision_rank,revision_code,statut,snapshot,snapshot_sha256,activated_at)
        VALUES($1,$2,0,'R00','ACTIVE',$3::jsonb,$4,now())`, [revision, ofId, JSON.stringify(snapshot), snapshotHash]);
      await tx.query(`INSERT INTO public.of_operations(id,of_id,revision_id,phase,designation,status)
        VALUES($1,$2,$3,10,'Découpe matière de recette','TODO')`, [operation, ofId, revision]);
      await tx.query(`INSERT INTO public.of_operations(id,of_id,revision_id,phase,designation,status)
        VALUES($1,$2,$3,20,$4,'TODO')`, [turning, ofId, revision,operatorZones?"Emballage de recette":"Tournage de recette"]);
      if (external) {
        await tx.query(`INSERT INTO public.pieces_techniques_operations(id,piece_technique_id,phase,designation,type_operation)
          VALUES($1,$2,15,'Traitement externe de recette','SOUS_TRAITANCE')`,[external,tech.piece])
        await tx.query(`INSERT INTO public.of_operations(id,of_id,revision_id,phase,designation,status,source_piece_operation_id)
          VALUES($1,$2,$3,15,'Traitement externe de recette','TODO',$1)`,[external,ofId,revision])
      }
      const poste = randomUUID();
      await tx.query("INSERT INTO public.postes(id,code,label,is_active) VALUES($1,$2,'Découpe de recette',true)", [poste, code]);
      if (options.assignedResources) {
        await tx.query("UPDATE public.of_operations SET poste_id=$2 WHERE of_id=$1", [ofId, poste])
      }
      const finishingPoste=operatorZones ? randomUUID() : poste
      if (operatorZones) {
        await tx.query("INSERT INTO public.postes(id,code,label,is_active) VALUES($1,$2,'Emballage et protection',true)", [finishingPoste,"EMB-"+code])
        await tx.query("UPDATE public.of_operations SET poste_id=$2 WHERE id=$1",[turning,finishingPoste])
      }
      const machine = milling && options.assignedResources ? randomUUID() : null
      const machineCode = machine ? "MES-" + code.slice(-7).toUpperCase() : null
      const slot = await tx.query(`INSERT INTO public.planning_events
        (id,of_id,of_operation_id,poste_id,status,title,start_ts,end_ts,created_by,updated_by)
        VALUES(gen_random_uuid(),$1,$2,$3,'PLANNED','Créneau fictif',now()+interval '1 day',now()+interval '25 hours',$4,$4)`,
      [ofId, operation, poste, actor]);
      expect(slot.rowCount).toBe(1);
      await tx.query(`INSERT INTO public.planning_events
        (id,of_id,of_operation_id,poste_id,status,title,start_ts,end_ts,created_by,updated_by)
        VALUES(gen_random_uuid(),$1,$2,$3,'PLANNED',$5,now()+interval '26 hours',now()+interval '27 hours',$4,$4)`,
      [ofId, turning, finishingPoste, actor,operatorZones?"Emballage fictif":"Tournage fictif"]);
      if (milling) {
        await tx.query(`INSERT INTO public.of_operations(id,of_id,revision_id,phase,designation,status)
          VALUES($1,$2,$3,15,'Fraisage de recette','TODO')`, [milling,ofId,revision]);
        if (machine) {
          await tx.query(`INSERT INTO public.machines(id,code,name,type,status,is_available,machine_family_code,workshop_zone,created_by,updated_by)
            VALUES($1,$2,$4::text||'Fraiseuse de recette '||$2,'MILLING','ACTIVE',true,'F','USINAGE',$3,$3)`,[machine,machineCode,actor,operatorZones?'Matsuura VX-1000 · ':''])
          await tx.query("UPDATE public.of_operations SET machine_id=$2 WHERE id=$1",[milling,machine])
        }
        await tx.query(`INSERT INTO public.planning_events
          (id,of_id,of_operation_id,poste_id,machine_id,status,title,start_ts,end_ts,created_by,updated_by)
          VALUES(gen_random_uuid(),$1,$2,$3,$5,'PLANNED','Fraisage fictif',now()+interval '25 hours',now()+interval '26 hours',$4,$4)`,
          [ofId,milling,machine ? null : poste,actor,machine]);
      }
      if (external) {
        await tx.query(`UPDATE public.of_operations SET poste_id=NULL WHERE id=$1`,[external])
        await tx.query(`UPDATE public.planning_tasks SET committed_start=now()+interval '25 hours',committed_end=now()+interval '26 hours'
          WHERE operation_id=$1`,[external])
      }
      const dossier = await readOfDossierTx(tx, ofId);
      await tx.query(`INSERT INTO public.of_dossier_validations(of_id,source_hash,planning_revision,evidence,decided_by)
        SELECT $1,$2,revision,'{}'::jsonb,$3 FROM public.planning_central_settings WHERE singleton`, [ofId, dossier.sourceHash, actor]);
      return { lotCode, machine, machineCode, poste, milling, turning, external, supplier, output, ofId, raw, lot, receipt, line, source, operation, place, code, piece: tech.piece };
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


  async function receiveBar(finished: number, perBlank: number, withMilling: boolean, length: number, priorBars = false, operatorZones=false) {
      const f = await seed(finished, perBlank, withMilling, length, priorBars,operatorZones);
      await attachMaterialDocuments(f);
      if (options.directReceipt) {
        const receiptLine = await repoCreateLotForLine(f.receipt, f.line, {
          traceability: { heat_number: f.code, certificate_reference: "CCPU-" + f.code },
        }, audit);
        if (!receiptLine?.lot_id) throw new Error("Lot matière absent");
        f.lot = receiptLine.lot_id;
        const lot = (await owner.query("SELECT lot_code, lot_status FROM public.lots WHERE id=$1", [f.lot])).rows[0];
        expect(lot).toMatchObject({ lot_code: expect.stringMatching(/^MP-\d+$/), lot_status: "LIBERE" });
        f.lotCode = lot.lot_code;
        if (priorBars) {
          await owner.query("INSERT INTO public.stock_received_bar_counters(lot_id,last_number) VALUES ($1,11)", [f.lot]);
        }
      } else {
      const line = await readProcessingLine(pool, f.line, f.receipt);
      const control = await recordReceiptOperatorControl(f.receipt, f.line, operatorControlSchema.parse({
        expectedVersion: line.version, idempotencyKey: randomUUID(), kind: "MP", verdict: "CONFORME",
        grade: { value: "5754", confirmed: true },
        measurements: [{label:"Longueur",valueMm:stockLength,confirmed:true},{label:"Diamètre",valueMm:22,confirmed:true}],
      }), audit);
      expect(control).toMatchObject({released:stockLength,held:0,unit:"mm"});
      }
      const count = options.bars ?? 1;
      await repoCreateStockReceipt(f.receipt, f.line, {qty:stockLength, unite:"mm",
        dst_magasin_id:f.place.magasin, dst_emplacement_id:f.place.emplacement,
        material_bars:[{lengthMm:stockLength / count,count}]}, audit, randomUUID());
      if (options.directReceipt) {
        expect((await owner.query("SELECT id FROM public.quality_control WHERE lot_id=$1", [f.lot])).rowCount).toBe(0);
        const numbers = await owner.query(`SELECT bar.receipt_bar_code AS code FROM public.stock_material_bars bar
          JOIN public.stock_batches batch ON batch.id=bar.stock_batch_id WHERE batch.lot_id=$1 ORDER BY bar.public_number`, [f.lot]);
        expect(numbers.rows).toEqual(Array.from({ length:count }, (_, i) => ({ code: f.lotCode + "-" + ((priorBars ? 12 : 1) + i) })));
      }
      return f;
  }

  async function prepare(finished: number, perBlank: number, blanks: number, withMilling = false, priorBars = false, length = blankLength, operatorZones=false) {
      const f = await receiveBar(finished, perBlank, withMilling, length, priorBars,operatorZones);
      const first = await readMaterialTx(pool,f.ofId);
      expect(first.cuttingOperationIds).toEqual([f.operation]);
      const proposal=first.needs[0].configurationProposal;
      expect(proposal.debitRule).toMatchObject({form:"BAR",stockUnit:"mm",unitsPerBlank:length,piecesPerBlank:perBlank});
      await configureOfMaterial(f.ofId,f.source,{
        expectedVersion:first.version,idempotencyKey:randomUUID(),
        configuration:{operationId:f.operation,requirements:proposal.requirements,supplyMode:"PURCHASE",
          debitRule:proposal.debitRule!,allowPartial:false,supplierId:null,destinationId:null},
      },audit);
      const configured = await readMaterialTx(pool,f.ofId);
      const need=configured.needs[0];
      expect(need.blockers).toEqual([]);
      expect(need.required).toBe(blanks*length);
      expect(need.candidates[0].reasons).toEqual([]);
      const batchId=need.candidates[0].lot.batchId;
      const request={expectedVersion:configured.version,idempotencyKey:randomUUID(),futureSelections:[],
        selections:[{needKey:f.source,batchId,quantity:blanks*length}]};
      return { f, request, batchId };
  }
  return { actor, audit, seed, receiveBar, prepare };
}
