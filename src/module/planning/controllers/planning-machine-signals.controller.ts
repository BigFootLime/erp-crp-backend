import type { RequestHandler } from "express";
import { asyncHandler } from "../../../utils/asyncHandler";
import { companyContextForRequest } from "../../entreprises/runtime/company-runtime.middleware";
import { readPlanningMachineSignals } from "../services/planning-machine-signals";

export const centralMachineSignals: RequestHandler = asyncHandler(async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (process.env.CERP_CPULSE_ENABLED !== "true") {
    res.json({ status: "disabled", signals: [] });
    return;
  }
  const context = companyContextForRequest(req);
  const authorization = req.get("Authorization");
  if (!context || !authorization) {
    res.json({ status: "denied", signals: [] });
    return;
  }
  const abort = new AbortController();
  const onClose = () => { if (!res.writableEnded) abort.abort(); };
  res.on("close", onClose);
  try {
    const park = await readPlanningMachineSignals({
      authorization, company: context.company_id, database: context.environment,
    }, abort.signal);
    if (!abort.signal.aborted) res.json(park);
  } finally {
    res.off("close", onClose);
  }
});
