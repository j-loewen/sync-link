-- Sample business database for development and trying sync-link: a small field-service setup.
-- Create it with: npm run sample-db [-- <file>]   (default apps/server/data/sample.db)
-- It deliberately covers the cases sync-link must handle: integer and text/UUID keys, a composite
-- key, foreign keys, defaults, a generated column, unique keys, and a table without a primary key.

PRAGMA foreign_keys = ON;

CREATE TABLE regions (
  id INTEGER PRIMARY KEY,
  name VARCHAR(50) NOT NULL UNIQUE
);

CREATE TABLE technicians (
  id INTEGER PRIMARY KEY,
  login VARCHAR(32) NOT NULL UNIQUE,
  full_name NVARCHAR(100) NOT NULL,
  region_id INT REFERENCES regions(id),
  active BOOLEAN NOT NULL DEFAULT 1,
  -- bcrypt, set by the company's own app (the external user source of sync-link can use it)
  password_hash VARCHAR(100)
);

CREATE TABLE customers (
  id INTEGER PRIMARY KEY,
  name NVARCHAR(100) NOT NULL,
  region_id INT NOT NULL REFERENCES regions(id),
  email TEXT,
  phone VARCHAR(30),
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE products (
  sku VARCHAR(20) PRIMARY KEY NOT NULL,
  name NVARCHAR(100) NOT NULL,
  price DECIMAL(10,2) NOT NULL,
  stock INT NOT NULL DEFAULT 0,
  picture BLOB
);

CREATE TABLE work_orders (
  id UUID PRIMARY KEY NOT NULL,
  customer_id INTEGER NOT NULL REFERENCES customers(id),
  technician_id INTEGER REFERENCES technicians(id),
  scheduled_on DATE,
  status VARCHAR(20) NOT NULL DEFAULT 'open',
  notes TEXT,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE work_order_lines (
  work_order_id UUID NOT NULL REFERENCES work_orders(id) ON DELETE CASCADE,
  line_no INT NOT NULL,
  sku VARCHAR(20) NOT NULL REFERENCES products,
  quantity REAL NOT NULL DEFAULT 1,
  unit_price DECIMAL(10,2) NOT NULL,
  line_total DECIMAL(12,2) GENERATED ALWAYS AS (quantity * unit_price) VIRTUAL,
  PRIMARY KEY (work_order_id, line_no)
);

-- No primary key: shown in the schema browser, but it cannot be synchronized.
CREATE TABLE audit_log (
  logged_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  message TEXT NOT NULL
);

INSERT INTO regions (id, name) VALUES (1, 'North'), (2, 'South');

-- Both passwords: password123
INSERT INTO technicians (id, login, full_name, region_id, password_hash) VALUES
  (1, 'anna', 'Anna Berg', 1, '$2b$10$gUmBmsc0o6OydvPrEIF2vO9SPhG1N4U0/5.vppljztDer9f40BA.2'),
  (2, 'ben', 'Ben Fischer', 2, '$2b$10$uTKWf9JJ/9I9yTyxlEaoyO5M52w7a1DdsisE7yxEmv6MjxbohQHim');

INSERT INTO customers (id, name, region_id, email, phone) VALUES
  (1, 'Bakery Miller', 1, 'info@bakery-miller.example', '+1 204 555 0101'),
  (2, 'Garage Schmidt', 1, NULL, '+1 204 555 0102'),
  (3, 'Hotel Sonnenhof', 2, 'desk@sonnenhof.example', NULL);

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
