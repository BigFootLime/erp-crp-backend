import { asyncHandler } from "../../../utils/asyncHandler"
import { readTabletRelease } from "../services/tablet-release.service"

export const getTabletRelease = asyncHandler(async (_req, res) => {
  res.setHeader("Cache-Control", "no-store")
  try {
    res.json(await readTabletRelease())
  } catch {
    res.status(503).json({
      code: "TABLET_RELEASE_UNAVAILABLE",
      message: "La version publiée de CERP Tablette ne peut pas être vérifiée pour le moment.",
    })
  }
})
