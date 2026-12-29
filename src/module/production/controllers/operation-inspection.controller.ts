import { asyncHandler } from "../../../utils/asyncHandler";
import { HttpError } from "../../../utils/httpError";
import { stationDossierParamsSchema } from "../validators/station.validators";
import { resolveOperationInspection, resolveOperationFiles } from "../services/operation-inspection.service";

export const operationInspection = (stationRoute: boolean) => asyncHandler(async (req,res) => {
  const {ofId,operationId} = stationDossierParamsSchema.parse(req.params);
  if (stationRoute && !req.station) throw new HttpError(401,"STATION_SESSION_REQUIRED","Identifiez-vous sur la tablette.");
  const match=await resolveOperationInspection(ofId,operationId,req.user,stationRoute ? req.station ?? null : null);
  res.setHeader("Cache-Control","private, no-store");
  res.json(match);
});


export const operationFiles = asyncHandler(async (req,res) => {
  const {ofId,operationId}=stationDossierParamsSchema.parse(req.params);
  const documents=await resolveOperationFiles(ofId,operationId,req.user);
  res.setHeader("Cache-Control","private, no-store");
  res.json(documents);
});
