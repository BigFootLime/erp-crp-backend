import { describe,expect,it } from "vitest"
import { documentLabel } from "./traceability-document-label"

describe("Preuves de l’OF",()=>{
  it.each([
    ["RELEVE_CONTROLE","RELEVE_CONTROLE_REALISE","Autocontrôle rempli"],
    ["RELEVE_CONTROLE","RELEVE_VALEURS","Relevé de valeurs"],
    ["RECEPTION_DOC","CERTIFICAT_TRAITEMENT","Certificat de traitement"],
    ["CERTIF_MATIERE","CERTIFICAT_MATIERE","Certificat matière"],
  ])("%s · %s", (class_key,link_role,label)=>{
    const row={class_key,link_role,kind:"of"}
    expect(documentLabel(row,"Pièce jointe",false)).toBe(label)
    expect(documentLabel({...row,class_key:"OF_PHOTO"},"Photo",false)).toBe("Photo")
    expect(documentLabel({...row,kind:"commande"},"Commande",false)).toBe("Commande")
    expect(documentLabel({...row,link_role:"nom confidentiel"},null,false)).toBe("Document")
  })
  it("réserve la preuve de séparation au relevé figé",()=>{
    expect(documentLabel({kind:"of",class_key:"RELEVE_CONTROLE",link_role:"RELEVE_CONTROLE_REALISE"},null,true)).toBe("Autocontrôle de séparation")
  })
})
