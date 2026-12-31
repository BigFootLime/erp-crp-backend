import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { errorReportSchema } from "../validators/notifications.validators";

describe("signalements CERP", () => {
  const valid = { reportId:randomUUID(), kind:"ERROR", module:"Stock", screen:"Mouvements de stock", tab:"Retour matière", message:"Mesure différente" };
  it("n’accepte aucun destinataire, lien ou contenu supplémentaire fourni par le navigateur", () => {
    for (const field of ["user_id","email","recipients","action_url","files","stack","headers","path","payload"]) {
      expect(errorReportSchema.safeParse({...valid,[field]:"interdit"}).success).toBe(false);
    }
    expect(errorReportSchema.safeParse({...valid,kind:"MISSING_PLAN"}).success).toBe(false);
    expect(errorReportSchema.safeParse({...valid,message:"x".repeat(701)}).success).toBe(false);
    expect(errorReportSchema.safeParse({...valid,ofNumber:"OF-2?pin=4321"}).success).toBe(false);
  });
  it("sépare la référence HTTP du texte libre sans ouvrir le filtre des secrets", () => {
    const requestId = randomUUID();
    const data = errorReportSchema.parse({...valid, requestId, message:"Panne au chargement " + randomUUID()});
    expect(data.requestId).toBe(requestId);
    expect(data.message).toBe("Panne au chargement [donnée masquée]");
    for (const other of ["abc", "PIN 457821", "https://example.invalid", requestId + "\n", "00000000-0000-0000-0000-000000000000"]) {
      expect(errorReportSchema.safeParse({...valid,requestId:other}).success).toBe(false);
    }
    expect(errorReportSchema.safeParse({...valid,kind:"MISSING_PLAN",ofId:42,requestId}).success).toBe(false);
  });
  it("retire les données de connexion, les adresses et les paramètres même sur un appel direct", () => {
    const data = errorReportSchema.parse({...valid, screen:"Découpe ?code=QWERTY",
      message:"Erreur contact@example.invalid https://example.invalid/path?secret=XYZ PIN 658712\nCookie: abcde\n  at fn(secret.js:15)\nBlocage au poste",
    });
    expect(data.message).toMatch(/Erreur.*Blocage au poste/);
    expect(JSON.stringify(data)).not.toMatch(/XYZ|secret|example|658712|abcde|QWERTY/);
  });
});
