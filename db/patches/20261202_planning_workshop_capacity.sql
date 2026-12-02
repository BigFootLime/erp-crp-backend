BEGIN;
ALTER TABLE public.clients
  ADD COLUMN planning_dependency_current_pct double precision
    CHECK (planning_dependency_current_pct BETWEEN 0 AND 100),
  ADD COLUMN planning_dependency_target_pct double precision
    CHECK (planning_dependency_target_pct BETWEEN 0 AND 100);
CREATE TABLE public.planning_workshop_presence (
  user_id integer PRIMARY KEY REFERENCES public.users(id),
  present boolean NOT NULL,
  declared_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TRIGGER planning_invalidate AFTER INSERT OR UPDATE ON public.planning_workshop_presence
  FOR EACH ROW EXECUTE FUNCTION public.planning_invalidate();
CREATE TRIGGER planning_dependency_invalidate AFTER UPDATE OF planning_dependency_current_pct, planning_dependency_target_pct ON public.clients
  FOR EACH ROW WHEN (OLD.planning_dependency_current_pct IS DISTINCT FROM NEW.planning_dependency_current_pct
    OR OLD.planning_dependency_target_pct IS DISTINCT FROM NEW.planning_dependency_target_pct)
  EXECUTE FUNCTION public.planning_invalidate();
GRANT SELECT, INSERT, UPDATE ON public.planning_workshop_presence TO cerp_app;
GRANT SELECT (planning_dependency_current_pct, planning_dependency_target_pct),
      UPDATE (planning_dependency_current_pct, planning_dependency_target_pct) ON public.clients TO cerp_app;
COMMIT;
