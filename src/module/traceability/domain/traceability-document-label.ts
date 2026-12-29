// Use the recorded evidence class as well as the OF link. Never echo a
// filename or an arbitrary role in a graph, search result or export.
export function documentLabel(
  row: { kind?:unknown; link_role?:unknown; class_key?:unknown },
  classLabel: string | null, splitProof: boolean,
): string {
  if (row.link_role === "AUTHORITATIVE_PDF") return "PDF officiel"
  if (row.link_role === "CREATION_SNAPSHOT") return "Archive de création"
  if (row.kind === "of") {
    if (row.class_key === "RELEVE_CONTROLE" && row.link_role === "RELEVE_CONTROLE_REALISE") {
      return splitProof ? "Autocontrôle de séparation" : "Autocontrôle rempli"
    }
    if (row.class_key === "RELEVE_CONTROLE" && row.link_role === "RELEVE_VALEURS") return "Relevé de valeurs"
    if (row.class_key === "CERTIF_MATIERE" && row.link_role === "CERTIFICAT_MATIERE") return "Certificat matière"
    if (row.class_key === "RECEPTION_DOC" && row.link_role === "CERTIFICAT_TRAITEMENT") return "Certificat de traitement"
  }
  return classLabel || "Document"
}
