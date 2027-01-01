import type { PoolClient } from "pg";
import pool from "../../../config/database";
import { readMaterialCoverageTx } from "../../production/repository/of-material.repository";
import { readMaterialReservationAvailabilityTx } from "../../production/repository/material-reservation-availability.repository";
import { materialWorkflowEnabled } from "../../production/repository/of-dossier.repository";
import { readSharedBlankSummary } from "../../production/repository/shared-blank.repository";
import { assertMaterialOriginLimit } from "../../production/domain/of-material-policy";
import { HttpError } from "../../../utils/httpError";
import { trackingDates, trackingLines, trackingShipments } from "./piece-tracking-orders.sql";
import { trackingOperations, trackingStock, trackingWorks } from "./piece-tracking-production.sql";
import type { PieceTrackingDetail, TrackedDispatch, TrackedLine, TrackedOperation, TrackedStock, TrackedWork } from "../types/piece-tracking.types";

export async function searchOpenLines(pattern: string, orders: boolean, exact: string, limit: number, offset: number) {
  return (await pool.query<TrackedLine>(trackingLines(false), [pattern, orders, exact, limit, offset])).rows;
}

export async function readOpenLine(tx: PoolClient, line: number, orders: boolean) {
  return (await tx.query<TrackedLine>(trackingLines(true), [null, orders, line])).rows[0];
}

export async function readLineWork(tx: PoolClient, line: number) {
  return (await tx.query<TrackedWork>(trackingWorks, [line])).rows;
}

export async function readLineDispatch(tx: PoolClient, line: number, viewDispatch: boolean) {
  return (await tx.query<TrackedDispatch>(trackingShipments, [line, viewDispatch])).rows;
}

export async function readLineDates(tx: PoolClient, line: number) {
  return (await tx.query<PieceTrackingDetail["deadlines"][number]>(trackingDates, [line])).rows;
}

export async function readLineStock(tx: PoolClient, line: number, work: TrackedWork | null, viewStock: boolean) {
  const values = [line, work?.id ?? null, viewStock, work?.parentId == null];
  return (await tx.query<TrackedStock>(trackingStock, values)).rows;
}

export async function readWorkOperations(tx: PoolClient, work: number) {
  return (await tx.query<TrackedOperation>(trackingOperations, [work])).rows;
}

export async function readWorkMaterials(tx: PoolClient, workId: number) {
  if (!await materialWorkflowEnabled(tx)) return null;
  const shared = await readSharedBlankSummary(tx, workId);
  const coverage = await readMaterialCoverageTx(tx, workId);
  const availability = await readMaterialReservationAvailabilityTx(tx, coverage);
  let review = coverage.previousNeeds.length > 0;
  try {
    assertMaterialOriginLimit(coverage.originPolicy, []);
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) throw error;
    review = true;
  }
  return {
    review,
    ...(shared ? { shared } : {}),
    needs: coverage.needs.map(need => {
      const current = availability.get(need.key);
      return {
        name: need.designation, unit: need.unit?.trim() || 'unité à préciser', required: need.required, consumed: need.consumed,
        usable: current?.usable ?? 0, customer: need.supplyMode === "CUSTOMER",
        blocked: !need.unit?.trim() || need.blockers.length > 0 || Boolean(current?.blockers.length),
      };
    }),
  };
}
