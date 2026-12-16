-- Run once against the TeslaMate Postgres (as superuser/owner).
-- Replace CHANGE_ME. This user can only SELECT; it cannot write or read tokens
-- beyond what SELECT on public tables allows — revoke private schema explicitly.
CREATE ROLE teslamate_ro LOGIN PASSWORD 'CHANGE_ME';
GRANT CONNECT ON DATABASE teslamate TO teslamate_ro;
GRANT USAGE ON SCHEMA public TO teslamate_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO teslamate_ro;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO teslamate_ro;
REVOKE ALL ON SCHEMA private FROM teslamate_ro;
-- Belt-and-braces: cap runaway queries from the edge.
ALTER ROLE teslamate_ro SET statement_timeout = '10s';
ALTER ROLE teslamate_ro SET default_transaction_read_only = on;
