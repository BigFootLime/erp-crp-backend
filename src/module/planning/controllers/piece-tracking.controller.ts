import type { RequestHandler } from "express";
import { asyncHandler } from "../../../utils/asyncHandler";
import { getPieceTrack, searchPieceTracks, trackingAccess } from "../services/piece-tracking.service";
import { pieceSearchSchema, pieceSelectionSchema } from "../validators/piece-tracking.validators";

export const searchTrackedPieces: RequestHandler = asyncHandler(async (req, res) => {
  const input = pieceSearchSchema.parse(req.query);
  res.setHeader("Cache-Control", "no-store");
  res.json(await searchPieceTracks(input, await trackingAccess(req.user!.id)));
});

export const readTrackedPiece: RequestHandler = asyncHandler(async (req, res) => {
  const input = pieceSelectionSchema.parse({ ...req.query, lineId: req.params.lineId });
  res.setHeader("Cache-Control", "no-store");
  res.json(await getPieceTrack(input, await trackingAccess(req.user!.id)));
});
