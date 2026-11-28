DROP DATABASE IF EXISTS sams_autoworx_db;
CREATE DATABASE sams_autoworx_db;
USE sams_autoworx_db;

-- 1. CUSTOMER
CREATE TABLE customer (
    customer_id INT AUTO_INCREMENT PRIMARY KEY,
    full_name   VARCHAR(80) NOT NULL,
    contact_no  VARCHAR(20) NOT NULL,
    email       VARCHAR(80) NULL UNIQUE,
    address     VARCHAR(150) NULL
);

-- 2. VEHICLE
CREATE TABLE vehicle (
    plate_no    VARCHAR(30) PRIMARY KEY,
    customer_id INT NOT NULL,
    make        VARCHAR(40) NOT NULL,
    model       VARCHAR(40) NOT NULL,
    year_model  INT NULL,
    color       VARCHAR(30) NULL,
    CONSTRAINT fk_vehicle_customer FOREIGN KEY (customer_id)
        REFERENCES customer(customer_id) ON UPDATE CASCADE ON DELETE RESTRICT
);

-- 3. EMPLOYEE PROFILE
CREATE TABLE employee (
    employee_id INT AUTO_INCREMENT PRIMARY KEY,
    full_name   VARCHAR(80) NOT NULL,
    role        ENUM('Service Advisor', 'Senior Mechanic', 'Auto Detailer', 'Body & Paint Specialist', 'Auto Electrician') NOT NULL,
    specialty   VARCHAR(100) NULL,
    contact_no  VARCHAR(20) NULL,
    status      ENUM('Active', 'On Leave', 'Inactive') DEFAULT 'Active'
);

-- 4. PARTS INVENTORY
CREATE TABLE part_inventory (
    part_id     INT AUTO_INCREMENT PRIMARY KEY,
    part_code   VARCHAR(20) NOT NULL UNIQUE,
    part_name   VARCHAR(120) NOT NULL,
    unit_price  DECIMAL(10, 2) NOT NULL CHECK (unit_price >= 0),
    stock_qty   INT NOT NULL DEFAULT 0 CHECK (stock_qty >= 0)
);

-- 5. SERVICE TYPES
CREATE TABLE service_type (
    service_id   INT AUTO_INCREMENT PRIMARY KEY,
    service_name VARCHAR(120) NOT NULL UNIQUE,
    category     ENUM('Detailing', 'Mechanical', 'Body & Paint', 'Electrical') NOT NULL
);

-- 6. JOB ORDER
CREATE TABLE job_order (
    jo_id                INT AUTO_INCREMENT PRIMARY KEY,
    plate_no             VARCHAR(30) NOT NULL,
    prepared_by_emp_id   INT NOT NULL,
    jo_date              DATE NOT NULL,
    general_description  VARCHAR(150) NULL,
    status               ENUM('Quoted', 'Approved', 'In Progress', 'Completed', 'Paid') DEFAULT 'Quoted',
    conforme_signed      BOOLEAN NOT NULL DEFAULT FALSE,
    conforme_date        DATE NULL,
    grand_total          DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
    CONSTRAINT fk_jo_vehicle FOREIGN KEY (plate_no)
        REFERENCES vehicle(plate_no) ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT fk_jo_advisor FOREIGN KEY (prepared_by_emp_id)
        REFERENCES employee(employee_id) ON UPDATE CASCADE ON DELETE RESTRICT
);

-- 7. JOB ORDER LINE ITEMS
CREATE TABLE jo_line_item (
    line_item_id         INT AUTO_INCREMENT PRIMARY KEY,
    jo_id                INT NOT NULL,
    item_type            ENUM('Part', 'Service') NOT NULL,
    part_id              INT NULL,
    assigned_employee_id INT NULL,
    description          VARCHAR(150) NOT NULL,
    quantity             INT NOT NULL CHECK (quantity > 0),
    unit_price           DECIMAL(10, 2) NOT NULL CHECK (unit_price >= 0),
    line_total           DECIMAL(10, 2) NOT NULL DEFAULT 0.00,
    CONSTRAINT fk_li_jo FOREIGN KEY (jo_id)
        REFERENCES job_order(jo_id) ON UPDATE CASCADE ON DELETE CASCADE,
    CONSTRAINT fk_li_part FOREIGN KEY (part_id)
        REFERENCES part_inventory(part_id) ON UPDATE CASCADE ON DELETE RESTRICT,
    CONSTRAINT fk_li_employee FOREIGN KEY (assigned_employee_id)
        REFERENCES employee(employee_id) ON UPDATE CASCADE ON DELETE RESTRICT
);

-- TRIGGERS
DELIMITER $$

CREATE TRIGGER trg_before_li_insert
BEFORE INSERT ON jo_line_item
FOR EACH ROW
BEGIN
    SET NEW.line_total = NEW.quantity * NEW.unit_price;
END$$

CREATE TRIGGER trg_after_li_insert
AFTER INSERT ON jo_line_item
FOR EACH ROW
BEGIN
    UPDATE job_order
    SET grand_total = (SELECT COALESCE(SUM(line_total), 0) FROM jo_line_item WHERE jo_id = NEW.jo_id)
    WHERE jo_id = NEW.jo_id;
END$$

CREATE TRIGGER trg_deduct_part_stock_on_approval
AFTER UPDATE ON job_order
FOR EACH ROW
BEGIN
    IF OLD.status = 'Quoted' AND NEW.status = 'Approved' THEN
        UPDATE part_inventory p
        JOIN jo_line_item li ON p.part_id = li.part_id
        SET p.stock_qty = p.stock_qty - li.quantity
        WHERE li.jo_id = NEW.jo_id AND li.item_type = 'Part';
    END IF;
END$$

DELIMITER ;

-- SEED DATA
INSERT INTO employee (full_name, role, specialty, contact_no, status) VALUES
('Wencie Sunga', 'Service Advisor', 'Client Quotations & Diagnostics', '0927-485-8646', 'Active'),
('Carlo Mendoza', 'Auto Detailer', 'Ceramic Coating & Paint Correction', '0917-821-3304', 'Active'),
('Dante Villanueva', 'Senior Mechanic', 'Engine PMS, Brakes & Suspension', '0918-402-9915', 'Active'),
('Rico Navarro', 'Auto Electrician', 'Wiring, AC & Battery Systems', '0926-774-1208', 'Active');

INSERT INTO customer (full_name, contact_no, email, address) VALUES
('Marco Antonio Reyes', '0917-552-1401', 'm.reyes@gmail.com', 'Carmen, Cagayan de Oro City'),
('Clarissa Mae Dizon', '0918-634-8920', 'clarissa.dizon@yahoo.com', 'Nazareth, Cagayan de Oro City');

INSERT INTO vehicle (plate_no, customer_id, make, model, year_model, color) VALUES
('KAD-4821', 1, 'Toyota', 'Vios 1.3 XLE', 2022, 'Silver Metallic'),
('KAE-9104', 2, 'Mitsubishi', 'Montero Sport', 2021, 'Jet Black');

INSERT INTO part_inventory (part_code, part_name, unit_price, stock_qty) VALUES
('PRT-OIL-01', 'Fully Synthetic Engine Oil 5W-30 (4L)', 2400.00, 42),
('PRT-FLT-01', 'OEM Oil Filter Element', 450.00, 65),
('PRT-BRK-02', 'Ceramic Brake Pads Set (Front)', 2250.00, 28),
('PRT-WPR-01', 'All-Season Silicone Wiper Blades (Pair)', 850.00, 34);

INSERT INTO service_type (service_name, category) VALUES
('Full Exterior Ceramic Coating', 'Detailing'),
('Interior Deep Cleaning & Sanitation', 'Detailing'),
('Periodic Maintenance Service (PMS) Labor', 'Mechanical'),
('Brake System Overhaul & Bleeding', 'Mechanical'),
('Engine Bay Detailing & Degreasing', 'Detailing');

INSERT INTO job_order (plate_no, prepared_by_emp_id, jo_date, general_description, status, conforme_signed, conforme_date) VALUES
('KAD-4821', 1, CURDATE(), 'Sedan Ceramic Coating & Interior Detail', 'Paid', TRUE, CURDATE()),
('KAE-9104', 1, CURDATE(), 'SUV 20,000km PMS & Oil Change', 'Quoted', FALSE, NULL);

INSERT INTO jo_line_item (jo_id, item_type, part_id, assigned_employee_id, description, quantity, unit_price) VALUES
(1, 'Service', NULL, 2, 'Full Exterior Ceramic Coating (Sedan Package)', 1, 12000.00),
(1, 'Service', NULL, 2, 'Interior Deep Cleaning & Anti-Bacterial Fogging', 1, 3500.00),
(2, 'Service', NULL, 3, 'Periodic Maintenance Service (PMS) Labor - SUV', 1, 2800.00),
(2, 'Part', 1, NULL, 'Fully Synthetic Engine Oil 5W-30 (4L)', 1, 2400.00),
(2, 'Part', 2, NULL, 'OEM Oil Filter Element', 1, 450.00);