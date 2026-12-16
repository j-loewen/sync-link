-- Empties the current Oracle schema of its tables (docker-compose.dev-dbs.yml runs it in the schema
-- SAMPLE before filling it again, when an earlier attempt stopped half-way).
BEGIN
  FOR t IN (SELECT table_name FROM user_tables) LOOP
    EXECUTE IMMEDIATE 'DROP TABLE "' || t.table_name || '" CASCADE CONSTRAINTS PURGE';
  END LOOP;
END;
/
