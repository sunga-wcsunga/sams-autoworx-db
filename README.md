# SAM'S Autoworx & Auto Detailing — Workshop Management System

A 3NF-normalized MySQL relational database and Node.js / Express web portal built for **SAM'S Autoworx & Auto Detailing** (Cagayan de Oro City).

## Database Architecture (3NF)
- **`customer`** & **`vehicle`** (`plate_no` as natural Primary Key)
- **`employee`** (Service Advisors, Senior Mechanics, Auto Detailers, Body & Paint Specialists, Auto Electricians)
- **`part_inventory`** (Stock-tracked spare parts with full CRUD)
- **`service_type`** (Service catalog with custom per-vehicle pricing)
- **`job_order`** & **`jo_line_item`** (Tracks Service Advisor `prepared_by_emp_id` and per-service technician `assigned_employee_id`)
- **MySQL Triggers**: Automatic calculation of `line_total` and `grand_total`, plus automatic inventory deduction upon client approval (`Quoted` → `Approved`).

## Setup Instructions
1. Run `sams_autoworx.sql` in **MySQL Workbench** to create `sams_autoworx_db`, triggers, and seed data.
2. Install dependencies:
   ```bash
   npm install