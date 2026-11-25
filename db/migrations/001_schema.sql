CREATE TABLE pan_identities (
  pan_key text PRIMARY KEY,
  pan_masked text NOT NULL
);

CREATE TABLE clients (
  client_code text PRIMARY KEY,
  pan_key text NOT NULL REFERENCES pan_identities,
  category text NOT NULL CHECK (category IN ('I', 'II', 'III', 'IV'))
);

CREATE TABLE issues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  face_value_paise bigint NOT NULL CHECK (face_value_paise > 0),
  min_units bigint NOT NULL CHECK (min_units > 0),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  last_sequence bigint NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
  closed_at timestamptz
);

CREATE TABLE issue_categories (
  issue_id uuid NOT NULL REFERENCES issues,
  code text NOT NULL CHECK (code IN ('I', 'II', 'III', 'IV')),
  quota_units bigint NOT NULL CHECK (quota_units >= 0),
  accepted_units bigint NOT NULL DEFAULT 0 CHECK (accepted_units BETWEEN 0 AND quota_units),
  per_pan_limit_paise bigint CHECK (per_pan_limit_paise >= 0),
  PRIMARY KEY (issue_id, code)
);

CREATE TABLE issue_series (
  issue_id uuid NOT NULL REFERENCES issues,
  code text NOT NULL,
  tenor_months integer NOT NULL CHECK (tenor_months > 0),
  coupon_bps integer NOT NULL CHECK (coupon_bps >= 0),
  frequency text NOT NULL,
  cap_units bigint NOT NULL CHECK (cap_units >= 0),
  accepted_units bigint NOT NULL DEFAULT 0 CHECK (accepted_units BETWEEN 0 AND cap_units),
  PRIMARY KEY (issue_id, code)
);
