import { AsyncLocalStorage } from "node:async_hooks";

export const PDF_CHARTER_SUFFIX = "+module-v2";
const PREVIOUS_PDF_CHARTER_SUFFIX = "+module-v1";
export type PdfCharter = "module-v1" | "module-v2";
export type PdfModule = "commerce" | "production" | "qualite" | "stock" | "outillage" | "systeme";
export const PDF_MODULE_ACCENTS: Readonly<Record<PdfModule, string>> = {
  commerce: "#2563EB", production: "#0F766E", qualite: "#B45309",
  stock: "#6D28D9", outillage: "#C1121F", systeme: "#4B5560",
};
export const PDF_MODULE_TINTS: Readonly<Record<PdfModule, string>> = {
  commerce: "#EDF4FF", production: "#E6F5F1", qualite: "#FFF3DE",
  stock: "#F2EDFF", outillage: "#FFF0F1", systeme: "#F0F3F6",
};
type PdfPresentation = { legacy: boolean; module: PdfModule; archiveCharter?: PdfCharter };
const presentation = new AsyncLocalStorage<PdfPresentation>();

export function pdfModuleForEntity(entity: string): PdfModule {
  if (["ordre-fabrication","piece-technique","piece-technique-version"].includes(entity)) return "production";
  if (entity === "stock-article") return "stock";
  if (["qualite","asbuilt"].includes(entity)) return "qualite";
  if (entity === "outillage") return "outillage";
  if (["project-office","temps-deplacements"].includes(entity)) return "systeme";
  return "commerce";
}

export function pdfModuleForDocument(type: string): PdfModule {
  const key = type.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  if (/qualite|conformite|as.built|autocontrole|controle|lot/.test(key)) return "qualite";
  if (/fabrication|technique|piece|suiveuse|production|preparation/.test(key)) return "production";
  if (/stock|article|conditionnement/.test(key)) return "stock";
  if (/outil/.test(key)) return "outillage";
  if (/projet|statut|paie|temps|rapport/.test(key)) return "systeme";
  return "commerce";
}

/** Producers receive the business renderer version, never the print edition. */
function charterSuffix(value: string): string {
  if (value.endsWith(PDF_CHARTER_SUFFIX)) return PDF_CHARTER_SUFFIX;
  if (value.endsWith(PREVIOUS_PDF_CHARTER_SUFFIX)) return PREVIOUS_PDF_CHARTER_SUFFIX;
  return "";
}

export function basePdfRenderVersion(value: string): string {
  return value.slice(0, value.length - charterSuffix(value).length);
}
export function modulePdfRenderVersion(value: string): string {
  const result = charterSuffix(value) ? value : value + PDF_CHARTER_SUFFIX;
  if (result.length > 64) throw new Error("PDF_RENDER_VERSION_TOO_LONG");
  return result;
}
export function withArchivePdfPresentation<T>(entity: string, renderVersion: string, render: () => T): T {
  const suffix = charterSuffix(renderVersion);
  const module = pdfModuleForEntity(entity);
  if (!suffix) return presentation.run({ legacy: true, module }, render);
  const archiveCharter = suffix === PDF_CHARTER_SUFFIX ? "module-v2" : "module-v1";
  return presentation.run({ legacy: false, module, archiveCharter }, render);
}
export function currentPdfPresentation(type: string, explicitModule?: PdfModule): PdfPresentation {
  const active = presentation.getStore();
  return active ?? { legacy: false, module: explicitModule ?? pdfModuleForDocument(type) };
}
