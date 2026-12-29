import { normalizeProgramNumber } from "../../methodes/domain/methodes-policy"
import type { TimeOrigin } from "../domain/operation-time-origin"
import type { PoolClient } from "pg"
import { HttpError } from "../../../utils/httpError"
import type { PackagingPolicy } from "../../stock/domain/finished-packaging"
import type { ControlOptions } from "../validators/gammes.validators"

// Keep the published routing immutable. Select the piece-specific workshop
// settings on reads only. Only the server-calculated fields below can override
// a routing row. Identity, phase, resources, rates and article stay canonical.
export function pieceOperationSource(alias: "op" | "pto" | "o") {
  return `public.pieces_techniques_operations ${alias}_source
    LEFT JOIN public.workshop_operation_settings ${alias}_workshop
      ON ${alias}_workshop.piece_operation_id = ${alias}_source.id
    CROSS JOIN LATERAL jsonb_populate_record(${alias}_source,
      COALESCE(${alias}_workshop.settings->'values','{}'::jsonb)) ${alias}`
}

export function operationPackagingSql(alias: "op" | "pto" | "o") {
  return `CASE WHEN ${alias}.type_operation='EMBALLAGE'
      AND ${alias}_workshop.settings ? 'packaging_policy'
    THEN jsonb_build_object('packaging_policy', ${alias}_workshop.settings->'packaging_policy')
    ELSE '{}'::jsonb END`
}


// Preserve each reference separately. The first programme remains the canonical
// CNC reference. A one-off programme has its own field and is never substituted.
export function operationProgramsSql(alias: "op" | "pto" | "o") {
  return `CASE WHEN ${alias}_workshop.settings ? 'programmes_complementaires'
    THEN jsonb_build_object('programmes_complementaires', ${alias}_workshop.settings->'programmes_complementaires')
    ELSE '{}'::jsonb END`
}

export function operationTimeOriginSql(alias: "op" | "pto" | "o") {
  return `CASE WHEN jsonb_typeof(${alias}_workshop.settings->'origine_temps') = 'string'
    THEN jsonb_build_object('origine_temps', ${alias}_workshop.settings->'origine_temps')
    ELSE '{}'::jsonb END`
}

export async function saveDraftTimeOrigin(tx: PoolClient, id: string, value: TimeOrigin | null | undefined, userId: number) {
  if (value === undefined) return
  if (value === null) {
    await tx.query(`UPDATE public.workshop_operation_settings
      SET settings = settings-'origine_temps', reason='Origine des temps retirée', updated_by=$2, updated_at=clock_timestamp()
      WHERE piece_operation_id=$1 AND settings ? 'origine_temps'`, [id, userId])
    return
  }
  await tx.query(`INSERT INTO public.workshop_operation_settings AS existing(piece_operation_id,settings,reason,updated_by)
    VALUES($1,jsonb_build_object('origine_temps',$2::text),'Origine des temps de la gamme',$3)
    ON CONFLICT(piece_operation_id) DO UPDATE SET settings=existing.settings||EXCLUDED.settings,
      reason=EXCLUDED.reason, updated_by=EXCLUDED.updated_by, updated_at=clock_timestamp()`, [id, value, userId])
}

export function additionalPrograms(primary: string | null, programs: string[]): string[] {
  const values = programs.map(normalizeProgramNumber)
  if (values.length > 19 || values.some(value => !value))
    throw new HttpError(422, "PROGRAM_NUMBER_INVALID", "Renseignez chaque programme ou retirez la ligne vide.")
  if (values.length && !primary)
    throw new HttpError(422, "PROGRAM_NUMBER_REQUIRED", "Renseignez d’abord le premier programme.")
  if (new Set([primary, ...values]).size !== values.length + 1)
    throw new HttpError(422, "PROGRAM_NUMBER_DUPLICATE", "Chaque programme doit avoir un numéro différent.")
  return values as string[]
}

export async function saveDraftPrograms(tx: PoolClient, id: string, primary: string | null,
  type: string | null, programs: string[] | undefined, userId: number, changingReference = false) {
  if (programs === undefined) {
    if (!changingReference) return
    const saved = await tx.query<{ programs: string[] }>(`
      SELECT settings->'programmes_complementaires' AS programs
      FROM public.workshop_operation_settings
      WHERE piece_operation_id=$1 AND settings ? 'programmes_complementaires' FOR UPDATE`, [id])
    if (!saved.rows.length) return
    programs = saved.rows[0].programs
  }
  if (programs.length && !["FRAISAGE","TOURNAGE","REPRISE","DECOUPE","USINAGE"].includes(type ?? ""))
    throw new HttpError(422, "PROGRAM_OPERATION_REQUIRED", "Seule une phase machine peut recevoir des programmes complémentaires.")
  const refs = additionalPrograms(primary, programs)
  if (refs.length === 0) {
    await tx.query(`UPDATE public.workshop_operation_settings SET settings=settings-'programmes_complementaires',
      updated_by=$2, updated_at=clock_timestamp()
      WHERE piece_operation_id=$1 AND settings ? 'programmes_complementaires'`, [id, userId])
    return
  }
  await tx.query(`INSERT INTO public.workshop_operation_settings AS existing(piece_operation_id,settings,reason,updated_by)
    VALUES($1,jsonb_build_object('programmes_complementaires',$2::jsonb),'Programmes machine de la gamme',$3)
    ON CONFLICT(piece_operation_id) DO UPDATE SET settings=existing.settings||EXCLUDED.settings,
      updated_by=EXCLUDED.updated_by,updated_at=clock_timestamp()`, [id, JSON.stringify(refs), userId])
}

export const defaultControlOptions: ControlOptions = { visual: true, self_inspection_sheet: false }

export async function saveDraftControlOptions(tx: PoolClient, id: string, type: string | null,
  options: ControlOptions | undefined, userId: number) {
  if (options === undefined) return
  if (type !== "CONTROLE") {
    throw new HttpError(422, "CONTROL_OPERATION_REQUIRED", "Ces choix s’appliquent à une phase Contrôle.")
  }
  await tx.query(`INSERT INTO public.workshop_operation_settings AS existing(piece_operation_id,settings,reason,updated_by)
    VALUES($1::uuid,jsonb_build_object('control_options',$2::jsonb),'Consignes de contrôle de la gamme',$3)
    ON CONFLICT(piece_operation_id) DO UPDATE SET settings=existing.settings || EXCLUDED.settings,
      updated_by=EXCLUDED.updated_by,updated_at=clock_timestamp()`, [id, JSON.stringify(options), userId])
}

// A draft sets only its bag size. It must not freeze its other fields.
export async function saveDraftPackaging(tx: PoolClient, id:string, type:string|null,
  policy:PackagingPolicy|null|undefined, userId:number) {
  if (policy === undefined && type === "EMBALLAGE") return
  if (policy && type !== "EMBALLAGE")
    throw new HttpError(422,"PACKAGING_OPERATION_REQUIRED","La quantité par lot concerne la phase d’emballage.")
  if (!policy) {
    if (policy !== undefined || type !== 'EMBALLAGE') await tx.query(`UPDATE public.workshop_operation_settings
      SET settings = settings - 'packaging_policy', updated_by=$2, updated_at=clock_timestamp()
      WHERE piece_operation_id=$1::uuid AND settings ? 'packaging_policy'`,[id,userId])
    return
  }
  await tx.query(`INSERT INTO public.workshop_operation_settings AS existing(piece_operation_id,settings,reason,updated_by)
    VALUES($1::uuid,$2::jsonb,'Conditionnement de la pièce en préparation',$3)
    ON CONFLICT (piece_operation_id) DO UPDATE SET settings=existing.settings || EXCLUDED.settings,updated_at=clock_timestamp(),updated_by=EXCLUDED.updated_by`,
    [id,JSON.stringify({packaging_policy:policy}),userId])
}
