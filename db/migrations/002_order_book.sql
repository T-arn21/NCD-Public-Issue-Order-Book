CREATE TABLE applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_id uuid NOT NULL REFERENCES issues,
  client_code text NOT NULL REFERENCES clients,
  pan_key text NOT NULL REFERENCES pan_identities,
  category text NOT NULL,
  total_units bigint NOT NULL CHECK (total_units > 0),
  amount_paise bigint NOT NULL CHECK (amount_paise > 0),
  sequence_no bigint NOT NULL CHECK (sequence_no > 0),
  status text NOT NULL DEFAULT 'accepted' CHECK (status IN ('accepted', 'withdrawn')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  withdrawn_at timestamptz,
  UNIQUE (issue_id, sequence_no),
  FOREIGN KEY (issue_id, category) REFERENCES issue_categories
);
CREATE INDEX applications_issue_status ON applications (issue_id, status, category);

CREATE TABLE application_lines (
  application_id uuid NOT NULL REFERENCES applications,
  series_code text NOT NULL,
  units bigint NOT NULL CHECK (units > 0),
  PRIMARY KEY (application_id, series_code)
);

CREATE TABLE pan_positions (
  pan_key text NOT NULL REFERENCES pan_identities,
  issue_id uuid NOT NULL,
  category text NOT NULL,
  amount_paise numeric(38, 0) NOT NULL CHECK (amount_paise >= 0),
  PRIMARY KEY (pan_key, category, issue_id),
  FOREIGN KEY (issue_id, category) REFERENCES issue_categories
);

CREATE TABLE idempotency_receipts (
  client_code text NOT NULL REFERENCES clients,
  request_key text NOT NULL,
  request_hash text NOT NULL,
  issue_id uuid REFERENCES issues,
  http_status integer CHECK (http_status IN (201, 409)),
  body jsonb,
  PRIMARY KEY (client_code, request_key),
  CHECK ((issue_id IS NULL AND http_status IS NULL AND body IS NULL)
    OR (issue_id IS NOT NULL AND http_status IS NOT NULL AND body IS NOT NULL))
);

CREATE TABLE issue_declines (
  issue_id uuid NOT NULL REFERENCES issues,
  reason text NOT NULL,
  total bigint NOT NULL DEFAULT 0 CHECK (total >= 0),
  PRIMARY KEY (issue_id, reason)
);

CREATE FUNCTION ncd_count_decline(p_issue uuid, p_reason text) RETURNS void
LANGUAGE sql VOLATILE AS $$
  INSERT INTO issue_declines VALUES (p_issue, p_reason, 1)
  ON CONFLICT (issue_id, reason) DO UPDATE SET total = issue_declines.total + 1
$$;

CREATE TYPE ncd_decision AS (http_status integer, body jsonb, replay boolean);

CREATE FUNCTION ncd_apply(
  p_issue uuid, p_client text, p_key text, p_hash text, p_lines jsonb
) RETURNS ncd_decision
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  customer clients%ROWTYPE;
  receipt idempotency_receipts%ROWTYPE;
  target issues%ROWTYPE;
  allocation issue_categories%ROWTYPE;
  line record;
  accepted applications%ROWTYPE;
  masked_pan text;
  requested_units numeric;
  requested_paise numeric;
  pan_used numeric;
  pan_limit bigint;
  next_sequence bigint;
  failure_reason text;
  exhausted_series text;
  response jsonb;
  validation_status integer := 422;
BEGIN
  SELECT * INTO customer FROM clients WHERE client_code = p_client;
  IF NOT FOUND THEN
    RETURN (401, '{"reason":"unauthorized"}'::jsonb, false)::ncd_decision;
  END IF;

  -- A placeholder has no issue foreign key before the lifecycle and row locks.
  INSERT INTO idempotency_receipts (client_code, request_key, request_hash)
    VALUES (p_client, p_key, p_hash) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN
    SELECT * INTO STRICT receipt FROM idempotency_receipts
      WHERE client_code = p_client AND request_key = p_key;
    IF receipt.request_hash <> p_hash THEN
      PERFORM ncd_count_decline(
        COALESCE((SELECT id FROM issues WHERE id = p_issue), receipt.issue_id), 'idempotency_conflict'
      );
      RETURN (409, '{"reason":"idempotency_conflict"}'::jsonb, false)::ncd_decision;
    END IF;
    PERFORM ncd_count_decline(receipt.issue_id, 'idempotent_replay');
    RETURN (CASE WHEN receipt.http_status = 201 THEN 200 ELSE receipt.http_status END,
      receipt.body, true)::ncd_decision;
  END IF;

  <<decision>>
  BEGIN
    -- Close uses the exclusive form. PAN locks are shared across client codes and issues.
    PERFORM pg_advisory_xact_lock_shared(615492017, 2);
    SELECT pan_masked INTO STRICT masked_pan FROM pan_identities
      WHERE pan_key = customer.pan_key FOR NO KEY UPDATE;
    SELECT * INTO target FROM issues WHERE id = p_issue FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      failure_reason := 'issue_not_found';
      validation_status := 404;
      EXIT decision;
    END IF;

    SELECT sum(l.units) INTO requested_units
      FROM jsonb_to_recordset(p_lines) AS l(series text, units bigint);
    requested_paise := requested_units * target.face_value_paise;
    IF requested_units < target.min_units OR requested_units > 9007199254740991
        OR requested_paise > 9007199254740991 THEN
      failure_reason := 'invalid_units';
      EXIT decision;
    END IF;

    IF EXISTS (
      SELECT 1 FROM jsonb_to_recordset(p_lines) AS l(series text, units bigint)
      LEFT JOIN issue_series s ON s.issue_id = p_issue AND s.code = l.series
      WHERE s.code IS NULL
    ) THEN
      failure_reason := 'unknown_series';
      EXIT decision;
    END IF;

    SELECT * INTO allocation FROM issue_categories
      WHERE issue_id = p_issue AND code = customer.category FOR NO KEY UPDATE;
    IF NOT FOUND THEN
      failure_reason := 'category_not_configured';
      EXIT decision;
    END IF;

    validation_status := 409;
    IF target.status = 'closed' THEN
      failure_reason := 'issue_closed';
      EXIT decision;
    END IF;

    IF allocation.quota_units - allocation.accepted_units < requested_units THEN
      failure_reason := 'category_exhausted';
      EXIT decision;
    END IF;

    FOR line IN
      SELECT s.code, s.cap_units - s.accepted_units AS available, l.units
        FROM jsonb_to_recordset(p_lines) AS l(series text, units bigint)
        JOIN issue_series s ON s.issue_id = p_issue AND s.code = l.series
        ORDER BY s.code COLLATE "C" FOR NO KEY UPDATE OF s
    LOOP
      IF line.available < line.units THEN
        failure_reason := 'series_exhausted';
        exhausted_series := line.code;
        EXIT decision;
      END IF;
    END LOOP;

    IF customer.category = 'IV' THEN
      SELECT coalesce(sum(pos.amount_paise), 0),
             least(allocation.per_pan_limit_paise, min(c.per_pan_limit_paise))
        INTO pan_used, pan_limit
        FROM pan_positions pos
        JOIN issues i ON i.id = pos.issue_id AND i.status = 'open'
        JOIN issue_categories c ON c.issue_id = pos.issue_id AND c.code = pos.category
        WHERE pos.pan_key = customer.pan_key AND pos.category = 'IV' AND pos.amount_paise > 0;
    ELSE
      pan_limit := allocation.per_pan_limit_paise;
      SELECT coalesce(sum(amount_paise), 0) INTO pan_used FROM pan_positions
        WHERE pan_key = customer.pan_key AND category = customer.category AND issue_id = p_issue;
    END IF;
    IF pan_limit IS NOT NULL AND pan_used + requested_paise > pan_limit THEN
      failure_reason := 'pan_limit_exceeded';
      EXIT decision;
    END IF;

    UPDATE issues SET last_sequence = last_sequence + 1 WHERE id = p_issue
      RETURNING last_sequence INTO next_sequence;
    INSERT INTO applications (issue_id, client_code, pan_key, category, total_units, amount_paise, sequence_no)
      VALUES (p_issue, p_client, customer.pan_key, customer.category,
        requested_units, requested_paise, next_sequence)
      RETURNING * INTO accepted;
    INSERT INTO application_lines (application_id, series_code, units)
      SELECT accepted.id, series, units FROM jsonb_to_recordset(p_lines) AS l(series text, units bigint);
    UPDATE issue_categories SET accepted_units = accepted_units + accepted.total_units
      WHERE issue_id = p_issue AND code = customer.category;
    UPDATE issue_series s SET accepted_units = s.accepted_units + l.units
      FROM jsonb_to_recordset(p_lines) AS l(series text, units bigint)
      WHERE s.issue_id = p_issue AND s.code = l.series;
    INSERT INTO pan_positions VALUES (customer.pan_key, p_issue, customer.category, accepted.amount_paise)
      ON CONFLICT (pan_key, category, issue_id)
      DO UPDATE SET amount_paise = pan_positions.amount_paise + EXCLUDED.amount_paise;

    response := jsonb_build_object(
      'application_id', accepted.id, 'issue_id', p_issue, 'client_code', p_client,
      'pan_masked', masked_pan, 'category', customer.category, 'lines', p_lines,
      'total_units', accepted.total_units, 'amount_paise', accepted.amount_paise,
      'sequence_no', accepted.sequence_no, 'status', 'accepted'
    );
  END decision;

  IF failure_reason IS NULL THEN
    UPDATE idempotency_receipts SET issue_id = p_issue, http_status = 201, body = response
      WHERE client_code = p_client AND request_key = p_key;
    RETURN (201, response, false)::ncd_decision;
  END IF;

  response := jsonb_strip_nulls(jsonb_build_object('reason', failure_reason, 'series', exhausted_series));
  IF validation_status = 409 THEN
    UPDATE idempotency_receipts SET issue_id = p_issue, http_status = 409, body = response
      WHERE client_code = p_client AND request_key = p_key;
    PERFORM ncd_count_decline(p_issue, failure_reason);
  ELSE
    DELETE FROM idempotency_receipts WHERE client_code = p_client AND request_key = p_key;
  END IF;
  RETURN (validation_status, response, false)::ncd_decision;
END;
$$;

CREATE FUNCTION ncd_withdraw(p_application uuid, p_client text) RETURNS ncd_decision
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  holding applications%ROWTYPE;
  target_status text;
BEGIN
  SELECT * INTO holding FROM applications WHERE id = p_application AND client_code = p_client;
  IF NOT FOUND THEN
    RETURN (404, '{"reason":"application_not_found"}'::jsonb, false)::ncd_decision;
  END IF;

  PERFORM pg_advisory_xact_lock_shared(615492017, 2);
  PERFORM 1 FROM pan_identities WHERE pan_key = holding.pan_key FOR NO KEY UPDATE;
  SELECT status INTO STRICT target_status FROM issues WHERE id = holding.issue_id FOR NO KEY UPDATE;
  IF target_status = 'closed' THEN
    RETURN (409, '{"reason":"issue_closed"}'::jsonb, false)::ncd_decision;
  END IF;

  PERFORM 1 FROM issue_categories
    WHERE issue_id = holding.issue_id AND code = holding.category FOR NO KEY UPDATE;
  PERFORM 1 FROM issue_series s
    JOIN application_lines l ON l.series_code = s.code
    WHERE s.issue_id = holding.issue_id AND l.application_id = p_application
    ORDER BY s.code COLLATE "C" FOR NO KEY UPDATE OF s;
  UPDATE applications SET status = 'withdrawn', withdrawn_at = clock_timestamp()
    WHERE id = p_application AND status = 'accepted';
  IF NOT FOUND THEN
    RETURN (409, '{"reason":"already_withdrawn"}'::jsonb, false)::ncd_decision;
  END IF;

  UPDATE issue_categories SET accepted_units = accepted_units - holding.total_units
    WHERE issue_id = holding.issue_id AND code = holding.category;
  UPDATE issue_series s SET accepted_units = s.accepted_units - l.units
    FROM application_lines l WHERE l.application_id = p_application
      AND s.issue_id = holding.issue_id AND s.code = l.series_code;
  UPDATE pan_positions SET amount_paise = amount_paise - holding.amount_paise
    WHERE pan_key = holding.pan_key AND category = holding.category AND issue_id = holding.issue_id;

  RETURN (200, jsonb_build_object('application_id', p_application, 'issue_id', holding.issue_id,
    'status', 'withdrawn'), false)::ncd_decision;
END;
$$;

CREATE FUNCTION ncd_close(p_issue uuid) RETURNS ncd_decision
LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(615492017, 2);
  PERFORM 1 FROM issues WHERE id = p_issue FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN (404, '{"reason":"issue_not_found"}'::jsonb, false)::ncd_decision;
  END IF;
  UPDATE issues SET status = 'closed', closed_at = clock_timestamp()
    WHERE id = p_issue AND status = 'open';
  RETURN (200, jsonb_build_object('id', p_issue, 'status', 'closed'), false)::ncd_decision;
END;
$$;
