import pool from "../../../config/database";
import { HttpError } from "../../../utils/httpError";
import { resolveAccessProfile } from "../../access-control/services/access-control.service";
import type { PieceTrackingDetail, PieceTrackingResults } from "../types/piece-tracking.types";
import type { PieceSearch, PieceSelection } from "../validators/piece-tracking.validators";
import {
  readLineDates, readLineDispatch, readLineStock, readLineWork, readOpenLine,
  readWorkMaterials, readWorkOperations, searchOpenLines,
} from "../repository/piece-tracking.repository";

type TrackingAccess = { orders: boolean; dispatch: boolean; stock: boolean };

export async function trackingAccess(userId: number): Promise<TrackingAccess> {
  const profile = await resolveAccessProfile(userId);
  const allowed = (key: string) => Boolean(profile && (profile.is_superadmin ||
    profile.modules.some(module => module.module_key === key && module.allowed)));
  if (!allowed("planning")) throw new HttpError(403, "PIECE_TRACKING_DENIED", "Le planning n’est pas accessible à ce compte.");
  return { orders: allowed("commandes-clients"), dispatch: allowed("livraisons"), stock: allowed("stock") };
}

const PAGE_SIZE = 20;
export async function searchPieceTracks({ q, page }: PieceSearch, access: TrackingAccess): Promise<PieceTrackingResults> {
  const exact = q.toLowerCase();
  const pattern = "%" + exact.replace(/[\\%_]/g, "\\$&") + "%";
  const lines = await searchOpenLines(pattern, access.orders, exact, PAGE_SIZE + 1, (page - 1) * PAGE_SIZE);
  return { lines: lines.slice(0, PAGE_SIZE), more: lines.length > PAGE_SIZE };
}

function unavailable() {
  return new HttpError(404, "PIECE_NO_LONGER_OPEN", "Cette ligne n’est plus en cours. Actualisez la recherche.");
}

// Select a work order only among the line's live executions. All markers are
// from one read-only snapshot, including the stock balance and dispatch totals.
export async function getPieceTrack(input: PieceSelection, access: TrackingAccess): Promise<PieceTrackingDetail> {
  const tx = await pool.connect();
  try {
    await tx.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const line = await readOpenLine(tx, input.lineId, access.orders);
    if (!line) throw unavailable();
    const works = await readLineWork(tx, line.lineId);
    const work = input.ofId == null ? works.find(w => w.parentId === null) ?? works[0] ?? null :
      works.find(w => w.id === input.ofId) ?? null;
    if (input.ofId != null && !work) throw unavailable();
    const operations = work ? await readWorkOperations(tx, work.id) : [];
    const material = work ? await readWorkMaterials(tx, work.id) : null;
    const stock = await readLineStock(tx, line.lineId, work, access.stock);
    const shipments = await readLineDispatch(tx, line.lineId, access.dispatch);
    const deadlines = await readLineDates(tx, line.lineId);
    await tx.query("COMMIT");
    return { line, works, work, operations, material, stock, shipments, deadlines, checkedAt: new Date().toISOString() };
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally {
    tx.release();
  }
}
