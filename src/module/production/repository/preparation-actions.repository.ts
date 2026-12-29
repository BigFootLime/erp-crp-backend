import { programmingDecisionDefined, type PreparationDecisions } from "../domain/preparation-rules";
import { programmingProgress } from '../domain/programming-progress';
import { isManualPreparationPosteType } from '../domain/workstation-defaults';
import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { withRealtimeOutboxTransaction } from "../../../shared/realtime/realtime-outbox-transaction";
import type { AuditContext } from "./production.repository";
import { synchronizeDraftChildrenTx } from "./preparation-children.repository";
import {
  assertPreparationMutable,
  assertExecutionEvidenceMutable,
  PROGRAMMING_ASSIGNEE_PREDICATE_SQL,
  loadPreparationOrder,
  persistPreparationEvaluation,
  preparationAudit,
  invalidateCompatibleDrafts,
  evaluateOfPreparation,
} from "./production-preparation.repository";
import type { z } from 'zod';
import type { manualPosteSchema, operationProgrammingSchema, preplanCorrectionSchema } from '../validators/production-workbench.validators';

export async function repoReopenPreplanDossier(id: number, input: z.infer<typeof preplanCorrectionSchema>, audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    try {
      await tx.query('SELECT public.reopen_of_preplan_dossier($1,$2,$3,$4,$5,$6)',
        [id,input.expected_updated_at,input.snapshot_sha256,input.version_id,input.reason,audit.user_id]);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if ((error as {code?:string}).code === 'P0002') throw new HttpError(404,'OF_NOT_FOUND','Ordre de fabrication introuvable.');
      if (message.startsWith('OF_CORRECTION_BLOCKED: '))
        throw new HttpError(409,'OF_CORRECTION_BLOCKED', message.slice('OF_CORRECTION_BLOCKED: '.length));
      if (message === 'OF_DOSSIER_CHANGED') throw new HttpError(409,'OF_DOSSIER_CHANGED','Le dossier a changé. Rechargez la préparation.');
      if (message === 'OF_CORRECTION_VERSION_INVALID') throw new HttpError(422,'OF_VERSION_CONFLICT','Choisissez un indice utilisable de cette pièce.');
      if (message === 'OF_CORRECTION_HISTORY_INCONSISTENT') throw new HttpError(409,'OF_CORRECTION_HISTORY_INCONSISTENT','L’archive et la préparation figée ne concordent pas. La reprise est bloquée.');
      throw error;
    }
    await preparationAudit(tx,audit,id,'production.preparation.reopen-before-planning',input);
    return persistPreparationEvaluation(tx,id);
  });
}

export async function repoAssignPreparationPoste(id: number, input: z.infer<typeof manualPosteSchema>, audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    const of = await loadPreparationOrder(tx,id,true);
    assertPreparationMutable(of,input.expected_updated_at);
    if (of.technical_snapshot_sha256 || of.version_id !== input.version_id)
      throw new HttpError(409,'OF_PREPARATION_CHANGED','Cet OF a été validé ou son indice a changé. Rechargez sa préparation.');
    const order = await tx.query(`SELECT c.ar_sent_at FROM public.commande_client c JOIN public.ordres_fabrication o
      ON c.id=o.commande_id WHERE o.id=$1 FOR SHARE OF c`,[id]);
    if (order.rows[0]?.ar_sent_at) throw new HttpError(409,'OF_OPERATION_LOCKED_AFTER_AR','Le poste est figé après envoi de l’AR.');
    const evaluation = await evaluateOfPreparation(tx,id);
    const operation = evaluation.resource_preparation.find(row=>row.operation_id===input.operation_id);
    const type = evaluation.sources.operations.find(row=>row.id===input.operation_id)?.type_operation;
    if ((!isManualPreparationPosteType(type) && type !== 'REPRISE') || !operation || !('manual_postes' in operation) || !operation.manual_postes || !operation.issue)
      throw new HttpError(409,'MANUAL_POSTE_NOT_REQUIRED','Cette phase ne demande plus de poste manuel. Rechargez la préparation.');
    const posteId = input.poste_id;
    if (!operation.manual_postes.some(row=>row.id===posteId))
      throw new HttpError(422,'POSTE_INCOMPATIBLE','Sélectionnez un poste de travail proposé pour cette phase.');
    const selected=await tx.query(`SELECT id FROM public.postes WHERE id=$1 AND is_active AND archived_at IS NULL AND machine_id IS NULL FOR SHARE`,[posteId]);
    if (!selected.rowCount) throw new HttpError(409,'POSTE_CHANGED','Ce poste n’est plus disponible.');
    await tx.query(`UPDATE public.ordres_fabrication SET updated_at=now(),updated_by=$2,
      technical_preparation=COALESCE(technical_preparation,'{}'::jsonb)||jsonb_build_object('manual_postes',
        COALESCE(technical_preparation->'manual_postes','{}'::jsonb)||jsonb_build_object($3::text,$4::jsonb)) WHERE id=$1`,
      [id,audit.user_id,input.operation_id,JSON.stringify({version_id:of.version_id,poste_id:posteId,type_operation:type})]);
    await tx.query(`UPDATE public.of_operations op SET poste_id=$3,updated_at=now() WHERE of_id=$1
      AND source_piece_operation_id=$2 AND machine_id IS NULL AND status::text='TODO'
      AND (op.revision_id IS NULL OR EXISTS (SELECT 1 FROM public.of_revisions rev WHERE rev.id=op.revision_id AND rev.statut='ACTIVE'))`,[id,input.operation_id,posteId]);
    await preparationAudit(tx,audit,id,'production.preparation.manual-poste',{operation_id:input.operation_id,version_id:of.version_id,
      poste_id:posteId});
    return persistPreparationEvaluation(tx,id);
  });
}

/** Estimate preparation effort per route operation. This never marks a CNC program DONE. */
export async function repoPrepareOperationProgramming(id: number, input: z.infer<typeof operationProgrammingSchema>, audit: AuditContext) {
  return withRealtimeOutboxTransaction(await pool.connect(), async tx => {
    const of = await loadPreparationOrder(tx, id, true);
    assertPreparationMutable(of, input.expected_updated_at);
    if (of.technical_snapshot_sha256) throw new HttpError(409, 'PROGRAMMING_PREPARATION_FROZEN', 'La préparation de cet OF est déjà validée.');
    const evaluation = await evaluateOfPreparation(tx, id);
    const operation = evaluation.programming_operations.find(op => op.operation_id === input.operation_id);
    if (!of.version_id || !operation) throw new HttpError(422, 'PROGRAMMING_OPERATION_INVALID', 'Sélectionnez une opération de fraisage ou de tournage de cet OF.');
    if (operation.operation_hash !== input.operation_hash) throw new HttpError(409, 'PROGRAMMING_OPERATION_CHANGED', 'La gamme a changé. Actualisez avant de préparer la programmation.');
    const saved = {version_id: of.version_id, operation_hash: operation.operation_hash, estimated_hours: input.estimated_hours,
      mode: input.mode ?? 'REQUIRED', reason: input.reason,
      prepared_at: new Date().toISOString(), prepared_by: audit.user_id};
    await tx.query(`UPDATE public.ordres_fabrication SET updated_at=now(),updated_by=$2,
      technical_preparation=COALESCE(technical_preparation,'{}'::jsonb)||jsonb_build_object('operation_programming',
        COALESCE(technical_preparation->'operation_programming','{}'::jsonb)||jsonb_build_object($3::text,$4::jsonb)) WHERE id=$1`,
      [id,audit.user_id,input.operation_id,JSON.stringify(saved)]);
    await preparationAudit(tx,audit,id,'production.preparation.operation-programming.prepare',{operation_id:input.operation_id,...saved});
    return persistPreparationEvaluation(tx,id);
  });
}
export async function repoSynchronizePreparationChildren(
  id: number,
  expected: string,
  audit: AuditContext,
) {
  return withRealtimeOutboxTransaction(await pool.connect(), async (tx) => {
    const of = await loadPreparationOrder(tx, id, true);
    assertPreparationMutable(of, expected);
    if (of.technical_snapshot_sha256)
      throw new HttpError(
        409,
        "TECHNICAL_SNAPSHOT_FROZEN",
        "La structure de cet OF est figée.",
      );
    const children = await synchronizeDraftChildrenTx(tx, id, audit.user_id);
    await tx.query(
      "UPDATE public.ordres_fabrication SET updated_at=now(),updated_by=$2 WHERE id=$1",
      [id, audit.user_id],
    );
    await preparationAudit(
      tx,
      audit,
      id,
      "production.preparation.children.synchronize",
      { affected_of_ids: children },
    );
    return persistPreparationEvaluation(tx, id);
  });
}

export async function repoSaveProgrammingTask(
  id: number,
  input: {
    decisions?: Omit<PreparationDecisions, "programming">;
    expected_profile_version?: number;
    expected_updated_at: string;
    expected_task_updated_at?: string;
    assignee_id: number;
    estimated_hours: number;
    study_hours?: number;
    status: "TODO" | "DONE";
    progress_percent?: number;
    program_reference?: string;
  },
  audit: AuditContext,
) {
  return withRealtimeOutboxTransaction(await pool.connect(), async (tx) => {
    const of = await loadPreparationOrder(tx, id, true);
    if (!of.version_id)
      throw new HttpError(422, "VERSION_REQUIRED", "Sélectionnez un indice.");
    if (of.updated_at !== input.expected_updated_at)
      throw new HttpError(
        409,
        "CONCURRENT_MODIFICATION",
        "Le dossier a changé. Actualisez-le.",
      );
    await tx.query(
      "SELECT id FROM public.piece_technique_versions WHERE id=$1::uuid FOR UPDATE",
      [of.version_id],
    );
    const frozenProgramming = of.technical_snapshot?.preparation_decisions?.programming;
    const choice = of.technical_preparation?.execution_programming ?? frozenProgramming;
    const lateProgramming = Boolean(of.technical_snapshot_sha256 && !programmingDecisionDefined(frozenProgramming) && !programmingDecisionDefined(of.technical_preparation?.execution_programming));
    const ownTask = lateProgramming || Boolean(of.technical_preparation?.execution_programming);
    if (of.technical_snapshot_sha256) assertExecutionEvidenceMutable(of, input.expected_updated_at);
    const task = (
      await tx.query<{
        id: string;
        updated_at: string;
        status: string;
        assignee_id: number;
        estimated_hours: string;
        study_hours: string | null;
        program_reference: string | null;
        progress_percent: number;
      }>(
        `SELECT id::text,updated_at::text,status,assignee_id,estimated_hours,study_hours,program_reference,
          COALESCE((to_jsonb(piece_version_programming_tasks)->>'progress_percent')::int,CASE WHEN status='DONE' THEN 100 ELSE 0 END) AS progress_percent FROM public.piece_version_programming_tasks
         WHERE piece_technique_version_id=$1::uuid AND
           (CASE WHEN $3::boolean THEN of_id=$2::bigint WHEN $4::uuid IS NOT NULL THEN id=$4::uuid AND of_id IS NULL ELSE of_id IS NULL END) FOR UPDATE`,
        [of.version_id, id, ownTask, of.technical_snapshot_sha256 ? choice?.task_id ?? null : null],
      )
    ).rows[0];
    if (task?.updated_at !== input.expected_task_updated_at)
      throw new HttpError(
        409,
        "CONCURRENT_MODIFICATION",
        "La tâche a changé. Actualisez-la.",
      );
    // The planning engine consumes estimated_hours once. A study duration
    // describes part of that total and must survive legacy progress updates.
    const previousStudy = task?.study_hours == null ? null : Number(task.study_hours);
    const study = input.study_hours ?? previousStudy;
    if (!Number.isFinite(input.estimated_hours) || input.estimated_hours < 0.0005 ||
        (study !== null && (!Number.isFinite(study) || study < 0 || study > input.estimated_hours))) {
      throw new HttpError(422, 'PROGRAMMING_DURATION_INVALID',
        "Vérifiez les durées. Le temps d’étude doit être compris dans la charge totale prévue.");
    }
    const definitionChanged = task && (input.assignee_id !== task.assignee_id ||
      input.estimated_hours !== Number(task.estimated_hours) || study !== previousStudy);
    const progress=programmingProgress(input.status,input.progress_percent,task?.progress_percent??0);
    if (task?.status === 'DONE' && (input.progress_percent !== undefined || definitionChanged ||
        (input.program_reference !== undefined && task.program_reference !== input.program_reference))) {
      throw new HttpError(409, 'PROGRAMMING_ALREADY_COMPLETED', 'Ce programme est déjà réalisé. Son avancement reste à 100 %.');
    }
    const progressOnly=Boolean(task && input.progress_percent!==undefined && !input.decisions && !definitionChanged);
    if (lateProgramming) {
      assertExecutionEvidenceMutable(of, input.expected_updated_at);
      const started = (await tx.query<{started:boolean}>(`SELECT EXISTS(SELECT 1 FROM public.of_operations op
        CROSS JOIN LATERAL jsonb_array_elements(COALESCE(o.technical_snapshot->'operations','[]')) f
        WHERE op.of_id=o.id AND f->>'phase'=op.phase::text AND f->>'type_operation' IN ('FRAISAGE','TOURNAGE','REPRISE')
          AND (op.status::text IN ('RUNNING','DONE') OR EXISTS(SELECT 1 FROM public.production_quantity_declarations d WHERE d.operation_id=op.id))) AS started
        FROM public.ordres_fabrication o WHERE o.id=$1`, [id])).rows[0]?.started;
      if (started) throw new HttpError(409, 'PROGRAMMING_ALREADY_USED', 'Une opération d’usinage a déjà commencé. Créez une révision pour changer sa programmation.');
    }
    if (
      of.technical_snapshot_sha256 && !lateProgramming &&
      (choice?.mode !== 'TASK' || !task ||
        task.status === "DONE" ||
        (input.status !== "DONE" && !progressOnly) ||
        definitionChanged)
    )
      throw new HttpError(
        409,
        "PROGRAMMING_DEFINITION_FROZEN",
        "La définition est figée. Seule la réalisation de la tâche prévue peut être enregistrée.",
      );
    if (!of.technical_snapshot_sha256 && task && !progressOnly) {
      const referenced = (await tx.query<{used:boolean}>(`SELECT EXISTS(SELECT 1 FROM public.ordres_fabrication
        WHERE technical_snapshot_sha256 IS NOT NULL AND technical_snapshot->'preparation_decisions'->'programming'->>'task_id'=$1) AS used`, [task.id])).rows[0]?.used;
      if (referenced && (task.status === 'DONE' || input.status !== 'DONE' || definitionChanged))
        throw new HttpError(409, 'PROGRAMMING_DEFINITION_FROZEN', 'Cette programmation est déjà prévue dans un dossier validé. Seule sa réalisation peut être enregistrée.');
    }
    const user = (
      await tx.query(
        `SELECT u.id FROM public.users u WHERE u.id=$1 AND ${PROGRAMMING_ASSIGNEE_PREDICATE_SQL}`,
        [input.assignee_id],
      )
    ).rows[0];
    if (!user)
      throw new HttpError(
        422,
        "PROGRAMMER_REQUIRED",
        "Sélectionnez un responsable actif habilité à la programmation.",
      );
    const saved = (
      await tx.query<{ id: string }>(
        `INSERT INTO public.piece_version_programming_tasks(piece_technique_version_id,assignee_id,estimated_hours,status,program_reference,completed_at,completed_by,updated_by,of_id,progress_percent,study_hours)
      VALUES($1::uuid,$2,$3,$4,$5,CASE WHEN $4='DONE' THEN now() END,CASE WHEN $4='DONE' THEN $6::integer END,$6,$7,$8,$9)
      ON CONFLICT ${ownTask ? '(of_id) WHERE of_id IS NOT NULL' : '(piece_technique_version_id) WHERE of_id IS NULL'} DO UPDATE SET assignee_id=excluded.assignee_id,estimated_hours=excluded.estimated_hours,study_hours=excluded.study_hours,status=excluded.status,
       program_reference=excluded.program_reference,progress_percent=excluded.progress_percent,completed_at=excluded.completed_at,completed_by=excluded.completed_by,updated_by=excluded.updated_by,updated_at=now() RETURNING id::text`,
        [
          of.version_id,
          input.assignee_id,
          input.estimated_hours,
          input.status,
          input.program_reference ?? task?.program_reference ?? null,
          audit.user_id,
          ownTask ? id : null,
          progress,
          study,
        ],
      )
    ).rows[0];
    if (!of.technical_snapshot_sha256 && !progressOnly) {
      const profile = (
        await tx.query<{ version: number }>(
          "SELECT version FROM public.piece_version_preparation WHERE piece_technique_version_id=$1::uuid FOR UPDATE",
          [of.version_id],
        )
      ).rows[0];
      if (
        input.decisions &&
        (profile?.version ?? 0) !== input.expected_profile_version
      )
        throw new HttpError(
          409,
          "CONCURRENT_MODIFICATION",
          "Les choix de cet indice ont changé. Rechargez le dossier.",
        );
      await tx.query(
        `INSERT INTO public.piece_version_preparation(piece_technique_version_id,decisions,updated_by) VALUES($1::uuid,COALESCE($5::jsonb,'{}'::jsonb)||jsonb_build_object('programming',jsonb_build_object('mode','TASK','task_id',$2::text,'estimated_hours',$3::numeric)),$4)
        ON CONFLICT(piece_technique_version_id) DO UPDATE SET decisions=piece_version_preparation.decisions||excluded.decisions,version=piece_version_preparation.version+1,approved_source_hash=NULL,approved_at=NULL,approved_by=NULL,updated_by=$4,updated_at=now()`,
        [
          of.version_id,
          saved.id,
          input.estimated_hours,
          audit.user_id,
          input.decisions ? JSON.stringify(input.decisions) : null,
        ],
      );
      await invalidateCompatibleDrafts(
        tx,
        of.piece_technique_id,
        of.version_id,
        audit,
      );
    }
    if (ownTask) {
      await tx.query(`UPDATE public.ordres_fabrication SET
        technical_preparation=COALESCE(technical_preparation,'{}') || jsonb_build_object('execution_programming',
          jsonb_build_object('mode','TASK','task_id',$2::text,'estimated_hours',$3::numeric)),updated_at=now(),updated_by=$4 WHERE id=$1`,
        [id, saved.id, input.estimated_hours, audit.user_id]);
    }
    await preparationAudit(
      tx,
      audit,
      id,
      "production.preparation.programming.save",
      { task_id: saved.id, ...input, study_hours: study },
    );
    return persistPreparationEvaluation(tx, id);
  });
}

export async function repoImportPreparationPurchases(
  id: number,
  input: { expected_updated_at: string; source_version_id: string | null },
  audit: AuditContext,
) {
  return withRealtimeOutboxTransaction(await pool.connect(), async (tx) => {
    const of = await loadPreparationOrder(tx, id, true);
    assertPreparationMutable(of, input.expected_updated_at);
    if (!of.version_id || of.technical_snapshot_sha256)
      throw new HttpError(
        409,
        "PURCHASE_DEFINITION_FROZEN",
        "Sélectionnez une révision en préparation.",
      );
    const version = (
      await tx.query<{ statut: string }>(
        "SELECT statut FROM public.piece_technique_versions WHERE id=$1::uuid FOR UPDATE",
        [of.version_id],
      )
    ).rows[0];
    if (!version || !["BROUILLON", "EN_VALIDATION"].includes(version.statut))
      throw new HttpError(
        409,
        "PURCHASE_VERSION_LOCKED",
        "Créez une révision pour compléter les achats.",
      );
    if (input.source_version_id === of.version_id)
      throw new HttpError(
        422,
        "PURCHASE_SOURCE_INVALID",
        "Sélectionnez une autre révision source.",
      );
    const existing = (
      await tx.query(
        `SELECT id FROM public.pieces_techniques_achats WHERE piece_technique_version_id=$1::uuid LIMIT 1`,
        [of.version_id],
      )
    ).rows[0];
    if (existing)
      throw new HttpError(
        409,
        "PURCHASE_IMPORT_NOT_EMPTY",
        "Des achats existent déjà sur cette révision. Complétez les lignes existantes.",
      );
    const copied = await tx.query(
      `INSERT INTO public.pieces_techniques_achats(piece_technique_id,piece_technique_version_id,phase,nom,designation,article_id,alternative_article_ids,fournisseur_id,fournisseur_nom,quantite,quantite_pieces,pu_achat,unite_prix,type_achat,prix,tva_achat,total_achat_ht,total_achat_ttc,forfait_ht,minimum_facturation_ht)
      SELECT piece_technique_id,$2::uuid,phase,nom,designation,article_id,alternative_article_ids,fournisseur_id,fournisseur_nom,quantite,quantite_pieces,pu_achat,unite_prix,type_achat,prix,tva_achat,total_achat_ht,total_achat_ttc,forfait_ht,minimum_facturation_ht
      FROM public.pieces_techniques_achats WHERE piece_technique_id=$1::uuid AND piece_technique_version_id IS NOT DISTINCT FROM $3::uuid`,
      [of.piece_technique_id, of.version_id, input.source_version_id],
    );
    if (!copied.rowCount)
      throw new HttpError(
        422,
        "PURCHASE_SOURCE_EMPTY",
        "Aucun achat à reprendre dans cette source.",
      );
    await preparationAudit(
      tx,
      audit,
      id,
      "production.preparation.purchases.import",
      {
        source_version_id: input.source_version_id,
        target_version_id: of.version_id,
        count: copied.rowCount,
      },
    );
    return persistPreparationEvaluation(tx, id);
  });
}
