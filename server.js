const express = require('express');
const mysql = require('mysql2/promise');
const cors = require('cors');
const path = require('path');

const app = express();

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ============================================================
// DATABASE CONFIGURATION
// Uses hosted MySQL when DATABASE_URL is available.
// Otherwise, connects to your local MySQL database.
// ============================================================

function createDatabasePool() {
  const poolOptions = {
    waitForConnections: true,
    connectionLimit: Number(process.env.DB_CONNECTION_LIMIT) || 10,
    queueLimit: 0
  };

  if (process.env.DATABASE_URL) {
    const databaseUrl = new URL(process.env.DATABASE_URL);

    const databaseName = decodeURIComponent(
      databaseUrl.pathname.replace(/^\/+/, '')
    );

    if (!databaseName) {
      throw new Error('DATABASE_URL must include a database name.');
    }

    return mysql.createPool({
      ...poolOptions,
      host: databaseUrl.hostname,
      port: Number(databaseUrl.port) || 3306,
      user: decodeURIComponent(databaseUrl.username),
      password: decodeURIComponent(databaseUrl.password),
      database: databaseName,
      ssl: process.env.DB_SSL === 'true' ? {} : undefined
    });
  }

  return mysql.createPool({
    ...poolOptions,
    host: process.env.DB_HOST || 'localhost',
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'sams_autoworx_db'
  });
}


// ============================================================
// DATABASE CONNECTION DIAGNOSTICS
// Never logs database usernames or passwords.
// ============================================================

const hasHostedDatabaseUrl = Boolean(process.env.DATABASE_URL);

if (hasHostedDatabaseUrl) {
  try {
    const diagnosticUrl = new URL(process.env.DATABASE_URL);

    console.log('[database] Hosted DATABASE_URL detected.');
    console.log(`[database] Host: ${diagnosticUrl.hostname}`);
    console.log(`[database] Port: ${diagnosticUrl.port || 3306}`);
    console.log(
      `[database] Database: ${decodeURIComponent(
        diagnosticUrl.pathname.replace(/^\/+/, '')
      )}`
    );

  } catch (err) {
    console.error(
      '[database] DATABASE_URL is set but is not a valid URL.'
    );
    throw err;
  }

} else {
  console.error(
    '[database] DATABASE_URL is missing. Falling back to local MySQL settings.'
  );
}

const pool = createDatabasePool();


// ============================================================
// DISPLAY ID FORMATTERS
// ============================================================

const fmtJo = (id) => `JO-2026-${String(id).padStart(4, '0')}`;
const fmtCust = (id) => `CUST-${String(id).padStart(4, '0')}`;
const fmtEmp = (id) => `EMP-${String(id).padStart(3, '0')}`;


// ============================================================
// 1. INITIAL DATA
// ============================================================

app.get('/api/init', async (req, res) => {
  try {
    const [employees] = await pool.query(
      'SELECT * FROM employee ORDER BY employee_id ASC'
    );

    const [parts] = await pool.query(
      'SELECT * FROM part_inventory ORDER BY part_name ASC'
    );

    const [services] = await pool.query(
      'SELECT * FROM service_type ORDER BY service_name ASC'
    );

    const [jobOrders] = await pool.query(
      `SELECT jo.*, v.make, v.model, c.customer_id, c.full_name,
              adv.full_name AS advisor_name,
              GROUP_CONCAT(DISTINCT tech.full_name SEPARATOR ', ') AS assigned_workers
       FROM job_order jo
       JOIN vehicle v ON jo.plate_no = v.plate_no
       JOIN customer c ON v.customer_id = c.customer_id
       JOIN employee adv ON jo.prepared_by_emp_id = adv.employee_id
       LEFT JOIN jo_line_item li ON jo.jo_id = li.jo_id AND li.item_type = 'Service'
       LEFT JOIN employee tech ON li.assigned_employee_id = tech.employee_id
       GROUP BY jo.jo_id
       ORDER BY jo.jo_id DESC`
    );

    const [[{ next_id }]] = await pool.query(
      `SELECT COALESCE(MAX(jo_id), 0) + 1 AS next_id FROM job_order`
    );

    res.json({
      employees: employees.map(e => ({
        ...e,
        emp_display: fmtEmp(e.employee_id)
      })),

      parts,
      services,

      nextJoDisplay: fmtJo(next_id),

      jobOrders: jobOrders.map(jo => ({
        ...jo,
        jo_display: fmtJo(jo.jo_id),
        cust_display: fmtCust(jo.customer_id)
      }))
    });

  } catch (err) {
    console.error('GET /api/init failed:', err);

    res.status(500).json({
      error: 'Unable to load application data.'
    });
  }
});


// ============================================================
// 2. GET SINGLE JOB ORDER
// ============================================================

app.get('/api/job-orders/:joId', async (req, res) => {
  try {
    const [joRows] = await pool.query(
      `SELECT jo.*, v.make, v.model, v.year_model, v.color,
              c.customer_id, c.full_name, c.contact_no, c.address,
              adv.full_name AS advisor_name
       FROM job_order jo
       JOIN vehicle v ON jo.plate_no = v.plate_no
       JOIN customer c ON v.customer_id = c.customer_id
       JOIN employee adv ON jo.prepared_by_emp_id = adv.employee_id
       WHERE jo.jo_id = ?`,
      [req.params.joId]
    );

    if (joRows.length === 0) {
      return res.status(404).json({
        error: 'Job Order not found'
      });
    }

    const [items] = await pool.query(
      `SELECT li.*, p.part_code, e.full_name AS worker_name, e.role AS worker_role
       FROM jo_line_item li
       LEFT JOIN part_inventory p ON li.part_id = p.part_id
       LEFT JOIN employee e ON li.assigned_employee_id = e.employee_id
       WHERE li.jo_id = ?
       ORDER BY li.item_type DESC, li.line_item_id ASC`,
      [req.params.joId]
    );

    const header = joRows[0];

    res.json({
      ...header,
      jo_display: fmtJo(header.jo_id),
      cust_display: fmtCust(header.customer_id),
      items
    });

  } catch (err) {
    console.error('GET /api/job-orders/:joId failed:', err);

    res.status(500).json({
      error: 'Unable to load this job order.'
    });
  }
});


// ============================================================
// 3. LOOKUP VEHICLE AND OWNER BY PLATE NUMBER
// ============================================================

app.get('/api/vehicles/:plateNo', async (req, res) => {
  try {
    const [rows] = await pool.execute(
      `SELECT v.*, c.full_name, c.contact_no
       FROM vehicle v
       JOIN customer c ON v.customer_id = c.customer_id
       WHERE v.plate_no = ?`,
      [req.params.plateNo.toUpperCase()]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        error: 'Plate number not found'
      });
    }

    res.json({
      ...rows[0],
      cust_display: fmtCust(rows[0].customer_id)
    });

  } catch (err) {
    console.error('GET /api/vehicles/:plateNo failed:', err);

    res.status(500).json({
      error: 'Unable to look up this vehicle.'
    });
  }
});


// ============================================================
// 4. REGISTER NEW CUSTOMER AND VEHICLE
// ============================================================

app.post('/api/customers', async (req, res) => {
  let conn;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const {
      full_name,
      contact_no,
      email,
      address,
      plate_no,
      make,
      model,
      year_model,
      color
    } = req.body;

    const [custResult] = await conn.execute(
      `INSERT INTO customer (full_name, contact_no, email, address)
       VALUES (?, ?, ?, ?)`,
      [full_name, contact_no, email || null, address || null]
    );

    const newCustId = custResult.insertId;

    await conn.execute(
      `INSERT INTO vehicle
       (plate_no, customer_id, make, model, year_model, color)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        plate_no.toUpperCase(),
        newCustId,
        make,
        model,
        year_model ? parseInt(year_model, 10) : null,
        color || null
      ]
    );

    await conn.commit();

    res.status(201).json({
      message: `Saved ${full_name} (${fmtCust(newCustId)}) with plate ${plate_no.toUpperCase()}!`,
      plate_no: plate_no.toUpperCase()
    });

  } catch (err) {
    if (conn) await conn.rollback();

    console.error('POST /api/customers failed:', err);

    res.status(500).json({
      error: 'Unable to save the customer and vehicle.'
    });

  } finally {
    if (conn) conn.release();
  }
});


// ============================================================
// 5. EMPLOYEE MANAGEMENT
// ============================================================

// ADD EMPLOYEE

app.post('/api/employees', async (req, res) => {
  try {
    const {
      full_name,
      role,
      specialty,
      contact_no,
      status
    } = req.body;

    await pool.execute(
      `INSERT INTO employee
       (full_name, role, specialty, contact_no, status)
       VALUES (?, ?, ?, ?, ?)`,
      [
        full_name,
        role,
        specialty || null,
        contact_no || null,
        status || 'Active'
      ]
    );

    res.status(201).json({
      message: 'Employee profile added!'
    });

  } catch (err) {
    console.error('POST /api/employees failed:', err);

    res.status(500).json({
      error: 'Unable to add employee.'
    });
  }
});


// UPDATE EMPLOYEE

app.put('/api/employees/:id', async (req, res) => {
  try {
    const {
      full_name,
      role,
      specialty,
      contact_no,
      status
    } = req.body;

    await pool.execute(
      `UPDATE employee
       SET full_name = ?, role = ?, specialty = ?,
           contact_no = ?, status = ?
       WHERE employee_id = ?`,
      [
        full_name,
        role,
        specialty || null,
        contact_no || null,
        status,
        req.params.id
      ]
    );

    res.json({
      message: 'Employee profile updated!'
    });

  } catch (err) {
    console.error('PUT /api/employees/:id failed:', err);

    res.status(500).json({
      error: 'Unable to update employee.'
    });
  }
});


// DELETE EMPLOYEE

app.delete('/api/employees/:id', async (req, res) => {
  try {
    await pool.execute(
      `DELETE FROM employee WHERE employee_id = ?`,
      [req.params.id]
    );

    res.json({
      message: 'Employee profile removed!'
    });

  } catch (err) {
    console.error('DELETE /api/employees/:id failed:', err);

    res.status(500).json({
      error: 'Cannot delete employee assigned to existing Job Orders (set status to Inactive instead).'
    });
  }
});


// ============================================================
// 6. PARTS INVENTORY MANAGEMENT
// ============================================================

// ADD PART

app.post('/api/parts', async (req, res) => {
  try {
    const {
      part_code,
      part_name,
      unit_price,
      stock_qty
    } = req.body;

    await pool.execute(
      `INSERT INTO part_inventory
       (part_code, part_name, unit_price, stock_qty)
       VALUES (?, ?, ?, ?)`,
      [
        part_code.toUpperCase(),
        part_name,
        parseFloat(unit_price),
        parseInt(stock_qty, 10)
      ]
    );

    res.status(201).json({
      message: 'Part added to inventory!'
    });

  } catch (err) {
    console.error('POST /api/parts failed:', err);

    res.status(500).json({
      error: 'Unable to add part to inventory.'
    });
  }
});


// UPDATE PART

app.put('/api/parts/:id', async (req, res) => {
  try {
    const {
      part_name,
      unit_price,
      stock_qty
    } = req.body;

    await pool.execute(
      `UPDATE part_inventory
       SET part_name = ?, unit_price = ?, stock_qty = ?
       WHERE part_id = ?`,
      [
        part_name,
        parseFloat(unit_price),
        parseInt(stock_qty, 10),
        req.params.id
      ]
    );

    res.json({
      message: 'Part updated!'
    });

  } catch (err) {
    console.error('PUT /api/parts/:id failed:', err);

    res.status(500).json({
      error: 'Unable to update part.'
    });
  }
});


// DELETE PART

app.delete('/api/parts/:id', async (req, res) => {
  try {
    await pool.execute(
      `DELETE FROM part_inventory WHERE part_id = ?`,
      [req.params.id]
    );

    res.json({
      message: 'Part deleted from inventory!'
    });

  } catch (err) {
    console.error('DELETE /api/parts/:id failed:', err);

    res.status(500).json({
      error: 'Cannot delete part used in an existing Job Order.'
    });
  }
});


// ============================================================
// 7. ADD NEW SERVICE TYPE
// ============================================================

app.post('/api/services', async (req, res) => {
  try {
    const {
      service_name,
      category
    } = req.body;

    const [result] = await pool.execute(
      `INSERT INTO service_type (service_name, category)
       VALUES (?, ?)`,
      [service_name, category || 'Mechanical']
    );

    res.status(201).json({
      service_id: result.insertId,
      service_name,
      message: 'New service added!'
    });

  } catch (err) {
    console.error('POST /api/services failed:', err);

    res.status(500).json({
      error: 'Unable to add service.'
    });
  }
});


// ============================================================
// 8. JOB ORDER MANAGEMENT
// ============================================================

// CREATE JOB ORDER

app.post('/api/job-orders', async (req, res) => {
  let conn;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const {
      plate_no,
      prepared_by_emp_id,
      general_description,
      conforme_signed,
      items
    } = req.body;

    // Validate stock availability before inserting.
    for (const item of items) {
      if (item.item_type === 'Part' && item.part_id) {
        const [[part]] = await conn.execute(
          `SELECT part_name, stock_qty
           FROM part_inventory
           WHERE part_id = ?`,
          [item.part_id]
        );

        if (!part || part.stock_qty < item.quantity) {
          throw new Error(
            `Insufficient stock for "${item.description}" (Available: ${part ? part.stock_qty : 0}, Requested: ${item.quantity}).`
          );
        }
      }
    }

    const status = conforme_signed ? 'Approved' : 'Quoted';

    const conforme_date = conforme_signed
      ? new Date().toISOString().slice(0, 10)
      : null;

    const [joResult] = await conn.execute(
      `INSERT INTO job_order
       (plate_no, prepared_by_emp_id, jo_date, general_description,
        status, conforme_signed, conforme_date)
       VALUES (?, ?, CURDATE(), ?, ?, ?, ?)`,
      [
        plate_no,
        prepared_by_emp_id || 1,
        general_description || null,
        status,
        conforme_signed,
        conforme_date
      ]
    );

    const newJoId = joResult.insertId;

    for (const item of items) {
      await conn.execute(
        `INSERT INTO jo_line_item
         (jo_id, item_type, part_id, assigned_employee_id,
          description, quantity, unit_price)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [
          newJoId,
          item.item_type,
          item.part_id || null,
          item.assigned_employee_id || null,
          item.description,
          item.quantity,
          item.unit_price
        ]
      );
    }

    if (conforme_signed) {
      await conn.execute(
        `UPDATE part_inventory p
         JOIN jo_line_item li ON p.part_id = li.part_id
         SET p.stock_qty = p.stock_qty - li.quantity
         WHERE li.jo_id = ? AND li.item_type = 'Part'`,
        [newJoId]
      );
    }

    await conn.commit();

    res.status(201).json({
      message: `Saved ${fmtJo(newJoId)} to MySQL!`
    });

  } catch (err) {
    if (conn) await conn.rollback();

    console.error('POST /api/job-orders failed:', err);

    res.status(400).json({
      error: err.message
    });

  } finally {
    if (conn) conn.release();
  }
});


// UPDATE JOB ORDER STATUS

app.patch('/api/job-orders/:joId/status', async (req, res) => {
  let conn;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const { status } = req.body;

    const [[currentJo]] = await conn.execute(
      `SELECT status FROM job_order WHERE jo_id = ?`,
      [req.params.joId]
    );

    if (
      currentJo &&
      currentJo.status === 'Quoted' &&
      status === 'Approved'
    ) {
      const [shortages] = await conn.execute(
        `SELECT p.part_name, p.stock_qty, li.quantity
         FROM jo_line_item li
         JOIN part_inventory p ON li.part_id = p.part_id
         WHERE li.jo_id = ?
           AND li.item_type = 'Part'
           AND p.stock_qty < li.quantity`,
        [req.params.joId]
      );

      if (shortages.length > 0) {
        throw new Error(
          `Cannot approve: Insufficient stock for ${shortages[0].part_name} (In stock: ${shortages[0].stock_qty}, Needed: ${shortages[0].quantity}).`
        );
      }
    }

    const isApprovedOrBeyond = [
      'Approved',
      'In Progress',
      'Completed',
      'Paid'
    ].includes(status);

    await conn.execute(
      `UPDATE job_order
       SET status = ?,
           conforme_signed = ?,
           conforme_date = IF(? = TRUE AND conforme_date IS NULL, CURDATE(), conforme_date)
       WHERE jo_id = ?`,
      [
        status,
        isApprovedOrBeyond,
        isApprovedOrBeyond,
        req.params.joId
      ]
    );

    await conn.commit();

    res.json({
      message: `Status updated to "${status}"!`
    });

  } catch (err) {
    if (conn) await conn.rollback();

    console.error('PATCH /api/job-orders/:joId/status failed:', err);

    res.status(400).json({
      error: err.message
    });

  } finally {
    if (conn) conn.release();
  }
});


// DELETE JOB ORDER

app.delete('/api/job-orders/:joId', async (req, res) => {
  let conn;

  try {
    conn = await pool.getConnection();
    await conn.beginTransaction();

    const [[jo]] = await conn.execute(
      `SELECT status FROM job_order WHERE jo_id = ?`,
      [req.params.joId]
    );

    // Restore part stock if an Approved or In Progress job order is deleted.
    if (jo && ['Approved', 'In Progress'].includes(jo.status)) {
      await conn.execute(
        `UPDATE part_inventory p
         JOIN jo_line_item li ON p.part_id = li.part_id
         SET p.stock_qty = p.stock_qty + li.quantity
         WHERE li.jo_id = ? AND li.item_type = 'Part'`,
        [req.params.joId]
      );
    }

    await conn.execute(
      `DELETE FROM job_order WHERE jo_id = ?`,
      [req.params.joId]
    );

    await conn.commit();

    res.json({
      message: 'Job Order deleted (and unused part stock restored if applicable)!'
    });

  } catch (err) {
    if (conn) await conn.rollback();

    console.error('DELETE /api/job-orders/:joId failed:', err);

    res.status(500).json({
      error: 'Unable to delete job order.'
    });

  } finally {
    if (conn) conn.release();
  }
});


// ============================================================
// 9. APPLICATION HEALTH CHECK
// ============================================================

app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok'
  });
});


// ============================================================
// 10. DATABASE HEALTH CHECK
// Tests the database connection without exposing credentials.
// ============================================================

app.get('/health/db', async (req, res) => {
  try {
    await pool.query('SELECT 1');

    res.status(200).json({
      status: 'ok',
      database: 'connected',
      source: hasHostedDatabaseUrl ? 'hosted' : 'local'
    });

  } catch (err) {
    console.error('[database] Health check failed:', err);

    res.status(503).json({
      status: 'error',
      database: 'unavailable',
      code: err.code || 'DB_CONNECTION_ERROR'
    });
  }
});


// ============================================================
// 11. START SERVER
// ============================================================

const PORT = Number(process.env.PORT) || 3000;

app.listen(PORT, '0.0.0.0', () => {
  console.log(`SAMS AutoWorx server running on port ${PORT}`);
});