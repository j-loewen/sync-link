-- The sample business database (sample.sql) for MySQL and MariaDB: the same tables and rows.
-- docker-compose.dev-dbs.yml loads it into the database "sample"; the tests create a database
-- of their own from it. Load it by hand with: mysql <database> < samples/sample.mysql.sql
-- It deliberately covers the cases sync-link must handle: auto-increment and UUID (text) keys, a
-- composite key, foreign keys, defaults, a generated column, unique keys, and a table without a
-- primary key.

CREATE TABLE regions (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(50) NOT NULL UNIQUE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE technicians (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  login VARCHAR(32) NOT NULL UNIQUE,
  full_name VARCHAR(100) NOT NULL,
  region_id INT,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  -- bcrypt, set by the company's own app (the external user source of sync-link can use it)
  password_hash VARCHAR(100),
  FOREIGN KEY (region_id) REFERENCES regions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE customers (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  region_id INT NOT NULL,
  email TEXT,
  phone VARCHAR(30),
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (region_id) REFERENCES regions(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE products (
  sku VARCHAR(20) PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  price DECIMAL(10,2) NOT NULL,
  stock INT NOT NULL DEFAULT 0,
  picture BLOB
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE work_orders (
  id CHAR(36) PRIMARY KEY,
  customer_id BIGINT NOT NULL,
  technician_id BIGINT,
  scheduled_on DATE,
  status VARCHAR(20) NOT NULL DEFAULT 'open',
  notes TEXT,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (customer_id) REFERENCES customers(id),
  FOREIGN KEY (technician_id) REFERENCES technicians(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE work_order_lines (
  work_order_id CHAR(36) NOT NULL,
  line_no INT NOT NULL,
  sku VARCHAR(20) NOT NULL,
  quantity FLOAT NOT NULL DEFAULT 1,
  unit_price DECIMAL(10,2) NOT NULL,
  line_total DECIMAL(12,2) AS (quantity * unit_price) STORED,
  PRIMARY KEY (work_order_id, line_no),
  FOREIGN KEY (work_order_id) REFERENCES work_orders(id) ON DELETE CASCADE,
  FOREIGN KEY (sku) REFERENCES products(sku)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

-- No primary key: shown in the schema browser, but it cannot be synchronized.
CREATE TABLE audit_log (
  logged_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  message TEXT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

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
