-- Tables nouvelles uniquement. Aucun recalcul des journées ni des exports existants.
BEGIN;
SET LOCAL lock_timeout='3s';
SET LOCAL statement_timeout='15s';

CREATE TABLE public.hr_work_defaults (
  employee_id uuid NOT NULL REFERENCES public.hr_employees(id),
  effective_on date NOT NULL,
  travel_mode text NOT NULL CHECK (travel_mode IN ('PERSONAL','COMPANY','PUBLIC','BIKE','CARPOOL','NONE')),
  meal_vouchers boolean NOT NULL,
  changed_by integer NOT NULL REFERENCES public.users(id),
  changed_at timestamptz NOT NULL DEFAULT now(),
  version uuid NOT NULL DEFAULT gen_random_uuid(),
  PRIMARY KEY (employee_id,effective_on)
);

-- Le texte privé ne figure dans aucun journal, export ou dossier de validation.
CREATE TABLE public.hr_private_day_notes (
  employee_id uuid NOT NULL REFERENCES public.hr_employees(id),
  author_id integer NOT NULL REFERENCES public.users(id),
  day_date date NOT NULL,
  note text NOT NULL CHECK (length(note) <= 2000),
  version uuid NOT NULL DEFAULT gen_random_uuid(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (employee_id,author_id,day_date)
);

CREATE TABLE public.hr_day_allowances (
  day_id uuid PRIMARY KEY REFERENCES public.hr_timesheet_days(id),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot)='object'),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Décisions conservées avec la version précédente du relevé. Les lots de paie restent intacts.
CREATE TABLE public.hr_day_decisions (
  adjustment_id uuid PRIMARY KEY REFERENCES public.hr_time_adjustments(id),
  reply text CHECK (length(reply) BETWEEN 1 AND 1000),
  prior_day jsonb,
  prior_week jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

REVOKE ALL ON public.hr_work_defaults, public.hr_private_day_notes,
  public.hr_day_allowances, public.hr_day_decisions FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON public.hr_work_defaults, public.hr_private_day_notes,
  public.hr_day_allowances TO cerp_app;
GRANT SELECT, INSERT ON public.hr_day_decisions TO cerp_app;
COMMIT;
