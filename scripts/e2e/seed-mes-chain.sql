-- SOL-05 disposable referentials only. See seed-mes-chain.cjs.
DO $$ BEGIN
  IF current_database() <> 'cerp_test' OR session_user <> 'cerp_e2e'
    OR EXISTS (SELECT 1 FROM public.ordres_fabrication WHERE piece_technique_id='21000000-0000-4000-8000-000000000001'
      AND NOT (id=920001 AND numero='OF-E2E-SOL20' AND statut='TERMINE'))
    OR NOT EXISTS (SELECT 1 FROM public.ordres_fabrication WHERE id=920001 AND numero='OF-E2E-SOL20')
    OR NOT EXISTS (SELECT 1 FROM public.clients WHERE client_id = '901') THEN
    RAISE EXCEPTION 'Base de recette ou référentiels inattendus';
  END IF;
END $$;

UPDATE public.app_feature_flags SET enabled=true WHERE key IN ('PRODUCTION_MATERIAL_WORKFLOW','PRODUCTION_WORKBENCH');

-- Technical ownership and module grants are both required. Keep the existing
-- planning-only and secretary accounts unchanged for the refusal tests.
INSERT INTO public.users (username,password,name,surname,email,role,status,is_superadmin)
  SELECT 'E2E_ORDER_PROGRAMMING',password,'Préparation commandes','E2E',
    'order-programming.e2e@invalid.example','Responsable Programmation','Active',false
  FROM public.users WHERE username='E2E_PLANNER' AND status='Active' AND is_superadmin=false;
INSERT INTO public.user_role_assignments(user_id,role_key,assigned_by)
  SELECT u.id,'Responsable Programmation',a.id FROM public.users u CROSS JOIN public.users a
  WHERE u.username='E2E_ORDER_PROGRAMMING' AND a.username='KEENAN';
INSERT INTO public.app_module_user_access(user_id,module_key,access,updated_by)
  SELECT u.id,m.module_key,'DENIED',a.id FROM public.users u CROSS JOIN public.app_modules m CROSS JOIN public.users a
  WHERE u.username='E2E_ORDER_PROGRAMMING' AND a.username='KEENAN' AND m.is_active AND NOT m.is_protected;
UPDATE public.app_module_user_access SET access='GRANTED',updated_at=now()
  WHERE user_id=(SELECT id FROM public.users WHERE username='E2E_ORDER_PROGRAMMING')
    AND module_key IN ('commandes-clients','production');

-- Only this opt-in disposable chain exercises the machine onboarding and
-- qualification APIs. The ordinary SOL-05 runner only locks machine rows.
DO $machine_fixture$
BEGIN
  IF current_database() <> 'cerp_test' OR session_user <> 'cerp_e2e'
     OR (SELECT relowner FROM pg_class WHERE oid = 'public.machines'::regclass) <> 'cerp_e2e'::regrole
     OR NOT EXISTS (SELECT 1 FROM public.ordres_fabrication WHERE id=920001 AND numero='OF-E2E-SOL20') THEN
    RAISE EXCEPTION 'Disposable machine fixture required';
  END IF;
  GRANT INSERT (code, name, type, machine_model_id, display_name, brand, model, serial_number,
    commissioned_year, image_path, hourly_rate, hourly_rate_source, hourly_rate_effective_at,
    hourly_rate_is_override, currency, status, is_available, dashboard_color, model_3d_path,
    documentation_url, documentation_source, scheduling_enabled, outillage_enabled, location,
    workshop_zone, notes, created_by, updated_by)
    ON public.machines TO cerp_app;
  GRANT UPDATE (machine_family_code, cf_id, valid_from, valid_to, updated_by, updated_at)
    ON public.machines TO cerp_app;
  IF has_table_privilege('cerp_app', 'public.machines', 'INSERT,UPDATE,DELETE,TRUNCATE')
     OR has_column_privilege('cerp_app', 'public.machines', 'hourly_rate', 'UPDATE') THEN
    RAISE EXCEPTION 'Unexpected machine privileges in the isolated fixture';
  END IF;
END $machine_fixture$;

-- Tablet hardware references only. The operator still opens each session through the station page.
INSERT INTO public.production_devices (public_code,label,site,workshop_zone,assignment_mode,auto_lock_seconds,session_max_seconds,enrolled_by,created_by,updated_by)
SELECT d.code,d.label,'E2E',d.zone,'MOBILE',900,7200,u.id,u.id,u.id
FROM (VALUES ('MES-0091','Tablette découpe de recette','DECOUPE'),('MES-0092','Tablette atelier de recette',NULL),
             ('MES-0093','Tablette magasin de recette',NULL)) AS d(code,label,zone)
CROSS JOIN public.users u WHERE u.username='KEENAN';

INSERT INTO public.machines(id,code,name,type,machine_family_code,cf_id,status,is_available,scheduling_enabled)
SELECT '27000000-0000-4000-8000-000000000091','REC-IHM-SCIE','Scie fictive de recette',type,'DECOUPE',
  (SELECT id FROM public.centres_frais WHERE code='CF-DECOUPE'),status,true,true
FROM public.machines WHERE code='E2E-MACH-001';
INSERT INTO public.postes(id,code,label,machine_id,is_active)
VALUES('24000000-0000-4000-8000-000000000091','REC-IHM-SCIE','Découpe de recette','27000000-0000-4000-8000-000000000091',true);

UPDATE public.pieces_techniques_operations SET phase=20,ordre=20,designation='Usinage de recette',numero_programme='REC-IHM-CNC-20'
WHERE id='26000000-0000-4000-8000-000000000001';
INSERT INTO public.pieces_techniques_operations(id,piece_technique_id,gamme_id,phase,ordre,designation,type_operation,poste_id,machine_id,
  cf_id,machine_family_code,coef,tp,tf_unit,qte,taux_horaire,temps_fabrication,temps_total,cout_mo)
SELECT '26000000-0000-4000-8000-000000000091',piece_technique_id,gamme_id,10,10,'Débit de la barre','DECOUPE',
  '24000000-0000-4000-8000-000000000091','27000000-0000-4000-8000-000000000091',
  (SELECT id FROM public.centres_frais WHERE code='CF-DECOUPE'),'DECOUPE',1,0,0.10,1,50,0.10,0.10,5
FROM public.pieces_techniques_operations WHERE id='26000000-0000-4000-8000-000000000001';

INSERT INTO public.articles(id,root_article_id,version_number,plan_index,code,designation,article_type,unite,article_category,status,
  commercial_scope,internal_reference,is_sold,stock_managed,lot_tracking,family_code,created_by,updated_by)
SELECT '20000000-0000-4000-8000-000000000091','20000000-0000-4000-8000-000000000091',1,1,
  'REC-IHM-BARRE','Rond aluminium 5754 diamètre 22 - recette','PURCHASED','mm','matiere','VALIDE',
  'CRP','REC-IHM-BARRE',false,true,true,'matiere_premiere',id,id FROM public.users WHERE username='KEENAN';
INSERT INTO public.stock_nuances(code,norme_usa,designation,designation_principale) VALUES('5754','5754','Aluminium 5754','USA')
ON CONFLICT (code) DO NOTHING;
INSERT INTO public.articles_matiere(article_id,family_code,nuance_id,barre_a_decouper,longueur_barre_source_mm,diametre_mm)
SELECT '20000000-0000-4000-8000-000000000091','RO',n.id,true,6000,22 FROM public.stock_nuances n WHERE n.code='5754';
INSERT INTO public.pieces_techniques_achats(id,piece_technique_id,piece_technique_version_id,gamme_id,gamme_operation_id,
  phase,nom,designation,type_achat,article_id,quantite,quantite_pieces,longueur_mm,unite_prix,pu_achat)
VALUES('29000000-0000-4000-8000-000000000091','21000000-0000-4000-8000-000000000001','23000000-0000-4000-8000-000000000001',
  '92000000-0000-4000-8000-000000000003','26000000-0000-4000-8000-000000000091',10,
  'Brut de 1000 mm','Brut de 1000 mm','MATIERE','20000000-0000-4000-8000-000000000091',1,1,1000,'mm',0.01);

-- The stock proof must start with an expected supplier order. Bar numbers,
-- quantities and movements are subsequently generated by the ERP.
INSERT INTO public.fournisseurs(id,code,nom)
VALUES('30000000-0000-4000-8000-000000000091','REC-IHM-ALU','Aluminium de recette');
INSERT INTO public.commande_fournisseur(id,code,fournisseur_id,statut)
VALUES('31000000-0000-4000-8000-000000000091','BCF-REC-IHM','30000000-0000-4000-8000-000000000091','ENVOYEE');
INSERT INTO public.commande_fournisseur_ligne(id,commande_id,type,designation,quantite,article_id,unite,unite_stock,coef_conversion,exigences_qualite)
VALUES('32000000-0000-4000-8000-000000000091','31000000-0000-4000-8000-000000000091','MATIERE',
  'Rond aluminium 5754 diamètre 22',6000,'20000000-0000-4000-8000-000000000091','mm','mm',1,
  '[{"type":"SPECIFICATION","obligatoire":true,"valeur":"5754"}]'::jsonb);
INSERT INTO public.locations(id,warehouse_id,code,description)
SELECT '33000000-0000-4000-8000-000000000091',id,'MP-REC-IHM','Râtelier de recette'
FROM public.warehouses WHERE code='NEW-MP';
INSERT INTO public.emplacements(magasin_id,code,name,location_id,location_type,is_active,allow_inbound,allow_outbound)
SELECT m.id,l.code,l.description,l.id,'STORAGE',true,true,true FROM public.magasins m
JOIN public.locations l ON l.warehouse_id=m.warehouse_id WHERE m.code='NEW-MP' AND l.code='MP-REC-IHM';
INSERT INTO public.locations(id,warehouse_id,code,description)
SELECT '33000000-0000-4000-8000-000000000092',id,'MP-RETOUR','Râtelier des restants de recette'
FROM public.warehouses WHERE code='NEW-MP';
INSERT INTO public.emplacements(magasin_id,code,name,location_id,location_type,is_active,allow_inbound,allow_outbound)
SELECT m.id,l.code,l.description,l.id,'STORAGE',true,true,true FROM public.magasins m
JOIN public.locations l ON l.warehouse_id=m.warehouse_id WHERE m.code='NEW-MP' AND l.code='MP-RETOUR';

INSERT INTO public.locations(id,warehouse_id,code,description)
SELECT lane.id,w.id,lane.code,lane.label FROM public.warehouses w CROSS JOIN (VALUES
  ('34000000-0000-4000-8000-000000000091'::uuid,'REC-IHM-LIBRE','Stock libre de recette'),
  ('34000000-0000-4000-8000-000000000092'::uuid,'REC-IHM-LIV','Attente livraison de recette'),
  ('34000000-0000-4000-8000-000000000093'::uuid,'REC-IHM-ASM','Assemblage de recette')) AS lane(id,code,label)
WHERE w.code='NEW-PF';
INSERT INTO public.emplacements(magasin_id,code,name,location_id,location_type,is_active,allow_inbound,allow_outbound)
SELECT m.id,l.code,l.description,l.id,'STORAGE',true,true,true FROM public.magasins m
JOIN public.locations l ON l.warehouse_id=m.warehouse_id WHERE m.code='NEW-PF' AND l.code IN ('REC-IHM-LIBRE','REC-IHM-LIV','REC-IHM-ASM');
INSERT INTO public.stock_lane_locations(location_id,lane,updated_by)
SELECT l.id,r.lane,u.id FROM public.locations l JOIN (VALUES ('REC-IHM-LIBRE','FREE'),('REC-IHM-LIV','DELIVERY'),('REC-IHM-ASM','ASSEMBLY')) r(code,lane)
ON r.code=l.code CROSS JOIN public.users u WHERE u.username='KEENAN';
INSERT INTO public.stock_lane_destinations(location_id,lane,updated_by)
SELECT location_id,lane,updated_by FROM public.stock_lane_locations WHERE location_id IN
('34000000-0000-4000-8000-000000000091','34000000-0000-4000-8000-000000000092','34000000-0000-4000-8000-000000000093');

CREATE TEMP TABLE recette_ensembles (piece uuid, article uuid, version uuid, gamme uuid, code text, libelle text, sold boolean) ON COMMIT DROP;
INSERT INTO recette_ensembles VALUES
 ('51000000-0000-4000-8000-000000000091','52000000-0000-4000-8000-000000000091','53000000-0000-4000-8000-000000000091','54000000-0000-4000-8000-000000000091','REC-IHM-SOUS-ENS','Sous-ensemble de recette',true),
 ('51000000-0000-4000-8000-000000000092','52000000-0000-4000-8000-000000000092','53000000-0000-4000-8000-000000000092','54000000-0000-4000-8000-000000000092','REC-IHM-ENSEMBLE','Ensemble final de recette',true);

INSERT INTO pieces_techniques(id,client_id,name_piece,code_piece,designation,statut,en_fabrication,ensemble,root_piece_technique_id,version_number,piece_critique)
SELECT piece,'901',libelle,code,libelle,'ACTIVE',true,true,piece,1,false FROM recette_ensembles;
INSERT INTO articles(id,code,designation,article_type,piece_technique_id,unite,lot_tracking,is_active,article_category,stock_managed,family_code,root_article_id,version_number,plan_index,status,is_sold,row_version)
SELECT article,code,libelle,'PIECE_TECHNIQUE',piece,'u',true,true,'fabrique',true,'piece_finie',article,1,1,'VALIDE',sold,1 FROM recette_ensembles;
INSERT INTO articles_fabrique(article_id,family_code,piece_technique_id)
SELECT article,'piece_finie',piece FROM recette_ensembles;
UPDATE pieces_techniques p SET article_id=r.article FROM recette_ensembles r WHERE p.id=r.piece;
INSERT INTO piece_technique_versions(id,piece_technique_id,indice,plan_reference,statut,is_current,date_revision,date_validation,date_application,version_interne,code_metier,code_metier_normalise,document_requirements_frozen_at,document_requirements_policy,manufacturing_mode)
SELECT version,piece,'A',code,'BROUILLON',true,now(),now(),CURRENT_DATE,1,code,code,now(),'NONE','ASSEMBLY' FROM recette_ensembles;
INSERT INTO pieces_techniques_nomenclature(parent_piece_technique_id,parent_piece_technique_version_id,child_piece_technique_id,child_piece_technique_version_id,quantite,rang)
VALUES
 ('51000000-0000-4000-8000-000000000092','53000000-0000-4000-8000-000000000092','51000000-0000-4000-8000-000000000091','53000000-0000-4000-8000-000000000091',2,10),
 ('51000000-0000-4000-8000-000000000091','53000000-0000-4000-8000-000000000091','21000000-0000-4000-8000-000000000001','23000000-0000-4000-8000-000000000001',1,10);
UPDATE piece_technique_versions v SET statut='APPLICABLE' FROM recette_ensembles r WHERE v.id=r.version;
INSERT INTO gammes(id,piece_technique_version_id,code,designation,statut,is_current,created_by,updated_by)
SELECT gamme,version,code,libelle,'APPLICABLE',true,u.id,u.id FROM recette_ensembles CROSS JOIN users u WHERE u.username='KEENAN';
INSERT INTO pieces_techniques_operations(piece_technique_id,gamme_id,phase,ordre,designation,type_operation,cf_id,machine_family_code,coef,tp,tf_unit,qte,taux_horaire,temps_fabrication,temps_total,cout_mo)
SELECT piece,gamme,10,10,'Monter les composants','ASSEMBLAGE',cf.id,NULL,1,0,0.10,1,50,0.10,0.10,5 FROM recette_ensembles CROSS JOIN centres_frais cf WHERE cf.code='CF-MAIN-OEUVRE';
INSERT INTO ged_document_links(document_id,entity_type,entity_id,link_role,created_by)
SELECT '92000000-0000-4000-8000-000000000005','PIECE_TECHNIQUE_VERSION',version,'PLAN_CLIENT',u.id FROM recette_ensembles CROSS JOIN users u WHERE u.username='KEENAN';
