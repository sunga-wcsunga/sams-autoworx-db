require('dotenv').config();
const express = require('express');
const { MongoClient, ObjectId, Decimal128 } = require('mongodb');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');

const app = express();

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ============================================================
// MONGODB ATLAS CONFIGURATION
// ============================================================

const MONGODB_URI =
  process.env.MONGODB_URI ||
  process.env.DATABASE_URL ||
  'mongodb://127.0.0.1:27017/sams-autoworks';

const DB_NAME = process.env.DB_NAME || 'sams-autoworks';

try {
  const diagnosticUrl = new URL(MONGODB_URI);
  console.log('[database] MongoDB URI detected.');
  console.log(`[database] Host: ${diagnosticUrl.hostname}`);
  console.log(`[database] Database: ${DB_NAME}`);
} catch (err) {
  console.error('[database] MONGODB_URI is not a valid URL.');
  throw err;
}

const client = new MongoClient(MONGODB_URI);
let db;

async function connectDB() {
  if (!db) {
    await client.connect();
    db = client.db(DB_NAME);
    console.log(`[database] Connected to MongoDB Atlas (${DB_NAME})`);
  }
  return db;
}

// ============================================================
// ADMIN AUTHENTICATION (STATELESS HMAC HTTP-ONLY COOKIE)
// ============================================================

const ADMIN_USERNAME = process.env.ADMIN_USERNAME || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin123';
const AUTH_SECRET = process.env.AUTH_SECRET || 'sams-autoworks-default-secret-2026';
const COOKIE_NAME = 'sams_admin_token';
const SESSION_MAX_AGE_SEC = 60 * 60 * 12; // 12 hours

function createSessionToken(username) {
  const payload = Buffer.from(
    JSON.stringify({
      user: username,
      exp: Date.now() + SESSION_MAX_AGE_SEC * 1000
    })
  ).toString('base64url');

  const sig = crypto
    .createHmac('sha256', AUTH_SECRET)
    .update(payload)
    .digest('base64url');

  return `${payload}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expectedSig = crypto
    .createHmac('sha256', AUTH_SECRET)
    .update(payload)
    .digest('base64url');

  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.exp || Date.now() > data.exp) return null;
    return data;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers?.cookie || '';
  const list = {};
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx > -1) {
      const key = part.slice(0, idx).trim();
      const val = part.slice(idx + 1).trim();
      list[key] = decodeURIComponent(val);
    }
  });
  return list;
}

function setAuthCookie(res, token) {
  const isProd = process.env.VERCEL === '1' || process.env.NODE_ENV === 'production';
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_MAX_AGE_SEC}`
  ];
  if (isProd) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearAuthCookie(res) {
  const isProd = process.env.VERCEL === '1' || process.env.NODE_ENV === 'production';
  const parts = [
    `${COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isProd) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

// Public Auth Routes
app.get('/api/auth/me', (req, res) => {
  const cookies = parseCookies(req);
  const session = verifySessionToken(cookies[COOKIE_NAME]);
  if (!session) {
    return res.status(401).json({ authenticated: false });
  }
  res.json({ authenticated: true, username: session.user });
});

app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  if (username === ADMIN_USERNAME && password === ADMIN_PASSWORD) {
    const token = createSessionToken(username);
    setAuthCookie(res, token);
    return res.json({ message: 'Login successful', username });
  }
  return res.status(401).json({ error: 'Invalid admin username or password.' });
});

app.post('/api/auth/logout', (req, res) => {
  clearAuthCookie(res);
  res.json({ message: 'Logged out.' });
});

// Protect all other /api/* endpoints
app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/auth/')) return next();
  const cookies = parseCookies(req);
  const session = verifySessionToken(cookies[COOKIE_NAME]);
  if (!session) {
    return res.status(401).json({ error: 'Unauthorized. Please log in as admin.' });
  }
  req.adminUser = session.user;
  next();
});

// ============================================================
// HELPERS & DISPLAY ID FORMATTERS
// ============================================================

const toObjectId = (id) => {
  if (!id) return null;
  if (id instanceof ObjectId) return id;
  if (ObjectId.isValid(id) && String(id).length === 24) {
    return new ObjectId(String(id));
  }
  return null;
};

const num = (val) => {
  if (val == null) return 0;
  if (typeof val === 'number') return val;
  if (val._bsontype === 'Decimal128' || typeof val.toString === 'function') {
    const parsed = parseFloat(val.toString());
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
};

const fmtDate = (val) => {
  if (!val) return '';
  if (val instanceof Date) return val.toISOString().slice(0, 10);
  if (typeof val === 'string') return val.slice(0, 10);
  if (typeof val === 'object' && val.$date) {
    const raw = typeof val.$date === 'object' ? val.$date.$numberLong : val.$date;
    const d = new Date(Number(raw) || raw);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
  }
  return '';
};

async function getNextJoSequence(database) {
  const lastJo = await database
    .collection('job_orders')
    .find({}, { projection: { jo_seq: 1, jo_number: 1 } })
    .sort({ _id: -1 })
    .limit(1)
    .toArray();

  if (lastJo.length === 0) return 1;
  if (typeof lastJo[0].jo_seq === 'number') return lastJo[0].jo_seq + 1;

  const match = String(lastJo[0].jo_number || '').match(/(\d+)$/);
  return match ? parseInt(match[1], 10) + 1 : 1;
}

const fmtJo = (seq) => `JO-2026-${String(seq).padStart(4, '0')}`;
const fmtCust = (id) => `CUST-${String(id).slice(-4).toUpperCase()}`;
const fmtEmp = (id) => `EMP-${String(id).slice(-3).toUpperCase()}`;

// ============================================================
// 1. INITIAL DATA
// ============================================================

app.get('/api/init', async (req, res) => {
  try {
    const database = await connectDB();

    const [rawEmployees, rawParts, rawServices, rawJobOrders, nextSeq] =
      await Promise.all([
        database.collection('employees').find({}).sort({ full_name: 1 }).toArray(),
        database.collection('part_inventory').find({}).sort({ part_name: 1 }).toArray(),
        database.collection('service_types').find({}).sort({ service_name: 1 }).toArray(),
        database.collection('job_orders').find({}).sort({ _id: -1 }).toArray(),
        getNextJoSequence(database)
      ]);

    const employees = rawEmployees.map((e) => ({
      ...e,
      employee_id: e._id.toString(),
      emp_display: fmtEmp(e._id)
    }));

    const parts = rawParts.map((p) => ({
      ...p,
      part_id: p._id.toString(),
      unit_price: num(p.unit_price)
    }));

    const services = rawServices.map((s) => ({
      ...s,
      service_id: s._id.toString()
    }));

    const jobOrders = rawJobOrders.map((jo, idx) => {
      const lineItems = Array.isArray(jo.line_items) ? jo.line_items : [];
      const workers = [
        ...new Set(
          lineItems
            .filter((li) => li.item_type === 'Service' && li.assigned_employee?.full_name)
            .map((li) => li.assigned_employee.full_name)
        )
      ].join(', ');

      const joDisplay =
        jo.jo_number || fmtJo(jo.jo_seq || rawJobOrders.length - idx);

      return {
        ...jo,
        jo_id: jo._id.toString(),
        jo_display: joDisplay,
        jo_date: fmtDate(jo.jo_date),
        plate_no: jo.vehicle?.plate_no || jo.plate_no || '',
        make: jo.vehicle?.make || '',
        model: jo.vehicle?.model || '',
        customer_id: jo.customer_id ? jo.customer_id.toString() : '',
        full_name: jo.customer_name || '',
        cust_display: fmtCust(jo.customer_id || jo._id),
        advisor_name: jo.prepared_by?.full_name || '',
        assigned_workers: workers,
        grand_total: num(jo.grand_total)
      };
    });

    res.json({
      employees,
      parts,
      services,
      nextJoDisplay: fmtJo(nextSeq),
      jobOrders
    });
  } catch (err) {
    console.error('GET /api/init failed:', err);
    res.status(500).json({ error: 'Unable to load application data.' });
  }
});

// ============================================================
// 2. GET SINGLE JOB ORDER
// ============================================================

app.get('/api/job-orders/:joId', async (req, res) => {
  try {
    const database = await connectDB();
    const oid = toObjectId(req.params.joId);

    const jo = await database.collection('job_orders').findOne(
      oid ? { _id: oid } : { jo_number: req.params.joId }
    );

    if (!jo) {
      return res.status(404).json({ error: 'Job Order not found' });
    }

    const custOid = toObjectId(jo.customer_id);
    const customer = custOid
      ? await database.collection('customers').findOne({ _id: custOid })
      : null;

    const matchedVehicle =
      customer?.vehicles?.find((v) => v.plate_no === jo.vehicle?.plate_no) || {};

    const employees = await database.collection('employees').find({}).toArray();
    const empRoleMap = new Map(
      employees.map((e) => [e._id.toString(), e.role])
    );

    const items = (jo.line_items || []).map((li, index) => {
      const empId = li.assigned_employee?.employee_id?.toString() || null;
      return {
        line_item_id: index + 1,
        item_type: li.item_type,
        part_id: li.part_id ? li.part_id.toString() : null,
        part_code: li.part_code || null,
        assigned_employee_id: empId,
        worker_name: li.assigned_employee?.full_name || null,
        worker_role: empId ? empRoleMap.get(empId) || null : null,
        description: li.description,
        quantity: li.quantity,
        unit_price: num(li.unit_price),
        line_total: num(li.line_total)
      };
    });

    res.json({
      ...jo,
      jo_id: jo._id.toString(),
      jo_display: jo.jo_number || fmtJo(jo.jo_seq || 1),
      jo_date: fmtDate(jo.jo_date),
      plate_no: jo.vehicle?.plate_no || '',
      make: jo.vehicle?.make || matchedVehicle.make || '',
      model: jo.vehicle?.model || matchedVehicle.model || '',
      year_model: jo.vehicle?.year_model || matchedVehicle.year_model || null,
      color: jo.vehicle?.color || matchedVehicle.color || null,
      customer_id: jo.customer_id ? jo.customer_id.toString() : '',
      cust_display: fmtCust(jo.customer_id || jo._id),
      full_name: jo.customer_name || customer?.full_name || '',
      contact_no: customer?.contact_no || '',
      address: customer?.address || '',
      advisor_name: jo.prepared_by?.full_name || '',
      grand_total: num(jo.grand_total),
      items
    });
  } catch (err) {
    console.error('GET /api/job-orders/:joId failed:', err);
    res.status(500).json({ error: 'Unable to load this job order.' });
  }
});

// ============================================================
// 3. LOOKUP VEHICLE AND OWNER BY PLATE NUMBER
// ============================================================

app.get('/api/vehicles/:plateNo', async (req, res) => {
  try {
    const database = await connectDB();
    const plate = req.params.plateNo.toUpperCase().trim();

    const customer = await database
      .collection('customers')
      .findOne({ 'vehicles.plate_no': plate });

    if (!customer) {
      return res.status(404).json({ error: 'Plate number not found' });
    }

    const vehicle = customer.vehicles.find((v) => v.plate_no === plate);

    res.json({
      ...vehicle,
      customer_id: customer._id.toString(),
      cust_display: fmtCust(customer._id),
      full_name: customer.full_name,
      contact_no: customer.contact_no
    });
  } catch (err) {
    console.error('GET /api/vehicles/:plateNo failed:', err);
    res.status(500).json({ error: 'Unable to look up this vehicle.' });
  }
});

// ============================================================
// 4. REGISTER NEW CUSTOMER AND VEHICLE
// ============================================================

app.post('/api/customers', async (req, res) => {
  try {
    const database = await connectDB();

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

    const cleanPlate = plate_no.toUpperCase().trim();

    const newVehicle = {
      plate_no: cleanPlate,
      make,
      model,
      year_model: year_model ? parseInt(year_model, 10) : null,
      color: color || null
    };

    if (email) {
      const existingCustomer = await database
        .collection('customers')
        .findOne({ email: email.trim() });

      if (existingCustomer) {
        await database.collection('customers').updateOne(
          { _id: existingCustomer._id },
          { $push: { vehicles: newVehicle } }
        );

        return res.status(201).json({
          message: `Added plate ${cleanPlate} to existing customer ${existingCustomer.full_name} (${fmtCust(existingCustomer._id)})!`,
          plate_no: cleanPlate
        });
      }
    }

    const doc = {
      full_name,
      contact_no,
      email: email ? email.trim() : null,
      address: address || null,
      vehicles: [newVehicle]
    };

    const result = await database.collection('customers').insertOne(doc);

    res.status(201).json({
      message: `Saved ${full_name} (${fmtCust(result.insertedId)}) with plate ${cleanPlate}!`,
      plate_no: cleanPlate
    });
  } catch (err) {
    console.error('POST /api/customers failed:', err);
    if (err.code === 11000) {
      return res.status(400).json({
        error: 'Duplicate plate number or email already exists.'
      });
    }
    res.status(500).json({ error: 'Unable to save the customer and vehicle.' });
  }
});

// ============================================================
// 5. EMPLOYEE MANAGEMENT
// ============================================================

app.post('/api/employees', async (req, res) => {
  try {
    const database = await connectDB();
    const { full_name, role, specialty, contact_no, status } = req.body;

    await database.collection('employees').insertOne({
      full_name,
      role,
      specialty: specialty || null,
      contact_no: contact_no || null,
      status: status || 'Active'
    });

    res.status(201).json({ message: 'Employee profile added!' });
  } catch (err) {
    console.error('POST /api/employees failed:', err);
    res.status(500).json({ error: 'Unable to add employee.' });
  }
});

app.put('/api/employees/:id', async (req, res) => {
  try {
    const database = await connectDB();
    const oid = toObjectId(req.params.id);
    if (!oid) return res.status(400).json({ error: 'Invalid employee ID.' });

    const { full_name, role, specialty, contact_no, status } = req.body;

    await database.collection('employees').updateOne(
      { _id: oid },
      {
        $set: {
          full_name,
          role,
          specialty: specialty || null,
          contact_no: contact_no || null,
          status
        }
      }
    );

    res.json({ message: 'Employee profile updated!' });
  } catch (err) {
    console.error('PUT /api/employees/:id failed:', err);
    res.status(500).json({ error: 'Unable to update employee.' });
  }
});

app.delete('/api/employees/:id', async (req, res) => {
  try {
    const database = await connectDB();
    const oid = toObjectId(req.params.id);
    if (!oid) return res.status(400).json({ error: 'Invalid employee ID.' });

    const inUse = await database.collection('job_orders').findOne({
      $or: [
        { 'prepared_by.employee_id': oid },
        { 'line_items.assigned_employee.employee_id': oid }
      ]
    });

    if (inUse) {
      return res.status(400).json({
        error:
          'Cannot delete employee assigned to existing Job Orders (set status to Inactive instead).'
      });
    }

    await database.collection('employees').deleteOne({ _id: oid });
    res.json({ message: 'Employee profile removed!' });
  } catch (err) {
    console.error('DELETE /api/employees/:id failed:', err);
    res.status(500).json({ error: 'Unable to delete employee.' });
  }
});

// ============================================================
// 6. PARTS INVENTORY MANAGEMENT
// ============================================================

app.post('/api/parts', async (req, res) => {
  try {
    const database = await connectDB();
    const { part_code, part_name, unit_price, stock_qty } = req.body;

    await database.collection('part_inventory').insertOne({
      part_code: part_code.toUpperCase().trim(),
      part_name,
      unit_price: Decimal128.fromString(Number(unit_price).toFixed(2)),
      stock_qty: parseInt(stock_qty, 10)
    });

    res.status(201).json({ message: 'Part added to inventory!' });
  } catch (err) {
    console.error('POST /api/parts failed:', err);
    if (err.code === 11000) {
      return res.status(400).json({ error: 'Part code already exists.' });
    }
    res.status(500).json({ error: 'Unable to add part to inventory.' });
  }
});

app.put('/api/parts/:id', async (req, res) => {
  try {
    const database = await connectDB();
    const oid = toObjectId(req.params.id);
    if (!oid) return res.status(400).json({ error: 'Invalid part ID.' });

    const { part_name, unit_price, stock_qty } = req.body;

    await database.collection('part_inventory').updateOne(
      { _id: oid },
      {
        $set: {
          part_name,
          unit_price: Decimal128.fromString(Number(unit_price).toFixed(2)),
          stock_qty: parseInt(stock_qty, 10)
        }
      }
    );

    res.json({ message: 'Part updated!' });
  } catch (err) {
    console.error('PUT /api/parts/:id failed:', err);
    res.status(500).json({ error: 'Unable to update part.' });
  }
});

app.delete('/api/parts/:id', async (req, res) => {
  try {
    const database = await connectDB();
    const oid = toObjectId(req.params.id);
    if (!oid) return res.status(400).json({ error: 'Invalid part ID.' });

    const inUse = await database.collection('job_orders').findOne({
      'line_items.part_id': oid
    });

    if (inUse) {
      return res.status(400).json({
        error: 'Cannot delete part used in an existing Job Order.'
      });
    }

    await database.collection('part_inventory').deleteOne({ _id: oid });
    res.json({ message: 'Part deleted from inventory!' });
  } catch (err) {
    console.error('DELETE /api/parts/:id failed:', err);
    res.status(500).json({ error: 'Unable to delete part.' });
  }
});

// ============================================================
// 7. ADD NEW SERVICE TYPE
// ============================================================

app.post('/api/services', async (req, res) => {
  try {
    const database = await connectDB();
    const { service_name, category } = req.body;

    const result = await database.collection('service_types').insertOne({
      service_name,
      category: category || 'Mechanical'
    });

    res.status(201).json({
      service_id: result.insertedId.toString(),
      service_name,
      message: 'New service added!'
    });
  } catch (err) {
    console.error('POST /api/services failed:', err);
    if (err.code === 11000) {
      return res.status(400).json({ error: 'Service name already exists.' });
    }
    res.status(500).json({ error: 'Unable to add service.' });
  }
});

// ============================================================
// 8. JOB ORDER MANAGEMENT
// ============================================================

app.post('/api/job-orders', async (req, res) => {
  const session = client.startSession();

  try {
    const database = await connectDB();
    const {
      plate_no,
      prepared_by_emp_id,
      general_description,
      conforme_signed,
      items
    } = req.body;

    const cleanPlate = plate_no.toUpperCase().trim();
    let createdJoDisplay = '';

    await session.withTransaction(async () => {
      const customer = await database
        .collection('customers')
        .findOne({ 'vehicles.plate_no': cleanPlate }, { session });

      if (!customer) {
        throw new Error(`Vehicle with plate "${cleanPlate}" not found.`);
      }
      const vehicle = customer.vehicles.find((v) => v.plate_no === cleanPlate);

      const advisorOid = toObjectId(prepared_by_emp_id);
      const advisor = advisorOid
        ? await database
            .collection('employees')
            .findOne({ _id: advisorOid }, { session })
        : await database.collection('employees').findOne({}, { session });

      let grandTotalNum = 0;
      const embeddedItems = [];

      for (const item of items) {
        const qty = parseInt(item.quantity, 10);
        const unitPrice = Number(item.unit_price);
        const lineTotal = qty * unitPrice;
        grandTotalNum += lineTotal;

        let partOid = null;
        let partCode = null;
        let assignedEmployee = null;

        if (item.item_type === 'Part' && item.part_id) {
          partOid = toObjectId(item.part_id);
          const part = await database
            .collection('part_inventory')
            .findOne({ _id: partOid }, { session });

          if (!part || part.stock_qty < qty) {
            throw new Error(
              `Insufficient stock for "${item.description}" (Available: ${
                part ? part.stock_qty : 0
              }, Requested: ${qty}).`
            );
          }
          partCode = part.part_code;
        }

        if (item.assigned_employee_id) {
          const workerOid = toObjectId(item.assigned_employee_id);
          if (workerOid) {
            const worker = await database
              .collection('employees')
              .findOne({ _id: workerOid }, { session });
            if (worker) {
              assignedEmployee = {
                employee_id: worker._id,
                full_name: worker.full_name
              };
            }
          }
        }

        embeddedItems.push({
          item_type: item.item_type,
          ...(partOid ? { part_id: partOid, part_code: partCode } : {}),
          ...(assignedEmployee ? { assigned_employee: assignedEmployee } : {}),
          description: item.description,
          quantity: qty,
          unit_price: Decimal128.fromString(unitPrice.toFixed(2)),
          line_total: Decimal128.fromString(lineTotal.toFixed(2))
        });
      }

      if (conforme_signed) {
        for (const li of embeddedItems) {
          if (li.item_type === 'Part' && li.part_id) {
            await database.collection('part_inventory').updateOne(
              { _id: li.part_id },
              { $inc: { stock_qty: -li.quantity } },
              { session }
            );
          }
        }
      }

      const nextSeq = await getNextJoSequence(database);
      createdJoDisplay = fmtJo(nextSeq);
      const now = new Date();

      await database.collection('job_orders').insertOne(
        {
          jo_seq: nextSeq,
          jo_number: createdJoDisplay,
          customer_id: customer._id,
          customer_name: customer.full_name,
          vehicle: {
            plate_no: vehicle.plate_no,
            make: vehicle.make,
            model: vehicle.model,
            year_model: vehicle.year_model || null,
            color: vehicle.color || null
          },
          prepared_by: advisor
            ? { employee_id: advisor._id, full_name: advisor.full_name }
            : null,
          jo_date: now,
          general_description: general_description || null,
          status: conforme_signed ? 'Approved' : 'Quoted',
          conforme_signed: Boolean(conforme_signed),
          conforme_date: conforme_signed ? now : null,
          line_items: embeddedItems,
          grand_total: Decimal128.fromString(grandTotalNum.toFixed(2))
        },
        { session }
      );
    });

    res.status(201).json({
      message: `Saved ${createdJoDisplay} to MongoDB Atlas!`
    });
  } catch (err) {
    console.error('POST /api/job-orders failed:', err);
    res.status(400).json({ error: err.message });
  } finally {
    await session.endSession();
  }
});

app.patch('/api/job-orders/:joId/status', async (req, res) => {
  const session = client.startSession();

  try {
    const database = await connectDB();
    const oid = toObjectId(req.params.joId);
    if (!oid) return res.status(400).json({ error: 'Invalid Job Order ID.' });

    const { status } = req.body;

    await session.withTransaction(async () => {
      const currentJo = await database
        .collection('job_orders')
        .findOne({ _id: oid }, { session });

      if (!currentJo) {
        throw new Error('Job Order not found.');
      }

      if (currentJo.status === 'Quoted' && status === 'Approved') {
        const partItems = (currentJo.line_items || []).filter(
          (li) => li.item_type === 'Part' && li.part_id
        );

        for (const li of partItems) {
          const part = await database
            .collection('part_inventory')
            .findOne({ _id: toObjectId(li.part_id) }, { session });

          if (!part || part.stock_qty < li.quantity) {
            throw new Error(
              `Cannot approve: Insufficient stock for ${
                part ? part.part_name : li.description
              } (In stock: ${part ? part.stock_qty : 0}, Needed: ${li.quantity}).`
            );
          }

          await database.collection('part_inventory').updateOne(
            { _id: part._id },
            { $inc: { stock_qty: -li.quantity } },
            { session }
          );
        }
      }

      const isApprovedOrBeyond = [
        'Approved',
        'In Progress',
        'Completed',
        'Paid'
      ].includes(status);

      await database.collection('job_orders').updateOne(
        { _id: oid },
        {
          $set: {
            status,
            conforme_signed: isApprovedOrBeyond,
            conforme_date:
              isApprovedOrBeyond && !currentJo.conforme_date
                ? new Date()
                : currentJo.conforme_date
          }
        },
        { session }
      );
    });

    res.json({ message: `Status updated to "${status}"!` });
  } catch (err) {
    console.error('PATCH /api/job-orders/:joId/status failed:', err);
    res.status(400).json({ error: err.message });
  } finally {
    await session.endSession();
  }
});

app.delete('/api/job-orders/:joId', async (req, res) => {
  const session = client.startSession();

  try {
    const database = await connectDB();
    const oid = toObjectId(req.params.joId);
    if (!oid) return res.status(400).json({ error: 'Invalid Job Order ID.' });

    await session.withTransaction(async () => {
      const jo = await database
        .collection('job_orders')
        .findOne({ _id: oid }, { session });

      if (jo && ['Approved', 'In Progress'].includes(jo.status)) {
        const partItems = (jo.line_items || []).filter(
          (li) => li.item_type === 'Part' && li.part_id
        );

        for (const li of partItems) {
          await database.collection('part_inventory').updateOne(
            { _id: toObjectId(li.part_id) },
            { $inc: { stock_qty: li.quantity } },
            { session }
          );
        }
      }

      await database.collection('job_orders').deleteOne({ _id: oid }, { session });
    });

    res.json({
      message: 'Job Order deleted (and unused part stock restored if applicable)!'
    });
  } catch (err) {
    console.error('DELETE /api/job-orders/:joId failed:', err);
    res.status(500).json({ error: 'Unable to delete job order.' });
  } finally {
    await session.endSession();
  }
});

// ============================================================
// 9 & 10. HEALTH CHECKS
// ============================================================

app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok' });
});

app.get('/health/db', async (req, res) => {
  try {
    const database = await connectDB();
    await database.command({ ping: 1 });

    res.status(200).json({
      status: 'ok',
      database: 'connected',
      dbName: DB_NAME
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
// 11. START SERVER (LOCAL & VERCEL)
// ============================================================

const PORT = Number(process.env.PORT) || 3000;

if (process.env.VERCEL !== '1') {
  connectDB()
    .then(() => {
      app.listen(PORT, '0.0.0.0', () => {
        console.log(`SAMS AutoWorx server running on port ${PORT}`);
      });
    })
    .catch((err) => {
      console.error('Failed to connect to MongoDB Atlas on startup:', err);
      process.exit(1);
    });
}

module.exports = app;