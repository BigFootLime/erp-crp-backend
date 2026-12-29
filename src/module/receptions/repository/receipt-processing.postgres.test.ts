import { repoDeclareQuantity } from "../../production/repository/production-execution.repository";
import { consumableCommand } from "../../production/repository/consumable-command.repository";
import { declareQuantitySchema } from "../../production/validators/production-execution.validators";
import {repoGetLot} from '../../stock/repository/stock-lots.repository'
import fs from "node:fs/promises";
import path from "node:path";
import { getDocumentStoragePath } from "../../../utils/cerpStorage";
import {
  repoCreateMovement,
  repoPostMovement,
  ensureStockLevel,
  ensureStockBatchId,
} from "../../stock/repository/stock.repository";
import { repoCreateEmplacement } from "../../stock/repository/stock-locations.repository";
import { issueLabel, resolveIdentification, printLabel } from '../../identification/identification.service';
import { readMaterialBarInventoryTx } from '../../stock/repository/material-bar-inventory.repository';
import { readMaterialBarCoverageTx } from '../../production/repository/material-bar-coverage.repository';
import { allocateReceivedBarCodesTx } from '../../stock/repository/material-bar-receipt-code.repository';
import { generateStockLotCode } from '../../../shared/codes/stock-lot-code.service';
import { prepareGroupedReceipt,confirmGroupedReceipt } from './grouped-receipts.repository';
import { RECEIPT_EVIDENCE_POLICY, type ConfirmGroupedReceipt } from '../validators/grouped-receipts.validators';
import { readExpectedReceiptLinesTx } from './expected-receipts.repository';
import { createEmplacementSchema } from "../../stock/validators/stock.validators";
import { repoPreviewMovement } from "../../stock/repository/stock-movement-corrections.repository";
import { repoGetCommandeFournisseur, repoTransitionCommandeFournisseur } from "../../commande-fournisseur/repository/commande-fournisseur.repository";
import { recordReceiptOperatorControl } from "./receipt-operator-control.repository";
import { operatorControlSchema } from "../validators/receipt-processing.validators";
const createdFiles: string[] = [];
import { createHash, randomUUID } from "node:crypto";
import { beforeAll, afterAll, describe, it, expect } from "vitest";
import pool from "../../../config/database";
import {
  packReceipt,
  processingEvent,
  receiptAllowedActions,
  readProcessingLine,
  listProcessingLines,
} from "./receipt-processing.repository";
import {
  repoCreateStockReceipt,
  repoCreateLotForLine,
  repoGetReception,
  type AuditContext,
} from "./receptions.repository";
import { assertOperationalLotQualityEligibility } from "../../qualite/repository/quality-operational-gate.repository";
import { stockToolReceipt } from "./receipt-tool-stock.repository";
import { syncArticleCommercialTx } from "../../stock/repository/article-commercial.repository";
import { assertReceiptProcessingClosed } from "./receipt-processing-guard";
import { bindReceiptSubcontract } from "./receipt-subcontract.repository";
import { assertSubcontractReturnVerified } from "../../subcontract/subcontract-return-proof.repository";
import { bindSubcontractIssueAutocontrol, getPaperSubcontractAttestationOptions, hashPaperSubcontractAttestations, readPaperSubcontractIssueHash } from "../../subcontract/subcontract-autocontrol.repository";
import { readReceiptReturnControl, readReceiptReturnDocument, recordReceiptReturnControl } from "./receipt-return-control.repository";
import { writeBlob } from "../../ged/services/ged-vault.service";
import { qualitySha256 } from "../../qualite/domain/quality-policy";
import { repoCreateExecution, repoCreatePlan, repoDecideExecution, repoGetExecution, repoListExecutions, repoPreviewExecution,
  repoPreviewVerdict, repoRecordAutocontrolCapture, repoRecordMeasurements, repoTransitionPlan } from "../../qualite/repository/quality-360.repository";
import { createPlanSchema, listExecutionsQuerySchema, measurementInputSchema } from "../../qualite/validators/quality-360.validators";
import {
  getSubcontractFlow,
  transferSubcontractReturn,
} from "../../subcontract/subcontract-flow.service";
import { readCentralSnapshot } from "../../planning/repository/planning-central.repository";
import { hydrateExternalPlanning } from "../../planning/repository/planning-external.repository";
import { getSubcontractCreationOptions } from "../../subcontract/subcontract-flow.service";
import {
  createCentralSimulation,
  applyCentralSimulation,
  unplanCentral,
} from "../../planning/services/planning-central.service";
import { repoCreateNonConformityDisposition, repoRemoveDocument } from "../../qualite/repository/qualite.repository";
import { readReceiptDispositionContext } from "./receipt-disposition-context.repository";
import {
  lockReceiptReleaseScope,
  assertReceiptReleaseAvailable,
} from "./receipt-quality-release.repository";
import { RECEIPT_MATERIAL_BARS_CONFIRMED } from "../domain/grouped-material-bars";

// Full migrated schema, opt-in and restricted to the dedicated local rehearsal.
const rehearsal = (() => {
  if (process.env.CERP_RECEIPT_PG_TEST !== "1" || process.env.CERP_E2E_MANAGED_STACK !== "1" ||
      process.env.CERP_E2E_ISOLATED !== "1" || process.env.CERP_E2E_EMAIL_SINK !== "1") return false;
  const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/unused");
  return ["postgres:","postgresql:"].includes(url.protocol) && url.hostname === "127.0.0.1" &&
    url.pathname === "/cerp_test" && url.username === "cerp_machining_owner" &&
    Number(url.port) >= 49152 && url.port === process.env.CERP_E2E_DB_PORT && !url.search && !url.hash;
})();
const rehearseReturn = rehearsal && process.env.CERP_SUBCONTRACT_RETURN_PG_TEST === "1";
const rehearseExternal = rehearsal && process.env.CERP_EXTERNAL_FLOW_PG_TEST === "1";
const externalEnabled = rehearseExternal ||
  process.env.CERP_EXTERNAL_FLOW_PG_TEST === "1" &&
  process.env.DATABASE_URL ===
    "postgresql://postgres@127.0.0.1:62168/cerp_test";
const operatorEnabled = process.env.CERP_RECEIPT_OPERATOR_PG_TEST === "1" &&
  ["postgresql://postgres@127.0.0.1:50325/cerp_test", "postgresql://postgres@127.0.0.1:50326/cerp_test"]
    .includes(process.env.DATABASE_URL ?? "");
const returnControlEnabled = rehearseReturn || process.env.CERP_SUBCONTRACT_RETURN_PG_TEST === "1" &&
  ["postgresql://postgres@127.0.0.1:50348/cerp_test", "postgresql://postgres@127.0.0.1:50349/cerp_test"]
    .includes(process.env.DATABASE_URL ?? "");
const isolatedReceipt = process.env.CERP_RECEIPT_PG_TEST === "1" &&
  process.env.CERP_E2E_ISOLATED === "1" && process.env.CERP_E2E_MANAGED_STACK === "1" &&
  (() => {
    const url = new URL(process.env.DATABASE_URL ?? "postgresql://localhost/unused");
    return url.hostname === "127.0.0.1" && url.username === "cerp_e2e" && url.pathname === "/cerp_test" &&
      Number(url.port) >= 49152 && url.port === process.env.CERP_E2E_DB_PORT && !url.search;
  })();
const enabled = isolatedReceipt ||
  externalEnabled || operatorEnabled || returnControlEnabled ||
  (process.env.CERP_RECEIPT_PG_TEST === "1" &&
    new URL(process.env.DATABASE_URL ?? "postgresql://localhost/unused")
      .pathname === "/cerp_1069_test");
const suite = enabled ? describe : describe.skip;
let user: number, warehouse: string, place: number;
const audit = (): AuditContext => ({
  user_id: user,
  ip: null,
  user_agent: null,
  device_type: null,
  os: null,
  browser: null,
  path: null,
  page_key: null,
  client_session_id: null,
});
async function fixture(
  accepted = 0,
  kind: "PIECE" | "CONSUMABLE" | "TOOL" = "PIECE",
  operatorKind?: "MP",
  purchaseConversion?: { received: number; coefficient: number },
) {
  const id = randomUUID(),
    mp = randomUUID(),
    receipt = randomUUID(),
    line = randomUUID(),
    lot = randomUUID(),
    supplier = randomUUID();
  await pool.query(
    `INSERT INTO public.fournisseurs(id,code,nom) VALUES($1::uuid,$2,'Fixture fournisseur 1069')`,
    [supplier, `T-${supplier.slice(0, 8)}`],
  );
  const unit = operatorKind === "MP" ? "mm" : "u";
  for (const [article, category, articleUnit] of [
    [id, operatorKind === "MP" ? "matiere" : "achat", unit],
    [mp, "matiere", "u"],
  ] as const)
    await pool.query(
      `INSERT INTO public.articles(id,root_article_id,code,designation,family_code,version_number,plan_index,status,article_type,article_category,unite,stock_managed,lot_tracking,created_by,updated_by)
    VALUES($1::uuid,$1::uuid,$2,'Fixture pièce 1069','TEST1069',1,1,'VALIDE','PURCHASED',$3,$5,true,true,$4,$4)`,
      [article, `T-${article.slice(0, 8)}`, category, user, articleUnit],
    );
  if (operatorKind !== "MP") await pool.query(
    "INSERT INTO public.article_receipt_mp_links(article_id,stock_article_id,updated_by) VALUES($1::uuid,$2::uuid,$3)",
    [id, mp, user],
  );
  let toolId: number | null = null;
  if (kind !== "PIECE") {
    await pool.query(
      "INSERT INTO public.article_category_link(article_id,category_code) VALUES($1::uuid,'consommable')",
      [id],
    );
    if (kind === "TOOL") {
      toolId = (
        await pool.query(
          "INSERT INTO public.gestion_outils_outil(designation) VALUES('Outil fixture 1069') RETURNING id_outil",
        )
      ).rows[0].id_outil;
      await pool.query(
        "INSERT INTO public.article_tool_links(article_id,tool_id,created_by) VALUES($1::uuid,$2,$3)",
        [id, toolId, user],
      );
      await pool.query(
        "UPDATE public.articles SET stock_managed=false,lot_tracking=false WHERE id=$1::uuid",
        [id],
      );
    }
  }
  await pool.query(
    `INSERT INTO public.receptions_fournisseurs(id,reception_no,fournisseur_id,status,created_by,updated_by) VALUES($1::uuid,$2,$3::uuid,'OPEN',$4,$4)`,
    [receipt, `RF-T-${receipt.slice(0, 8)}`, supplier, user],
  );
  await pool.query(
    `INSERT INTO public.lots(id,article_id,lot_code,lot_status,created_by,updated_by) VALUES($1::uuid,$2::uuid,$3,$4,$5,$5)`,
    [
      lot,
      id,
      `LT-${lot.slice(0, 8)}`,
      accepted || kind !== "PIECE" ? "LIBERE" : "QUARANTAINE",
      user,
    ],
  );
  await pool.query(
    `INSERT INTO public.reception_fournisseur_lignes(id,reception_id,line_no,article_id,qty_received,unite,lot_id,stock_unit,stock_conversion_coef,created_by,updated_by,receipt_quality_required)
    VALUES($1::uuid,$2::uuid,1,$3::uuid,$7,$8,$4::uuid,$9,$10,$5,$5,$6)`,
    [line, receipt, id, lot, user, kind === "PIECE" || accepted > 0,
      purchaseConversion?.received ?? (operatorKind === "MP" ? 6040 : 100),
      purchaseConversion ? "kg" : unit, unit, purchaseConversion?.coefficient ?? 1],
  );
  if (kind === "CONSUMABLE" && !accepted)
    await pool.query(
      "INSERT INTO public.consumable_receipt_admissions(receipt_line_id,lot_id,quantity,unit,created_by) VALUES($1::uuid,$2::uuid,100,'u',$3)",
      [line, lot, user],
    );
  const documentName = `fixture-1069-${receipt}.txt`;
  const content = Buffer.from(
    "Synthetic delivery note for receipt transaction tests",
  );
  const directory = getDocumentStoragePath("receptions");
  await fs.mkdir(directory, { recursive: true });
  const documentPath = path.join(directory, documentName);
  await fs.writeFile(documentPath, content, { flag: "wx" });
  createdFiles.push(documentPath);
  await pool.query(
    `INSERT INTO public.reception_fournisseur_documents(reception_id,document_type,original_name,stored_name,storage_path,mime_type,size_bytes,sha256,created_by) VALUES($1::uuid,'BON_LIVRAISON',$2,$2,$3,'text/plain',$4,$5,$6)`,
    [
      receipt,
      documentName,
      documentPath,
      content.length,
      createHash("sha256").update(content).digest("hex"),
      user,
    ],
  );
  if (operatorKind === "MP") {
    const certificateName = `fixture-ccpu-${line}.pdf`;
    const certificatePath = path.join(directory, certificateName);
    const bytes = Buffer.from("%PDF-1.4\n% Certificat matière de recette\n%%EOF");
    await fs.writeFile(certificatePath, bytes, { flag: "wx" });
    createdFiles.push(certificatePath);
    await pool.query(`INSERT INTO public.reception_fournisseur_documents
      (reception_id,reception_line_id,document_type,original_name,stored_name,storage_path,mime_type,size_bytes,sha256,created_by)
      VALUES($1,$2,'CERTIFICAT_MATIERE',$3,$3,$4,'application/pdf',$5,$6,$7)`,
      [receipt,line,certificateName,certificatePath,bytes.length,createHash("sha256").update(bytes).digest("hex"),user]);
  }
  if (accepted) {
    // Seed an already accepted control. These tests exercise receipt/stock
    // transactions; measurement and release authorization have their own suite.
    const planId = randomUUID();
    const snapshot = JSON.stringify({
      id: planId,
      version: 1,
      trigger_type: "RECEPTION",
      article_id: id,
      sampling_rule: "LOT",
      characteristics: [],
    });
    await pool.query(
      `INSERT INTO public.quality_control_plan(id,code,label,status,trigger_type,article_id,sampling_rule,published_at,published_by,created_by,updated_by) VALUES($1::uuid,$2,'Fixture contrôle réception','PUBLISHED','RECEPTION',$3::uuid,'LOT',now(),$4,$4,$4)`,
      [planId, `PLAN-${planId}`, id, user],
    );
    await pool.query(
      `INSERT INTO public.quality_control(lot_id,source_type,source_id,trigger_type,reception_ligne_id,control_type,controlled_by,created_by,updated_by,reference,qty_population,qty_released,qty_held,qty_consumed,unite,validation_date,verdict,article_id,plan_id,plan_version,plan_snapshot,plan_snapshot_sha256,qty_controlled,qty_conforming,status,validated_by)
    VALUES($1::uuid,'LOT',$1::text,'RECEPTION',$2::uuid,'RECEPTION',$3,$3,$3,$4,100,$5::numeric,100-$5::numeric,0,'u',now(),'PARTIEL',$6::uuid,$7::uuid,1,$8::jsonb,$9,100,$5::numeric,'VALIDATED',$3)`,
      [
        lot,
        line,
        user,
        `QC-T-${lot.slice(0, 8)}`,
        accepted,
        id,
        planId,
        snapshot,
        createHash("sha256").update(snapshot).digest("hex"),
      ],
    );
  }
  return { id, mp, receipt, line, lot, toolId };
}
const body = (qty: number) => ({
  qty,
  dst_magasin_id: warehouse,
  dst_emplacement_id: place,
});
async function attachTreatmentCertificate(receipt: string, line: string) {
  const certificateName = `certificat-traitement-${line}.pdf`;
  const certificatePath = path.join(getDocumentStoragePath("receptions"), certificateName);
  const bytes = Buffer.from("%PDF-1.4\n% Certificat de traitement de recette\n%%EOF");
  await fs.writeFile(certificatePath, bytes, { flag: "wx" });
  createdFiles.push(certificatePath);
  await pool.query(`INSERT INTO public.reception_fournisseur_documents(reception_id,reception_line_id,document_type,label,
    original_name,stored_name,storage_path,mime_type,size_bytes,sha256,created_by)
    VALUES($1,$2,'AUTRE','CERTIFICAT_TRAITEMENT',$3,$3,$4,'application/pdf',$5,$6,$7)`,
  [receipt, line, certificateName, certificatePath, bytes.length, createHash("sha256").update(bytes).digest("hex"), user]);
}
async function attachOperatorOrder(f: Awaited<ReturnType<typeof fixture>>, requirements: {type: string; obligatoire: boolean; valeur?: string}[]) {
  const order = randomUUID(), orderLine = randomUUID();
  await pool.query(`INSERT INTO public.commande_fournisseur(id,code,fournisseur_id,statut)
    SELECT $1::uuid,$2,fournisseur_id,'ENVOYEE' FROM public.receptions_fournisseurs WHERE id=$3::uuid`, [order, `BCF-${order}`, f.receipt]);
  await pool.query(`INSERT INTO public.commande_fournisseur_ligne(id,commande_id,type,designation,quantite,article_id,exigences_qualite)
    VALUES($1,$2,'MATIERE','Matière avec exigences',6040,$3,$4::jsonb)`, [orderLine, order, f.id, JSON.stringify(requirements)]);
  await pool.query(`UPDATE public.reception_fournisseur_lignes SET commande_fournisseur_ligne_id=$2 WHERE id=$1`, [f.line, orderLine]);
  return orderLine;
}
async function technicalPiece() {
  const id = randomUUID();
  await pool.query(
    "INSERT INTO public.pieces_techniques(id,root_piece_technique_id,version_number,name_piece,code_piece,designation) VALUES($1::uuid,$1::uuid,1,'Pièce fixture 1069',$2,'Pièce fixture 1069')",
    [id, `PT-${id}`],
  );
  return id;
}
async function subcontractFixture(
  issue = true,
  technicalSnapshot?: Record<string, unknown>,
  receiptAccepted = 60,
) {
  const f = await fixture(receiptAccepted),
    pt = await technicalPiece();
  // Restore the received lot's physical quarantine before recording custody.
  // The control seeded by fixture represents the later quality decision.
  await pool.query(
    "UPDATE public.lots SET lot_status='QUARANTAINE' WHERE id=$1::uuid",
    [f.lot],
  );
  const orderId = randomUUID(),
    orderLineId = randomUUID(),
    sourceOperation = randomUUID(),
    operationId = randomUUID(),
    packageId = randomUUID(),
    issueEventId = randomUUID(),
    sourceLot = randomUUID(),
    revision = randomUUID(),
    document = randomUUID();
  const createOf = async () => {
    if (!technicalSnapshot)
      return Number(
        (
          await pool.query(
            "INSERT INTO public.ordres_fabrication(numero,piece_technique_id,quantite_lancee) VALUES($1,$2::uuid,100) RETURNING id",
            [`OF-T-${randomUUID().slice(0, 16)}`, pt],
          )
        ).rows[0].id,
      );
    const tx = await pool.connect(),
      version = randomUUID(),
      snapshot = JSON.stringify(technicalSnapshot),
      sha = createHash("sha256").update(snapshot).digest("hex");
    try {
      await tx.query("BEGIN");
      await tx.query(
        "INSERT INTO public.piece_technique_versions(id,piece_technique_id,indice,plan_reference,statut,is_current,version_interne,code_metier,code_metier_normalise,document_requirements_policy) VALUES($1,$2,'C',$3,'BROUILLON',true,1,$3,$3,'NONE')",
        [version, pt, "TEST-" + version],
      );
      const id = Number(
        (
          await tx.query(
            "INSERT INTO public.ordres_fabrication(numero,piece_technique_id,piece_technique_version_id,quantite_lancee,technical_snapshot,technical_snapshot_sha256,technical_snapshot_at) VALUES($1,$2,$3,100,$4,$5,now()) RETURNING id",
            [`OF-T-${randomUUID().slice(0, 16)}`, pt, version, snapshot, sha],
          )
        ).rows[0].id,
      );
      await tx.query(
        "INSERT INTO public.of_technical_snapshots(of_id,piece_technique_version_id,snapshot,snapshot_sha256,created_by) VALUES($1,$2,$3,$4,$5)",
        [id, version, snapshot, sha, user],
      );
      await tx.query("COMMIT");
      return id;
    } catch (error) {
      await tx.query("ROLLBACK");
      throw error;
    } finally {
      tx.release();
    }
  };
  const ofId = await createOf();
  await pool.query(
    "INSERT INTO public.of_revisions(id,of_id,revision_rank,revision_code,snapshot,snapshot_sha256) VALUES($1::uuid,$2,0,'R00','{}', $3)",
    [revision, ofId, createHash("sha256").update("{}").digest("hex")],
  );
  await pool.query(
    "INSERT INTO public.pieces_techniques_operations(id,piece_technique_id,phase,designation,type_operation) VALUES($1::uuid,$2::uuid,10,'Sous-traitance fixture','SOUS_TRAITANCE')",
    [sourceOperation, pt],
  );
  await pool.query(
    "INSERT INTO public.of_operations(id,of_id,phase,designation,revision_id,source_piece_operation_id) VALUES($1::uuid,$2,10,'Sous-traitance fixture',$3::uuid,$4::uuid)",
    [operationId, ofId, revision, sourceOperation],
  );
  await pool.query(
    "INSERT INTO public.commande_fournisseur(id,code,fournisseur_id,statut) SELECT $1::uuid,$2,fournisseur_id,'ENVOYEE' FROM public.receptions_fournisseurs WHERE id=$3::uuid",
    [orderId, `CF-T-${orderId}`, f.receipt],
  );
  await pool.query(
    "INSERT INTO public.commande_fournisseur_ligne(id,commande_id,type,designation,quantite,article_id,of_id) VALUES($1::uuid,$2::uuid,'SOUS_TRAITANCE','Retour fixture',100,$3::uuid,$4)",
    [orderLineId, orderId, f.id, ofId],
  );
  await pool.query(
    "UPDATE public.reception_fournisseur_lignes SET commande_fournisseur_ligne_id=$2::uuid WHERE id=$1::uuid",
    [f.line, orderLineId],
  );
  await pool.query(
    "INSERT INTO public.ged_document_classes(class_key,domain,label,nature,allowed_mime_types,allowed_extensions,max_size_bytes) VALUES('TEST1069','TEST','Preuve fixture','EVIDENCE',ARRAY['text/plain'],ARRAY['txt'],1000) ON CONFLICT DO NOTHING",
  );
  await pool.query(
    "INSERT INTO public.ged_documents(id,code,class_key,title) VALUES($1::uuid,$2,'TEST1069','Preuve fixture')",
    [document, `GED-T-${document}`],
  );
  await pool.query(
    "INSERT INTO public.subcontract_work_packages(id,supplier_order_line_id,of_operation_id,unit,qty_planned,ged_evidence_document_id,created_by) VALUES($1::uuid,$2::uuid,$3::uuid,'u',100,$4::uuid,$5)",
    [packageId, orderLineId, operationId, document, user],
  );
  await pool.query(
    "INSERT INTO public.lots(id,article_id,lot_code,lot_status,created_by,updated_by) VALUES($1::uuid,$2::uuid,$3,'LIBERE',$4,$4)",
    [sourceLot, f.mp, `LOT-T-${sourceLot}`, user],
  );
  if (issue)
    await pool.query(
      "INSERT INTO public.subcontract_work_package_ledger(id,package_id,event_type,lot_id,qty,unit,idempotency_key,created_by) VALUES($1::uuid,$2::uuid,'ISSUE',$3::uuid,100,'u',$4,$5)",
      [issueEventId, packageId, sourceLot, randomUUID(), user],
    );
  return { ...f, ofId, operationId, orderLineId, packageId, issueEventId, sourceLot };
}
const manualMovement = (f: Awaited<ReturnType<typeof fixture>>) => ({
  movement_type: "IN" as const,
  idempotency_key: randomUUID(),
  lines: [
    {
      article_id: f.id,
      lot_id: f.lot,
      qty: 1,
      unite: "u",
      dst_magasin_id: warehouse,
      dst_emplacement_id: place,
    },
  ],
});
suite("Received pieces on the full PostgreSQL schema (#1069)", () => {
  beforeAll(async () => {
    if (rehearsal && (rehearseReturn || rehearseExternal)) {
      const fixture=await pool.query(`SELECT inet_server_port() AS port,current_user AS actor,current_database() AS database,
        to_regclass('public.cerp_local_dev_seeded') IS NULL AS disposable,
        EXISTS(SELECT 1 FROM public.users WHERE username='E2E_OPERATOR') AS seeded`);
      expect(fixture.rows[0]).toEqual({port:Number(process.env.CERP_E2E_DB_PORT),actor:"cerp_machining_owner",database:"cerp_test",disposable:true,seeded:true});
    }
    if (isolatedReceipt) {
      const row = (await pool.query("SELECT host(inet_server_addr()) AS host, inet_server_port() AS port, current_user AS actor")).rows[0];
      expect(row).toEqual({host: "127.0.0.1", port: Number(process.env.CERP_E2E_DB_PORT), actor: "cerp_e2e"});
    }
    expect(
      (await pool.query("SELECT current_database() AS db")).rows[0].db,
    ).toBe(isolatedReceipt || externalEnabled || operatorEnabled || returnControlEnabled ? "cerp_test" : "cerp_1069_test");
    await pool.query(
      "INSERT INTO public.units(code,label) VALUES('u','Unité'),('mm','Millimètre'),('m','Mètre'),('kg','Kilogramme') ON CONFLICT(code) DO NOTHING",
    );
    await pool.query(
      "INSERT INTO public.currencies(code,name,symbol) VALUES('EUR','Euro','€') ON CONFLICT(code) DO NOTHING",
    );
    await pool.query(
      "INSERT INTO public.app_roles(role_key,category,description) VALUES('Directeur','PRIMARY','Fixture transaction 1069') ON CONFLICT DO NOTHING",
    );
    await pool.query(
      "INSERT INTO public.erp_settings(key,value_text,definition,unit,period_start,source,freshness_at,reliability) VALUES('stock.valuation_method','WEIGHTED_AVERAGE','Fixture transaction 1069','METHOD',CURRENT_DATE,'Test automatisé #1069',now(),'DECLARED') ON CONFLICT(key) DO UPDATE SET period_start=CURRENT_DATE,freshness_at=now()",
    );
    user = (
      await pool.query(
        `INSERT INTO public.users(username,password,role) VALUES($1,'unusable-test-hash','Directeur') RETURNING id`,
        [`test-1069-${randomUUID()}`],
      )
    ).rows[0].id;
    await pool.query(
      "INSERT INTO public.user_role_assignments(user_id,role_key) SELECT id,role FROM public.users WHERE username LIKE 'test-1069-%' AND role='Directeur' ON CONFLICT DO NOTHING",
    );
    await pool.query("INSERT INTO public.app_modules(module_key,label) VALUES('stock','Stock') ON CONFLICT DO NOTHING");
    await pool.query("INSERT INTO public.app_module_user_access(user_id,module_key,access) VALUES($1,'stock','GRANTED')", [user]);
    warehouse = (
      await pool.query(
        `INSERT INTO public.magasins(code,name,is_active,created_by,updated_by) VALUES($1,'Magasin test 1069',true,$2,$2) RETURNING id::text`,
        [`T-${randomUUID().slice(0, 8)}`, user],
      )
    ).rows[0].id;
    place = (await repoCreateEmplacement(
      warehouse,
      createEmplacementSchema.parse({ body: { code: "TEST1069" } }).body,
      audit(),
    ))!.id;
    await pool.query(
      "UPDATE public.magasins m SET warehouse_id=w.id FROM public.warehouses w WHERE m.id=$1::uuid AND w.code=m.code",
      [warehouse],
    );
    if ((returnControlEnabled || isolatedReceipt) && !(await pool.query("SELECT 1 FROM public.emplacements WHERE location_type='QUARANTINE' AND is_active LIMIT 1")).rowCount) {
      await repoCreateEmplacement(warehouse, createEmplacementSchema.parse({
        body: { code: "PRISON-1069", location_type: "QUARANTINE" },
      }).body, audit());
    }
  });
  afterAll(async () => {
    await pool.end();
    await Promise.all(createdFiles.map((file) => fs.unlink(file)));
  });
  it("operator control admits MP only after a separate stock command and replays the exact proof", async () => {
    const f = await fixture(0, "PIECE", "MP");
    await pool.query(`INSERT INTO public.stock_nuances(code,norme_usa,designation_principale) VALUES('304L','304L','USA') ON CONFLICT DO NOTHING`);
    await pool.query(`INSERT INTO public.articles_matiere(article_id,family_code,barre_a_decouper,longueur_barre_source_mm,diametre_mm,nuance_id)
      SELECT $1,'RO',true,3020,22,id FROM public.stock_nuances WHERE code='304L'`, [f.id]);
    await attachOperatorOrder(f, ["304L", "diametre_mm: 22 mm minimum", "longueur_mm: 1000 mm minimum"]
      .map(valeur => ({ type: "SPECIFICATION", obligatoire: true, valeur })));
    const line = await readProcessingLine(pool, f.line, f.receipt);
    expect(line.operatorControl).toMatchObject({ kind: "MP", reopenRequired: false, grade: "304L", stockTogether: true, dimensions: [
      { label: "Longueur", valueMm: 3020, minimumMm: 1000 }, { label: "Diamètre", valueMm: 22, minimumMm: 22 },
    ] });
    const request = operatorControlSchema.parse({
      idempotencyKey: randomUUID(), expectedVersion: line.version, kind: "MP", verdict: "CONFORME",
      measurements: [{ label: "Longueur", valueMm: 3020, confirmed: true }, { label: "Diamètre", valueMm: 22.001, confirmed: true }],
      grade: { value: "304l", confirmed: true },
    });
    await expect(recordReceiptOperatorControl(f.receipt, f.line, { ...request, measurements: request.measurements.slice(0, 1) }, audit()))
      .rejects.toMatchObject({ code: "RECEIPT_CONTROL_DIMENSIONS_REQUIRED" });
    await expect(recordReceiptOperatorControl(f.receipt, f.line, { ...request, grade: undefined }, audit()))
      .rejects.toMatchObject({ code: "RECEIPT_CONTROL_GRADE_REQUIRED" });
    await expect(recordReceiptOperatorControl(f.receipt, f.line, { ...request, grade: { value: "316L", confirmed: true } }, audit()))
      .rejects.toMatchObject({ code: "RECEIPT_CONTROL_GRADE_MISMATCH" });
    await expect(recordReceiptOperatorControl(f.receipt, f.line, { ...request, measurements: [request.measurements[0], { ...request.measurements[1], valueMm: 21.999 }] }, audit()))
      .rejects.toMatchObject({ code: "RECEIPT_CONTROL_DIMENSION_MISMATCH" });
    const result = await recordReceiptOperatorControl(f.receipt, f.line, request, audit());
    expect(result).toMatchObject({ nonConformityId: null, released: 6040, held: 0, unit: "mm" });
    expect(await recordReceiptOperatorControl(f.receipt, f.line, request, audit())).toEqual(result);
    await expect(recordReceiptOperatorControl(f.receipt, f.line, { ...request, note: "Changement" }, audit())).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
    const accepted = await readProcessingLine(pool, f.line, f.receipt);
    expect(accepted).toMatchObject({ accepted: 6040, stocked: 0, stage: "TO_STOCK" });
    expect(accepted.operatorControl).toBeUndefined();
    expect((await pool.query(`SELECT c.plan_id, c.plan_snapshot_sha256, p.characteristic, p.measured_value::float8 AS length,
      (SELECT count(*)::int FROM public.quality_release_decision WHERE quality_control_id=c.id) AS decisions
      FROM public.quality_control c JOIN public.quality_control_points p ON p.quality_control_id=c.id
      WHERE c.id=$1 AND p.characteristic='Longueur'`, [result.controlId])).rows[0])
      .toEqual({ plan_id: null, plan_snapshot_sha256: null, characteristic: "Longueur", length: 3020, decisions: 1 });
    await repoCreateStockReceipt(f.receipt, f.line, { ...body(6040), unite: "mm", material_bars: [{ lengthMm: 3020, count: 2 }] }, audit(), randomUUID());
    expect(await readProcessingLine(pool, f.line, f.receipt)).toMatchObject({ stocked: 6040, stage: "DONE" });
    expect((await pool.query(`SELECT count(*)::int AS bars FROM public.stock_material_bars b JOIN public.stock_batches s ON s.id=b.stock_batch_id
      WHERE s.lot_id=$1 AND b.remaining_length_mm=3020`, [f.lot])).rows[0].bars).toBe(2);
  });

  it("operator control records MP dimensions, then blocks a failed lot with one NC", async () => {
    const f = await fixture(0, "PIECE", "MP");
    const line = await readProcessingLine(pool, f.line, f.receipt);
    expect(line.operatorControl).toMatchObject({ kind: "MP", reopenRequired: false, stockTogether: true, dimensions: [{ label: "Longueur", valueMm: null }] });
    const request = operatorControlSchema.parse({
      idempotencyKey: randomUUID(), expectedVersion: line.version, kind: "MP", verdict: "NON_CONFORME",
      measurements: [{ label: "Longueur", valueMm: 980, confirmed: true, result: "NOK" }], note: "Longueur non conforme",
    });
    const result = await recordReceiptOperatorControl(f.receipt, f.line, request, audit());
    expect(result.nonConformityId).toBeTruthy();
    expect(result).toMatchObject({ released: 0, held: 6040, unit: "mm" });
    expect(await recordReceiptOperatorControl(f.receipt, f.line, request, audit())).toEqual(result);
    expect(await readProcessingLine(pool, f.line, f.receipt)).toMatchObject({ lotStatus: "BLOQUE", accepted: 0, stocked: 0, openNc: 1 });
    const proof = (await pool.query(`SELECT n.status,n.reception_ligne_id::text AS line,n.lot_id::text AS lot,
      (SELECT count(*)::int FROM public.quality_control_points WHERE quality_control_id=n.control_id) AS measurements
      FROM public.non_conformity n WHERE n.id=$1`, [result.nonConformityId])).rows[0];
    expect(proof).toEqual({ status: "OPEN", line: f.line, lot: f.lot, measurements: 1 });
  });

  it("posts the conforming material inspection, stock and closures once, with full rollback after a bad destination", async () => {
    const f = await fixture(0, "PIECE", "MP");
    const orderLine = await attachOperatorOrder(f, []);
    const orderId = (await pool.query(
      "UPDATE public.commande_fournisseur SET statut='RECUE' WHERE id=(SELECT commande_id FROM public.commande_fournisseur_ligne WHERE id=$1) RETURNING id",
      [orderLine],
    )).rows[0].id;
    const line = await readProcessingLine(pool, f.line, f.receipt);
    const command = operatorControlSchema.parse({
      idempotencyKey: randomUUID(), expectedVersion: line.version, kind: "MP", verdict: "CONFORME",
      measurements: [{ label: "Longueur", valueMm: 3020, confirmed: true }],
      inspection: { appearance: "OK", quantity: 6040 },
      stock: { magasinId: warehouse, emplacementId: place },
    });
    await expect(recordReceiptOperatorControl(f.receipt, f.line, {
      ...command, inspection: { appearance: "OK", quantity: 6039 },
    }, audit())).rejects.toMatchObject({ code: "RECEIPT_CONTROL_INSPECTION_MISMATCH" });
    await expect(recordReceiptOperatorControl(f.receipt, f.line, {
      ...command, stock: { magasinId: randomUUID(), emplacementId: place },
    }, audit())).rejects.toThrow();
    expect(await readProcessingLine(pool, f.line, f.receipt)).toMatchObject({
      stockManaged: true, receiptStatus: "OPEN", stocked: 0, controlId: null, lotStatus: "QUARANTAINE",
    });
    const [result, replay] = await Promise.all([
      recordReceiptOperatorControl(f.receipt, f.line, command, audit()),
      recordReceiptOperatorControl(f.receipt, f.line, command, audit()),
    ]);
    expect(replay).toEqual(result);
    expect(result.stockMovementId).toBeTruthy();
    expect(await readProcessingLine(pool, f.line, f.receipt)).toMatchObject({ receiptStatus: "CLOSED", stocked: 6040, stage: "DONE" });
    expect((await pool.query(
      "SELECT statut, motif_cloture FROM public.commande_fournisseur WHERE id=$1", [orderId],
    )).rows[0]).toMatchObject({ statut: "CLOTUREE", motif_cloture: expect.stringContaining("mise en stock") });
    expect((await pool.query(
      "SELECT count(*)::int AS n FROM public.commande_fournisseur_transition WHERE commande_id=$1 AND to_statut='CLOTUREE'", [orderId],
    )).rows[0].n).toBe(1);
    expect((await pool.query(
      "SELECT characteristic_key, result, measured_value::float8 FROM public.quality_control_points WHERE quality_control_id=$1 ORDER BY characteristic_key", [result.controlId],
    )).rows).toEqual(expect.arrayContaining([
      { characteristic_key: "RECEPTION-ASPECT", result: "OK", measured_value: null },
      { characteristic_key: "RECEPTION-QUANTITE", result: "OK", measured_value: 6040 },
    ]));
    expect((await pool.query(
      "SELECT count(*)::int AS n FROM public.reception_fournisseur_stock_receipts WHERE reception_line_id=$1", [f.line],
    )).rows[0].n).toBe(1);
  });

  it.each([false,true])("posts supplier material on formal quality approval only with its BL and certificate, and replays once (bars: %s)", async tracked => {
    const f = await fixture(0, "PIECE", "MP");
    await attachOperatorOrder(f, []);
    const receiptKey = randomUUID();
    await consumableCommand({}, "RECEIPT_CONFIRM", { idempotencyKey: receiptKey }, audit(), async tx => {
      await tx.query(`UPDATE public.receptions_fournisseurs SET confirmation_state='CONFIRMED',confirmation_key=$2,
        confirmed_at=now(),confirmed_by=$3 WHERE id=$1`, [f.receipt, receiptKey, user]);
      return { id: f.receipt };
    });
    await pool.query(`UPDATE public.reception_fournisseur_lignes SET destination_magasin_id=$2,destination_emplacement_id=$3
      WHERE id=$1`, [f.line, warehouse, place]);
    if (tracked) {
      await pool.query(`INSERT INTO public.articles_matiere(article_id,family_code,barre_a_decouper,longueur_barre_source_mm,diametre_mm)
        VALUES($1,'RO',true,3020,20)`, [f.id]);
      await processingEvent(pool, f.line, audit(), RECEIPT_MATERIAL_BARS_CONFIRMED, { groups: [{ lengthMm: 3020, count: 2 }] });
    }
    const actor = { ...audit(), role: "Directeur", request_id: "m16-reception-matiere" };
    const approver = (await pool.query("SELECT id FROM public.users WHERE username='KEENAN'")).rows[0].id;
    const sampling = { rule: "LOT" };
    const draft = await repoCreatePlan({ actor, idempotencyKey: randomUUID(), body: createPlanSchema.shape.body.parse({
      label: "Contrôle du lot matière de recette", trigger_type: "RECEPTION", article_id: f.id, sampling,
      characteristics: [{ characteristic_key: "ASPECT", position: 1, label: "Aspect conforme", characteristic_type: "VISUAL",
        value_kind: "BOOLEAN", criticality: "MAJOR", expected_boolean: true, trigger: "RECEPTION", sampling }],
    }) });
    const review = await repoTransitionPlan({ id: draft.plan.id, actor, body: { expected_updated_at: new Date(draft.plan.updated_at).toISOString(), target_status: "IN_REVIEW" } });
    await repoTransitionPlan({ id: draft.plan.id, actor, body: { expected_updated_at: new Date(review!.plan.updated_at).toISOString(), target_status: "PUBLISHED" } });
    const source = { source_type: "LOT" as const, source_id: f.lot, lot_id: f.lot, article_id: f.id,
      trigger: "RECEPTION" as const, reception_ligne_id: f.line, population: 6040, unite: "mm" };
    const preview = await repoPreviewExecution(source);
    const execution = await repoCreateExecution({ actor, body: { ...source, preview_sha256: preview.snapshot_sha256 }, idempotencyKey: randomUUID() });
    const receiptExecutions = (line: string) => repoListExecutions(listExecutionsQuerySchema.parse({
      lot_id: f.lot, reception_ligne_id: line, status: "IN_PROGRESS",
    }));
    expect((await receiptExecutions(f.line)).items.map(item => item.id)).toEqual([execution.id]);
    expect(await receiptExecutions(randomUUID())).toMatchObject({ items: [], total: 0 });
    const measured = await repoRecordMeasurements({ id: execution.id, actor, body: {
      expected_updated_at: new Date(execution.updated_at).toISOString(), measurements: [measurementInputSchema.parse({ characteristic_key: "ASPECT", sample_no: 1, value_boolean: true })],
    } });
    const verdict = await repoPreviewVerdict(execution.id);
    const confirmation = { id: execution.id, actor: { ...actor, user_id: approver }, idempotencyKey: randomUUID(), body: {
      expected_updated_at: new Date(measured!.updated_at).toISOString(), preview_sha256: verdict!.preview_sha256,
      object_type: "LOT" as const, object_id: f.lot, decision: "FULL" as const, qty: 6040, unite: "mm",
      justification: "Contrôle conforme du lot matière fictif.",
    } };
    const document = (await pool.query(`UPDATE public.reception_fournisseur_documents SET removed_at=now()
      WHERE reception_line_id=$1 AND document_type='CERTIFICAT_MATIERE' RETURNING id`, [f.line])).rows[0];
    await expect(repoDecideExecution(confirmation)).rejects.toMatchObject({ code: "MATERIAL_RECEIPT_DOCUMENTS_REQUIRED" });
    expect(await readProcessingLine(pool, f.line)).toMatchObject({ stocked: 0, lotStatus: "QUARANTAINE" });
    await pool.query("UPDATE public.reception_fournisseur_documents SET removed_at=NULL WHERE id=$1", [document.id]);
    const stockConfirmed = await repoDecideExecution(confirmation);
    expect(stockConfirmed?.receipt_stock_movement_id).toMatch(/^[a-f0-9-]{36}$/);
    expect((await repoDecideExecution(confirmation))?.receipt_stock_movement_id)
      .toBe(stockConfirmed?.receipt_stock_movement_id);
    expect(await readProcessingLine(pool, f.line)).toMatchObject({ stocked: 6040, stage: "DONE" });
    expect((await pool.query(`SELECT r.qty::float8 AS qty,m.status FROM public.reception_fournisseur_stock_receipts r
      JOIN public.stock_movements m ON m.id=r.stock_movement_id WHERE r.reception_line_id=$1`, [f.line])).rows)
      .toEqual([{ qty: 6040, status: "POSTED" }]);
    if (tracked) expect((await pool.query(`SELECT b.initial_length_mm::float8 AS length FROM public.stock_material_bars b
      JOIN public.stock_batches s ON s.id=b.stock_batch_id WHERE s.lot_id=$1`, [f.lot])).rows).toEqual([{ length: 3020 }, { length: 3020 }]);
  });

  it("reopens a legacy material dossier, checks its catalog state and posts stock and closure once", async () => {
    const f = await fixture(0, "PIECE", "MP");
    const orderLine = await attachOperatorOrder(f, [
      { type: "SPECIFICATION", obligatoire: true, valeur: "NATUREL" },
      { type: "SPECIFICATION", obligatoire: true, valeur: "longueur_mm: 25 mm minimum" },
      { type: "SPECIFICATION", obligatoire: true, valeur: "largeur_mm: 80 mm minimum" },
      { type: "SPECIFICATION", obligatoire: true, valeur: "epaisseur_mm: 16 mm minimum" },
    ]);
    const order = (await pool.query(
      "UPDATE public.commande_fournisseur SET statut='RECUE' WHERE id=(SELECT commande_id FROM public.commande_fournisseur_ligne WHERE id=$1) RETURNING id",
      [orderLine],
    )).rows[0].id;
    await pool.query("INSERT INTO public.stock_etats(code,designation) VALUES ('NATUREL','Naturel') ON CONFLICT (code) DO NOTHING");
    await pool.query(`INSERT INTO public.articles_matiere(article_id,family_code,etat_id,longueur_mm,largeur_mm,epaisseur_mm)
      SELECT $1,'PL',e.id,3020,80,16 FROM public.stock_etats e WHERE e.code='NATUREL'`, [f.id]);
    await expect(assertReceiptProcessingClosed(pool, { orderId: order }))
      .rejects.toMatchObject({ code: "RECEIPT_PROCESSING_OPEN" });
    await pool.query("UPDATE public.receptions_fournisseurs SET status='CLOSED' WHERE id=$1", [f.receipt]);
    const line = await readProcessingLine(pool, f.line, f.receipt);
    expect(line.operatorControl).toMatchObject({ materialState: "NATUREL", reopenRequired: true, stockTogether: true });
    expect(receiptAllowedActions(line, true)).toContain("operator-control");
    expect(receiptAllowedActions(line, false)).toEqual([]);
    const detail = await repoGetReception(f.receipt);
    expect(detail?.lines[0]).toMatchObject({ processing: { operatorControl: { materialState: "NATUREL" } }, quality: { blocking: [] } });
    const command = operatorControlSchema.parse({
      idempotencyKey: randomUUID(), expectedVersion: line.version, kind: "MP", verdict: "CONFORME",
      measurements: [
        { label: "Longueur", valueMm: 3020, confirmed: true },
        { label: "Largeur", valueMm: 80, confirmed: true },
        { label: "Épaisseur", valueMm: 16, confirmed: true },
      ],
      inspection: { appearance: "OK", quantity: 6040 },
      stock: { magasinId: warehouse, emplacementId: place },
    });
    await expect(recordReceiptOperatorControl(f.receipt, f.line, command, audit()))
      .rejects.toMatchObject({ code: "RECEIPT_CONTROL_STATE_REQUIRED" });
    await expect(recordReceiptOperatorControl(f.receipt, f.line, {
      ...command, materialState: { value: "NOIR", confirmed: true },
    }, audit())).rejects.toMatchObject({ code: "RECEIPT_CONTROL_STATE_MISMATCH" });
    expect(await readProcessingLine(pool, f.line, f.receipt)).toMatchObject({ receiptStatus: "CLOSED", stocked: 0, controlId: null });
    const confirmed = { ...command, materialState: { value: "Naturel", confirmed: true as const } };
    await expect(recordReceiptOperatorControl(f.receipt, f.line, { ...confirmed, stock: undefined }, audit()))
      .rejects.toMatchObject({ code: "RECEIPT_NOT_OPEN" });
    const result = await recordReceiptOperatorControl(f.receipt, f.line, confirmed, audit());
    expect(await recordReceiptOperatorControl(f.receipt, f.line, confirmed, audit())).toEqual(result);
    expect(await readProcessingLine(pool, f.line, f.receipt)).toMatchObject({ receiptStatus: "CLOSED", stocked: 6040, stage: "DONE" });
    await expect(assertReceiptProcessingClosed(pool, { orderId: order })).resolves.toBeUndefined();
    expect((await pool.query("SELECT statut FROM public.commande_fournisseur WHERE id=$1", [order])).rows[0])
      .toEqual({ statut: "CLOTUREE" });
    expect((await pool.query("SELECT result FROM public.quality_control_points WHERE quality_control_id=$1 AND characteristic_key='RECEPTION-ETAT'", [result.controlId])).rows[0])
      .toEqual({ result: "OK" });
  });

  it("manual closure needs no reason for a fully received order and still requires one for a remainder", async () => {
    const f = await fixture(0, "CONSUMABLE");
    const orderLine = await attachOperatorOrder(f, []);
    const order = (await pool.query(
      "UPDATE public.commande_fournisseur SET statut='PARTIELLEMENT_RECUE' WHERE id=(SELECT commande_id FROM public.commande_fournisseur_ligne WHERE id=$1) RETURNING id",
      [orderLine],
    )).rows[0].id;
    const actor = { ...audit(), role: "Directeur" };
    await expect(repoTransitionCommandeFournisseur(order, { to: "CLOTUREE" }, actor))
      .rejects.toMatchObject({ code: "MOTIF_REQUIS" });
    await pool.query("UPDATE public.commande_fournisseur_ligne SET quantite=100 WHERE id=$1", [orderLine]);
    await pool.query("UPDATE public.commande_fournisseur SET statut='RECUE' WHERE id=$1", [order]);
    expect(await repoTransitionCommandeFournisseur(order, { to: "CLOTUREE" }, actor))
      .toMatchObject({ statut: "CLOTUREE" });
    expect((await pool.query("SELECT motif_cloture FROM public.commande_fournisseur WHERE id=$1", [order])).rows[0])
      .toEqual({ motif_cloture: "Commande entièrement reçue et traitée" });
  });

  it("preserves a partial material BCF and refuses stock on visual non-conformity", async () => {
    const f = await fixture(0, "PIECE", "MP");
    const orderLine = await attachOperatorOrder(f, []);
    await pool.query("UPDATE public.commande_fournisseur_ligne SET quantite=10000 WHERE id=$1", [orderLine]);
    await pool.query("UPDATE public.commande_fournisseur SET statut='PARTIELLEMENT_RECUE' WHERE id=(SELECT commande_id FROM public.commande_fournisseur_ligne WHERE id=$1)", [orderLine]);
    const line = await readProcessingLine(pool, f.line, f.receipt);
    const command = {
      idempotencyKey: randomUUID(), expectedVersion: line.version, kind: "MP", verdict: "CONFORME",
      measurements: [{ label: "Longueur", valueMm: 3020, confirmed: true }],
      inspection: { appearance: "NOK", quantity: 6040 },
      stock: { magasinId: warehouse, emplacementId: place },
    };
    expect(operatorControlSchema.safeParse(command).success).toBe(false);
    expect(operatorControlSchema.safeParse({ ...command, verdict: "NON_CONFORME", note: "Surface marquée" }).success).toBe(false);
    const separate = await fixture(0, "PIECE", "MP");
    const separateLine = await readProcessingLine(pool, separate.line, separate.receipt);
    const result = await recordReceiptOperatorControl(separate.receipt, separate.line, operatorControlSchema.parse({
      ...command, expectedVersion: separateLine.version, stock: undefined, verdict: "NON_CONFORME", note: "Surface marquée",
    }), audit());
    expect(result.nonConformityId).toBeTruthy();
    expect(await readProcessingLine(pool, separate.line, separate.receipt)).toMatchObject({
      receiptStatus: "OPEN", lotStatus: "BLOQUE", stocked: 0, openNc: 1,
    });

    await recordReceiptOperatorControl(f.receipt, f.line, operatorControlSchema.parse({
      ...command, idempotencyKey: randomUUID(), inspection: { appearance: "OK", quantity: 6040 },
    }), audit());
    expect(await readProcessingLine(pool, f.line, f.receipt)).toMatchObject({ receiptStatus: "CLOSED", stocked: 6040 });
    expect((await pool.query(
      "SELECT c.statut FROM public.commande_fournisseur c JOIN public.commande_fournisseur_ligne l ON l.commande_id=c.id WHERE l.id=$1", [orderLine],
    )).rows[0].statut).toBe("PARTIELLEMENT_RECUE");
  });

  it("concurrent receipts close a shared BCF once only after both lots are stocked", async () => {
    const first = await fixture(0, "PIECE", "MP");
    const second = await fixture(0, "PIECE", "MP");
    const sharedLine = await attachOperatorOrder(first, []);
    await pool.query("UPDATE public.commande_fournisseur_ligne SET quantite=12080 WHERE id=$1", [sharedLine]);
    await pool.query("UPDATE public.receptions_fournisseurs SET fournisseur_id=(SELECT fournisseur_id FROM public.receptions_fournisseurs WHERE id=$1) WHERE id=$2",
      [first.receipt, second.receipt]);
    await pool.query("UPDATE public.reception_fournisseur_lignes SET commande_fournisseur_ligne_id=$2, article_id=$3 WHERE id=$1",
      [second.line, sharedLine, first.id]);
    await pool.query("UPDATE public.lots SET article_id=$1 WHERE id=$2", [first.id, second.lot]);
    const orderId = (await pool.query(
      "UPDATE public.commande_fournisseur SET statut='RECUE' WHERE id=(SELECT commande_id FROM public.commande_fournisseur_ligne WHERE id=$1) RETURNING id",
      [sharedLine],
    )).rows[0].id;
    const stock = { magasinId: warehouse, emplacementId: place };
    await Promise.all([first, second].map(async item => {
      const line = await readProcessingLine(pool, item.line, item.receipt);
      return recordReceiptOperatorControl(item.receipt, item.line, operatorControlSchema.parse({
        idempotencyKey: randomUUID(), expectedVersion: line.version, kind: "MP", verdict: "CONFORME",
        measurements: [{ label: "Longueur", valueMm: 3020, confirmed: true }],
        inspection: { appearance: "OK", quantity: 6040 }, stock,
      }), audit());
    }));
    expect((await pool.query(
      "SELECT count(*)::int AS n FROM public.commande_fournisseur_transition WHERE commande_id=$1 AND to_statut='CLOTUREE'", [orderId],
    )).rows[0].n).toBe(1);
    for (const item of [first, second]) {
      expect(await readProcessingLine(pool, item.line, item.receipt)).toMatchObject({ receiptStatus: "CLOSED", stocked: 6040 });
    }
  });

  it("operator control accepts the canonical rounded stock conversion and rejects the out-of-tolerance conversion", async () => {
    const rounded = await fixture(0, "PIECE", "MP", { received: 0.300, coefficient: 3.33333333 });
    const excessive = await fixture(0, "PIECE", "MP", { received: 0.300, coefficient: 3.33333329 });
    const control = async (f: typeof rounded) => {
      const line = await readProcessingLine(pool, f.line, f.receipt);
      return recordReceiptOperatorControl(f.receipt, f.line, operatorControlSchema.parse({
        idempotencyKey: randomUUID(), expectedVersion: line.version, kind: "MP", verdict: "CONFORME",
        measurements: [{ label: "Longueur", valueMm: 3020, confirmed: true }],
      }), audit());
    };
    const result = await control(rounded);
    expect(result).toMatchObject({ released: 1, held: 0, unit: "mm" });
    expect((await pool.query("SELECT qty_population::float8 AS population FROM public.quality_control WHERE id=$1", [result.controlId])).rows[0].population).toBe(1);
    await expect(control(excessive)).rejects.toMatchObject({ code: "RECEPTION_CONVERSION_PRECISION" });
    expect((await pool.query("SELECT count(*)::int AS controls FROM public.quality_control WHERE lot_id=$1", [excessive.lot])).rows[0].controls).toBe(0);

    const insertFromConfirmed = (operator: boolean, useOtherLine: boolean, population: number) => pool.query(
      `INSERT INTO public.quality_control(reference,control_type,status,result,controlled_by,validated_by,validation_date,source_type,source_id,
        trigger_type,lot_id,article_id,fournisseur_id,reception_ligne_id,unite,qty_population,operator_receipt_control,created_by,updated_by)
       SELECT $1,control_type,status,result,controlled_by,validated_by,validation_date,source_type,source_id,
        trigger_type,lot_id,article_id,fournisseur_id,$2,unite,$3,$4,created_by,updated_by FROM public.quality_control WHERE id=$5`,
      [`FIX-${randomUUID()}`, useOtherLine ? excessive.line : rounded.line, population, operator, result.controlId],
    );
    await expect(insertFromConfirmed(false, false, 1)).rejects
      .toMatchObject({ code: "23514", constraint: "quality_control_context_v3_chk" });
    await expect(insertFromConfirmed(true, true, 1)).rejects
      .toMatchObject({ code: "23514", message: expect.stringContaining("must match its raw-material receipt line") });
    await expect(insertFromConfirmed(true, false, 2)).rejects
      .toMatchObject({ code: "23514", message: expect.stringContaining("must match its raw-material receipt line") });
    await expect(pool.query("UPDATE public.quality_control SET operator_receipt_control=false WHERE id=$1", [result.controlId]))
      .rejects.toMatchObject({ code: "23514", message: expect.stringContaining("origin of a quality control is immutable") });
  });

  it("operator control leaves a closed dossier, an applicable published plan and a required certificate untouched", async () => {
    const f = await fixture(0, "PIECE", "MP");
    const initial = await readProcessingLine(pool, f.line, f.receipt);
    const request = operatorControlSchema.parse({
      idempotencyKey: randomUUID(), expectedVersion: initial.version, kind: "MP", verdict: "CONFORME",
      measurements: [{ label: "Longueur", valueMm: 3020, confirmed: true }],
    });
    await pool.query(`UPDATE public.receptions_fournisseurs SET status='CLOSED' WHERE id=$1`, [f.receipt]);
    expect((await readProcessingLine(pool, f.line, f.receipt)).operatorControl).toMatchObject({ kind: "MP", reopenRequired: true });
    await expect(recordReceiptOperatorControl(f.receipt, f.line, request, audit())).rejects.toMatchObject({ code: "RECEIPT_NOT_OPEN" });
    await pool.query(`UPDATE public.receptions_fournisseurs SET status='OPEN' WHERE id=$1`, [f.receipt]);
    const orderLine = await attachOperatorOrder(f, [{ type: "CERTIFICAT_MATIERE", obligatoire: true }]);
    const document = (await pool.query(`UPDATE public.reception_fournisseur_documents SET removed_at=now()
      WHERE reception_line_id=$1 AND document_type='CERTIFICAT_MATIERE' RETURNING id`, [f.line])).rows[0];
    const certificate = await readProcessingLine(pool, f.line, f.receipt);
    expect(certificate.operatorControl).toBeUndefined();
    expect(certificate.missingReceiptDocuments).toEqual(["CERTIFICAT_MATIERE"]);
    await expect(recordReceiptOperatorControl(f.receipt, f.line, { ...request, expectedVersion: certificate.version }, audit())).rejects.toMatchObject({ code: "RECEIPT_OPERATOR_CONTROL_UNAVAILABLE" });
    await pool.query("UPDATE public.reception_fournisseur_documents SET removed_at=NULL WHERE id=$1", [document.id]);
    expect((await readProcessingLine(pool, f.line, f.receipt)).operatorControl).toMatchObject({ kind: "MP", materialDocumentsRequired: true });
    await pool.query(`UPDATE public.commande_fournisseur_ligne SET exigences_qualite='[{"type":"SPECIFICATION","valeur":"Contrôle dureté","obligatoire":true}]' WHERE id=$1`, [orderLine]);
    expect((await readProcessingLine(pool, f.line, f.receipt)).operatorControl).toBeUndefined();
    await pool.query("UPDATE public.commande_fournisseur_ligne SET exigences_qualite='[]' WHERE id=$1", [orderLine]);
    await pool.query(`INSERT INTO public.quality_control_plan(code,label,status,trigger_type,article_id,sampling_rule,published_at,published_by,created_by,updated_by)
      VALUES($1,'Plan formel dédié','PUBLISHED','RECEPTION',$2::uuid,'LOT',now(),$3,$3,$3)`, [`PLAN-${f.id}`, f.id, user]);
    const formal = await readProcessingLine(pool, f.line, f.receipt);
    expect(formal.operatorControl).toBeUndefined();
    await expect(recordReceiptOperatorControl(f.receipt, f.line, { ...request, expectedVersion: formal.version }, audit())).rejects.toMatchObject({ code: "RECEIPT_OPERATOR_CONTROL_UNAVAILABLE" });
    expect((await pool.query(`SELECT count(*)::int AS controls FROM public.quality_control WHERE lot_id=$1`, [f.lot])).rows[0].controls).toBe(0);
  });

  it("requires physical bar tracking before offering a generic adjustment", async () => {
    const articleId = randomUUID();
    await pool.query(`INSERT INTO public.articles(id,root_article_id,code,designation,family_code,version_number,plan_index,status,article_type,article_category,unite,stock_managed,lot_tracking,created_by,updated_by)
      VALUES($1,$1,$2,'Barre de 3 100 mm','TEST1248',1,1,'VALIDE','PURCHASED','matiere','mm',true,false,$3,$3)`,
    [articleId, `MP-${articleId}`, user]);
    await pool.query(`INSERT INTO public.articles_matiere(article_id,family_code,barre_a_decouper,longueur_barre_source_mm)
      SELECT $1,code,true,3100 FROM public.articles_matiere_families ORDER BY code LIMIT 1`, [articleId]);
    const stockActor = { ...audit(), role: "Directeur", request_id: null, correlation_id: null };
    const movementBody = {
      movement_type: "ADJUSTMENT" as const,
      idempotency_key: randomUUID(),
      lines: [{ article_id: articleId, qty: 3100, unite: "mm", direction: "IN" as const,
        dst_magasin_id: warehouse, dst_emplacement_id: place }],
    };
    const withoutLot = await repoPreviewMovement(movementBody);
    expect(withoutLot).toMatchObject({ can_post: false, blockers: [{ code: "MATERIAL_BAR_BATCH_REQUIRED" }] });
    const oldDraft = await repoCreateMovement(movementBody, stockActor);
    await expect(repoPostMovement(oldDraft.movement.id, {}, stockActor, randomUUID()))
      .rejects.toMatchObject({ code: "MATERIAL_BAR_BATCH_REQUIRED" });
    expect((await pool.query("SELECT status FROM public.stock_movements WHERE id=$1", [oldDraft.movement.id])).rows[0].status).toBe("DRAFT");
    const lot = randomUUID();
    await pool.query("INSERT INTO public.lots(id,article_id,lot_code,lot_status,created_by,updated_by) VALUES($1,$2,$3,'LIBERE',$4,$4)",
      [lot, articleId, `LOT-${lot}`, user]);
    expect(await repoPreviewMovement({ ...movementBody, lines: [{ ...movementBody.lines[0], lot_id: lot }] }))
      .toMatchObject({ can_post: false, blockers: [{ code: "MATERIAL_BAR_MOVEMENT_REQUIRED" }] });
    expect((await pool.query("SELECT COALESCE(sum(qty_on_hand),0)::float8 AS total FROM public.v_stock_availability_225 WHERE article_id=$1", [articleId])).rows[0].total).toBe(0);
  });

  it("receives a free supplier service partially and then in full without creating stock or lots", async () => {
    const supplierId = randomUUID(), orderId = randomUUID(), orderLineId = randomUUID(), unrelatedLineId = randomUUID();
    await pool.query("INSERT INTO public.fournisseurs(id,code,nom) VALUES($1,$2,'Fournisseur prestation fictif')",
      [supplierId, `T-${supplierId.slice(0,8)}`]);
    await pool.query("INSERT INTO public.commande_fournisseur(id,code,fournisseur_id,statut) VALUES($1,$2,$3,'ENVOYEE')",
      [orderId, `BCF-SERVICE-${orderId}`, supplierId]);
    await pool.query(`INSERT INTO public.commande_fournisseur_ligne(id,commande_id,position,type,designation,quantite)
      VALUES($1,$2,1,'PRESTATION','Intervention fictive',12),($3,$2,2,'LIBRE_CONTROLEE','Pièce à contrôler',1)`,
    [orderLineId, orderId, unrelatedLineId]);
    const loadExpected = async (id: string) =>
      (await readExpectedReceiptLinesTx(pool, { page: 1, pageSize: 100 }, [id])).items[0];
    const makeDraft = async (sequence: number) => {
      const draft = await prepareGroupedReceipt({ idempotencyKey: randomUUID(), supplierId,
        reference: `BL-SERVICE-${orderLineId.slice(0,8)}-${sequence}`, date: "2026-11-26" }, audit());
      const file = `fixture-service-${draft.id}.txt`;
      const directory = getDocumentStoragePath("receptions");
      await fs.mkdir(directory, { recursive: true });
      const filePath = path.join(directory, file);
      const content = Buffer.from("Bon de livraison fictif — prestation");
      await fs.writeFile(filePath, content, { flag: "wx" });
      createdFiles.push(filePath);
      await pool.query(`INSERT INTO public.reception_fournisseur_documents(
          reception_id,document_type,original_name,stored_name,storage_path,mime_type,size_bytes,sha256,created_by)
        VALUES ($1,'BON_LIVRAISON',$2,$2,$3,'text/plain',$4,$5,$6)`,
      [draft.id, file, filePath, content.length, createHash("sha256").update(content).digest("hex"), user]);
      return draft;
    };
    const makeChoice = async (id: string, quantity: number) => ({
      lineId: id, expectedVersion: (await loadExpected(id)).version, quantity,
      destination: null, supplierLotCode: null, packs: [], overReceiptReason: null,
    });
    const initial = await loadExpected(orderLineId);
    expect(initial).toMatchObject({ received: 0, remaining: 12, offStockService: true, unit: "prestation", stockManaged: false, qualityRequired: false });
    const draft = await makeDraft(1);
    await expect(confirmGroupedReceipt(draft.id, { idempotencyKey: randomUUID(), lines: [await makeChoice(unrelatedLineId, 1)] }, audit()))
      .rejects.toMatchObject({ code: "RECEIPT_ARTICLE_REQUIRED" });
    await expect(pool.query(`INSERT INTO public.reception_fournisseur_lignes(
        reception_id,line_no,commande_fournisseur_ligne_id,qty_received,unite,stock_unit,stock_conversion_coef,stock_managed,receipt_quality_required)
      VALUES($1,1,$2,1,'prestation','prestation',1,false,false)`, [draft.id, unrelatedLineId])).rejects.toMatchObject({ code: "23514" });
    const firstChoice = await makeChoice(orderLineId, 5);
    await expect(confirmGroupedReceipt(draft.id, { idempotencyKey: randomUUID(), lines: [{ ...firstChoice, supplierLotCode: "NO-LOT" }] }, audit()))
      .rejects.toMatchObject({ code: "RECEIPT_SERVICE_OFF_STOCK" });
    const command = { idempotencyKey: randomUUID(), lines: [firstChoice] };
    const result = await confirmGroupedReceipt(draft.id, command, audit());
    expect(result.lines).toEqual([expect.objectContaining({ quantity: 5, lotId: null, lotCode: null, state: "ACCEPTED_OFF_STOCK" })]);
    expect(await confirmGroupedReceipt(draft.id, command, audit())).toEqual(result);
    const saved = await repoGetReception(draft.id);
    expect(saved).toMatchObject({
      lines: [{ article_id: null, qty_received: 5, stock_managed: false, receipt_quality_required: false,
        processing: { stage: "DONE", accepted: 5, stocked: 0 } }],
      documents: [expect.objectContaining({ document_type: "BON_LIVRAISON" })],
      stock_receipts: [], inspections: [],
    });
    expect(saved?.lines[0].quality).toBeUndefined();
    expect(await loadExpected(orderLineId)).toMatchObject({ received: 5, accepted: 5, remaining: 7, stocked: 0 });
    const finalDraft = await makeDraft(2);
    await confirmGroupedReceipt(finalDraft.id, { idempotencyKey: randomUUID(), lines: [await makeChoice(orderLineId, 7)] }, audit());
    expect(await loadExpected(orderLineId)).toMatchObject({ received: 12, accepted: 12, remaining: 0, stocked: 0 });
    const order = await repoGetCommandeFournisseur(orderId, { includePrices: true });
    expect(order.receptions).toHaveLength(2);
    expect(order.receptions.flatMap(receipt => receipt.lignes).map(line => line.article_id)).toEqual([null, null]);
    expect(order.lignes.find(line => line.id === orderLineId)).toMatchObject({ qty_recue: 12, qty_restante: 0 });
  });
  it("allocates independent MP and TR numbers and rolls back allocation with its transaction", async () => {
    const counters = (await pool.query(`SELECT last_material_number::text AS mp, last_treatment_number::text AS tr
      FROM public.stock_lot_code_counters WHERE singleton`)).rows[0];
    const next = (previous: string, offset: number) => (BigInt(previous) + BigInt(offset)).toString().padStart(4, "0");
    const tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      await tx.query("SET LOCAL ROLE cerp_app");
      expect(await generateStockLotCode(tx, "MATIERE_PREMIERE")).toBe(`MP-${next(counters.mp, 1)}`);
      expect(await generateStockLotCode(tx, "TRAITEMENT")).toBe(`TR-${next(counters.tr, 1)}`);
    } finally {
      await tx.query("ROLLBACK");
      tx.release();
    }
    const fixtures = await Promise.all([fixture(), fixture()]);
    for (const f of fixtures) {
      await pool.query("UPDATE public.articles SET article_category='traitement' WHERE id=$1", [f.id]);
      await pool.query("UPDATE public.reception_fournisseur_lignes SET lot_id=NULL WHERE id=$1", [f.line]);
    }
    const created = await Promise.all(fixtures.map((f, index) =>
      repoCreateLotForLine(f.receipt, f.line, { traceability:{no_certificate:true}, supplier_lot_code: `FOU-TR-${index}` }, audit())));
    expect(created.map(lot => lot?.lot_code).sort()).toEqual([
      `TR-${next(counters.tr, 1)}`, `TR-${next(counters.tr, 2)}`,
    ]);
    const saved = await pool.query("SELECT lot_code, supplier_lot_code FROM public.lots WHERE id=ANY($1::uuid[])",
      [created.map(lot => lot?.lot_id)]);
    expect(saved.rows.map(row => row.supplier_lot_code).sort()).toEqual(["FOU-TR-0", "FOU-TR-1"]);
    expect((await pool.query("SELECT last_material_number::text AS mp FROM public.stock_lot_code_counters")).rows[0].mp)
      .toBe(counters.mp);
    await expect(pool.query("UPDATE public.lots SET lot_code=$2 WHERE id=$1",
      [fixtures[0].lot, `mp-${next(counters.mp, 1)}`])).rejects.toMatchObject({ constraint: "stock_lot_numbered_code_immutable" });
    expect((await pool.query("UPDATE public.lots SET lot_code=$2 WHERE id=$1",
      [fixtures[0].lot, "LEGACY-FIXTURE-CORRECTED"])).rowCount).toBe(1);
  });
  it('retains the CRP code for 10 + 11 bars across orders without sharing quality decisions',async()=>{
    const first=await fixture(0,'PIECE','MP')
    const supplier=(await pool.query('SELECT fournisseur_id FROM public.receptions_fournisseurs WHERE id=$1',[first.receipt])).rows[0].fournisseur_id
    async function receive(quantity:number,heat:string|null,cert:string){
      const receipt=randomUUID(),line=randomUUID(),order=randomUUID(),orderLine=randomUUID()
      await pool.query("INSERT INTO public.commande_fournisseur(id,code,fournisseur_id,statut) VALUES($1,$2,$3,'ENVOYEE')",[order,'CF-'+order,supplier])
      await pool.query("INSERT INTO public.commande_fournisseur_ligne(id,commande_id,type,designation,quantite,article_id,unite,unite_stock,coef_conversion) VALUES($1,$2,'MATIERE','PL-303',$3,$4,'barre','mm',3000)",[orderLine,order,quantity,first.id])
      await pool.query("INSERT INTO public.receptions_fournisseurs(id,reception_no,fournisseur_id,status,created_by,updated_by) VALUES($1,$2,$3,'OPEN',$4,$4)",[receipt,'RF-'+receipt,supplier,user])
      await pool.query("INSERT INTO public.reception_fournisseur_lignes(id,reception_id,line_no,article_id,qty_received,unite,stock_unit,stock_conversion_coef,created_by,updated_by,commande_fournisseur_ligne_id) VALUES($1,$2,1,$3,$4,'barre','mm',3000,$5,$5,$6)",[line,receipt,first.id,quantity,user,orderLine])
      return (await repoCreateLotForLine(receipt,line,{traceability:{certificate_reference:cert,...(heat?{heat_number:heat}:{no_heat_number:true})}},audit()))!
    }
    const [a,b]=await Promise.all([receive(10,'XXXX01','C1'),receive(11,' xxxx01 ','C2')])
    expect(a.lot_code).toBe(b.lot_code)
    expect(a.lot_id).not.toBe(b.lot_id)
    for(const lot of [a,b]){
      const detail=await repoGetLot(lot.lot_id!)
      expect(detail).toMatchObject({material_properties:{crp_lot_code:a.lot_code},supplier_receipts:expect.arrayContaining([
        expect.objectContaining({quantity:10,certificate_reference:'C1'}),expect.objectContaining({quantity:11,certificate_reference:'C2'})
      ])})
      expect(detail).toHaveProperty('supplier_receipts.length',2)
    }
    const [c,d,e]=await Promise.all([receive(1,null,'C3'),receive(1,null,'C4'),receive(1,'XXXX02','C5')])
    expect(new Set([a.lot_code,c.lot_code,d.lot_code,e.lot_code]).size).toBe(4)
  })
  it.each([true,false])('receives grouped physical bars per supplier lot and replays without duplicate stock (article default %s)',async(defaultQuality)=>{
    const f=await fixture(0,'CONSUMABLE'),orderId=randomUUID(),orderLineId=randomUUID();
    const supplierId=(await pool.query('SELECT fournisseur_id::text AS id FROM public.receptions_fournisseurs WHERE id=$1',[f.receipt])).rows[0].id;
    await pool.query("UPDATE public.articles SET unite='mm',article_category='matiere',receipt_quality_required=$2 WHERE id=$1",[f.id,defaultQuality]);
    await pool.query(`INSERT INTO public.articles_matiere(article_id,family_code,barre_a_decouper,longueur_barre_source_mm)
      SELECT $1,code,true,3000 FROM public.articles_matiere_families ORDER BY code LIMIT 1`,[f.id]);
    await pool.query(`INSERT INTO public.commande_fournisseur(id,code,fournisseur_id,statut) VALUES($1,$2,$3,'ENVOYEE')`,[orderId,`BCF-GROUPED-${orderId}`,supplierId]);
    await pool.query(`INSERT INTO public.commande_fournisseur_ligne(id,commande_id,type,designation,quantite,article_id,unite,unite_stock,coef_conversion,receipt_stock_managed,receipt_quality_required,receipt_processing_policy)
      VALUES($1,$2,'MATIERE','Rond fixture 1250',4,$3,'barre','mm',3000,true,$4,'STANDARD')`,[orderLineId,orderId,f.id,defaultQuality]);
    const prepareRequest={idempotencyKey:randomUUID(),supplierId,reference:'BL-GROUPED-1250',date:'2026-10-13'};
    const draft=await prepareGroupedReceipt(prepareRequest,audit());
    expect(await prepareGroupedReceipt(prepareRequest,audit())).toEqual(draft);
    await expect(prepareGroupedReceipt({...prepareRequest,idempotencyKey:randomUUID(),reference:' bl-grouped-1250 '},audit()))
      .rejects.toMatchObject({status:409,code:'RECEIPT_DRAFT_EXISTS',details:{id:draft.id,number:draft.number}});
    const sourceDocument=(await pool.query('SELECT storage_path FROM public.reception_fournisseur_documents WHERE reception_id=$1',[f.receipt])).rows[0];
    const documentName=`fixture-grouped1250-${draft.id}.txt`,documentPath=path.join(getDocumentStoragePath('receptions'),documentName);
    await fs.writeFile(documentPath,await fs.readFile(sourceDocument.storage_path),{flag:'wx'});createdFiles.push(documentPath);
    await pool.query(`INSERT INTO public.reception_fournisseur_documents(reception_id,document_type,original_name,stored_name,storage_path,mime_type,size_bytes,sha256,created_by)
      SELECT $1,document_type,$3,$3,$4,mime_type,size_bytes,sha256,created_by FROM public.reception_fournisseur_documents WHERE reception_id=$2`,[draft.id,f.receipt,documentName,documentPath]);
    const expected=(await readExpectedReceiptLinesTx(pool,{page:1,pageSize:100},[orderLineId])).items[0];
    expect(expected.qualityRequired).toBe(false);
    expect(expected.materialBarProposal).toMatchObject({required:true,groups:[{lengthMm:3000,count:4}]});
    const choice={traceability:{no_certificate:true,no_heat_number:true},lineId:orderLineId,expectedVersion:expected.version,quantity:2,destination:{magasinId:warehouse,emplacementId:place},supplierLotCode:null,packs:[],overReceiptReason:null};
    await expect(confirmGroupedReceipt(draft.id,{idempotencyKey:randomUUID(),lines:[choice]},audit())).rejects.toMatchObject({code:'RECEIPT_CLIENT_UPDATE_REQUIRED'});
    await expect(confirmGroupedReceipt(draft.id,{idempotencyKey:randomUUID(),evidencePolicy:RECEIPT_EVIDENCE_POLICY,lines:[choice]},audit())).rejects.toMatchObject({code:'RECEIPT_CERTIFICATE_REQUIRED'});
    const certificateName=`fixture-grouped-ccpu-${draft.id}.pdf`,certificatePath=path.join(getDocumentStoragePath('receptions'),certificateName);
    const certificate=Buffer.from('%PDF-1.4\n% CCPU de recette des deux lots\n%%EOF');
    await fs.writeFile(certificatePath,certificate,{flag:'wx'});
    createdFiles.push(certificatePath);
    await pool.query(`INSERT INTO public.reception_fournisseur_documents
      (reception_id,document_type,original_name,stored_name,storage_path,mime_type,size_bytes,sha256,created_by,label)
      VALUES($1,'CERTIFICAT_MATIERE',$2,$2,$3,'application/pdf',$4,$5,$6,$7)`,
      [draft.id,certificateName,certificatePath,certificate.length,createHash('sha256').update(certificate).digest('hex'),user,`CCPU:${orderLineId}`]);
    await expect(confirmGroupedReceipt(draft.id,{idempotencyKey:randomUUID(),evidencePolicy:RECEIPT_EVIDENCE_POLICY,lines:[choice]},audit())).rejects.toMatchObject({code:'MATERIAL_BAR_RECEIPT_REQUIRED'});
    expect((await pool.query('SELECT count(*)::int AS count FROM public.reception_fournisseur_lignes WHERE reception_id=$1',[draft.id])).rows[0].count).toBe(0);
    const previous = BigInt((await pool.query("SELECT last_material_number::text AS last FROM public.stock_lot_code_counters")).rows[0].last);
    const request:ConfirmGroupedReceipt={idempotencyKey:randomUUID(),evidencePolicy:RECEIPT_EVIDENCE_POLICY,lines:[{...choice,traceability:undefined,packs:[{traceability:{heat_number:'A',no_certificate:true},quantity:1,supplierLotCode:'SUP-A',materialBars:[{lengthMm:3000,count:1}]},{traceability:{heat_number:'B',no_certificate:true},quantity:1,supplierLotCode:'SUP-B',materialBars:[{lengthMm:1500,count:2}]}]}]};
    const result=await confirmGroupedReceipt(draft.id,request,audit());
    expect(result.state).toBe('CONFIRMED');expect(result.lines).toHaveLength(2);
    const firstLotCode = `MP-${previous + 1n}`, secondLotCode = `MP-${previous + 2n}`;
    expect(result.lines.map(line => line.lotCode)).toEqual([firstLotCode, secondLotCode]);
    expect(result.lines.map(line => line.state)).toEqual(["STOCKED","STOCKED"]);
    for (const received of result.lines) {
      expect((await pool.query("SELECT lot_status FROM public.lots WHERE id=$1",[received.lotId])).rows[0].lot_status).toBe("LIBERE");
      expect((await pool.query("SELECT id FROM public.quality_control WHERE lot_id=$1",[received.lotId])).rowCount).toBe(0);
      await assertOperationalLotQualityEligibility({client:pool,lotId:received.lotId!,qty:3000,purpose:"RESERVE",unit:"mm"});
    }
    await expect(pool.query("UPDATE public.lots SET lot_code=$2 WHERE id=$1",
      [result.lines[0].lotId, "FIXTURE-RENAMED"])).rejects.toMatchObject({ constraint: "stock_lot_numbered_code_immutable" });
    expect(await confirmGroupedReceipt(draft.id,request,audit())).toEqual(result);
    const bars=(await pool.query(`SELECT b.id,batch.id AS batch_id,l.supplier_lot_code AS supplier,b.remaining_length_mm::float8 AS length,b.receipt_bar_code AS code
      FROM public.stock_material_bars b JOIN public.stock_batches batch ON batch.id=b.stock_batch_id JOIN public.lots l ON l.id=batch.lot_id
      WHERE l.id=ANY($1::uuid[]) ORDER BY l.supplier_lot_code,b.public_number`,[result.lines.map(line=>line.lotId)])).rows;
    expect(bars.map(bar=>[bar.supplier,bar.length])).toEqual([['SUP-A',3000],['SUP-B',1500],['SUP-B',1500]]);
    expect(bars.map(bar => bar.code)).toEqual([`${firstLotCode}-1`, `${secondLotCode}-1`, `${secondLotCode}-2`]);
    const inventory = await readMaterialBarInventoryTx(pool, bars[1].batch_id);
    expect(inventory.bars.map(bar => [bar.code, bar.lengthMm])).toEqual([
      [`${secondLotCode}-1`, 1500], [`${secondLotCode}-2`, 1500],
    ]);
    const coverage = await readMaterialBarCoverageTx(pool, [bars[1].batch_id]);
    expect(coverage[bars[1].batch_id].bars.map(bar => [bar.id, bar.code, bar.lengthMm]))
      .toEqual(inventory.bars.map(bar => [bar.id, bar.code, bar.lengthMm]));
    const actor = { ...audit(), role: "Directeur", request_id: null, correlation_id: null };
    const issued = await issueLabel({ body: { entity_type: "STOCK_MATERIAL_BAR", entity_id: bars[2].id },
      actor, idempotencyKey: randomUUID() });
    expect(issued.label.human_code).toBe(`${secondLotCode}-2`);
    const scanned = await resolveIdentification({
      event_id: randomUUID(), code: issued.label.payload, source: "KEYBOARD", flow: "CONSUME",
      expected_entity_types: ["STOCK_MATERIAL_BAR"], client_scanned_at: new Date().toISOString(),
    }, actor);
    expect(scanned).toMatchObject({ ok: true, entity: { id: bars[2].id, code: `${secondLotCode}-2` } });
    await expect(pool.query("UPDATE public.stock_material_bars SET receipt_bar_code=$2 WHERE id=$1",
      [bars[2].id, `${secondLotCode}-999`])).rejects.toMatchObject({ code: "23514" });
    const continuation = await pool.connect();
    try {
      await continuation.query("BEGIN");
      await continuation.query("SET LOCAL ROLE cerp_app");
      expect(await allocateReceivedBarCodesTx(continuation, inventory.batch, 2))
        .toEqual([`${secondLotCode}-3`, `${secondLotCode}-4`]);
    } finally {
      await continuation.query("ROLLBACK");
      continuation.release();
    }
    expect((await pool.query("SELECT last_number::text AS last FROM public.stock_received_bar_counters WHERE lot_id=$1",
      [inventory.batch.lotId])).rows[0].last).toBe("2");
    expect((await readExpectedReceiptLinesTx(pool,{page:1,pageSize:100},[orderLineId])).items[0].remaining).toBe(2);
  });
  it('identifies two physical bars with stable codes and resolves the exact bar label',async()=>{
    const articleId=randomUUID(),lotId=randomUUID(),actor={user_id:user,role:'Directeur',request_id:null,correlation_id:null};
    await pool.query(`INSERT INTO public.articles(id,root_article_id,code,designation,family_code,version_number,plan_index,status,article_type,article_category,unite,stock_managed,lot_tracking,created_by,updated_by)
      VALUES($1,$1,$2,'Rond acier fixture','TEST1248',1,1,'VALIDE','PURCHASED','matiere','mm',true,true,$3,$3)`,[articleId,`MP-${articleId}`,user]);
    await pool.query(`INSERT INTO public.lots(id,article_id,lot_code,lot_status,created_by,updated_by) VALUES($1,$2,$3,'LIBERE',$4,$4)`,[lotId,articleId,`LOT-${lotId}`,user]);
    const location=(await pool.query(`SELECT id::text,warehouse_id::text FROM public.locations ORDER BY id LIMIT 1`)).rows[0];
    const unit=(await pool.query(`SELECT id::text FROM public.units WHERE code='mm'`)).rows[0];
    const tx=await pool.connect();let batchId:string,bars:Array<{id:string;public_number:string}>;
    try{
      await tx.query('BEGIN');
      const levelId=await ensureStockLevel(tx,{article_id:articleId,unit_id:unit.id,warehouse_id:location.warehouse_id,location_id:location.id,actor_user_id:user});
      batchId=await ensureStockBatchId(tx,{stock_level_id:levelId,lot_id:lotId});
      // Synthetic opening balance for identity qualification, not a receipt or production result.
      await tx.query(`UPDATE public.stock_batches SET qty_total=6000 WHERE id=$1`,[batchId]);
      await tx.query(`INSERT INTO public.stock_material_bar_inventories(stock_batch_id,movement_count,confirmed_by,note) VALUES($1,0,$2,'Fixture identité des barres')`,[batchId,user]);
      bars=(await tx.query(`INSERT INTO public.stock_material_bars(stock_batch_id,initial_length_mm,remaining_length_mm,created_by,updated_by)
        VALUES($1,3000,3000,$2,$2),($1,3000,3000,$2,$2) RETURNING id::text,public_number::text`,[batchId,user])).rows;
      for(const bar of bars)await tx.query(`INSERT INTO public.stock_material_bar_events(bar_id,command_key,action,after_state,reason,created_by)
        VALUES($1,$2,'INITIALIZE',$3::jsonb,'Fixture identité des barres',$4)`,[bar.id,randomUUID(),JSON.stringify({id:bar.id,batchId,lengthMm:3000,version:1,holds:[]}),user]);
      await tx.query('COMMIT');
    }catch(error){await tx.query('ROLLBACK');throw error;}finally{tx.release();}
    const inventory=await readMaterialBarInventoryTx(pool,batchId!);
    expect(inventory.status).toBe('CONFIRMED');expect(inventory.bars).toHaveLength(2);
    expect(new Set(inventory.bars.map(bar=>bar.code)).size).toBe(2);
    expect(inventory.bars.every(bar=>/^MP-\d{4,}-[1-9]\d*$/.test(bar.code??''))).toBe(true);
    const selected=bars![1],key=randomUUID();
    const issued=await issueLabel({body:{entity_type:'STOCK_MATERIAL_BAR',entity_id:selected.id},actor,idempotencyKey:key});
    expect(issued.label.human_code).toBe(inventory.bars.find(bar=>bar.id===selected.id)!.code);
    expect((await issueLabel({body:{entity_type:'STOCK_MATERIAL_BAR',entity_id:selected.id},actor,idempotencyKey:key})).label.id).toBe(issued.label.id);
    const input={event_id:randomUUID(),code:issued.label.payload,source:'KEYBOARD' as const,flow:'CONSUME' as const,expected_entity_types:['STOCK_MATERIAL_BAR' as const],client_scanned_at:new Date().toISOString()};
    const scan=await resolveIdentification(input,actor);
    expect(scan).toMatchObject({ok:true,entity:{type:'STOCK_MATERIAL_BAR',id:selected.id,code:issued.label.human_code},target_route:`/stock/lots/${lotId}`});
    expect((await resolveIdentification(input,actor)).idempotent_replay).toBe(true);
    const printed=await printLabel({labelId:issued.label.id,actor,body:{symbology:'QR_CODE',label_profile:'STANDARD_50X30'},idempotencyKey:randomUUID()});
    expect(printed.label.payload).toBe(issued.label.payload);expect(printed.print.svg).toContain('<svg');
    await expect(pool.query(`UPDATE public.stock_material_bars SET public_number=public_number+1000000 WHERE id=$1`,[selected.id])).rejects.toMatchObject({code:'428C9'});
    await expect(pool.query(`UPDATE public.stock_material_bars SET public_number=DEFAULT WHERE id=$1`,[selected.id])).rejects.toMatchObject({code:'23514'});
    await pool.query(`UPDATE public.lots SET lot_status='BLOQUE' WHERE id=$1`,[lotId]);
    expect(await resolveIdentification({...input,event_id:randomUUID()},actor)).toMatchObject({ok:false,result_code:'FORBIDDEN_STATUS'});
  });
  it.skipIf(!returnControlEnabled)("binds the complete machining proof to the sent lot and keeps formal release for the return", async () => {
    const f = await subcontractFixture(false);
    const actor = { ...audit(), role: "Directeur", request_id: null };
    const machining = randomUUID(), operationSource = randomUUID(), plan = randomUUID(), control = randomUUID();
    await pool.query("UPDATE public.of_revisions SET statut='ACTIVE' WHERE of_id=$1", [f.ofId]);
    await pool.query(
      "INSERT INTO public.pieces_techniques_operations(id,piece_technique_id,phase,designation,type_operation) " +
      "SELECT $1,ofr.piece_technique_id,5,'Fraisage fixture','FRAISAGE' FROM public.ordres_fabrication ofr WHERE id=$2",
      [operationSource, f.ofId],
    );
    await pool.query(
      "INSERT INTO public.of_operations(id,of_id,phase,designation,revision_id,source_piece_operation_id) " +
      "SELECT $1,of_id,5,'Fraisage fixture',revision_id,$2 FROM public.of_operations WHERE id=$3",
      [machining, operationSource, f.operationId],
    );
    await pool.query(
      "INSERT INTO public.quality_control_plan(id,code,label,status,trigger_type,sampling_rule,published_at,published_by,created_by,updated_by,piece_technique_id) " +
      "SELECT $1,$2,'Relevé sortie fixture','PUBLISHED','IN_PROCESS','LOT',now(),$3,$3,$3,piece_technique_id FROM public.ordres_fabrication WHERE id=$4",
      [plan, "PLAN-" + plan, user, f.ofId],
    );
    const snapshot = { schema: "cerp.quality.plan-snapshot.v1", characteristics: [{
      key: "e1", position: 1, label: "Épaisseur", characteristic_type: "DIMENSION", value_kind: "NUMERIC", unit: "mm",
      nominal: 15, tolerance_min: -0.1, tolerance_max: 0.1, precision: null, expected_boolean: null,
      allowed_values: null, criticality: "MAJOR", mandatory: true, requires_instrument: false, instrument_category: null,
      method: null, acceptance_rule: null, sampling: { rule: "LOT", value: null, justification: null }, trigger: "IN_PROCESS",
    }] };
    const seedControl = (id: string) => pool.query(
      "INSERT INTO public.quality_control(id,reference,control_type,status,control_date,controlled_by,of_id,operation_id,source_type,source_id," +
      "trigger_type,plan_id,plan_version,plan_snapshot,plan_snapshot_sha256,qty_population,unite,created_by,updated_by) " +
      "VALUES($1,$2,'IN_PROCESS','IN_PROGRESS',now(),$3,$4,$5,'OF_OPERATION',$5::uuid::text," +
      "'IN_PROCESS',$6,1,$7::jsonb,$8,100,'u',$3,$3)",
      [id, "CQ-" + id, user, f.ofId, machining, plan, JSON.stringify(snapshot), qualitySha256(snapshot)],
    );
    await seedControl(control);
    const confirm = async (id = control, lot_id?: string) => repoRecordAutocontrolCapture({ id, actor, idempotencyKey: randomUUID(),
      body: { mode: "DIGITAL", confirm: true, lot_id, expected_updated_at: new Date((await repoGetExecution(id))!.updated_at).toISOString() } });
    async function issue(issueId: string, lotId = f.sourceLot, materialOriginId: string | null = f.sourceLot, packageId = f.packageId) {
      const tx = await pool.connect();
      try {
        await tx.query("BEGIN");
        await tx.query("INSERT INTO public.subcontract_work_package_ledger(id,package_id,event_type,lot_id,qty,unit,idempotency_key,created_by) " +
          "VALUES($1,$2,'ISSUE',$3,100,'u',$4,$5)", [issueId, packageId, lotId, randomUUID(), user]);
        await bindSubcontractIssueAutocontrol(tx, { ofId: f.ofId, operationId: f.operationId, issueId, lotId,
          materialOriginId, quantity: 100, unit: "u" }, actor);
        await tx.query("COMMIT");
      } catch (error) {
        await tx.query("ROLLBACK");
        throw error;
      } finally { tx.release(); }
    }
    expect(await repoGetExecution(control)).toMatchObject({ autocontrol_confirmable: true, autocontrol_lots: [] });
    await expect(issue(f.issueEventId)).rejects.toMatchObject({ code: "SUBCONTRACT_AUTOCONTROL_LOT_UNVERIFIED" });
    await expect(confirm()).rejects.toMatchObject({ code: "AUTOCONTROL_MEASUREMENTS_INCOMPLETE" });
    const measurement = async (value: number, correction_reason?: string, id = control) => repoRecordMeasurements({ id, actor,
      body: { expected_updated_at: new Date((await repoGetExecution(id))!.updated_at).toISOString(),
        correction_reason, measurements: [measurementInputSchema.parse({ characteristic_key: "e1", sample_no: 1, value_numeric: value, unit: "mm" })] },
    });
    await measurement(15);
    expect(await confirm()).toMatchObject({ autocontrol_confirmation: { mode: "DIGITAL", lot_id: null }, ledger: { released: 0 } });
    await pool.query("INSERT INTO public.subcontract_purchase_origins(line_id,of_id,operation_id,material_origin_id,preparation_snapshot,created_by) " +
      "SELECT supplier_order_line_id,$2,$3,$4,'{}',$5 FROM public.subcontract_work_packages WHERE id=$1",
      [f.packageId, f.ofId, f.operationId, f.sourceLot, user]);
    await issue(f.issueEventId);
    await measurement(15.025, "Relecture de la mesure");
    expect((await repoGetExecution(control))!.autocontrol_confirmation).toBeUndefined();
    expect(await confirm()).toMatchObject({ autocontrol_confirmation: { lot_id: f.sourceLot } });
    await bindReceiptSubcontract(f.receipt, f.line, { idempotencyKey: randomUUID(), expectedVersion: 1,
      origins: [{ issueEventId: f.issueEventId, quantity: 100 }] }, actor);
    const state = await readReceiptReturnControl(f.receipt, f.line, true);
    expect(state).toMatchObject({ canRecord: true, sources: [{ issueId: f.issueEventId,
      proofs: [{ controlId: control, operationId: machining, measurements: [{ valueMm: 15, minMm: 14.9, maxMm: 15.1 }] }],
    }] });
    expect(await readReceiptReturnControl(f.receipt, f.line, false)).toMatchObject({ canRecord: false });
    await expect(assertSubcontractReturnVerified(pool, f.line)).rejects.toMatchObject({ code: "SUBCONTRACT_RETURN_CONTROL_REQUIRED" });
    const input = { idempotencyKey: randomUUID(), expectedVersion: state.version, sourceIssueId: f.issueEventId,
      appearance: "OK" as const, verdict: "CONFORME" as const,
      measurements: [{ controlId: control, characteristicKey: "e1", sampleNo: 1, valueMm: 15.2 }],
    };
    await expect(recordReceiptReturnControl(f.receipt, f.line, { ...input, sourceIssueId: randomUUID() }, actor))
      .rejects.toMatchObject({ code: "SUBCONTRACT_RETURN_PROOF_REQUIRED" });
    await expect(recordReceiptReturnControl(f.receipt, f.line, input, actor)).rejects.toMatchObject({ code: "SUBCONTRACT_RETURN_VERDICT_INVALID" });
    await expect(recordReceiptReturnControl(f.receipt, f.line, { ...input, verdict: "NON_CONFORME", measurements: [] }, actor))
      .rejects.toMatchObject({ code: "SUBCONTRACT_RETURN_DISPOSITION_REQUIRED" });
    await expect(recordReceiptReturnControl(f.receipt, f.line, { ...input, verdict: "NON_CONFORME", measurements: [],comment:"Mesure à contrôler" }, actor))
      .rejects.toMatchObject({ code:"SUBCONTRACT_RETURN_DOCUMENTS_REQUIRED",details:{documentCodes:["CERTIFICAT_TRAITEMENT"]} });
    await attachTreatmentCertificate(f.receipt,f.line);
    await expect(recordReceiptReturnControl(f.receipt, f.line, { ...input, verdict: "NON_CONFORME", measurements: [],comment:"Mesure à contrôler" }, actor))
      .rejects.toMatchObject({ code: "SUBCONTRACT_RETURN_NONCONFORMITY_EVIDENCE_REQUIRED" });
    const refusal = { ...input, verdict: "NON_CONFORME" as const, appearance: "NOK" as const, measurements: [], comment: "Aspect rayé au retour." };
    const recorded = await recordReceiptReturnControl(f.receipt, f.line, refusal, actor);
    expect(recorded).toMatchObject({ verdict: "NON_CONFORME", destination: "QUARANTINE", nonConformityId: expect.any(String) });
    expect(await recordReceiptReturnControl(f.receipt, f.line, refusal, actor)).toEqual({...recorded,idempotent_replay:true});
    await expect(assertSubcontractReturnVerified(pool, f.line)).resolves.toBeUndefined();
    expect(await readReceiptReturnControl(f.receipt, f.line, true)).toMatchObject({ canRecord: false,
      sources: [{ lotCode: expect.any(String), recorded: { verdict: "NON_CONFORME", appearance: "NOK", nonConformityId: recorded.nonConformityId } }],
    });
    expect((await pool.query("SELECT lot_status FROM public.lots WHERE id=$1", [f.lot])).rows[0].lot_status).not.toBe("LIBERE");
    expect((await readProcessingLine(pool, f.line)).stocked).toBe(0);
    const secondLot = randomUUID(), secondControl = randomUUID(), secondLine = randomUUID(), secondPackage = randomUUID();
    await pool.query("INSERT INTO public.lots(id,article_id,lot_code,lot_status,created_by,updated_by) VALUES($1,$2,$3,'LIBERE',$4,$4)",
      [secondLot, f.mp, "LOT-" + secondLot, user]);
    await pool.query("INSERT INTO public.commande_fournisseur_ligne(id,commande_id,type,designation,quantite,article_id,of_id,position) " +
      "SELECT $1,cl.commande_id,cl.type,cl.designation,cl.quantite,cl.article_id,cl.of_id,cl.position+1 FROM public.commande_fournisseur_ligne cl " +
      "JOIN public.subcontract_work_packages p ON p.supplier_order_line_id=cl.id WHERE p.id=$2",
      [secondLine, f.packageId]);
    await pool.query("INSERT INTO public.subcontract_work_packages(id,supplier_order_line_id,of_operation_id,unit,qty_planned,ged_evidence_document_id,created_by) " +
      "SELECT $1,$2,of_operation_id,unit,qty_planned,ged_evidence_document_id,created_by FROM public.subcontract_work_packages WHERE id=$3",
      [secondPackage, secondLine, f.packageId]);
    await pool.query("INSERT INTO public.subcontract_purchase_origins(line_id,of_id,operation_id,material_origin_id,preparation_snapshot,created_by) " +
      "VALUES($1,$2,$3,$4,'{}',$5)", [secondLine, f.ofId, f.operationId, secondLot, user]);
    await seedControl(secondControl);
    await measurement(15.3, undefined, secondControl);
    await expect(confirm(secondControl)).rejects.toMatchObject({ code: "AUTOCONTROL_LOT_REQUIRED" });
    await expect(confirm(control, secondLot)).rejects.toMatchObject({ code: "AUTOCONTROL_LOT_CHANGED" });
    expect(await confirm(secondControl, secondLot)).toMatchObject({ verdict: "NON_CONFORME",
      autocontrol_confirmation: { lot_id: secondLot }, ledger: { conforming: 0, released: 0 },
    });
    const secondIssue = randomUUID();
    await expect(issue(secondIssue, secondLot, secondLot, secondPackage)).rejects.toMatchObject({ code: "SUBCONTRACT_AUTOCONTROL_REQUIRED" });
    expect((await pool.query("SELECT 1 FROM public.subcontract_work_package_ledger WHERE id=$1", [secondIssue])).rowCount).toBe(0);
    const removableDocument = randomUUID(), pinnedDocument = randomUUID();
    await pool.query(
      "INSERT INTO public.quality_documents(id,entity_type,entity_id,document_type,original_name,stored_name,storage_path,mime_type,size_bytes,uploaded_by) " +
      "SELECT id,'CONTROL',$1,'REPORT','fiche.pdf',id::text,id::text,'application/pdf',1,$2 FROM unnest($3::uuid[]) id",
      [control, user, [removableDocument, pinnedDocument]],
    );
    await pool.query("INSERT INTO public.quality_event_log(entity_type,entity_id,event_type,user_id,new_values) " +
      "VALUES('CONTROL',$1,'SUBCONTRACT_AUTOCONTROL_ISSUED',$2,$3::jsonb)",
      [control, user, JSON.stringify({ issueId: f.issueEventId, proof: { documentId: pinnedDocument } })]);
    await expect(repoRemoveDocument({ entity_type: "CONTROL", entity_id: control, doc_id: removableDocument, audit: actor })).resolves.toBe(true);
    await expect(repoRemoveDocument({ entity_type: "CONTROL", entity_id: control, doc_id: pinnedDocument, audit: actor }))
      .rejects.toMatchObject({ code: "AUTOCONTROL_SCAN_IN_USE" });
  });
  it.skipIf(!returnControlEnabled && !isolatedReceipt).each(["operator release", "partial then balance", "lost two", "damaged two", "published empty plan", "formal quality", "nonconformity", "nonconformity with plan"] as const)(
    "keeps the pinned GED evidence and handles the handwritten return with %s", async (outcome) => {
    const f = await subcontractFixture(false, undefined, 0);
    const lost=outcome==="lost two", damaged=outcome==="damaged two";
      const partial = outcome === "partial then balance" || lost;
    const actor = { ...audit(), role: "Directeur", request_id: null };
    const machining = randomUUID(), operationSource = randomUUID(), documentId = randomUUID(), versionId = randomUUID(),
      uploadId = randomUUID(), blobId = randomUUID();
    await pool.query("UPDATE public.of_revisions SET statut='ACTIVE' WHERE of_id=$1", [f.ofId]);
    await pool.query(
      "INSERT INTO public.pieces_techniques_operations(id,piece_technique_id,phase,designation,type_operation) " +
      "SELECT $1,ofr.piece_technique_id,5,'Tournage fixture','TOURNAGE' FROM public.ordres_fabrication ofr WHERE id=$2",
      [operationSource, f.ofId],
    );
    await pool.query(
      "INSERT INTO public.of_operations(id,of_id,phase,designation,revision_id,source_piece_operation_id) " +
      "SELECT $1,of_id,5,'Tournage fixture',revision_id,$2 FROM public.of_operations WHERE id=$3",
      [machining, operationSource, f.operationId],
    );
    await pool.query("INSERT INTO public.subcontract_purchase_origins(line_id,of_id,operation_id,material_origin_id,preparation_snapshot,created_by) " +
      "SELECT supplier_order_line_id,$2,$3,$4,'{}',$5 FROM public.subcontract_work_packages WHERE id=$1",
      [f.packageId, f.ofId, f.operationId, f.sourceLot, user]);
    expect(await getPaperSubcontractAttestationOptions(pool, f.operationId)).toMatchObject({ of_id: f.ofId,
      operations: [{ id: machining, phase: 5, label: "Tournage fixture" }], documents: [] });

    const pdf = Buffer.from("%PDF-1.4\n% Handwritten evidence fixture " + randomUUID() + "\n%%EOF\n");
    const blob = await writeBlob(pdf);
    await pool.query("INSERT INTO public.ged_documents(id,code,class_key,title) VALUES($1,$2,'RELEVE_CONTROLE','Fiche manuelle fixture')",
      [documentId, "GED-" + documentId]);
    await pool.query("INSERT INTO public.ged_blobs(id,sha256,size_bytes,mime_type,storage_key,created_by) VALUES($1,$2,$3,'application/pdf',$4,$5)",
      [blobId, blob.sha256, blob.size_bytes, blob.storage_key, user]);
    await pool.query("INSERT INTO public.ged_upload_sessions(id,class_key,document_id,status,sha256,size_bytes,mime_type,original_name,expires_at,created_by," +
      "scan_status,quarantine_status) VALUES($1,'RELEVE_CONTROLE',$2,'PUBLISHED',$3,$4,'application/pdf','fiche.pdf',now()+interval '1 day',$5,'clean','released')",
      [uploadId, documentId, blob.sha256, blob.size_bytes, user]);
    await pool.query("INSERT INTO public.ged_document_versions(id,document_id,version_number,blob_id,original_name,created_by,upload_session_id) " +
      "VALUES($1,$2,1,$3,'fiche.pdf',$4,$5)", [versionId, documentId, blobId, user, uploadId]);
    await pool.query("UPDATE public.ged_document_versions SET status='APPLICABLE',published_at=now() WHERE id=$1", [versionId]);
    await pool.query("UPDATE public.ged_documents SET current_version_id=$2 WHERE id=$1", [documentId, versionId]);
    const attestation = { operation_id: machining, document_version_id: versionId, complete_sheet: true as const, conforming_qty: 100 };
    async function issue(paperAttestations?: typeof attestation[], rollbackAfterCheck = false) {
      const tx = await pool.connect();
      try {
        await tx.query("BEGIN");
        if (rollbackAfterCheck) {
          await tx.query("INSERT INTO public.articles_traitement_families(code,designation) " +
            "VALUES('TEST-RETURN','Traitement de recette') ON CONFLICT DO NOTHING");
          await tx.query("INSERT INTO public.articles_traitement(article_id,family_code) VALUES($1,'TEST-RETURN')", [f.id]);
        }
        await tx.query("INSERT INTO public.subcontract_work_package_ledger(id,package_id,event_type,lot_id,qty,unit,idempotency_key,created_by) " +
          "VALUES($1,$2,'ISSUE',$3,100,'u',$4,$5)", [f.issueEventId, f.packageId, f.sourceLot, randomUUID(), user]);
        await bindSubcontractIssueAutocontrol(tx, { ofId: f.ofId, operationId: f.operationId, issueId: f.issueEventId,
          lotId: f.sourceLot, materialOriginId: f.sourceLot, quantity: 100, unit: "u", paperAttestations }, actor);
        if (rollbackAfterCheck) {
          const scope = (await tx.query("SELECT response FROM public.consumable_commands " +
            "WHERE idempotency_key=$1 AND command_type='SUBCONTRACT_ISSUE_AUTOCONTROL_SCOPE'", [f.issueEventId])).rows[0];
          expect(scope?.response).toMatchObject({ proofScope: "NOT_APPLICABLE", machiningOperationIds: [] });
          expect(await readPaperSubcontractIssueHash(tx, f.issueEventId)).toBeNull();
          await tx.query("ROLLBACK");
        } else {
          await tx.query("COMMIT");
        }
      } catch (error) {
        await tx.query("ROLLBACK");
        throw error;
      } finally { tx.release(); }
    }
    await issue(undefined, true);
    await expect(issue([attestation])).rejects.toMatchObject({ code: "SUBCONTRACT_PAPER_SCAN_SCOPE" });
    await pool.query("INSERT INTO public.ged_document_links(document_id,entity_type,entity_id,link_role,created_by) " +
      "VALUES($1,'ORDRE_FABRICATION',$2,'RELEVE_CONTROLE_REALISE',$3)", [documentId, String(f.ofId), user]);
    const cutoverLink = randomUUID();
    const addCutoverLink = () => pool.query("INSERT INTO public.ged_document_links(id,document_id,entity_type,entity_id,link_role,created_by) " +
      "VALUES($1,$2,'CUTOVER_ROW',$3,'SOURCE',$4)", [cutoverLink, documentId, randomUUID(), user]);
    await addCutoverLink();
    expect(await getPaperSubcontractAttestationOptions(pool, f.operationId)).toMatchObject({ documents: [] });
    await expect(issue([attestation])).rejects.toMatchObject({ code: "SUBCONTRACT_PAPER_SCAN_SCOPE" });
    await pool.query("DELETE FROM public.ged_document_links WHERE id=$1", [cutoverLink]);
    expect(await getPaperSubcontractAttestationOptions(pool, f.operationId)).toMatchObject({ documents: [{ version_id: versionId }] });
    await expect(issue([{ ...attestation, conforming_qty: 99 }])).rejects.toMatchObject({ code: "SUBCONTRACT_PAPER_QUANTITY" });
    await issue([attestation]);
    expect(await readPaperSubcontractIssueHash(pool, f.issueEventId)).toBe(hashPaperSubcontractAttestations([attestation]));
    const revisedQuantity = await pool.connect();
    try {
      await revisedQuantity.query("BEGIN");
      await revisedQuantity.query("UPDATE public.ordres_fabrication SET quantite_lancee=150 WHERE id=$1", [f.ofId]);
      await expect(bindSubcontractIssueAutocontrol(revisedQuantity, {
        ofId: f.ofId, operationId: f.operationId, issueId: randomUUID(), lotId: f.sourceLot, materialOriginId: f.sourceLot,
        quantity: 1, unit: "u", paperAttestations: [{ ...attestation, conforming_qty: 101 }],
      }, actor)).rejects.toMatchObject({ code: "SUBCONTRACT_PAPER_QUANTITY_CHANGED" });
    } finally {
      await revisedQuantity.query("ROLLBACK");
      revisedQuantity.release();
    }
    const firstQty = lost ? 98 : partial ? 99 : 100;
    if (partial) await pool.query("UPDATE public.reception_fournisseur_lignes SET qty_received=$2 WHERE id=$1", [f.line,firstQty]);
    await bindReceiptSubcontract(f.receipt, f.line, { idempotencyKey: randomUUID(), expectedVersion: 1,
      origins: [{ issueEventId: f.issueEventId, quantity: firstQty }] }, actor);
    if (partial || damaged || outcome.startsWith("nonconformity")) await attachTreatmentCertificate(f.receipt, f.line);
    await pool.query("UPDATE public.ged_document_versions SET status='OBSOLETE',obsoleted_at=now() WHERE id=$1", [versionId]);
    await pool.query("UPDATE public.ged_documents SET current_version_id=NULL,archived_at=now(),archived_by=$2 WHERE id=$1", [documentId, user]);
    expect(await getPaperSubcontractAttestationOptions(pool, f.operationId)).toMatchObject({ documents: [] });
    const state = await readReceiptReturnControl(f.receipt, f.line, true);
    expect(state).toMatchObject({ canRecord: true, sources: [{ issueId: f.issueEventId, proofs: [{ operationId: machining,
      mode: "PAPER", documentId: versionId, measurements: [] }] }] });
    expect(state.sources[0].proofs[0].controlId).toBeUndefined();
    expect(await readReceiptReturnDocument(f.receipt, f.line, f.issueEventId, versionId)).toEqual({ bytes: pdf, mimeType: "application/pdf" });
    await addCutoverLink();
    await expect(readReceiptReturnDocument(f.receipt, f.line, f.issueEventId, versionId))
      .rejects.toMatchObject({ code: "SUBCONTRACT_RETURN_SCAN_UNAVAILABLE" });
    await pool.query("DELETE FROM public.ged_document_links WHERE id=$1", [cutoverLink]);
    await expect(readReceiptReturnDocument(f.receipt, f.line, f.issueEventId, randomUUID())).rejects.toMatchObject({ code: "SUBCONTRACT_RETURN_SCAN_NOT_FOUND" });
    await expect(assertSubcontractReturnVerified(pool, f.line)).rejects.toMatchObject({ code: "SUBCONTRACT_RETURN_CONTROL_REQUIRED" });
    const withRequiredPlan = outcome === "formal quality" || outcome === "nonconformity with plan";
    if (withRequiredPlan || outcome === "published empty plan") {
      const formalPlan = randomUUID();
      await pool.query("INSERT INTO public.quality_control_plan(id,code,label,status,trigger_type,article_id,sampling_rule,published_at,published_by,created_by,updated_by) " +
        "VALUES($1,$2,'Exigence de retour fixture',$5,'RECEPTION',$3,'LOT',CASE WHEN $5='PUBLISHED' THEN now() END,CASE WHEN $5='PUBLISHED' THEN $4::int END,$4,$4)",
      [formalPlan,"RET-"+formalPlan,f.id,user,withRequiredPlan?"DRAFT":"PUBLISHED"]);
      if (withRequiredPlan) {
        await pool.query(`INSERT INTO public.quality_control_plan_characteristic(
          plan_id,characteristic_key,position,label,characteristic_type,value_kind,unit,nominal,tolerance_min,tolerance_max,
          criticality,mandatory,sampling_rule,trigger_type)
          VALUES($1,'epaisseur-retour',1,'Épaisseur au retour','DIMENSIONAL','NUMERIC','mm',15,-0.1,0.1,'MAJOR',true,'LOT','RECEPTION')`, [formalPlan]);
        await pool.query("UPDATE public.quality_control_plan SET status='PUBLISHED',published_at=now(),published_by=$2 WHERE id=$1",[formalPlan,user]);
      }
    }
    if (outcome !== "nonconformity" && outcome !== "nonconformity with plan") {
      const formal = outcome === "formal quality";
      const next = randomUUID();
      await pool.query("INSERT INTO public.of_operations(id,of_id,revision_id,phase,designation) " +
        "SELECT $1,of_id,revision_id,20,'Reprise après traitement' FROM public.of_operations WHERE id=$2",
        [next, f.operationId]);
      const returnState = await readReceiptReturnControl(f.receipt, f.line, true);
      expect(returnState.formalQualityRequired).toBe(false);
      if (formal) expect(returnState.validationBlock).toMatchObject({code:"SUBCONTRACT_RETURN_PLAN_EVIDENCE_REQUIRED",
        details:{missing:[{characteristicKey:"epaisseur-retour",requiredSamples:1,writableInReturn:true,standaloneSampleNumbers:[1]}]}});
      const conforming = { idempotencyKey: randomUUID(), expectedVersion: returnState.version, sourceIssueId: f.issueEventId,
        appearance: "OK" as const, verdict: "CONFORME" as const, measurements: [] };
      if (lost || damaged) {
        await pool.query("INSERT INTO public.production_quantity_declarations(of_id,operation_id,qty_good,unite,declared_by) VALUES($1,$2,100,'u',$3)",[f.ofId,machining,user]);
        await pool.query("UPDATE public.of_operations SET status='DONE',started_at=now(),ended_at=now() WHERE id=$1",[machining]);
        const settled={...conforming, settlement:{kind:lost?"LOSS" as const:"DAMAGED" as const,quantity:2,reason:"Essai de solde V22"},
          ...(damaged ? {verdict:"NON_CONFORME" as const, appearance:"NOK" as const,comment:"Deux pièces marquées",quantityGood:98,
            goodAppearanceConfirmed:true,disposition:"SUPPLIER_NC" as const,paperMeasurement:{label:"Aspect",valueMm:14.8}} : {})};
        await expect(recordReceiptReturnControl(f.receipt,f.line,settled,{...actor,role:"Atelier"})).rejects.toMatchObject({status:403});
        const result=await recordReceiptReturnControl(f.receipt,f.line,settled,actor);
        if (damaged) {
          expect(result).toMatchObject({settlement:{phaseClosed:false,orderClosed:false,waitingForDisposition:true}});
          expect((await getSubcontractFlow(f.packageId)).flow).toMatchObject({transferred:98,status:"SENT"});
          const decision={id:result.nonConformityId!,body:{idempotency_key:randomUUID(),disposition_type:"RETURN_SUPPLIER" as const,qty:2,unite:"u",comment:"Deux retours fictifs"},audit:audit()};
          const exit=await repoCreateNonConformityDisposition(decision);
          expect((await repoCreateNonConformityDisposition(decision)).id).toBe(exit.id);
        } else expect(result).toMatchObject({settlement:{phaseClosed:true,orderClosed:true,quantity:2}});
        expect(await recordReceiptReturnControl(f.receipt,f.line,settled,actor)).toMatchObject({idempotent_replay:true});
        expect((await getSubcontractFlow(f.packageId)).flow).toMatchObject({issued:100,returned:firstQty,transferred:98,custody:0,status:"CLOSED"});
        expect((await pool.query("SELECT op.status,q.qty_good::float8 AS good,c.statut FROM public.of_operations op JOIN public.subcontract_operation_completions q ON q.operation_id=op.id JOIN public.commande_fournisseur_ligne l ON l.id=$2 JOIN public.commande_fournisseur c ON c.id=l.commande_id WHERE op.id=$1",[f.operationId,f.orderLineId])).rows).toEqual([{good:98,status:"DONE",statut:"CLOTUREE"}]);
        return;
      }
      const existingLotDecision = await pool.connect();
      await existingLotDecision.query("BEGIN");
      await existingLotDecision.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", ["quality-lot:" + f.lot]);
      const recording = recordReceiptReturnControl(f.receipt, f.line, conforming, actor);
      void recording.catch(() => undefined);
      try {
        let reachedLotLock = false;
        for (let attempt = 0; attempt < 100 && !reachedLotLock; attempt++) {
          reachedLotLock = (await existingLotDecision.query(
            // pg_stat_activity can cache the first snapshot for the entire transaction.
            "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid))",
          )).rowCount === 1;
          if (!reachedLotLock) await new Promise(resolve => setTimeout(resolve, 10));
        }
        expect(reachedLotLock).toBe(true);
        await existingLotDecision.query("SET LOCAL statement_timeout='750ms'");
        // A concurrent NC needs KEY SHARE for the receipt-line foreign key.
        await existingLotDecision.query("SELECT id FROM public.reception_fournisseur_lignes WHERE id=$1 FOR KEY SHARE", [f.line]);
      } finally {
        await existingLotDecision.query("ROLLBACK");
        existingLotDecision.release();
      }
      if (formal) {
        await expect(recording).rejects.toMatchObject({status:409,code:"SUBCONTRACT_RETURN_PLAN_EVIDENCE_REQUIRED"});
        expect(await readReceiptReturnControl(f.receipt,f.line,true)).toMatchObject({canRecord:true});
        expect((await readReceiptReturnControl(f.receipt,f.line,true)).sources[0].recorded).toBeUndefined();
        expect((await pool.query("SELECT lot_status FROM public.lots WHERE id=$1",[f.lot])).rows[0].lot_status).toBe("QUARANTAINE");
        expect((await pool.query("SELECT 1 FROM public.quality_control WHERE reception_ligne_id=$1", [f.line])).rowCount).toBe(0);
        const command = (value: number) => ({...conforming,planMeasurements:[{characteristicKey:"epaisseur-retour",sampleNo:1,value}]});
        await expect(recordReceiptReturnControl(f.receipt,f.line,command(14.8),actor)).rejects.toMatchObject({
          status:409,code:"SUBCONTRACT_RETURN_PLAN_OUT_OF_TOLERANCE",
        });
        const released = await recordReceiptReturnControl(f.receipt,f.line,command(15.05),actor);
        expect(released).toMatchObject({destination:"NEXT_OPERATION",releasedQuantity:100});
        await expect(recordReceiptReturnControl(f.receipt,f.line,command(15.05),actor)).resolves.toEqual({ ...released, idempotent_replay: true });
        expect((await readReceiptReturnControl(f.receipt,f.line,true)).sources[0].recorded?.planMeasurements)
          .toMatchObject([{characteristicKey:"epaisseur-retour",sampleNo:1,value:15.05}]);
        return;
      }
      const result = await recording;
      expect(result).toMatchObject({ verdict: "CONFORME", formalQualityRequired: false, releasedQuantity: firstQty });
      expect(await recordReceiptReturnControl(f.receipt, f.line, conforming, actor)).toEqual({ ...result, idempotent_replay: true });
      expect(await readReceiptReturnControl(f.receipt, f.line, true)).toMatchObject({
        canRecord: false, formalQualityRequired: false, sources: [{ recorded: { verdict: "CONFORME" } }],
      });
      const status = (await pool.query("SELECT lot_status FROM public.lots WHERE id=$1", [f.lot])).rows[0].lot_status;
      expect(status).toBe("LIBERE");
      const flow = (await getSubcontractFlow(f.packageId)).flow!;
      expect(flow.transferred).toBe(firstQty);
      if (partial) {
        expect(flow).toMatchObject({ issued: 100, returned: 99, custody: 1, status: "SENT" });
        expect((await pool.query("SELECT status FROM public.of_operations WHERE id=$1", [f.operationId])).rows[0].status).not.toBe("DONE");
        await pool.query(`INSERT INTO public.production_quantity_declarations(of_id,operation_id,qty_good,unite,declared_by)
          VALUES($1,$2,100,'u',$3)`, [f.ofId, machining, user]);
        await pool.query("UPDATE public.of_operations SET status='DONE',started_at=now(),ended_at=now() WHERE id=$1", [machining]);
        const balance = await fixture(0);
        await pool.query(`UPDATE public.receptions_fournisseurs r SET fournisseur_id=source.fournisseur_id
          FROM public.receptions_fournisseurs source WHERE r.id=$1 AND source.id=$2`, [balance.receipt, f.receipt]);
        await pool.query("UPDATE public.lots SET article_id=$2 WHERE id=$1", [balance.lot, f.id]);
        await pool.query(`UPDATE public.reception_fournisseur_lignes l SET article_id=source.article_id,qty_received=1,
          commande_fournisseur_ligne_id=source.commande_fournisseur_ligne_id,processing_policy=source.processing_policy
          FROM public.reception_fournisseur_lignes source WHERE l.id=$1 AND source.id=$2`, [balance.line, f.line]);
        await attachTreatmentCertificate(balance.receipt, balance.line);
        await bindReceiptSubcontract(balance.receipt, balance.line, { idempotencyKey: randomUUID(), expectedVersion: 1,
          origins: [{ issueEventId: f.issueEventId, quantity: 1 }] }, actor);
        const remaining = await readReceiptReturnControl(balance.receipt, balance.line, true);
        await recordReceiptReturnControl(balance.receipt, balance.line, { ...conforming,
          idempotencyKey: randomUUID(), expectedVersion: remaining.version }, actor);
        expect((await getSubcontractFlow(f.packageId)).flow).toMatchObject({ returned: 100, custody: 0, transferred: 100, status: "CLOSED" });
        expect((await pool.query(`SELECT op.status,q.qty_good::float8 AS good FROM public.of_operations op
          JOIN public.subcontract_operation_completions q ON q.operation_id=op.id WHERE op.id=$1`, [f.operationId])).rows)
          .toEqual([{ status: "DONE", good: 100 }]);
        return;
      }
      await expect(transferSubcontractReturn(f.packageId, {
        return_id: flow.returns[0].id, successor_operation_id: next, quantity: 10, expected_version: flow.version,
        action: "RELEASE", reason: "Reprise des pièces validées au retour",
      }, actor, randomUUID())).rejects.toMatchObject({ code: "SUBCONTRACT_TRANSFER_QUANTITY_EXCEEDED" });
        const control = (await pool.query("SELECT of_id,operation_id,source_type,trigger_type,qty_released::int AS released " +
          "FROM public.quality_control WHERE reception_ligne_id=$1", [f.line])).rows[0];
        expect(control).toMatchObject({ of_id: String(f.ofId), operation_id: f.operationId, source_type: "LOT", trigger_type: "RECEPTION", released: 100 });
        const line = await readProcessingLine(pool, f.line);
        await expect(packReceipt(f.receipt, f.line, { idempotencyKey: randomUUID(), expectedVersion: line.version,
          quantity: 20, packaging: "Bac", packageCount: 1 }, actor)).rejects.toMatchObject({ code: "RECEIPT_NOT_OPEN" });
        await expect(repoCreateStockReceipt(f.receipt, f.line, body(20), actor, randomUUID()))
          .rejects.toMatchObject({ code: "RECEIPT_NOT_OPEN" });
        expect(await readProcessingLine(pool, f.line)).toMatchObject({ accepted: 100, transferred: 100, stocked: 0 });
        expect((await getSubcontractFlow(f.packageId)).flow!.returns[0].transferable).toBe(0);
      return;
    }
    const input = { idempotencyKey: randomUUID(), expectedVersion: state.version, sourceIssueId: f.issueEventId, appearance: "NOK" as const,
      verdict: "NON_CONFORME" as const, comment: "Trace dans la zone tolérancée.", measurements: [] };
    await expect(recordReceiptReturnControl(f.receipt, f.line, input, actor)).rejects.toMatchObject({ code: "SUBCONTRACT_RETURN_NONCONFORMITY_EVIDENCE_REQUIRED" });
    const result = await recordReceiptReturnControl(f.receipt, f.line, withRequiredPlan
      ? { ...input, planMeasurements:[{characteristicKey:"epaisseur-retour",sampleNo:1,value:14.8}] }
      : { ...input, paperMeasurement: { label: "Épaisseur", valueMm: 14.8 } }, actor);
    expect(result).toMatchObject({ verdict: "NON_CONFORME", destination: "QUARANTINE", nonConformityId: expect.any(String) });
    const nc = (await pool.query("SELECT description,lot_id FROM public.non_conformity WHERE id=$1", [result.nonConformityId])).rows[0];
    expect(nc.description).toContain(input.comment);
    expect(nc.description).toContain(withRequiredPlan ? "Épaisseur au retour, échantillon 1 : 14.8 mm" : "Épaisseur : 14.8 mm");
    const prison = (await pool.query(`SELECT e.location_type,b.qty_total::int AS quantity,b.qty_reserved::int AS reserved
      FROM public.stock_batches b JOIN public.stock_levels s ON s.id=b.stock_level_id JOIN public.emplacements e ON e.location_id=s.location_id
      WHERE b.lot_id=$1 AND b.qty_total>0`, [nc.lot_id])).rows[0];
    expect(prison).toEqual({ location_type: "QUARANTINE", quantity: 100, reserved: 0 });
    expect((await pool.query("SELECT 1 FROM public.quality_control WHERE of_id=$1 AND operation_id=$2", [f.ofId, machining])).rowCount).toBe(0);
    expect((await readProcessingLine(pool, f.line)).stocked).toBe(0);
  });
  it.skipIf(!externalEnabled)(
    "accumulates small transfers toward a downstream threshold",
    async () => {
      const f = await subcontractFixture(true, undefined, 100),
        next = randomUUID();
      await pool.query(
        "UPDATE public.of_revisions SET statut='ACTIVE' WHERE of_id=$1",
        [f.ofId],
      );
      await pool.query(
        "INSERT INTO public.of_operations(id,of_id,revision_id,phase,designation) SELECT $1,$2,revision_id,20,'Reprise après traitement' FROM public.of_operations WHERE id=$3",
        [next, f.ofId, f.operationId],
      );
      await pool.query(
        "INSERT INTO public.planning_operation_dependencies(predecessor_id,successor_id,transfer_quantity) VALUES($1,$2,20)",
        ["op:" + f.operationId, "op:" + next],
      );
      await bindReceiptSubcontract(
        f.receipt,
        f.line,
        {
          idempotencyKey: randomUUID(),
          expectedVersion: 1,
          origins: [{ issueEventId: f.issueEventId, quantity: 100 }],
        },
        audit(),
      );
      await pool.query(
        "UPDATE public.lots SET lot_status='LIBERE' WHERE id=$1",
        [f.lot],
      );
      for (const total of [10, 20]) {
        const before = (await getSubcontractFlow(f.packageId)).flow!;
        await transferSubcontractReturn(
          f.packageId,
          {
            return_id: before.returns[0].id,
            successor_operation_id: next,
            quantity: 10,
            expected_version: before.version,
            reason: "Lot de dix pièces",
            action: "RELEASE",
          },
          audit(),
          randomUUID(),
        );
        expect((await getSubcontractFlow(f.packageId)).flow!.transferred).toBe(
          total,
        );
      }
      const partial = (await getSubcontractFlow(f.packageId)).flow!;
      expect(partial.status).toBe("SENT");
      const key = randomUUID();
      const last = { return_id: partial.returns[0].id, successor_operation_id: next, quantity: 80,
        expected_version: partial.version, reason: "Solde du traitement", action: "RELEASE" as const };
      const result = await transferSubcontractReturn(f.packageId, last, audit(), key);
      expect(await transferSubcontractReturn(f.packageId, last, audit(), key)).toEqual(result);
      expect((await getSubcontractFlow(f.packageId)).flow).toMatchObject({ status: "CLOSED", transferred: 100 });
      expect((await pool.query(`SELECT op.status, q.good::int AS good,
          (SELECT count(*)::int FROM public.production_quantity_declarations WHERE operation_id=op.id) AS manual
        FROM public.of_operations op JOIN public.production_operation_quantities q ON q.operation_id=op.id
        WHERE op.id=$1`, [f.operationId])).rows).toEqual([{ status: "DONE", good: 100, manual: 0 }]);
    },
  );
  it.skipIf(!externalEnabled)(
    "caps external WIP, rejects concurrent over-allocation and replays one transfer without stock duplication",
    async () => {
      const f = await subcontractFixture(true, { operations: [
        { phase: 10, type_operation: "SOUS_TRAITANCE" }, { phase: 20, type_operation: "USINAGE" },
      ] }),
        next = randomUUID();
      // Planning only reads committed preparations or validated historical frozen routes.
      await pool.query("UPDATE public.ordres_fabrication SET technical_readiness='VALIDATED',preparation_rules_version=1 WHERE id=$1", [f.ofId]);
      await pool.query(
        "UPDATE public.of_revisions SET statut='ACTIVE' WHERE of_id=$1",
        [f.ofId],
      );
      await pool.query(
        "INSERT INTO public.of_operations(id,of_id,revision_id,phase,designation) SELECT $1,$2,revision_id,20,'Reprise après traitement' FROM public.of_operations WHERE id=$3",
        [next, f.ofId, f.operationId],
      );
      await pool.query(
        "INSERT INTO public.planning_operation_dependencies(predecessor_id,successor_id,transfer_quantity) VALUES($1,$2,20)",
        ["op:" + f.operationId, "op:" + next],
      );
      await bindReceiptSubcontract(
        f.receipt,
        f.line,
        {
          idempotencyKey: randomUUID(),
          expectedVersion: 1,
          origins: [{ issueEventId: f.issueEventId, quantity: 100 }],
        },
        audit(),
      );
      expect((await getSubcontractFlow(f.packageId)).flow?.released).toBe(0);
      await pool.query(
        "UPDATE public.lots SET lot_status='LIBERE' WHERE id=$1",
        [f.lot],
      );
      const state = await getSubcontractFlow(f.packageId);
      expect(state.flow).toMatchObject({
        returned: 100,
        released: 60,
        transferred: 0,
      });
      expect(state.successors).toContainEqual(
        expect.objectContaining({ id: next, minimum: 20 }),
      );
      const body = {
          return_id: state.flow!.returns[0].id,
          successor_operation_id: next,
          quantity: 40,
          expected_version: state.flow!.version,
          reason: "Transfert du premier lot",
          action: "RELEASE" as const,
        },
        key = randomUUID();
      const results = await Promise.allSettled([
        transferSubcontractReturn(f.packageId, body, audit(), key),
        transferSubcontractReturn(f.packageId, body, audit(), randomUUID()),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      // Replay the winning payload even though the flow version has changed.
      if (results[0].status === "fulfilled")
        expect(
          await transferSubcontractReturn(f.packageId, body, audit(), key),
        ).toEqual(results[0].value);
      expect((await getSubcontractFlow(f.packageId)).flow).toMatchObject({
        released: 60,
        transferred: 40,
      });
      const processing = await readProcessingLine(pool, f.line);
      expect(processing.transferred).toBe(40);
      expect(processing.queues.TO_PACK).toBe(0);
      expect(processing.stocked).toBe(0);
      expect((await getSubcontractFlow(f.packageId)).flow!.returns[0].transferable).toBe(20);
      expect(
        Number(
          (
            await pool.query(
              "SELECT count(*) FROM public.stock_movement_lines WHERE lot_id=$1",
              [f.lot],
            )
          ).rows[0].count,
        ),
      ).toBe(0);
      const current = (await getSubcontractFlow(f.packageId)).flow!;
      await expect(
        transferSubcontractReturn(
          f.packageId,
          { ...body, quantity: 21, expected_version: current.version },
          audit(),
          randomUUID(),
        ),
      ).rejects.toMatchObject({
        code: "SUBCONTRACT_TRANSFER_QUANTITY_EXCEEDED",
      });
      await expect(packReceipt(
        f.receipt,
        f.line,
        {
          idempotencyKey: randomUUID(),
          expectedVersion: processing.version,
          quantity: 20,
          packaging: "Bac de solde",
          packageCount: 1,
        },
        audit(),
      )).rejects.toMatchObject({ code: "SUBCONTRACT_MATERIAL_STOCK_FORBIDDEN" });
      await expect(repoCreateStockReceipt(
        f.receipt,
        f.line,
        { qty: 20, dst_magasin_id: warehouse, dst_emplacement_id: place },
        audit(),
        randomUUID(),
      )).rejects.toMatchObject({ code: "SUBCONTRACT_MATERIAL_STOCK_FORBIDDEN" });
      // The remaining 20 released pieces must follow the route, never raw-material stock.
      await transferSubcontractReturn(f.packageId, { ...body, quantity: 20, expected_version: current.version }, audit(), randomUUID());
      const shared = (await getSubcontractFlow(f.packageId)).flow!;
      expect(shared).toMatchObject({ released: 60, transferred: 60 });
      expect(await readProcessingLine(pool, f.line)).toMatchObject({ packed: 0, stocked: 0, transferred: 60 });
      expect(shared.returns[0].transferable).toBe(0);
      await expect(
        transferSubcontractReturn(
          f.packageId,
          { ...body, quantity: 1, expected_version: shared.version },
          audit(),
          randomUUID(),
        ),
      ).rejects.toMatchObject({
        code: "SUBCONTRACT_TRANSFER_QUANTITY_EXCEEDED",
      });
      await pool.query(
        "UPDATE public.lots SET lot_status='QUARANTAINE' WHERE id=$1",
        [f.lot],
      );
      expect((await getSubcontractFlow(f.packageId)).flow).toMatchObject({
        released: 0,
        transferred: 60,
      });
      await expect(
        transferSubcontractReturn(
          f.packageId,
          { ...body, expected_version: current.version },
          audit(),
          randomUUID(),
        ),
      ).rejects.toMatchObject({ code: "SUBCONTRACT_FLOW_CHANGED" });
      const changed = (await getSubcontractFlow(f.packageId)).flow!;
      await transferSubcontractReturn(
        f.packageId,
        {
          ...body,
          action: "RETURN",
          quantity: 60,
          expected_version: changed.version,
        },
        audit(),
        randomUUID(),
      );
      expect((await getSubcontractFlow(f.packageId)).flow?.transferred).toBe(0);
      const snapshot = await readCentralSnapshot({
        from: new Date().toISOString(),
        to: new Date(Date.now() + 30 * 86400000).toISOString(),
        limit: 10000,
        includeTaskIds: ["op:" + f.operationId],
      });
      expect(snapshot.tasks.some((t) => t.operationId === f.operationId)).toBe(
        true,
      );
      const task = snapshot.tasks.find((t) => t.operationId === f.operationId)!;
      expect(task.view).toBe("external");
      await hydrateExternalPlanning(
        pool,
        [task],
        snapshot.resources,
        snapshot.dependencies,
        new Date().toISOString(),
        new Date(Date.now() + 30 * 86400000).toISOString(),
      );
      expect(task.external?.packages).toHaveLength(1);
      expect(task.resourceIds[0]).toMatch(/^supplier:/);
      expect((await getSubcontractCreationOptions(f.ofId)).lines).toHaveLength(
        1,
      );
    },
  );
  it("physical receipt never creates stock and forces the piece policy", async () => {
    const f = await fixture(),
      line = await readProcessingLine(pool, f.line);
    expect(line.policy).toBe("PIECES_CONTROLE_EMBALLAGE");
    expect(line.stocked).toBe(0);
    expect(line.packed).toBe(0);
    await expect(
      repoCreateStockReceipt(f.receipt, f.line, body(1), audit(), randomUUID()),
    ).rejects.toMatchObject({ code: "RECEIPT_PACKAGING_REQUIRED" });
  });
  it('holds a physical surplus outside the hundred dispatched and replays without another return',async()=>{
    const f=await subcontractFixture(true,undefined,0),orderLineId=f.orderLineId;
    await pool.query("UPDATE public.of_revisions SET statut='ACTIVE' WHERE of_id=$1",[f.ofId]);
    await pool.query("UPDATE public.reception_fournisseur_lignes SET commande_fournisseur_ligne_id=NULL WHERE id=$1",[f.line]);
    await pool.query("UPDATE public.commande_fournisseur_ligne SET unite='u',unite_stock='u' WHERE id=$1",[orderLineId]);
    const expected=(await readExpectedReceiptLinesTx(pool,{page:1,pageSize:100},[orderLineId])).items[0];
    expect(expected).toMatchObject({treatmentReturn:true,treatmentCustody:100,remaining:100});
    const draft=await prepareGroupedReceipt({idempotencyKey:randomUUID(),supplierId:expected.supplierId,reference:randomUUID(),date:'2026-12-22'},audit());
    const sourceDocument=(await pool.query('SELECT storage_path FROM public.reception_fournisseur_documents WHERE reception_id=$1',[f.receipt])).rows[0];
    const documentName=`fixture-grouped1250-${draft.id}.txt`,documentPath=path.join(getDocumentStoragePath('receptions'),documentName);
    await fs.writeFile(documentPath,await fs.readFile(sourceDocument.storage_path),{flag:'wx'});createdFiles.push(documentPath);
    await pool.query(`INSERT INTO public.reception_fournisseur_documents(reception_id,document_type,original_name,stored_name,storage_path,mime_type,size_bytes,sha256,created_by)
      SELECT $1,document_type,$3,$3,$4,mime_type,size_bytes,sha256,created_by FROM public.reception_fournisseur_documents WHERE reception_id=$2`,[draft.id,f.receipt,documentName,documentPath]);

    const name='rec-v22-'+draft.id+'.pdf',file=path.join(getDocumentStoragePath('receptions'),name);
    const bytes=Buffer.from('%PDF-1.4\n% test V22\n%%EOF');
    await fs.writeFile(file,bytes,{flag:'wx'});createdFiles.push(file);
    await pool.query("INSERT INTO public.reception_fournisseur_documents(reception_id,document_type,original_name,stored_name,storage_path,mime_type,size_bytes,sha256,created_by,label) VALUES($1,'AUTRE',$2,$2,$3,'application/pdf',$4,$5,$6,$7)",
      [draft.id,name,file,bytes.length,createHash('sha256').update(bytes).digest('hex'),user,'CERTIFICAT_TRAITEMENT:'+orderLineId]);
    const request={idempotencyKey:randomUUID(),evidencePolicy:RECEIPT_EVIDENCE_POLICY as typeof RECEIPT_EVIDENCE_POLICY,
      lines:[{traceability:{certificate_reference:'TR-V22'},lineId:orderLineId,expectedVersion:expected.version,quantity:101,isolateQuantity:1,
        supplierLotCode:'LOT-V22',destination:null,packs:[],overReceiptReason:'Pièce sans origine isolée physiquement'}]};
    await expect(confirmGroupedReceipt(draft.id,request,audit())).rejects.toMatchObject({status:403});
    const receive=()=>confirmGroupedReceipt(draft.id,request,audit(),false,undefined,true);
    const result=await receive();
    expect(result.lines).toMatchObject([{quantity:100,isolatedQuantity:1}]);
    expect(await receive()).toEqual(result);
    expect((await pool.query("SELECT l.qty_received::int AS received,e.details->>'isolated' AS held FROM public.reception_fournisseur_lignes l JOIN public.reception_processing_events e ON e.receipt_line_id=l.id WHERE l.reception_id=$1 AND e.event_type='UNIDENTIFIED_RETURN_HELD'",[draft.id])).rows).toEqual([{received:100,held:'1'}]);
    expect((await pool.query("SELECT sum(qty)::int AS count FROM public.subcontract_work_package_ledger WHERE package_id=$1 GROUP BY event_type ORDER BY event_type",[f.packageId])).rows).toEqual([{count:100},{count:100}]);
  });
  it.skipIf(!externalEnabled)("enables a treatment receipt only for the quantity actually dispatched", async () => {
    const f = await subcontractFixture(false, undefined, 0);
    await pool.query("UPDATE public.of_revisions SET statut='ACTIVE' WHERE of_id=$1", [f.ofId]);
    await pool.query("UPDATE public.reception_fournisseur_lignes SET commande_fournisseur_ligne_id=NULL WHERE id=$1", [f.line]);
    const expected = async () => (await readExpectedReceiptLinesTx(pool, { page: 1, pageSize: 100 }, [f.orderLineId])).items[0];
    const before = await expected();
    expect(before).toMatchObject({ treatmentReturn: true, dispatchRequired: true, remaining: 100 });
    await pool.query(`INSERT INTO public.subcontract_work_package_ledger(package_id,event_type,lot_id,qty,unit,idempotency_key,created_by)
      VALUES($1,'ISSUE',$2,12,'u',$3,$4)`, [f.packageId, f.sourceLot, randomUUID(), user]);
    const after = await expected();
    expect(after).toMatchObject({ treatmentReturn: true, dispatchRequired: false, remaining: 12 });
    expect(after.version).not.toBe(before.version);
  });
  it.skipIf(!externalEnabled)("keeps a legacy treatment on its order and rejects workshop output", async () => {
    const f = await subcontractFixture(false, { operations: [{ phase: 10 }] });
    await pool.query("UPDATE public.of_revisions SET statut='ACTIVE' WHERE of_id=$1", [f.ofId]);
    await pool.query("UPDATE public.ordres_fabrication SET technical_readiness='VALIDATED', preparation_rules_version=1 WHERE id=$1", [f.ofId]);
    const snapshot = await readCentralSnapshot({ from: new Date().toISOString(),
      to: new Date(Date.now() + 30 * 86400000).toISOString(), limit: 10000, includeTaskIds: ["op:" + f.operationId] });
    expect(snapshot.tasks.find(task => task.operationId === f.operationId)).toMatchObject({
      view: "external", operationType: "SOUS_TRAITANCE",
    });
    const body = declareQuantitySchema.shape.body.parse({ of_id: f.ofId, operation_id: f.operationId, qty_good_total: 10 });
    await expect(repoDeclareQuantity({ body, audit: audit(), idempotencyKey: randomUUID() }))
      .rejects.toMatchObject({ code: "SUBCONTRACT_ORDER_MANAGED" });
    expect((await pool.query("SELECT 1 FROM public.production_quantity_declarations WHERE operation_id=$1", [f.operationId])).rowCount).toBe(0);
  });
  it.skipIf(!externalEnabled)(
    "commits an external preview only on human apply and can unplan without creating factory capacity",
    async () => {
      const f = await subcontractFixture(false, {
          operations: [{ phase: 10, type_operation: "SOUS_TRAITANCE" }],
        }),
        from = new Date().toISOString(),
        to = new Date(Date.now() + 30 * 86400000).toISOString();
      await pool.query("UPDATE public.ordres_fabrication SET technical_readiness='VALIDATED',preparation_rules_version=1 WHERE id=$1", [f.ofId]);
      await pool.query(
        "UPDATE public.commande_fournisseur_ligne SET date_promesse=CURRENT_DATE+10 WHERE id=(SELECT supplier_order_line_id FROM public.subcontract_work_packages WHERE id=$1)",
        [f.packageId],
      );
      await pool.query(
        "UPDATE public.of_revisions SET statut='ACTIVE' WHERE of_id=$1",
        [f.ofId],
      );
      await pool.query(
        "UPDATE public.planning_central_settings SET activation='COMMIT' WHERE singleton",
      );
      const snapshot = await readCentralSnapshot({
          from,
          to,
          limit: 10000,
          includeTaskIds: ["op:" + f.operationId],
        }),
        task = snapshot.tasks.find((t) => t.operationId === f.operationId)!;
      expect(task.external?.packages).toHaveLength(1);
      const preview = await createCentralSimulation(
        {
          from,
          to,
          revision: snapshot.revision,
          changes: [
            {
              taskId: task.id,
              expectedVersion: task.version,
              earliestStart: from,
            },
          ],
        },
        audit(),
        randomUUID(),
      );
      expect(preview.result.feasible).toBe(true);
      expect(
        (
          await pool.query(
            "SELECT committed_start FROM public.planning_tasks WHERE id=$1",
            [task.id],
          )
        ).rows[0].committed_start,
      ).toBeNull();
      await applyCentralSimulation(
        preview.id,
        preview.revision,
        audit(),
        randomUUID(),
      );
      const committed = await readCentralSnapshot({
          from,
          to,
          limit: 10000,
          includeTaskIds: [task.id],
        }),
        current = committed.tasks.find((t) => t.id === task.id)!;
      expect(current.commitment).toBe("COMMITTED");
      expect(current.committed).not.toBeNull();
      expect(
        Number(
          (
            await pool.query(
              "SELECT count(*) FROM public.planning_events WHERE of_operation_id=$1",
              [f.operationId],
            )
          ).rows[0].count,
        ),
      ).toBe(0);
      await unplanCentral(
        {
          from,
          to,
          revision: committed.revision,
          tasks: [{ id: current.id, expectedVersion: current.version }],
        },
        audit(),
        randomUUID(),
      );
      expect(
        (
          await pool.query(
            "SELECT committed_start FROM public.planning_tasks WHERE id=$1",
            [task.id],
          )
        ).rows[0].committed_start,
      ).toBeNull();
    },
  );
  it.skipIf(!externalEnabled)(
    "keeps 60 at the supplier after a partial return of 40 and invalidates the forecast on a new promise",
    async () => {
      const f = await subcontractFixture();
      await pool.query(
        "UPDATE public.reception_fournisseur_lignes SET qty_received=40 WHERE id=$1",
        [f.line],
      );
      await bindReceiptSubcontract(
        f.receipt,
        f.line,
        {
          idempotencyKey: randomUUID(),
          expectedVersion: 1,
          origins: [{ issueEventId: f.issueEventId, quantity: 40 }],
        },
        audit(),
      );
      const before = (await getSubcontractFlow(f.packageId)).flow!;
      expect(before).toMatchObject({
        issued: 100,
        returned: 40,
        custody: 60,
        released: 0,
        transferred: 0,
      });
      await expect(
        pool.query(
          "UPDATE public.subcontract_work_packages SET status='CLOSED',closed_at=now(),close_reason='Test refus clôture' WHERE id=$1",
          [f.packageId],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        pool.query(
          "INSERT INTO public.subcontract_work_package_ledger(package_id,event_type,lot_id,qty,unit,idempotency_key) VALUES($1,'ISSUE',$2,1,'u',$3)",
          [f.packageId, f.sourceLot, randomUUID()],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      const revision = (
        await pool.query(
          "SELECT revision::text FROM public.planning_central_settings WHERE singleton",
        )
      ).rows[0].revision;
      await pool.query(
        "UPDATE public.commande_fournisseur_ligne SET date_promesse='2026-10-01' WHERE id=(SELECT supplier_order_line_id FROM public.subcontract_work_packages WHERE id=$1)",
        [f.packageId],
      );
      const after = (await getSubcontractFlow(f.packageId)).flow!;
      expect(after.promisedDate).toBe("2026-10-01");
      expect(after.version).not.toBe(before.version);
      expect(
        (
          await pool.query(
            "SELECT revision::text FROM public.planning_central_settings WHERE singleton",
          )
        ).rows[0].revision,
      ).not.toBe(revision);
    },
  );
  it("quality alone cannot post stock; 100/60/50 allows exactly 50 with MP genealogy", async () => {
    const f = await fixture(60);
    await expect(
      repoCreateStockReceipt(f.receipt, f.line, body(1), audit(), randomUUID()),
    ).rejects.toMatchObject({ code: "RECEIPT_PACKAGING_REQUIRED" });
    const packed = await packReceipt(
      f.receipt,
      f.line,
      {
        idempotencyKey: randomUUID(),
        expectedVersion: 1,
        quantity: 50,
        packaging: "Bacs",
        packageCount: 5,
      },
      audit(),
    );
    expect(packed.queues).toEqual({
      TO_CONTROL: 40,
      TO_PACK: 10,
      TO_STOCK: 50,
    });
    expect(packed.stocked).toBe(0);
    await expect(
      repoCreateStockReceipt(
        f.receipt,
        f.line,
        body(51),
        audit(),
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: "RECEIPT_PACKAGING_REQUIRED" });
    const key = randomUUID(),
      first = await repoCreateStockReceipt(
        f.receipt,
        f.line,
        body(50),
        audit(),
        key,
      );
    const replay = await repoCreateStockReceipt(
      f.receipt,
      f.line,
      body(50),
      audit(),
      key,
    );
    expect(replay?.stock_movement_id).toBe(first?.stock_movement_id);
    const portions = (
      await pool.query(
        `SELECT p.stock_lot_id::text,l.article_id::text,p.stock_quantity::float8 FROM public.reception_stock_portions p JOIN public.lots l ON l.id=p.stock_lot_id WHERE receipt_line_id=$1::uuid`,
        [f.line],
      )
    ).rows;
    expect(portions).toHaveLength(1);
    expect(portions[0]).toMatchObject({ article_id: f.mp, stock_quantity: 50 });
    expect(
      (
        await pool.query(
          "SELECT 1 FROM public.stock_lot_genealogy_edges WHERE parent_lot_id=$1::uuid AND child_lot_id=$2::uuid",
          [f.lot, portions[0].stock_lot_id],
        )
      ).rows,
    ).toHaveLength(1);
    await expect(
      assertOperationalLotQualityEligibility({
        client: pool,
        lotId: portions[0].stock_lot_id,
        qty: 50,
        unit: "u",
        purpose: "RESERVE",
      }),
    ).resolves.toMatchObject({ target: { qty_released: 50 } });
    await expect(
      assertOperationalLotQualityEligibility({
        client: pool,
        lotId: portions[0].stock_lot_id,
        qty: 51,
        unit: "u",
        purpose: "RESERVE",
      }),
    ).rejects.toMatchObject({ code: "QUALITY_NOT_ELIGIBLE" });
  });
  it("serializes two operators and prevents over-packing accepted quantities", async () => {
    const f = await fixture(60),
      commands = [1, 2].map(() =>
        packReceipt(
          f.receipt,
          f.line,
          {
            idempotencyKey: randomUUID(),
            expectedVersion: 1,
            quantity: 40,
            packaging: "Bac",
            packageCount: 1,
          },
          audit(),
        ),
      );
    const results = await Promise.allSettled(commands);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await readProcessingLine(pool, f.line)).packed).toBe(40);
  });
  it("serializes two stock confirmations and cannot exceed packed quantity", async () => {
    const f = await fixture(60);
    await packReceipt(
      f.receipt,
      f.line,
      {
        idempotencyKey: randomUUID(),
        expectedVersion: 1,
        quantity: 50,
        packaging: "Bac",
        packageCount: 1,
      },
      audit(),
    );
    const results = await Promise.allSettled(
      [1, 2].map(() =>
        repoCreateStockReceipt(
          f.receipt,
          f.line,
          body(40),
          audit(),
          randomUUID(),
        ),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await readProcessingLine(pool, f.line)).stocked).toBe(40);
  });
  it("rejects manual receipt-lot stock entry through the common posting service", async () => {
    const f = await fixture(60);
    await expect(repoCreateMovement(manualMovement(f), audit()))
      .rejects.toMatchObject({ status: 422, code: "STOCK_ENTRY_SOURCE_REQUIRED" });
    expect((await pool.query("SELECT 1 FROM public.stock_movement_lines WHERE lot_id=$1", [f.lot])).rows).toHaveLength(0);
    // An existing draft from an internal flow cannot be posted manually either.
    const draft = await repoCreateMovement(manualMovement(f), audit(), { trusted_source_flow: true });
    await expect(repoPostMovement(draft.movement.id, {}, audit(), randomUUID()))
      .rejects.toMatchObject({ status: 422, code: "STOCK_ENTRY_SOURCE_REQUIRED" });
    // Even the owning stock transaction must enforce the receipt's packaging policy.
    const tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      await expect(repoPostMovement(draft.movement.id, {}, audit(), randomUUID(), tx))
        .rejects.toMatchObject({ status: 409, code: "RECEIPT_PACKAGING_REQUIRED" });
    } finally {
      await tx.query("ROLLBACK");
      tx.release();
    }
    expect((await pool.query("SELECT status FROM public.stock_movements WHERE id=$1", [draft.movement.id])).rows)
      .toEqual([{ status: "DRAFT" }]);
    expect((await readProcessingLine(pool, f.line)).stocked).toBe(0);
  });
  it("guards an importer that inserts a posted header before attaching its receipt lot", async () => {
    const f = await fixture(60),
      tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      const movement = await repoCreateMovement(manualMovement(f), audit(), {
        client: tx,
        trusted_source_flow: true,
      });
      const saved = await tx.query(
        "DELETE FROM public.stock_movement_lines WHERE movement_id=$1::uuid RETURNING *",
        [movement.movement.id],
      );
      await tx.query(
        "UPDATE public.stock_movements SET status='POSTED',posted_at=now(),posted_by=$2 WHERE id=$1::uuid",
        [movement.movement.id, user],
      );
      await tx.query(
        "INSERT INTO public.stock_movement_lines SELECT * FROM jsonb_populate_record(NULL::public.stock_movement_lines,$1::jsonb)",
        [JSON.stringify(saved.rows[0])],
      );
      await expect(tx.query("COMMIT")).rejects.toMatchObject({
        code: "23514",
        message: expect.stringContaining("RECEIPT_PACKAGING_REQUIRED"),
      });
    } finally {
      await tx.query("ROLLBACK");
      tx.release();
    }
  });
  it("rechecks quality after packaging and retains the validated history", async () => {
    const f = await fixture(60);
    await packReceipt(
      f.receipt,
      f.line,
      {
        idempotencyKey: randomUUID(),
        expectedVersion: 1,
        quantity: 50,
        packaging: "Bac",
        packageCount: 1,
      },
      audit(),
    );
    await pool.query(
      "UPDATE public.quality_control SET qty_released=40,qty_held=60 WHERE reception_ligne_id=$1::uuid",
      [f.line],
    );
    await expect(
      repoCreateStockReceipt(
        f.receipt,
        f.line,
        body(50),
        audit(),
        randomUUID(),
      ),
    ).rejects.toMatchObject({ code: "RECEIPT_QUANTITY_INCONSISTENT" });
    expect((await readProcessingLine(pool, f.line)).packed).toBe(50);
    expect((await readProcessingLine(pool, f.line)).stocked).toBe(0);
    // Restore the synthetic quality downgrade after proving the fail-closed path.
    await pool.query(
      "UPDATE public.quality_control SET qty_released=60,qty_held=40 WHERE reception_ligne_id=$1::uuid",
      [f.line],
    );
  });
  it("requires an intact delivery note before packaging", async () => {
    const f = await fixture(60);
    await pool.query(
      "UPDATE public.reception_fournisseur_documents SET sha256=repeat('0',64) WHERE reception_id=$1::uuid",
      [f.receipt],
    );
    await expect(
      packReceipt(
        f.receipt,
        f.line,
        {
          idempotencyKey: randomUUID(),
          expectedVersion: 1,
          quantity: 50,
          packaging: "Bac",
          packageCount: 1,
        },
        audit(),
      ),
    ).rejects.toMatchObject({ code: "RECEIPT_DELIVERY_NOTE_CHANGED" });
  });
  it("keeps direct consumables and pieces on independent stages within the same receipt", async () => {
    const piece = await fixture(),
      consumable = await fixture(0, "CONSUMABLE");
    await pool.query(
      "UPDATE public.reception_fournisseur_lignes SET reception_id=$2::uuid,line_no=2 WHERE id=$1::uuid",
      [consumable.line, piece.receipt],
    );
    await repoCreateStockReceipt(
      piece.receipt,
      consumable.line,
      body(100),
      audit(),
      randomUUID(),
    );
    expect((await readProcessingLine(pool, consumable.line)).stage).toBe(
      "DONE",
    );
    expect((await readProcessingLine(pool, piece.line)).stocked).toBe(0);
    await expect(
      assertReceiptProcessingClosed(pool, { receptionId: piece.receipt }),
    ).rejects.toMatchObject({ code: "RECEIPT_PROCESSING_OPEN" });
  });
  it("posts tools once into the legacy tool ledger and never into article stock", async () => {
    const f = await fixture(0, "TOOL");
    const command = {
      idempotencyKey: randomUUID(),
      expectedVersion: 1,
      quantity: 20,
    };
    await stockToolReceipt(f.receipt, f.line, command, audit());
    await stockToolReceipt(f.receipt, f.line, command, audit());
    expect(
      (
        await pool.query(
          "SELECT quantite::integer FROM public.gestion_outils_stock WHERE id_outil=$1",
          [f.toolId],
        )
      ).rows[0].quantite,
    ).toBe(20);
    expect(
      (
        await pool.query(
          "SELECT 1 FROM public.stock_movement_lines WHERE article_id=$1::uuid",
          [f.id],
        )
      ).rows,
    ).toHaveLength(0);
    expect(
      (
        await pool.query(
          "SELECT 1 FROM public.reception_tool_stock_receipts WHERE receipt_line_id=$1::uuid",
          [f.line],
        )
      ).rows,
    ).toHaveLength(1);
  });
  it("associates one finished article with several clients and enforces CRP coherence", async () => {
    const f = await fixture();
    const pt = await technicalPiece();
    const clients: string[] = [];
    for (let i = 0; i < 2; i++)
      clients.push(
        (
          await pool.query(
            "INSERT INTO public.clients(company_name,client_code) VALUES('Client fixture 1069',$1) RETURNING client_id",
            [`C-${randomUUID()}`],
          )
        ).rows[0].client_id,
      );
    const tx = await pool.connect();
    try {
      await tx.query("BEGIN");
      await tx.query(
        "UPDATE public.articles SET article_category='fabrique',article_type='PIECE_TECHNIQUE',piece_technique_id=$2::uuid WHERE id=$1::uuid",
        [f.id, pt],
      );
      await syncArticleCommercialTx(
        tx,
        f.id,
        { commercial_scope: "CLIENTS", client_ids: clients },
        user,
      );
      await tx.query("COMMIT");
      expect(
        (
          await pool.query(
            "SELECT client_id FROM public.article_client_links WHERE article_id=$1::uuid",
            [f.id],
          )
        ).rows,
      ).toHaveLength(2);
      await tx.query("BEGIN");
      await expect(
        syncArticleCommercialTx(
          tx,
          f.id,
          { commercial_scope: "CRP", client_ids: clients },
          user,
        ),
      ).rejects.toMatchObject({ status: 422 });
      await tx.query("ROLLBACK");
      await tx.query("BEGIN");
      await tx.query(
        "UPDATE public.articles SET internal_reference='CRP-TEST-1069' WHERE id=$1::uuid",
        [f.id],
      );
      await syncArticleCommercialTx(
        tx,
        f.id,
        { commercial_scope: "CRP", client_ids: [] },
        user,
      );
      await tx.query("COMMIT");
      expect(
        (
          await pool.query(
            "SELECT client_id FROM public.article_client_links WHERE article_id=$1::uuid",
            [f.id],
          )
        ).rows,
      ).toHaveLength(0);
      await expect(
        pool.query(
          "UPDATE public.articles SET internal_reference=NULL WHERE id=$1::uuid",
          [f.id],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      await tx.query("ROLLBACK");
      tx.release();
    }
  });
  it("links a subcontract return to its dispatched lot, OF and operation and refuses raw-material stocking", async () => {
    const f = await subcontractFixture();
    expect((await readProcessingLine(pool, f.line)).subcontract?.linked).toBe(
      false,
    );
    const command = {
      idempotencyKey: randomUUID(),
      expectedVersion: 1,
      origins: [{ issueEventId: f.issueEventId, quantity: 100 }],
    };
    await bindReceiptSubcontract(f.receipt, f.line, command, audit());
    await bindReceiptSubcontract(f.receipt, f.line, command, audit());
    expect(
      (
        await pool.query(
          "SELECT 1 FROM public.subcontract_work_package_ledger WHERE package_id=$1::uuid AND event_type='RETURN'",
          [f.packageId],
        )
      ).rows,
    ).toHaveLength(1);
    expect((await readProcessingLine(pool, f.line)).stocked).toBe(0);
    await pool.query(
      "UPDATE public.lots SET lot_status='LIBERE' WHERE id=$1::uuid",
      [f.lot],
    );
    const before = await readProcessingLine(pool, f.line);
    await expect(packReceipt(f.receipt, f.line, {
      idempotencyKey: randomUUID(), expectedVersion: before.version, quantity: 50, packaging: "Bac", packageCount: 1,
    }, audit())).rejects.toMatchObject({ status: 409, code: "SUBCONTRACT_MATERIAL_STOCK_FORBIDDEN" });
    await expect(repoCreateStockReceipt(f.receipt, f.line, body(50), audit(), randomUUID()))
      .rejects.toMatchObject({ status: 409, code: "SUBCONTRACT_MATERIAL_STOCK_FORBIDDEN" });
    const line = await readProcessingLine(pool, f.line);
    expect(line).toMatchObject({ version: before.version, packed: 0, stocked: 0, transferred: 0 });
    expect(line.subcontract?.links).toHaveLength(1);
    expect(line.subcontract?.links[0]).toMatchObject({
      source_lot_id: f.sourceLot,
      of_operation_id: f.operationId,
      of_id: String(f.ofId),
    });
  });
  it("reuses an existing subcontract RETURN without recording custody twice", async () => {
    const f = await subcontractFixture(),
      returnId = randomUUID();
    await pool.query(
      "INSERT INTO public.subcontract_work_package_ledger(id,package_id,event_type,lot_id,qty,unit,idempotency_key,created_by) VALUES($1::uuid,$2::uuid,'RETURN',$3::uuid,100,'u',$4,$5)",
      [returnId, f.packageId, f.lot, randomUUID(), user],
    );
    await bindReceiptSubcontract(
      f.receipt,
      f.line,
      {
        idempotencyKey: randomUUID(),
        expectedVersion: 1,
        returnEventId: returnId,
        origins: [{ issueEventId: f.issueEventId, quantity: 100 }],
      },
      audit(),
    );
    const line = await readProcessingLine(pool, f.line);
    expect(line.subcontract?.links[0].return_event_id).toBe(returnId);
    expect(line.subcontract?.returns).toHaveLength(0);
    expect(
      (
        await pool.query(
          "SELECT 1 FROM public.subcontract_work_package_ledger WHERE package_id=$1::uuid AND event_type='RETURN'",
          [f.packageId],
        )
      ).rows,
    ).toHaveLength(1);
  });
  it("closes a partial receipt only after its rejected quantity has a closed disposition", async () => {
    const f = await fixture(60);
    await packReceipt(
      f.receipt,
      f.line,
      {
        idempotencyKey: randomUUID(),
        expectedVersion: 1,
        quantity: 60,
        packaging: "Bac",
        packageCount: 1,
      },
      audit(),
    );
    await repoCreateStockReceipt(
      f.receipt,
      f.line,
      body(60),
      audit(),
      randomUUID(),
    );
    const ncId = randomUUID();
    await pool.query(
      "INSERT INTO public.non_conformity(id,description,control_id,lot_id,reception_ligne_id,qty,unite,detected_by,created_by,updated_by) SELECT $1::uuid,'Refus partiel fixture',id,lot_id,reception_ligne_id,40,'u',$3,$3,$3 FROM public.quality_control WHERE reception_ligne_id=$2::uuid",
      [ncId, f.line, user],
    );
    expect(await readReceiptDispositionContext(pool, ncId, f.lot)).toMatchObject({
      receiptLineId: f.line, remainingQty: 40, unit: "u", reconciliationRequired: false,
    });
    const readAcceptedStock = () => pool.query(
      `SELECT m.stock_batch_id::text,b.qty_total::float8,b.qty_reserved::float8,b.qty_depreciated::float8
       FROM public.reception_fournisseur_stock_receipts r
       JOIN public.stock_movements m ON m.id=r.stock_movement_id
       JOIN public.stock_batches b ON b.id=m.stock_batch_id
       WHERE r.reception_line_id=$1::uuid ORDER BY b.id`, [f.line],
    );
    const acceptedStockBefore = (await readAcceptedStock()).rows;
    expect(acceptedStockBefore).toHaveLength(1);
    expect(acceptedStockBefore[0].qty_total).toBe(60);
    const decision = {
      id: ncId,
      body: {
        idempotency_key: randomUUID(),
        disposition_type: "RETURN_SUPPLIER" as const,
        qty: 40,
        unite: "u",
        comment: "Retour fournisseur des 40 refusées",
      },
      audit: audit(),
    };
    const disposition = await repoCreateNonConformityDisposition(decision);
    expect(disposition.stock_movement_id).toBeNull();
    expect((await repoCreateNonConformityDisposition(decision)).id).toBe(disposition.id);
    expect((await readAcceptedStock()).rows).toEqual(acceptedStockBefore);
    expect(await readReceiptDispositionContext(pool, ncId, f.lot)).toMatchObject({ remainingQty: 0, unit: "u" });
    const releaseTx = await pool.connect();
    try {
      await releaseTx.query("BEGIN");
      const scope = await lockReceiptReleaseScope(releaseTx, f.line);
      await expect(
        assertReceiptReleaseAvailable(releaseTx, scope, 60, "u"),
      ).resolves.toBeUndefined();
      await expect(
        assertReceiptReleaseAvailable(releaseTx, scope, 61, "u"),
      ).rejects.toMatchObject({ code: "RECEIPT_RELEASE_DISPOSED_QUANTITY" });
    } finally {
      await releaseTx.query("ROLLBACK");
      releaseTx.release();
    }
    await expect(
      repoCreateNonConformityDisposition({
        id: ncId,
        body: { disposition_type: "RETURN_SUPPLIER", qty: 1, unite: "u" },
        audit: audit(),
      }),
    ).rejects.toMatchObject({ code: "RECEIPT_DISPOSITION_QUANTITY" });
    await expect(
      assertReceiptProcessingClosed(pool, { receptionId: f.receipt }),
    ).rejects.toMatchObject({ code: "RECEIPT_PROCESSING_OPEN" });
    await pool.query(
      "UPDATE public.non_conformity SET status='CLOSED',closed_at=now(),closed_by=$2 WHERE id=$1::uuid",
      [ncId, user],
    );
    const line = await readProcessingLine(pool, f.line);
    expect(line).toMatchObject({
      stocked: 60,
      disposed: 40,
      stage: "DONE",
      queues: { TO_CONTROL: 0, TO_PACK: 0, TO_STOCK: 0 },
    });
    await expect(
      assertReceiptProcessingClosed(pool, { receptionId: f.receipt }),
    ).resolves.toBeUndefined();
    const queue = await listProcessingLines({
      q: line.receptionNumber,
      stage: "DONE",
      page: 1,
      pageSize: 30,
    });
    expect(queue.items.map((item) => item.id)).toEqual([f.line]);
  });
});
