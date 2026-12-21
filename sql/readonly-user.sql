-- Run once against your EV logger's Postgres (as superuser/owner).
-- Replace YOUR_DATABASE below with your existing database name.
-- Replace CHANGE_ME. This user can only SELECT; it cannot write or read tokens
-- beyond what SELECT on public tables allows — revoke private schema explicitly.
CREATE ROLE mateview_ro LOGIN PASSWORD 'CHANGE_ME';
GRANT CONNECT ON DATABASE YOUR_DATABASE TO mateview_ro;
GRANT USAGE ON SCHEMA public TO mateview_ro;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO mateview_ro;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO mateview_ro;
REVOKE ALL ON SCHEMA private FROM mateview_ro;
-- Belt-and-braces: cap runaway queries from the edge.
ALTER ROLE mateview_ro SET statement_timeout = '10s';
ALTER ROLE mateview_ro SET default_transaction_read_only = on;
