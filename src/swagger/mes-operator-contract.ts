type Schema = Record<string, unknown>;
const text = { type: "string" };
const uuid = { ...text, format: "uuid" };
const positiveId = { type: "integer", minimum: 1 };
const length = { type: "number", maximum: 1e9, minimum: 0.001, multipleOf: 0.001 };
const code = { ...text, minLength: 1, maxLength: 120 };
const object = (properties: Schema, required = Object.keys(properties)) => ({type:"object",additionalProperties:false,...(required.length?{required}:{}),properties});
const json = (schema: Schema) => ({ "application/json": { schema } });
const response = (description:string, schema:Schema) => ({ description, content:json(schema) });
const authErrors = {
  "400": { $ref: "#/components/responses/BadRequest" },
  "401": { $ref: "#/components/responses/Unauthenticated" },
  "403": { $ref: "#/components/responses/Forbidden" },
};
const barErrors = {
  ...authErrors,
  "404": { description:"Barre inconnue, soldée ou inaccessible." },
  "409": { description:"Barre réservée, trop courte, bloquée par la qualité ou modifiée." },
};

export function mesOperatorOperation(key:string, operation: Schema) {
  if (key === "post /production/station/scan") {
    const flag = {type:"boolean"};
    const choice = object({operation_id:uuid,phase:{type:"integer"},designation:text,status:text,
      work_center:{...text,nullable:true},on_this_machine:flag,available_quantity:{type:"number",minimum:0,nullable:true},
      quantity_unit:{...text,enum:["blank","piece"]},can_start:{...flag,nullable:true}});
    return {...operation,summary:"Retrouver un OF et ses phases sur la tablette",
      description:"Session de poste active. Sur tablette fixe, seules les phases planifiées sur sa machine sont proposées. Le scan ne démarre aucun pointage. La quantité est nulle au sens SQL si aucune mesure fiable n’est disponible.",
      requestBody:{required:true,content:json(object({code:{...text,minLength:1,maxLength:200},choose_phase:flag,material_only:flag},["code"]))},
      responses:{...authErrors,"404":{description:"OF non reconnu sur ce poste."},"409":{description:"Phase à préciser, indisponible ou modifiée."},
        "200":response("Phase reconnue ou choix de phase.",object({of_id:positiveId,of_numero:text,
          operation_id:{...uuid,nullable:true},phase:{type:"integer",nullable:true},choices:{type:"array",items:choice}},
          ["of_id","of_numero","operation_id","phase"]))}};
  }
  if (key === "get /production/postes/operation-types") {
    const poste={...object({id:uuid,code,label:text}),nullable:true};
    const routes={type:"array",items:object({type:code,label:text,poste})};
    return {...operation,summary:"Voir le poste habituel de chaque type d’opération manuelle",
      description:"Seuls les postes autonomes actifs sont éligibles. Pour modifier ce réglage, transmettre workstation_assignment avec le type, expected_poste_id et expected_updated_at lors de la création ou modification du poste. La configuration ERP et une authentification forte récente sont requises pour l’affectation.",
      responses:{...authErrors,"200":response("Affectations et version relues.",object({routes,expected_updated_at:{...text,nullable:true}}))}};
  }
  if (key === "get /production/ofs/{ofId}/operations/{operationId}/inspection" ||
      key === "get /production/station/dossier/{ofId}/{operationId}/inspection" ||
      key === "get /production/ofs/{ofId}/operations/{operationId}/documents") {
    const common={id:uuid,version_id:uuid,mime_type:text,original_name:text,sha256:{...text,pattern:"^[a-fA-F0-9]{64}$"}};
    const list=key.endsWith("documents");
    const result=list ?
      {files:{type:"array",items:object({...common,version_number:positiveId,role:text})}} :
      {file:object({...common,source:{type:"string",enum:["IMPORTED","GENERATED"]}})};
    return {...operation,summary:list ? "Consulter les références des documents de la phase" : "Identifier la fiche d’autocontrôle applicable à une phase",
      description:"L’opération doit appartenir à la révision active de cet OF. Le contenu est consulté séparément avec les droits de lecture du document. La route tablette exige une session du même opérateur.",
      parameters:[{in:"path",name:"ofId",required:true,schema:positiveId},{in:"path",name:"operationId",required:true,schema:uuid}],
      responses:{...authErrors,"404":{description:"OF ou phase indisponible."},
        ...(!list && {"409":{description:"Fiche absente, périmée ou ambiguë."}}),
        "200":response("Références et empreintes des fichiers visés.",object({of_id:positiveId,operation_id:uuid,...result}))}};
  }
  if (key === "get /margins/{scopeType}/{scopeRef}/snapshots" || key === "post /margins/{scopeType}/{scopeRef}/snapshots") {
    return {...operation,description:key.startsWith("get") ?
      "Pour un OF, view=review et basis=ACTUAL retournent les relevés de coûts. as_of (AAAA-MM-JJ) filtre leur date de référence. Les pointages ouverts et entrées de stock restent identifiables." :
      "Pour le coût réel d’un OF, fournir ensemble idempotency_key (UUID v4) et expected_calculation_hash (SHA-256) pour conserver le calcul relu. Une réponse perdue se reprend à l’identique. Un calcul modifié ou une autre requête avec la même clé renvoie 409."};
  }
  if (key === "post /asbuilt/lots/{lotId}/generate") {
    const input = object({
      signataire_user_id: positiveId,
      commentaire: { ...text, maxLength: 2000 },
      idempotency_key: uuid,
    }, []);
    const result = object({
      asbuilt_version_id: uuid,
      version: positiveId,
      pdf_document_id: uuid,
      publication_pending: { type: "boolean" },
    }, ["asbuilt_version_id","version","pdf_document_id"]);
    return {
      ...operation, summary:"Générer le dossier PDF d’un lot",
      description:"Pour reprendre une demande interrompue, conserver la clé, le lot, le compte, le signataire et le commentaire. Si publication_pending vaut true, rouvrir cette version pour terminer la publication.",
      requestBody:{ required:false, content:json(input) },
      responses:{...authErrors,
        "201": response("Version enregistrée ou déjà créée.",result),
        "404": { description:"Lot inconnu." },
        "409": { description:"Demande différente sous la même clé ou version révoquée." },
        "503": { description:"Création à vérifier dans les versions du lot." },
      },
    };
  }
  if (key === "get /outils/destinations") {
    const choice = object({ value:text, code:text, label:{...text,nullable:true} });
    return {
      ...operation, summary:"Chercher une machine ou une affaire pour l’outillage",
      description:"Le compte doit avoir accès à la destination. Le mode historique recherche les références enregistrées lors des mouvements, y compris les affaires closes.",
      parameters:[
        {in:"query", name:"kind", required:true, schema:{...text,enum:["machine","affaire"]}},
        {in:"query", name:"q", schema:{...text,maxLength:100}},
        {in:"query", name:"history", schema:{type:"boolean",default:false}},
      ],
      responses:{...authErrors,"200":response("Destinations accessibles.",object({items:{type:"array",items:choice}}))},
    };
  }
  if (key === "get /outils/movement-journal") {
    const optionalText = { ...text, nullable:true };
    const movement = object({
      id_mouvement:positiveId, id_outil:positiveId, designation:text, reference:text,
      quantite:{type:"number"}, type_mouvement:text, date_mouvement:text, utilisateur:optionalText,
      reason:optionalText, source:optionalText, machine_id:{...uuid,nullable:true}, machine_code:optionalText,
      affaire_id:optionalText, affaire_numero:optionalText, of_id:optionalText, of_numero:optionalText,
      from_allocation:{type:"boolean"},
    });
    const bounded = {...positiveId,maximum:2147483647};
    const filters = {
      id_outil:bounded, affaire_id:{...positiveId,maximum:Number.MAX_SAFE_INTEGER},
      machine_id:uuid, before:bounded, limit:{...positiveId,maximum:100,default:30},
    };
    return {
      ...operation, summary:"Lire le journal du stock d’outils",
      description:"Les mouvements les plus récents arrivent en premier. Reprendre le curseur before pour la page suivante. Les liens machine, affaire et OF dépendent des modules autorisés.",
      parameters:Object.entries(filters).map(([name,schema]) => ({in:"query",name,schema})),
      responses:{...authErrors,"200":response("Mouvements et curseur de reprise.",object({
        items:{type:"array",items:movement}, before:{...bounded,nullable:true},
      }))},
    };
  }
  if (["post /outils/sortie","post /outils/retour","post /outils/scan/sortie","post /outils/scan/entree"].includes(key)) {
    const scan = key.includes("/scan/");
    const target = {
      affaire_id:{...positiveId,maximum:Number.MAX_SAFE_INTEGER}, machine_id:{...uuid,nullable:true},
      idempotency_key:uuid, reason:text, note:text,
    };
    const input = scan
      ? object({ ...target, barcode:text, quantity:{...positiveId,default:1},
          ...(key.endsWith("entree")?{prix:{type:"number",minimum:0},id_fournisseur:positiveId}:{}) }, ["barcode"])
      : object({ ...target,id:positiveId,quantity:positiveId },["id","quantity"]);
    const output = object({success:{type:"boolean"}, message:text,
      ...(scan ? {id_outil:positiveId,reference_fabricant:text,quantite:positiveId}:{}),
    });
    return {
      ...operation, summary:key.endsWith("sortie") ? "Sortir un outil du stock" : "Entrer un outil en stock",
      description:"Une clé UUID protège la confirmation contre le double enregistrement. Si elle figure dans le corps et dans l’en-tête, les deux valeurs doivent être identiques. Une sortie respecte les réservations. Les destinations sont facultatives.",
      parameters:[{in:"header",name:"Idempotency-Key",schema:uuid}],
      requestBody:{required:true,content:json(input)},
      responses:{...authErrors,"200":response("Mouvement confirmé ou déjà enregistré.",output),
        "404":{description:"Outil inconnu."},
        "409":{description:"Référence ambiguë, destination fermée, stock insuffisant ou clé déjà utilisée pour une autre opération."},
        "422":{description:"Les clés ne concordent pas ou le mouvement est incomplet."}},
    };
  }
  if (key==="post /production/station/tablet-context") {
    return {...operation,summary:"Reconnaître la tablette après connexion",
      description:"Seule une session PIN attestée par l’annuaire du site permet de retrouver la tablette. lookup_only lit sa préférence d’accueil sans créer de poste. La préférence ne donne aucun droit.",
      requestBody:{required:false,content:json(object({lookup_only:{type:"boolean"}},[]))},
      responses:{...authErrors,"200":response("Accueil ou code du poste associé.",object({
        available:{type:"boolean"},home:{...text,enum:["CUTTING","WORKSHOP"]},deviceCode:code},["available"])),
        "503":{description:"Annuaire indisponible."}}};
  }
  if(key==="patch /production/station/devices/{id}") {
    const mode={...text,enum:["MOBILE","FIXED"]};
    const machine={...uuid,nullable:true};
    const home={...text,nullable:true,enum:["CUTTING","WORKSHOP",null]};
    const snapshot=object({operator_home:home,assignment_mode:mode,machine_id:machine});
    const config={assignment_mode:mode,machine_id:machine,label:{...text,minLength:2,maxLength:120},
      site:{type:"string",nullable:true,maxLength:80},workshop_zone:{type:"string",nullable:true,maxLength:80},
      status:{...text,enum:["ACTIVE","DISABLED"]},auto_lock_seconds:{type:"integer",minimum:30,maximum:3600},
      session_max_seconds:{type:"integer",minimum:300,maximum:86400}};
    const device={type:"object",properties:{...config,id:uuid,operator_home:home,public_code:code,last_seen_app_version:{type:"string",nullable:true}}};
    return {...operation,summary:"Modifier un poste ou affecter une tablette appairée",
      description:"Droit d’administration des postes. L’affectation exige aussi l’administration des tablettes du site. L’état attendu est relu sous verrou. Le changement ferme les sessions du poste sans arrêter les pointages. FIXED exige une machine active. ERP conserve le choix des modules.",
      requestBody:{required:true,content:json({oneOf:[{...object(config,[]),minProperties:1},
        object({tablet_assignment:object({home:{...text,enum:["ERP","CUTTING","WORKSHOP","FIXED"]},
          machine_id:machine,expected:snapshot})})]})},
      responses:{...authErrors,"200":response("Poste enregistré.",object({device})),
        "404":{description:"Poste inconnu."},"409":{description:"Affectation modifiée, appairage absent ou machine indisponible."},
        "503":{description:"Annuaire indisponible."}}};
  }
  if (key === "get /production/station/devices") {
    return {...operation,summary:"Consulter les postes et leur dernière version déclarée",parameters:Object.entries({
      device_id:uuid,status:{...text,enum:["ACTIVE","DISABLED","REVOKED"]},workshop_zone:{...text,maxLength:80},
      q:{...text,maxLength:120},limit:{type:"integer",minimum:1,maximum:200,default:50},
    }).map(([name,schema])=>({name,in:"query",schema})),responses:{...authErrors,
      "200":response("Postes du site.",object({total:{type:"integer",minimum:0},items:{type:"array",items:{type:"object"}}}))}};
  }
  if (key === "get /production/execution/monitor") {
    const count={type:"number",minimum:0};
    const states=["BLOCKED","RUNNING","PAUSED","REVIEW","FINISHED"];
    const optional=(schema:Schema)=>({...schema,nullable:true});
    const dateTime={type:"string",format:"date-time"};
    const lot=object({id:uuid,code:text});
    const quantities=object({operationId:uuid,target:count,unit:{type:"string",enum:["BLANK","PIECE"]},
      good:count,scrap:count,pending:count,rework:count,declared:count,remaining:count,excess:count,
      opening:object({good:count,scrap:count,pending:count}),potentialPieces:optional(count),
      lots:{type:"array",items:lot},
      transfers:{type:"array",items:object({phase:count,sent:count,released:count,resulting:count})}});
    const row=object({key:uuid,orderId:positiveId,number:text,article:optional(text),orderTarget:count,operationId:optional(uuid),
      phase:optional(count),designation:optional(text),operationStatus:optional(text),workshop:optional(text),station:text,
      stationName:optional(text),executionId:optional(uuid),operator:optional(text),activity:optional(text),started:optional(dateTime),
      ended:optional(dateTime),state:{type:"string",enum:states},cause:optional(text),reason:optional(text),since:optional(dateTime),
      heldLot:optional(lot),workers:{type:"array",items:object({id:uuid,name:text,started:dateTime,station:optional(text)})},
      awaiting:count,rejected:count,quantities:optional(quantities)});
    return {...operation,summary:"Suivre les phases de production",
      description:"Lecture réservée aux comptes habilités à valider ou pointer pour autrui. Une ligne par phase. Les défauts précèdent la pagination. Les indicateurs portent sur toutes les phases du filtre avant sélection de l’état. Le potentiel de découpe reste séparé des pièces fabriquées. Les dates correspondent aux journées de Paris.",
      parameters:Object.entries({q:code,workshop:{...text,maxLength:200},station:text,state:{...text,enum:states},
        date_from:{...text,format:"date"},date_to:{...text,format:"date"},page:{...positiveId,maximum:100000},pageSize:{...positiveId,maximum:50}})
        .map(([name,schema])=>({name,in:"query",required:false,schema})),
      responses:{...authErrors,"200":response("État synchronisé du suivi",object({synchronizedAt:dateTime,
        items:{type:"array",items:row},total:count,page:positiveId,pageSize:positiveId,
        counts:object(Object.fromEntries(states.map(state=>[state,count]))),workshops:{type:"array",items:text},
        stations:{type:"array",items:object({id:text,label:text,workshop:optional(text)})}}))}};
  }
  if (key === "post /notifications/reports") {
    const confirmation = object({reportId:uuid, replayed:{type:"boolean"}});
    return {
      ...operation, summary:"Transmettre un signalement interne",
      description:"Compte actif de l’entreprise courante. Diffusion aux superadministrateurs actifs et habilités. Le client relit le message et conserve reportId pour une relance identique. Un plan nécessite ofId. Seule une erreur peut joindre requestId, la référence UUID v4 de la requête concernée. Les liens, adresses et données de connexion sont filtrés.",
      requestBody:{ required:true,content:json(object({
        reportId:uuid, kind:{...text,enum:["ERROR","MISSING_PLAN"]},
        requestId:{...uuid,pattern:"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$",minLength:36,maxLength:36},
        module:{...text,minLength:1,maxLength:64}, screen:{...text,minLength:1,maxLength:96}, tab:{...text,minLength:1,maxLength:80},
        message:{...text,minLength:1,maxLength:700}, ofId:{...positiveId,maximum:2147483647},
        ofNumber:{...text,minLength:1,maxLength:70}, phase:{type:"integer",minimum:0,maximum:999999},
        build:{...text,minLength:1,maxLength:48},
      },["reportId","kind","module","screen","message"])) },
      responses:{...authErrors, "201":response("Signalement enregistré.",confirmation),"200":response("Envoi déjà confirmé.",confirmation),
        "409":{description:"Même identifiant avec un contenu différent ou conflit à l’envoi."},
        "429":{description:"Dix signalements en dix minutes pour ce compte."},
        "503":{description:"Aucun administrateur disponible."} },
    };
  }
  const packagePath = "/stock/lots/{id}/packaging/{packagingId}";
  if (key === "post " + packagePath + "/print-intents" || key === "post " + packagePath + "/brother-receipt") {
    const receipt = key.endsWith("/brother-receipt");
    const count = {type:"integer",minimum:0,maximum:1000};
    const request = receipt ? object({idempotencyKey:uuid, acknowledged:count}) : object({
      idempotencyKey:uuid,reason:{...text,minLength:10,maxLength:1000},
      brother:object({model:{...text,enum:["BROTHER","QL-800","QL-580N","QL-810W","QL-820NWB"]},firstPackage:{...positiveId,maximum:1000}}),
    },["idempotencyKey","reason"]);
    const responseFields = {packagingId:uuid, replayed:{type:"boolean"}};
    return {
      ...operation, summary: receipt ? "Signaler le résultat d’un envoi Brother" : "Consigner une demande d’étiquettes",
      description:"Lecture Stock. Gestion des étiquettes de lot requise pour la Brother. Le résultat indique le nombre d’envois acceptés par le poste Windows. Le papier reste à vérifier.",
      requestBody:{required:true,content:json(request)},
      responses:{...authErrors,
        ...(receipt ? {"200":response("Résultat enregistré.",object({...responseFields,acknowledged:count}))}
          : {"201":response("Demande enregistrée.",object(responseFields))}),
        "404":{description:"Conditionnement ou demande introuvable pour ce compte."},
        "409":{description:"Même clé avec une autre demande ou un autre résultat."},
        "422":{description:"Nombre de colis incohérent."}},
    };
  }
  if (key === "get /stock/lots/{id}/packaging") return {
    ...operation, summary:"Consulter le conditionnement et le dernier envoi Brother",
    description:"Lecture Stock. Chaque élément de records comporte lastBrother, nul en l’absence de demande Brother identifiée. Le compteur acknowledged est nul tant que le poste Windows n’a pas remonté de résultat.",
    responses:{...authErrors,"404":{description:"Lot inconnu."},"200":response("Dossier du lot.",{
      type:"object",properties:{records:{type:"array",items:{type:"object",properties:{
        id:uuid, lastBrother:{...object({requestedAt:{...text,format:"date-time"},recordedAt:{...text,format:"date-time",nullable:true},
          model:text,firstPackage:positiveId,labelCount:positiveId,acknowledged:{type:"integer",minimum:0,nullable:true}}),nullable:true},
      }}}},
    })},
  };
  const access = "Droits Stock de lecture, création et validation de mouvement dans l’entreprise courante. ";
  const isolationPath = "/stock/lots/{id}/bar-isolation";
  if (key === "get " + isolationPath) {
    const bool = {type:"boolean"};
    return {...operation,summary:"Consulter les barres en attente de décision",
      description:"Lecture Stock. La position physique est distincte du statut de tout le lot. Historique des 50 dernières décisions ou mises en Prison.",
      responses:{...authErrors,"404":{description:"Lot inconnu."},"200":response("Barres, emplacements et droits.",object({
        lot:object({status:text, version:text}), canMove:bool, canReleaseReservation:bool, canDecide:bool,
        bars:{type:"array",items:object({id:uuid,code,version:positiveId,batchId:uuid,lengthMm:length,depreciatedMm:{type:"number"},
          magasinId:uuid,sourceId:positiveId,source:text,inPrison:bool,canLeave:bool,
          quarantine:{...object({id:uuid,version:positiveId,reason:text}),nullable:true},holds:{type:"array",items:{type:"object"}}})},
        destinations:{type:"array",items:object({id:positiveId,magasinId:uuid,label:text,prison:bool})},
        control:{type:"object",nullable:true},history:{type:"array",items:{type:"object"}},
      }))}};
  }
  if (key === "post /stock/lots/{id}/bar-hold") {
    const input={action:{...text,enum:["HOLD","RELEASE"]},barId:uuid,batchId:uuid,sourceId:positiveId,
      expectedVersion:positiveId,expectedLotVersion:text,reason:{...text,minLength:3,maxLength:450},idempotencyKey:uuid};
    const result=object({barId:uuid,barCode:code,lengthMm:length,location:text,lotId:uuid,
      lot_status:text,reason:text,ofNumber:{...text,nullable:true},quarantined:{type:"boolean"},replayed:{type:"boolean"}},
      ["barId","barCode","lengthMm","location","lotId","lot_status","reason","quarantined","replayed"]);
    return {...operation,summary:"Mettre une seule barre en quarantaine ou la libérer",
      description:"Lecture Stock et droit de décision sur la qualité des lots. Les autres barres du lot conservent leurs affectations. Le retrait explicite d’une réservation OF exige le droit de gestion des réservations.",
      requestBody:{required:true,content:json(object({...input,release:object({id:uuid,version:positiveId})},Object.keys(input)))},
      responses:{...authErrors,"200":response("Décision déjà enregistrée.",result),"201":response("Décision enregistrée.",result),
        "409":{description:"Relire le lot, la réservation et la barre. Sortir la barre de Prison avant de la libérer."}}};
  }
  if (key === "post " + isolationPath) {
    const input={action:{...text,enum:["ISOLATE","RESTORE"]},barId:uuid,batchId:uuid,sourceId:positiveId,destinationId:positiveId,
      expectedVersion:positiveId,expectedLotVersion:text,reason:{...text,minLength:3,maxLength:450},idempotencyKey:uuid};
    const result=object({movementId:uuid,movementNo:text,barId:uuid,barCode:code,lengthMm:length,location:text,lotId:uuid,
      lot_status:text,reason:text,reservationId:uuid,ofNumber:text,quarantined:{type:"boolean"},replayed:{type:"boolean"}},
      ["movementId","movementNo","barId","barCode","lengthMm","location","lotId","lot_status","reason","replayed"]);
    return {...operation,summary:"Déplacer une barre vers ou depuis la Prison",
      description:access+"Transfert physique interne au magasin. Le statut Qualité reste inchangé. Seule une réservation OF intacte, exclusive et expressément désignée peut être retirée avec le droit de gestion des réservations.",
      requestBody:{required:true,content:json(object({...input,release:object({id:uuid,version:positiveId})},Object.keys(input)))},
      responses:{...authErrors,"200":response("Déplacement déjà enregistré.",result),"201":response("Déplacement enregistré.",result),
        "409":{description:"Relire le lot, la réservation et la barre."},"422":{description:"Emplacement incompatible."}}};
  }
  const ids = {code, barId:uuid, batchId:uuid, expectedVersion:positiveId};
  if (key === "get /stock/material-bars/return/label.pdf") return {
    ...operation, summary:"Télécharger l’étiquette de la barre rangée",
    description:access+"Droit de gestion des étiquettes matière requis. Conserve le QR actif et journalise la génération du PDF 50 × 30 mm.",
    parameters:Object.entries({...ids,labelId:uuid}).map(([name,schema])=>({name,schema,in:"query",required:true})),
    responses:{...barErrors,"200":{description:"Une étiquette avec le code et la longueur actuels.",
      content:{"application/pdf":{schema:{type:"string",format:"binary"}}}},
      "410":{description:"Étiquette inactive."},"422":{description:"Format insuffisant pour les références."}},
  };
  if (key === "get /stock/material-bars/return/destination") return {
    ...operation, summary:"Vérifier le casier de retour d’une barre",
    description:access+"Recherche exacte parmi les destinations compatibles. Le QR peut préciser l’identifiant du casier. Aucun mouvement.",
    parameters:Object.entries({...ids,locationCode:code,locationId:positiveId}).map(([name,schema])=>({name,schema,in:"query",required:name!=="locationId"})),
    responses:{...barErrors,"200":response("Casier unique disponible.",object({id:positiveId,code,magasinId:uuid,magasinCode:text})),
      "422":{description:"Emplacement incompatible."}},
  };
  if (key === "get /stock/material-bars/return") return {
    ...operation, summary:"Contrôler la barre à ranger",description:access+"Le code court 8015-12 correspond à MP-8015-12. La réponse indique si le retour doit attribuer un nouveau numéro.",
    parameters:[...((operation.parameters as Schema[] | undefined) ?? []).filter(p=>p.name!=="code"),
      {name:"code",in:"query",required:true,schema:code}],
    responses:{...barErrors,"200":response("Barre physique actuelle.",object({...ids,lengthMm:length,articleCode:text,lotCode:text,
      sourceId:positiveId,source:text,newLabel:{type:"boolean"}}))},
  };
  if (key === "post /stock/material-bars/return") {
    const result = object({ movementId:uuid,movementNo:text,replayed:{type:"boolean"},bar:object({
      id:uuid,code,lengthMm:length,batchId:uuid,lotId:uuid,lotCode:text,parentCode:{...text,nullable:true},
    }) },["movementId","movementNo","replayed"]);
    return {
      ...operation,summary:"Ranger une barre ou un reste de coupe",
      description:access+"Mesure en mm et version issues du contrôle. Un reste réutilisable de coupe confirmée prend une nouvelle identité dans le même lot. Le mouvement transfère le solde une seule fois. Une barre intacte conserve son identité. Le rejeu d’un ancien retour peut ne pas inclure bar.",
      requestBody:{required:true,content:json(object({...ids,measuredMm:length,destinationId:positiveId,idempotencyKey:uuid}))},
      responses:{...barErrors,"200":response("Retour déjà confirmé.",result),"201":response("Retour confirmé.",result),
        "422":{description:"Emplacement de stockage incompatible ou identique à la source."}},
    };
  }
  return operation;
}
