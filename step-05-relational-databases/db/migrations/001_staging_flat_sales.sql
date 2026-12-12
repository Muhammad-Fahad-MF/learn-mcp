-- 001_staging_flat_sales.sql
-- Unnormalized staging spreadsheet of one year of Stockroom B2B sales (2025).
-- Deliberately violates 1NF, 2NF and 3NF so we can demonstrate update, insert
-- and delete anomalies before normalizing in subsequent migrations.

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  row_id INTEGER GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  order_status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  category_description TEXT NOT NULL,
  unit_price NUMERIC(10, 2) NOT NULL,
  quantity INTEGER NOT NULL,
  line_total NUMERIC(10, 2) NOT NULL
);

INSERT INTO staging.flat_sales (
  order_id, order_date, order_status,
  customer_id, customer_name, customer_email, customer_city,
  product_id, product_name, category_name, category_description,
  unit_price, quantity, line_total
) VALUES
  -- January 2025
  ('ORD-2025-001', '2025-01-08', 'completed', 'CUST-01', 'Ayesha Khan', 'ayesha@crescentgoods.pk', 'Lahore', 'PROD-01', 'Heavy-Duty Barcode Scanner', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 149.00, 2, 298.00),
  ('ORD-2025-001', '2025-01-08', 'completed', 'CUST-01', 'Ayesha Khan', 'ayesha@crescentgoods.pk', 'Lahore', 'PROD-04', 'Thermal Label Roll (10-Pack)', 'Consumables', 'Thermal labels, receipts and printer ribbons', 36.00, 5, 180.00),
  ('ORD-2025-002', '2025-01-14', 'completed', 'CUST-02', 'Bilal Ahmed', 'bilal@sindhtraders.pk', 'Karachi', 'PROD-02', 'Desktop Thermal Label Printer', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 219.00, 1, 219.00),
  ('ORD-2025-002', '2025-01-14', 'completed', 'CUST-02', 'Bilal Ahmed', 'bilal@sindhtraders.pk', 'Karachi', 'PROD-06', 'Wax Thermal Transfer Ribbon (6-Pack)', 'Consumables', 'Thermal labels, receipts and printer ribbons', 42.00, 3, 126.00),
  ('ORD-2025-003', '2025-01-21', 'completed', 'CUST-04', 'Usman Tariq', 'usman@lahorewholesale.pk', 'Lahore', 'PROD-07', 'Steel Warehouse Shelving Unit', 'Storage & Shelving', 'Heavy-duty steel racks, bins and totes', 260.00, 2, 520.00),
  ('ORD-2025-004', '2025-01-28', 'completed', 'CUST-03', 'Sana Farooq', 'sana@almadinamart.pk', 'Rawalpindi', 'PROD-10', 'Corrugated Shipping Boxes (50-Pack)', 'Packaging', 'Shipping cartons, tape and protective wrap', 55.00, 4, 220.00),

  -- February 2025 (ORD-2025-007 puts multiple products in one cell — 1NF violation)
  ('ORD-2025-005', '2025-02-05', 'completed', 'CUST-05', 'Hina Siddiqui', 'hina@karachibazaar.pk', 'Karachi', 'PROD-03', 'Compact Receipt Printer', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 175.00, 2, 350.00),
  ('ORD-2025-005', '2025-02-05', 'completed', 'CUST-05', 'Hina Siddiqui', 'hina@karachibazaar.pk', 'Karachi', 'PROD-05', 'POS Receipt Paper (50-Roll Case)', 'Consumables', 'Thermal labels, receipts and printer ribbons', 48.00, 4, 192.00),
  ('ORD-2025-006', '2025-02-12', 'completed', 'CUST-06', 'Kamran Raza', 'kamran@faisalabadfoods.pk', 'Faisalabad', 'PROD-08', 'Stackable Parts Bins (12-Pack)', 'Storage & Shelving', 'Heavy-duty steel racks, bins and totes', 64.00, 3, 192.00),
  ('ORD-2025-007', '2025-02-19', 'completed', 'CUST-03', 'Sana Farooq', 'sana@almadinamart.pk', 'Rawalpindi', 'PROD-01, PROD-04', 'Heavy-Duty Barcode Scanner, Thermal Label Roll (10-Pack)', 'Hardware, Consumables', 'Scanners, POS terminals and warehouse electronics; Thermal labels, receipts and printer ribbons', 185.00, 1, 185.00),
  ('ORD-2025-008', '2025-02-26', 'completed', 'CUST-01', 'Ayesha Khan', 'ayesha@crescentgoods.pk', 'Lahore', 'PROD-10', 'Corrugated Shipping Boxes (50-Pack)', 'Packaging', 'Shipping cartons, tape and protective wrap', 55.00, 6, 330.00),
  ('ORD-2025-008', '2025-02-26', 'completed', 'CUST-01', 'Ayesha Khan', 'ayesha@crescentgoods.pk', 'Lahore', 'PROD-11', 'Industrial Packing Tape (36-Pack)', 'Packaging', 'Shipping cartons, tape and protective wrap', 32.00, 4, 128.00),

  -- March 2025
  ('ORD-2025-009', '2025-03-04', 'completed', 'CUST-07', 'Nadia Malik', 'nadia@capitalgrocer.pk', 'Islamabad', 'PROD-02', 'Desktop Thermal Label Printer', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 219.00, 2, 438.00),
  ('ORD-2025-010', '2025-03-11', 'completed', 'CUST-02', 'Bilal Ahmed', 'bilal@sindhtraders.pk', 'Karachi', 'PROD-01', 'Heavy-Duty Barcode Scanner', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 149.00, 3, 447.00),
  ('ORD-2025-010', '2025-03-11', 'completed', 'CUST-02', 'Bilal Ahmed', 'bilal@sindhtraders.pk', 'Karachi', 'PROD-04', 'Thermal Label Roll (10-Pack)', 'Consumables', 'Thermal labels, receipts and printer ribbons', 36.00, 8, 288.00),
  ('ORD-2025-011', '2025-03-18', 'completed', 'CUST-08', 'Zainab Iqbal', 'zainab@sialkotsupply.pk', 'Sialkot', 'PROD-09', 'Heavy-Duty Pallet Tote (4-Pack)', 'Storage & Shelving', 'Heavy-duty steel racks, bins and totes', 92.00, 3, 276.00),
  ('ORD-2025-012', '2025-03-25', 'cancelled', 'CUST-04', 'Usman Tariq', 'usman@lahorewholesale.pk', 'Lahore', 'PROD-03', 'Compact Receipt Printer', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 175.00, 1, 175.00),

  -- April 2025
  ('ORD-2025-013', '2025-04-03', 'completed', 'CUST-01', 'Ayesha Khan', 'ayesha@crescentgoods.pk', 'Lahore', 'PROD-07', 'Steel Warehouse Shelving Unit', 'Storage & Shelving', 'Heavy-duty steel racks, bins and totes', 260.00, 1, 260.00),
  ('ORD-2025-013', '2025-04-03', 'completed', 'CUST-01', 'Ayesha Khan', 'ayesha@crescentgoods.pk', 'Lahore', 'PROD-08', 'Stackable Parts Bins (12-Pack)', 'Storage & Shelving', 'Heavy-duty steel racks, bins and totes', 64.00, 5, 320.00),
  ('ORD-2025-014', '2025-04-10', 'completed', 'CUST-09', 'Hamza Qureshi', 'hamza@peshawarmerchants.pk', 'Peshawar', 'PROD-05', 'POS Receipt Paper (50-Roll Case)', 'Consumables', 'Thermal labels, receipts and printer ribbons', 48.00, 6, 288.00),
  ('ORD-2025-015', '2025-04-17', 'completed', 'CUST-05', 'Hina Siddiqui', 'hina@karachibazaar.pk', 'Karachi', 'PROD-10', 'Corrugated Shipping Boxes (50-Pack)', 'Packaging', 'Shipping cartons, tape and protective wrap', 55.00, 5, 275.00),
  ('ORD-2025-016', '2025-04-24', 'completed', 'CUST-06', 'Kamran Raza', 'kamran@faisalabadfoods.pk', 'Faisalabad', 'PROD-04', 'Thermal Label Roll (10-Pack)', 'Consumables', 'Thermal labels, receipts and printer ribbons', 36.00, 10, 360.00),

  -- May 2025 (ORD-2025-019 puts three products in one cell — 1NF violation)
  ('ORD-2025-017', '2025-05-06', 'completed', 'CUST-02', 'Bilal Ahmed', 'bilal@sindhtraders.pk', 'Karachi', 'PROD-09', 'Heavy-Duty Pallet Tote (4-Pack)', 'Storage & Shelving', 'Heavy-duty steel racks, bins and totes', 92.00, 2, 184.00),
  ('ORD-2025-018', '2025-05-14', 'completed', 'CUST-04', 'Usman Tariq', 'usman@lahorewholesale.pk', 'Lahore', 'PROD-01', 'Heavy-Duty Barcode Scanner', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 149.00, 4, 596.00),
  ('ORD-2025-018', '2025-05-14', 'completed', 'CUST-04', 'Usman Tariq', 'usman@lahorewholesale.pk', 'Lahore', 'PROD-06', 'Wax Thermal Transfer Ribbon (6-Pack)', 'Consumables', 'Thermal labels, receipts and printer ribbons', 42.00, 5, 210.00),
  ('ORD-2025-019', '2025-05-22', 'completed', 'CUST-05', 'Hina Siddiqui', 'hina@karachibazaar.pk', 'Karachi', 'PROD-02, PROD-04, PROD-06', 'Desktop Thermal Label Printer, Thermal Label Roll (10-Pack), Wax Thermal Transfer Ribbon (6-Pack)', 'Hardware, Consumables, Consumables', 'Scanners, POS terminals and warehouse electronics; Thermal labels, receipts and printer ribbons', 297.00, 2, 594.00),
  ('ORD-2025-020', '2025-05-29', 'completed', 'CUST-07', 'Nadia Malik', 'nadia@capitalgrocer.pk', 'Islamabad', 'PROD-11', 'Industrial Packing Tape (36-Pack)', 'Packaging', 'Shipping cartons, tape and protective wrap', 32.00, 6, 192.00),

  -- June 2025
  ('ORD-2025-021', '2025-06-04', 'completed', 'CUST-01', 'Ayesha Khan', 'ayesha@crescentgoods.pk', 'Lahore', 'PROD-01', 'Heavy-Duty Barcode Scanner', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 149.00, 2, 298.00),
  ('ORD-2025-022', '2025-06-11', 'completed', 'CUST-08', 'Zainab Iqbal', 'zainab@sialkotsupply.pk', 'Sialkot', 'PROD-07', 'Steel Warehouse Shelving Unit', 'Storage & Shelving', 'Heavy-duty steel racks, bins and totes', 260.00, 3, 780.00),
  ('ORD-2025-022', '2025-06-11', 'completed', 'CUST-08', 'Zainab Iqbal', 'zainab@sialkotsupply.pk', 'Sialkot', 'PROD-09', 'Heavy-Duty Pallet Tote (4-Pack)', 'Storage & Shelving', 'Heavy-duty steel racks, bins and totes', 92.00, 4, 368.00),
  ('ORD-2025-023', '2025-06-18', 'completed', 'CUST-03', 'Sana Farooq', 'sana@almadinamart.pk', 'Rawalpindi', 'PROD-03', 'Compact Receipt Printer', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 175.00, 1, 175.00),
  ('ORD-2025-024', '2025-06-26', 'completed', 'CUST-09', 'Hamza Qureshi', 'hamza@peshawarmerchants.pk', 'Peshawar', 'PROD-10', 'Corrugated Shipping Boxes (50-Pack)', 'Packaging', 'Shipping cartons, tape and protective wrap', 55.00, 8, 440.00),

  -- July 2025 (CUST-01 relocated to Islamabad — old Jan-Jun rows still say Lahore; PROD-01 price rose to 159.00)
  ('ORD-2025-025', '2025-07-07', 'completed', 'CUST-01', 'Ayesha Khan', 'ayesha@crescentgoods.pk', 'Islamabad', 'PROD-01', 'Heavy-Duty Barcode Scanner', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 159.00, 3, 477.00),
  ('ORD-2025-025', '2025-07-07', 'completed', 'CUST-01', 'Ayesha Khan', 'ayesha@crescentgoods.pk', 'Islamabad', 'PROD-04', 'Thermal Label Roll (10-Pack)', 'Consumables', 'Thermal labels, receipts and printer ribbons', 36.00, 6, 216.00),
  ('ORD-2025-026', '2025-07-15', 'completed', 'CUST-06', 'Kamran Raza', 'kamran@faisalabadfoods.pk', 'Faisalabad', 'PROD-02', 'Desktop Thermal Label Printer', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 219.00, 2, 438.00),
  ('ORD-2025-027', '2025-07-22', 'completed', 'CUST-02', 'Bilal Ahmed', 'bilal@sindhtraders.pk', 'Karachi', 'PROD-05', 'POS Receipt Paper (50-Roll Case)', 'Consumables', 'Thermal labels, receipts and printer ribbons', 48.00, 5, 240.00),
  ('ORD-2025-028', '2025-07-29', 'completed', 'CUST-04', 'Usman Tariq', 'usman@lahorewholesale.pk', 'Lahore', 'PROD-08', 'Stackable Parts Bins (12-Pack)', 'Storage & Shelving', 'Heavy-duty steel racks, bins and totes', 64.00, 6, 384.00),

  -- August 2025 (ORD-2025-031 puts two products in one cell — 1NF violation)
  ('ORD-2025-029', '2025-08-05', 'completed', 'CUST-07', 'Nadia Malik', 'nadia@capitalgrocer.pk', 'Islamabad', 'PROD-01', 'Heavy-Duty Barcode Scanner', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 159.00, 2, 318.00),
  ('ORD-2025-030', '2025-08-10', 'completed', 'CUST-05', 'Hina Siddiqui', 'hina@karachibazaar.pk', 'Karachi', 'PROD-07', 'Steel Warehouse Shelving Unit', 'Storage & Shelving', 'Heavy-duty steel racks, bins and totes', 260.00, 2, 520.00),
  ('ORD-2025-031', '2025-08-14', 'completed', 'CUST-02', 'Bilal Ahmed', 'bilal@sindhtraders.pk', 'Karachi', 'PROD-10, PROD-11', 'Corrugated Shipping Boxes (50-Pack), Industrial Packing Tape (36-Pack)', 'Packaging, Packaging', 'Shipping cartons, tape and protective wrap', 87.00, 3, 261.00),
  ('ORD-2025-032', '2025-08-25', 'completed', 'CUST-08', 'Zainab Iqbal', 'zainab@sialkotsupply.pk', 'Sialkot', 'PROD-06', 'Wax Thermal Transfer Ribbon (6-Pack)', 'Consumables', 'Thermal labels, receipts and printer ribbons', 42.00, 4, 168.00),
  ('ORD-2025-032', '2025-08-25', 'completed', 'CUST-08', 'Zainab Iqbal', 'zainab@sialkotsupply.pk', 'Sialkot', 'PROD-04', 'Thermal Label Roll (10-Pack)', 'Consumables', 'Thermal labels, receipts and printer ribbons', 36.00, 4, 144.00),

  -- September 2025
  ('ORD-2025-033', '2025-09-03', 'completed', 'CUST-01', 'Ayesha Khan', 'ayesha@crescentgoods.pk', 'Islamabad', 'PROD-02', 'Desktop Thermal Label Printer', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 219.00, 1, 219.00),
  ('ORD-2025-033', '2025-09-03', 'completed', 'CUST-01', 'Ayesha Khan', 'ayesha@crescentgoods.pk', 'Islamabad', 'PROD-06', 'Wax Thermal Transfer Ribbon (6-Pack)', 'Consumables', 'Thermal labels, receipts and printer ribbons', 42.00, 4, 168.00),
  ('ORD-2025-034', '2025-09-12', 'completed', 'CUST-03', 'Sana Farooq', 'sana@almadinamart.pk', 'Rawalpindi', 'PROD-09', 'Heavy-Duty Pallet Tote (4-Pack)', 'Storage & Shelving', 'Heavy-duty steel racks, bins and totes', 92.00, 3, 276.00),
  ('ORD-2025-035', '2025-09-19', 'completed', 'CUST-09', 'Hamza Qureshi', 'hamza@peshawarmerchants.pk', 'Peshawar', 'PROD-03', 'Compact Receipt Printer', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 175.00, 2, 350.00),
  ('ORD-2025-036', '2025-09-26', 'cancelled', 'CUST-06', 'Kamran Raza', 'kamran@faisalabadfoods.pk', 'Faisalabad', 'PROD-10', 'Corrugated Shipping Boxes (50-Pack)', 'Packaging', 'Shipping cartons, tape and protective wrap', 55.00, 2, 110.00),

  -- October 2025 (ORD-2025-041 puts two products in one cell — 1NF violation)
  ('ORD-2025-037', '2025-10-06', 'completed', 'CUST-04', 'Usman Tariq', 'usman@lahorewholesale.pk', 'Lahore', 'PROD-01', 'Heavy-Duty Barcode Scanner', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 159.00, 3, 477.00),
  ('ORD-2025-038', '2025-10-13', 'completed', 'CUST-05', 'Hina Siddiqui', 'hina@karachibazaar.pk', 'Karachi', 'PROD-05', 'POS Receipt Paper (50-Roll Case)', 'Consumables', 'Thermal labels, receipts and printer ribbons', 48.00, 7, 336.00),
  ('ORD-2025-039', '2025-10-20', 'completed', 'CUST-07', 'Nadia Malik', 'nadia@capitalgrocer.pk', 'Islamabad', 'PROD-10', 'Corrugated Shipping Boxes (50-Pack)', 'Packaging', 'Shipping cartons, tape and protective wrap', 55.00, 5, 275.00),
  ('ORD-2025-040', '2025-10-24', 'completed', 'CUST-02', 'Bilal Ahmed', 'bilal@sindhtraders.pk', 'Karachi', 'PROD-08', 'Stackable Parts Bins (12-Pack)', 'Storage & Shelving', 'Heavy-duty steel racks, bins and totes', 64.00, 4, 256.00),
  ('ORD-2025-041', '2025-10-27', 'completed', 'CUST-06', 'Kamran Raza', 'kamran@faisalabadfoods.pk', 'Faisalabad', 'PROD-07, PROD-08', 'Steel Warehouse Shelving Unit, Stackable Parts Bins (12-Pack)', 'Storage & Shelving, Storage & Shelving', 'Heavy-duty steel racks, bins and totes', 324.00, 1, 324.00),

  -- November 2025
  ('ORD-2025-042', '2025-11-04', 'completed', 'CUST-01', 'Ayesha Khan', 'ayesha@crescentgoods.pk', 'Islamabad', 'PROD-10', 'Corrugated Shipping Boxes (50-Pack)', 'Packaging', 'Shipping cartons, tape and protective wrap', 55.00, 10, 550.00),
  ('ORD-2025-042', '2025-11-04', 'completed', 'CUST-01', 'Ayesha Khan', 'ayesha@crescentgoods.pk', 'Islamabad', 'PROD-11', 'Industrial Packing Tape (36-Pack)', 'Packaging', 'Shipping cartons, tape and protective wrap', 32.00, 8, 256.00),
  ('ORD-2025-043', '2025-11-11', 'completed', 'CUST-08', 'Zainab Iqbal', 'zainab@sialkotsupply.pk', 'Sialkot', 'PROD-01', 'Heavy-Duty Barcode Scanner', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 159.00, 2, 318.00),
  ('ORD-2025-044', '2025-11-18', 'completed', 'CUST-03', 'Sana Farooq', 'sana@almadinamart.pk', 'Rawalpindi', 'PROD-02', 'Desktop Thermal Label Printer', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 219.00, 1, 219.00),
  ('ORD-2025-044', '2025-11-18', 'completed', 'CUST-03', 'Sana Farooq', 'sana@almadinamart.pk', 'Rawalpindi', 'PROD-04', 'Thermal Label Roll (10-Pack)', 'Consumables', 'Thermal labels, receipts and printer ribbons', 36.00, 5, 180.00),
  ('ORD-2025-045', '2025-11-25', 'completed', 'CUST-09', 'Hamza Qureshi', 'hamza@peshawarmerchants.pk', 'Peshawar', 'PROD-07', 'Steel Warehouse Shelving Unit', 'Storage & Shelving', 'Heavy-duty steel racks, bins and totes', 260.00, 2, 520.00),

  -- December 2025 (ORD-2025-048 is the sole order for CUST-10 and PROD-12 — delete anomaly)
  ('ORD-2025-046', '2025-12-03', 'completed', 'CUST-05', 'Hina Siddiqui', 'hina@karachibazaar.pk', 'Karachi', 'PROD-01', 'Heavy-Duty Barcode Scanner', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 159.00, 4, 636.00),
  ('ORD-2025-046', '2025-12-03', 'completed', 'CUST-05', 'Hina Siddiqui', 'hina@karachibazaar.pk', 'Karachi', 'PROD-05', 'POS Receipt Paper (50-Roll Case)', 'Consumables', 'Thermal labels, receipts and printer ribbons', 48.00, 6, 288.00),
  ('ORD-2025-047', '2025-12-10', 'completed', 'CUST-04', 'Usman Tariq', 'usman@lahorewholesale.pk', 'Lahore', 'PROD-09', 'Heavy-Duty Pallet Tote (4-Pack)', 'Storage & Shelving', 'Heavy-duty steel racks, bins and totes', 92.00, 5, 460.00),
  ('ORD-2025-047', '2025-12-10', 'completed', 'CUST-04', 'Usman Tariq', 'usman@lahorewholesale.pk', 'Lahore', 'PROD-11', 'Industrial Packing Tape (36-Pack)', 'Packaging', 'Shipping cartons, tape and protective wrap', 32.00, 10, 320.00),
  ('ORD-2025-048', '2025-12-18', 'cancelled', 'CUST-10', 'Tariq Mahmood', 'tariq@indusretail.pk', 'Multan', 'PROD-12', 'RFID Handheld Reader', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 420.00, 1, 420.00),
  ('ORD-2025-049', '2025-12-22', 'pending', 'CUST-07', 'Nadia Malik', 'nadia@capitalgrocer.pk', 'Islamabad', 'PROD-03', 'Compact Receipt Printer', 'Hardware', 'Scanners, POS terminals and warehouse electronics', 175.00, 2, 350.00);
