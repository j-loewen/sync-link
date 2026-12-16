-- The sample business database (sample.sql) for SQL Server: the same tables and rows.
-- docker-compose.dev-dbs.yml loads it into the database "sample"; the tests create a database
-- of their own from it. Load it by hand with: sqlcmd -d <database> -i samples/sample.mssql.sql
-- It deliberately covers the cases sync-link must handle: identity and uniqueidentifier keys, a
-- composite key, foreign keys, defaults, a computed column, unique keys, and a table without a
-- primary key.

CREATE TABLE regions (
  id int IDENTITY PRIMARY KEY,
  name nvarchar(50) NOT NULL UNIQUE
);

CREATE TABLE technicians (
  id bigint IDENTITY PRIMARY KEY,
  login nvarchar(32) NOT NULL UNIQUE,
  full_name nvarchar(100) NOT NULL,
  region_id int REFERENCES regions(id),
  active bit NOT NULL DEFAULT 1,
  -- bcrypt, set by the company's own app (the external user source of sync-link can use it)
  password_hash nvarchar(100)
);

CREATE TABLE customers (
  id bigint IDENTITY PRIMARY KEY,
  name nvarchar(100) NOT NULL,
  region_id int NOT NULL REFERENCES regions(id),
  email nvarchar(max),
  phone nvarchar(30),
  created_at datetime2(0) NOT NULL DEFAULT SYSDATETIME()
);

CREATE TABLE products (
  sku nvarchar(20) PRIMARY KEY,
  name nvarchar(100) NOT NULL,
  price decimal(10,2) NOT NULL,
  stock int NOT NULL DEFAULT 0,
  picture varbinary(max)
);

CREATE TABLE work_orders (
  id uniqueidentifier PRIMARY KEY,
  customer_id bigint NOT NULL REFERENCES customers(id),
  technician_id bigint REFERENCES technicians(id),
  scheduled_on date,
  status nvarchar(20) NOT NULL DEFAULT 'open',
  notes nvarchar(max),
  updated_at datetime2(0) NOT NULL DEFAULT SYSDATETIME()
);

CREATE TABLE work_order_lines (
  work_order_id uniqueidentifier NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
  line_no int NOT NULL,
  sku nvarchar(20) NOT NULL REFERENCES products(sku),
  quantity real NOT NULL DEFAULT 1,
  unit_price decimal(10,2) NOT NULL,
  line_total AS CAST(quantity * unit_price AS decimal(12,2)) PERSISTED,
  PRIMARY KEY (work_order_id, line_no)
);

-- No primary key: shown in the schema browser, but it cannot be synchronized.
CREATE TABLE audit_log (
  logged_at datetime2(0) NOT NULL DEFAULT SYSDATETIME(),
  message nvarchar(max) NOT NULL
);

SET IDENTITY_INSERT regions ON;
INSERT INTO regions (id, name) VALUES (1, 'North'), (2, 'South');
SET IDENTITY_INSERT regions OFF;

-- Both passwords: password123
SET IDENTITY_INSERT technicians ON;
INSERT INTO technicians (id, login, full_name, region_id, password_hash) VALUES
  (1, 'anna', 'Anna Berg', 1, '$2b$10$gUmBmsc0o6OydvPrEIF2vO9SPhG1N4U0/5.vppljztDer9f40BA.2'),
  (2, 'ben', 'Ben Fischer', 2, '$2b$10$uTKWf9JJ/9I9yTyxlEaoyO5M52w7a1DdsisE7yxEmv6MjxbohQHim');
SET IDENTITY_INSERT technicians OFF;

SET IDENTITY_INSERT customers ON;
INSERT INTO customers (id, name, region_id, email, phone) VALUES
  (1, 'Bakery Miller', 1, 'info@bakery-miller.example', '+1 204 555 0101'),
  (2, 'Garage Schmidt', 1, NULL, '+1 204 555 0102'),
  (3, 'Hotel Sonnenhof', 2, 'desk@sonnenhof.example', NULL);
SET IDENTITY_INSERT customers OFF;

INSERT INTO products (sku, name, price, stock) VALUES
  ('FLT-100', 'Air filter', 24.90, 40),
  ('VLV-220', 'Valve 1/2"', 12.50, 120),
  ('SRV-HR', 'Service hour', 85.00, 0);

INSERT INTO work_orders (id, customer_id, technician_id, scheduled_on, status, notes) VALUES
  ('6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11', 1, 1, '2026-12-16', 'open', 'Oven ventilation'),
  ('a4e8d3b2-91f5-4e1a-b7c6-55d0e2f8a913', 3, 2, '2026-12-17', 'open', NULL);

INSERT INTO work_order_lines (work_order_id, line_no, sku, quantity, unit_price) VALUES
  ('6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11', 1, 'FLT-100', 2, 24.90),
  ('6f1c2a7e-3b0d-4c47-9a51-0d6f7b2e9c11', 2, 'SRV-HR', 1.5, 85.00),
  ('a4e8d3b2-91f5-4e1a-b7c6-55d0e2f8a913', 1, 'VLV-220', 4, 12.50);

INSERT INTO audit_log (message) VALUES ('sample database created');
