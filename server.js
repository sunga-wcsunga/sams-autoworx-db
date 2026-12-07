require('dotenv').config();
const express = require('express');
const { MongoClient, ObjectId, Decimal128 } = require('mongodb');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { calculatePayment, canAcceptPayment } = require('./payment-calculations');

const app = express();
const scrypt = promisify(crypto.scrypt);
const PORT = Number(process.env.PORT) || 3000;
const MONGODB_URI = process.env.MONGODB_URI || process.env.DATABASE_URL;
const DB_NAME = process.env.DB_NAME || 'sams-autoworks';
const ADMIN_USERNAME = process.env.ADMIN_USERNAME;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const AUTH_SECRET = process.env.AUTH_SECRET;
const COOKIE_NAME = 'sams_admin_token';
const SESSION_MAX_AGE_SEC = 60 * 60 * 12;
const JOB_STATUSES = ['Quoted', 'In Progress', 'Paid', 'Completed'];
const EMPLOYEE_ROLES = [
  'Office Secretary',
  'Service Advisor',
  'Senior Mechanic',
  'Auto Detailer',
  'Painter',
  'Auto Electrician',
  'Body & Paint Specialist'
];
const EMPLOYEE_STATUSES = ['Active', 'Inactive', 'On Leave'];
const SERVICE_CATEGORIES = ['Detailing', 'Mechanical', 'Body & Paint', 'Electrical'];

if (!MONGODB_URI) throw new Error('Set MONGODB_URI (or DATABASE_URL) before starting the server.');
if (!ADMIN_USERNAME || !ADMIN_PASSWORD) {
  throw new Error('Set ADMIN_USERNAME and ADMIN_PASSWORD before starting the server.');
}
if (!AUTH_SECRET || AUTH_SECRET.length < 32) {
  throw new Error('Set AUTH_SECRET to a secret of at least 32 characters.');
}

app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const client = new MongoClient(MONGODB_URI);
let db;
let dbPromise;

async function connectDB() {
  if (!dbPromise) {
    dbPromise = client.connect().then(async () => {
      db = client.db(DB_NAME);
      await Promise.all([
        db.collection('employees').createIndex(
          { username: 1 },
          {
            unique: true,
            partialFilterExpression: { username: { $type: 'string' } },
            name: 'unique_employee_username'
          }
        ),
        db.collection('activity_logs').createIndex(
          { created_at: -1 },
          { name: 'activity_created_at_desc' }
        ),
        db.collection('jo_edit_authorizations').createIndex(
          { expires_at: 1 },
          { expireAfterSeconds: 0, name: 'jo_edit_authorization_expiry' }
        ),
        db.collection('auth_sessions').createIndex(
          { expires_at: 1 },
          { expireAfterSeconds: 0, name: 'auth_session_expiry' }
        ),
        db.collection('access_code_attempts').createIndex(
          { expires_at: 1 },
          { expireAfterSeconds: 0, name: 'access_code_attempt_expiry' }
        ),
        db.collection('jo_employee_edit_history').createIndex(
          { employee_id: 1, job_order_id: 1 },
          { unique: true, name: 'one_employee_edit_per_job' }
        ),
        db.collection('job_order_payments').createIndex(
          { job_order_id: 1, request_id: 1 },
          { unique: true, name: 'one_payment_per_job_request' }
        ),
        db.collection('job_order_payments').createIndex(
          { job_order_id: 1, paid_at: -1 },
          { name: 'job_order_payment_history' }
        )
      ]);
      const legacyStatuses = await db.collection('job_orders').updateMany(
        { status: 'Approved' },
        { $set: { status: 'In Progress' } }
      );
      if (legacyStatuses.modifiedCount) {
        console.log(`[database] Normalized ${legacyStatuses.modifiedCount} legacy Approved Job Orders to In Progress`);
      }
      console.log(`[database] Connected to MongoDB (${DB_NAME})`);
      return db;
    }).catch((err) => {
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

const toObjectId = (id) => {
  if (id instanceof ObjectId) return id;
  return typeof id === 'string' && ObjectId.isValid(id) && id.length === 24
    ? new ObjectId(id)
    : null;
};

const num = (value) => {
  if (value == null) return 0;
  const parsed = Number(value.toString());
  return Number.isFinite(parsed) ? parsed : 0;
};

const moneyCents = (value) => Math.round(Number(value) * 100);
const parseMoneyCents = (value) => {
  if (!['number', 'string'].includes(typeof value)) return null;
  const text = String(value).trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return null;
  const cents = moneyCents(text);
  return Number.isSafeInteger(cents) ? cents : null;
};
const parseQuantity = (value) => {
  if (!['number', 'string'].includes(typeof value) || !/^\d+$/.test(String(value).trim())) return null;
  const quantity = Number(value);
  return Number.isSafeInteger(quantity) ? quantity : null;
};
const optionalString = (value) => value == null || typeof value === 'string';
const decimalFromCents = (cents) => Decimal128.fromString((cents / 100).toFixed(2));
const storedMoneyCents = (value) => {
  const parsed = Number(value?.toString?.() ?? value);
  const cents = Math.round(parsed * 100);
  return Number.isFinite(parsed) && parsed >= 0 && Number.isSafeInteger(cents) ? cents : null;
};
const fmtMoney = (value) => Number(num(value).toFixed(2));
const fmtDate = (value) => {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 10);
};
const recordCreatedAt = (record) => {
  for (const value of [record.created_at, record.jo_date, record.date_created]) {
    if (!value) continue;
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isNaN(date.getTime())) return date;
  }
  return record._id instanceof ObjectId ? record._id.getTimestamp() : null;
};
const normalizedJobStatus = (status) => status === 'Approved' ? 'In Progress' : status;
const fmtJo = (seq) => `JO-${new Date().getFullYear()}-${String(seq).padStart(4, '0')}`;
const fmtCust = (id) => `CUST-${String(id).slice(-4).toUpperCase()}`;
const fmtEmp = (id) => `EMP-${String(id).slice(-3).toUpperCase()}`;
const isPlainObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function publicEmployee(employee, viewerRole) {
  const safe = {
    full_name: employee.full_name,
    role: employee.role,
    specialty: employee.specialty || null,
    contact_no: employee.contact_no || null,
    status: employee.status || 'Inactive',
    username: viewerRole === 'Admin' ? employee.username || '' : ''
  };
  return {
    ...safe,
    ...(viewerRole === 'Admin' ? {
      profile_email: employee.profile_email || '',
      address: employee.address || '',
      emergency_contact: employee.emergency_contact || '',
      bio: employee.bio || ''
    } : {}),
    employee_id: employee._id.toString(),
    emp_display: fmtEmp(employee._id),
    has_account: Boolean(employee.username && employee.password_hash)
  };
}

function cookieMap(req) {
  const cookies = {};
  for (const pair of (req.headers.cookie || '').split(';')) {
    const index = pair.indexOf('=');
    if (index > -1) {
      try {
        cookies[pair.slice(0, index).trim()] = decodeURIComponent(pair.slice(index + 1).trim());
      } catch {
        return {};
      }
    }
  }
  return cookies;
}

function makeSessionToken(actor, sid, expiresAt) {
  const payload = Buffer.from(JSON.stringify({
    ...actor,
    sid,
    exp: expiresAt.getTime()
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function readSessionToken(token) {
  if (typeof token !== 'string') return null;
  const [payload, signature, extra] = token.split('.');
  if (!payload || !signature || extra) return null;
  const expected = crypto.createHmac('sha256', AUTH_SECRET).update(payload).digest();
  let actual;
  try {
    actual = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return session.exp > Date.now() ? session : null;
  } catch {
    return null;
  }
}

function setAuthCookie(res, token) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${SESSION_MAX_AGE_SEC}`
  ];
  if (process.env.NODE_ENV === 'production' || process.env.VERCEL === '1') parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearAuthCookie(res) {
  const parts = [`${COOKIE_NAME}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (process.env.NODE_ENV === 'production' || process.env.VERCEL === '1') parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function safeEqualStrings(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function credentialVersion(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

async function hashSecret(secret) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scrypt(secret, salt, 64);
  return `scrypt$${salt}$${derived.toString('hex')}`;
}

async function verifySecret(secret, encoded) {
  if (typeof encoded !== 'string') return false;
  const [algorithm, salt, expectedHex] = encoded.split('$');
  if (algorithm !== 'scrypt' || !salt || !expectedHex) return false;
  const expected = Buffer.from(expectedHex, 'hex');
  const actual = await scrypt(secret, salt, expected.length);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

async function recordActivity({
  actor = null,
  activity,
  module,
  recordId = '',
  description = '',
  before = null,
  after = null
}) {
  const database = await connectDB();
  await database.collection('activity_logs').insertOne({
    created_at: new Date(),
    user_id: actor?.id || null,
    user: actor?.name || actor?.username || 'Unknown',
    role: actor?.role || 'Unknown',
    activity,
    module,
    record_id: String(recordId || ''),
    description,
    ...(before ? { before } : {}),
    ...(after ? { after } : {})
  });
}

function safeAuditBody(body) {
  if (!isPlainObject(body)) return {};
  const allowed = [
    'full_name', 'contact_no', 'email', 'address', 'plate_no', 'make', 'model',
    'year_model', 'color', 'role', 'specialty', 'status', 'part_code', 'part_name',
    'unit_price', 'stock_qty', 'service_name', 'category', 'general_description',
    'items', 'approved_with_downpayment', 'downpayment_amount', 'employee_id'
  ];
  const safe = {};
  for (const key of allowed) {
    if (Object.hasOwn(body, key)) safe[key] = body[key];
  }
  return safe;
}

function actionForRequest(req) {
  const method = req.method.toUpperCase();
  const route = req.path;
  let module = 'System';
  if (route.includes('/employees') || route.includes('/profile')) module = 'Employees';
  else if (route.includes('/parts')) module = 'Parts Inventory';
  else if (route.includes('/services')) module = 'Service Types';
  else if (route.includes('/customers') || route.includes('/vehicles')) module = 'Customers / Vehicles';
  else if (route.includes('/job-orders')) module = 'Job Orders';
  else if (route.includes('/access-code')) module = 'Access Code';
  const verb = { POST: 'created', PUT: 'updated', PATCH: 'changed', DELETE: 'deleted' }[method] || 'updated';
  const isEmployeeJobEdit = req.auth.role === 'Employee' &&
    method === 'PUT' && route.startsWith('/job-orders/');
  return {
    module,
    activity: req.auditActivity || (isEmployeeJobEdit
      ? (req.res.statusCode < 400 ? 'Authorized Job Order edit saved' : 'Restricted Job Order edit denied')
      : `${module} ${verb}`),
    recordId: req.params.id || req.params.joId || req.params.plateNo || req.auditRecordId || req.body?.employee_id || '',
    description: `${method} ${route}; response ${req.res.statusCode}.`,
    before: req.auditBefore || null,
    after: req.auditAfter || safeAuditBody(req.body)
  };
}

function requireSameOrigin(req, res, next) {
  const origin = req.get('origin');
  if (origin) {
    try {
      const expectedHost = req.get('x-forwarded-host') || req.get('host');
      if (new URL(origin).host !== expectedHost) {
        return res.status(403).json({ error: 'Cross-origin request rejected.' });
      }
    } catch {
      return res.status(403).json({ error: 'Invalid request origin.' });
    }
  }
  next();
}

async function sessionActor(req) {
  const session = readSessionToken(cookieMap(req)[COOKIE_NAME]);
  if (!session || !session.sid || !['Admin', 'Employee'].includes(session.role)) return null;
  const database = await connectDB();
  const activeSession = await database.collection('auth_sessions').findOne({
    _id: session.sid,
    expires_at: { $gt: new Date() }
  });
  if (!activeSession || activeSession.role !== session.role ||
      activeSession.actor_id !== String(session.id)) return null;
  if (session.role === 'Admin') {
    return session.username === ADMIN_USERNAME &&
      activeSession.credential_version === credentialVersion(ADMIN_PASSWORD)
      ? { id: 'admin', username: ADMIN_USERNAME, name: 'Administrator', role: 'Admin' }
      : null;
  }
  const employeeId = toObjectId(session.id);
  if (!employeeId) return null;
  const employee = await database.collection('employees').findOne({ _id: employeeId });
  if (!employee || employee.status !== 'Active' || !employee.password_hash ||
      activeSession.credential_version !== credentialVersion(employee.password_hash)) return null;
  return {
    id: employee._id.toString(),
    username: employee.username,
    name: employee.full_name,
    role: 'Employee',
    employee_role: employee.role
  };
}

function requireAuth(req, res, next) {
  sessionActor(req).then((actor) => {
    if (!actor) return res.status(401).json({ error: 'Authentication required.' });
    req.auth = actor;
    req.adminUser = actor.username;
    if (req.method !== 'GET' && req.method !== 'HEAD') return requireSameOrigin(req, res, next);
    next();
  }).catch((err) => {
    console.error('Authentication lookup failed:', err);
    res.status(503).json({ error: 'Unable to verify the current session.' });
  });
}

function requireAdmin(req, res, next) {
  if (req.auth.role !== 'Admin') return res.status(403).json({ error: 'Admin access required.' });
  next();
}

function requireStaff(req, res, next) {
  if (!['Admin', 'Employee'].includes(req.auth.role)) {
    return res.status(403).json({ error: 'Staff access required.' });
  }
  next();
}

function requireEmployee(req, res, next) {
  if (req.auth.role !== 'Employee') return res.status(403).json({ error: 'Employee access required.' });
  next();
}

app.get('/api/auth/me', async (req, res) => {
  try {
    const actor = await sessionActor(req);
    if (!actor) return res.status(401).json({ authenticated: false });
    res.json({ authenticated: true, ...actor });
  } catch (err) {
    console.error('GET /api/auth/me failed:', err);
    res.status(503).json({ error: 'Unable to verify the current session.' });
  }
});

app.post('/api/auth/login', requireSameOrigin, async (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';
  try {
    const database = await connectDB();
    let actor = null;
    let version = '';
    let attemptedRole = username === ADMIN_USERNAME ? 'Admin' : 'Unknown';
    if (safeEqualStrings(username, ADMIN_USERNAME) && safeEqualStrings(password, ADMIN_PASSWORD)) {
      actor = { id: 'admin', username: ADMIN_USERNAME, name: 'Administrator', role: 'Admin' };
      version = credentialVersion(ADMIN_PASSWORD);
    } else {
      const employee = username
        ? await database.collection('employees').findOne({ username: username.toLowerCase() })
        : null;
      if (employee) attemptedRole = 'Employee';
      if (employee && employee.status === 'Active' && await verifySecret(password, employee.password_hash)) {
        actor = {
          id: employee._id.toString(),
          username: employee.username,
          name: employee.full_name,
          role: 'Employee',
          employee_role: employee.role
        };
        version = credentialVersion(employee.password_hash);
      }
    }
    await recordActivity({
      actor: actor || { username, name: username || 'Unknown', role: attemptedRole },
      activity: actor ? 'Login successful' : 'Login failed',
      module: 'Authentication',
      description: actor ? `${actor.role} account signed in.` : 'Invalid account credentials.'
    });
    if (!actor) return res.status(401).json({ error: 'Invalid username or password.' });
    const sid = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + SESSION_MAX_AGE_SEC * 1000);
    await database.collection('auth_sessions').insertOne({
      _id: sid,
      actor_id: String(actor.id),
      role: actor.role,
      credential_version: version,
      created_at: new Date(),
      expires_at: expiresAt
    });
    setAuthCookie(res, makeSessionToken(actor, sid, expiresAt));
    res.json({ message: 'Login successful', ...actor });
  } catch (err) {
    console.error('POST /api/auth/login failed:', err);
    res.status(503).json({ error: 'Unable to sign in.' });
  }
});

app.post('/api/auth/logout', requireSameOrigin, async (req, res) => {
  try {
    const actor = await sessionActor(req).catch(() => null);
    const session = readSessionToken(cookieMap(req)[COOKIE_NAME]);
    if (actor) {
      await recordActivity({
        actor,
        activity: 'Logout',
        module: 'Authentication',
        description: `${actor.role} account signed out.`
      });
    }
    if (session?.sid) {
      const database = await connectDB();
      await database.collection('auth_sessions').deleteOne({ _id: session.sid });
    }
  } catch (err) {
    console.error('Unable to record logout:', err);
  }
  clearAuthCookie(res);
  res.json({ message: 'Logged out.' });
});

app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/auth/')) return next();
  requireAuth(req, res, () => {
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      const originalJson = res.json.bind(res);
      let logged = false;
      res.json = (payload) => {
        if (logged) return res;
        logged = true;
        req.auditRecordId = req.auditRecordId || payload?.employee_id || payload?.part_id ||
          payload?.service_id || payload?.customer_id || payload?.jo_id || '';
        const info = actionForRequest(req);
        recordActivity({
          actor: req.auth,
          ...info,
          description: `${info.description} ${payload?.error || payload?.message || ''}`.trim()
        }).then(() => originalJson(payload)).catch((err) => {
          console.error('Unable to record activity:', err);
          originalJson(isPlainObject(payload)
            ? { ...payload, audit_warning: 'The operation completed, but its activity log could not be saved.' }
            : payload);
        });
        return res;
      };
    }
    next();
  });
});

app.get('/api/init', async (req, res) => {
  try {
    const database = await connectDB();
    const [rawEmployees, rawParts, rawServices, rawJobOrders, customers, nextSeq] = await Promise.all([
      database.collection('employees').find({}).sort({ full_name: 1 }).toArray(),
      database.collection('part_inventory').find({}).sort({ part_name: 1 }).toArray(),
      database.collection('service_types').find({}).sort({ service_name: 1 }).toArray(),
      database.collection('job_orders').find({}).sort({ _id: -1 }).toArray(),
      database.collection('customers').find({}).sort({ full_name: 1 }).toArray(),
      getNextJoSequence(database)
    ]);

    const employees = rawEmployees.map((employee) => publicEmployee(employee, req.auth.role));
    const parts = rawParts.map((part) => ({
      part_id: part._id.toString(),
      part_code: part.part_code,
      part_name: part.part_name,
      unit_price: num(part.unit_price),
      stock_qty: part.stock_qty
    }));
    const services = rawServices.map((service) => ({
      service_id: service._id.toString(),
      service_name: service.service_name,
      category: service.category
    }));
    const jobOrders = rawJobOrders.map((jo) => {
      const lineItems = Array.isArray(jo.line_items) ? jo.line_items : [];
      const workers = [...new Set(lineItems
        .filter((item) => item.item_type === 'Service' && item.assigned_employee?.full_name)
        .map((item) => item.assigned_employee.full_name))].join(', ');
      const total = num(jo.grand_total);
      const downpayment = num(jo.downpayment_amount);
      return {
        jo_id: jo._id.toString(),
        jo_display: jo.jo_number || fmtJo(jo.jo_seq || 1),
        jo_date: fmtDate(jo.jo_date),
        created_at: recordCreatedAt(jo)?.toISOString() || null,
        plate_no: jo.vehicle?.plate_no || jo.plate_no || '',
        make: jo.vehicle?.make || '',
        model: jo.vehicle?.model || '',
        customer_id: jo.customer_id?.toString?.() || '',
        full_name: jo.customer_name || '',
        cust_display: fmtCust(jo.customer_id || jo._id),
        advisor_name: jo.prepared_by?.full_name || '',
        assigned_workers: workers,
        status: normalizedJobStatus(jo.status),
        grand_total: fmtMoney(total),
        approved_with_downpayment: Boolean(jo.approved_with_downpayment),
        downpayment_amount: fmtMoney(downpayment),
        remaining_balance: fmtMoney(jo.remaining_balance ?? Math.max(0, total - downpayment))
      };
    });
    const cleanCustomers = customers.map((customer) => ({
      customer_id: customer._id.toString(),
      cust_display: fmtCust(customer._id),
      full_name: customer.full_name,
      contact_no: customer.contact_no || '',
      email: customer.email || '',
      address: customer.address || '',
      vehicles: (customer.vehicles || []).map((vehicle) => ({ ...vehicle }))
    }));
    res.json({
      user: req.auth,
      employees,
      parts,
      services,
      customers: cleanCustomers,
      vehicles: cleanCustomers.flatMap((customer) => customer.vehicles.map((vehicle) => ({
        ...vehicle,
        full_name: customer.full_name,
        customer_id: customer.customer_id,
        cust_display: customer.cust_display,
        contact_no: customer.contact_no
      }))),
      nextJoDisplay: fmtJo(nextSeq),
      jobOrders
    });
  } catch (err) {
    console.error('GET /api/init failed:', err);
    res.status(500).json({ error: 'Unable to load application data.' });
  }
});

async function getNextJoSequence(database) {
  const counter = await database.collection('sequences').findOne({ _id: 'job_orders' });
  if (counter?.value) return counter.value + 1;
  const last = await database.collection('job_orders')
    .find({}, { projection: { jo_seq: 1, jo_number: 1 } })
    .sort({ jo_seq: -1, _id: -1 }).limit(1).next();
  if (typeof last?.jo_seq === 'number') return last.jo_seq + 1;
  const match = String(last?.jo_number || '').match(/(\d+)$/);
  return match ? Number(match[1]) + 1 : 1;
}

app.get('/api/customers', async (req, res) => {
  try {
    const database = await connectDB();
    const rows = await database.collection('customers').find({}).sort({ full_name: 1 }).toArray();
    res.json(rows.map((customer) => ({
      customer_id: customer._id.toString(),
      cust_display: fmtCust(customer._id),
      full_name: customer.full_name,
      contact_no: customer.contact_no || '',
      email: customer.email || '',
      address: customer.address || '',
      vehicles: customer.vehicles || []
    })));
  } catch (err) {
    console.error('GET /api/customers failed:', err);
    res.status(500).json({ error: 'Unable to load customers.' });
  }
});

app.get('/api/vehicles', async (req, res) => {
  try {
    const database = await connectDB();
    const customers = await database.collection('customers').find({}).toArray();
    res.json(customers.flatMap((customer) => (customer.vehicles || []).map((vehicle) => ({
      ...vehicle,
      customer_id: customer._id.toString(),
      cust_display: fmtCust(customer._id),
      full_name: customer.full_name,
      contact_no: customer.contact_no || ''
    }))));
  } catch (err) {
    console.error('GET /api/vehicles failed:', err);
    res.status(500).json({ error: 'Unable to load vehicles.' });
  }
});

app.get('/api/vehicles/:plateNo', async (req, res) => {
  try {
    const database = await connectDB();
    const plate = req.params.plateNo.toUpperCase().trim();
    const customer = await database.collection('customers').findOne({ 'vehicles.plate_no': plate });
    if (!customer) return res.status(404).json({ error: 'Plate number not found.' });
    const vehicle = customer.vehicles.find((item) => item.plate_no === plate);
    res.json({
      ...vehicle,
      customer_id: customer._id.toString(),
      cust_display: fmtCust(customer._id),
      full_name: customer.full_name,
      contact_no: customer.contact_no || ''
    });
  } catch (err) {
    console.error('GET /api/vehicles/:plateNo failed:', err);
    res.status(500).json({ error: 'Unable to look up this vehicle.' });
  }
});

app.post('/api/customers', requireStaff, async (req, res) => {
  try {
    const database = await connectDB();
    const {
      full_name, contact_no, email, address, plate_no, make, model, year_model, color
    } = req.body || {};
    if (![full_name, contact_no, plate_no, make, model].every((value) => typeof value === 'string' && value.trim())) {
      return res.status(400).json({ error: 'Name, contact, plate, make, and model are required.' });
    }
    const parsedYear = year_model == null || year_model === '' ? null : parseQuantity(year_model);
    if (!optionalString(email) || !optionalString(address) || !optionalString(color) ||
        (year_model != null && year_model !== '' &&
          (parsedYear === null || parsedYear < 1886 || parsedYear > new Date().getFullYear() + 2))) {
      return res.status(400).json({ error: 'Optional customer and vehicle fields have invalid values.' });
    }
    const cleanPlate = plate_no.trim().toUpperCase();
    const duplicatePlate = await database.collection('customers').findOne({ 'vehicles.plate_no': cleanPlate });
    if (duplicatePlate) return res.status(409).json({ error: 'Plate number already exists.' });
    const vehicle = {
      plate_no: cleanPlate,
      make: make.trim(),
      model: model.trim(),
      year_model: parsedYear,
      color: typeof color === 'string' && color.trim() ? color.trim() : null
    };
    if (email?.trim()) {
      const existing = await database.collection('customers').findOne({ email: email.trim().toLowerCase() });
      if (existing) {
        await database.collection('customers').updateOne(
          { _id: existing._id },
          { $push: { vehicles: vehicle } }
        );
        return res.status(201).json({
          message: `Added plate ${cleanPlate} to ${existing.full_name}.`,
          plate_no: cleanPlate,
          customer_id: existing._id.toString()
        });
      }
    }
    const result = await database.collection('customers').insertOne({
      full_name: full_name.trim(),
      contact_no: contact_no.trim(),
      email: email?.trim().toLowerCase() || null,
      address: address?.trim() || null,
      vehicles: [vehicle]
    });
    res.status(201).json({
      message: `Saved ${full_name.trim()} with plate ${cleanPlate}.`,
      plate_no: cleanPlate,
      customer_id: result.insertedId.toString()
    });
  } catch (err) {
    console.error('POST /api/customers failed:', err);
    res.status(err.code === 11000 ? 409 : 500).json({
      error: err.code === 11000 ? 'Duplicate customer email.' : 'Unable to save the customer and vehicle.'
    });
  }
});

app.patch('/api/customers/:id', requireStaff, async (req, res) => {
  try {
    const database = await connectDB();
    const customerId = toObjectId(req.params.id);
    const allowedFields = new Set(['full_name', 'contact_no', 'email', 'address', 'vehicles']);
    const body = req.body;
    if (!customerId || !isPlainObject(body) || !Object.keys(body).length ||
        Object.keys(body).some((field) => !allowedFields.has(field))) {
      return res.status(400).json({ error: 'Provide a valid customer and profile fields only.' });
    }

    const customers = database.collection('customers');
    const existing = await customers.findOne({ _id: customerId });
    if (!existing) return res.status(404).json({ error: 'Customer not found.' });

    const updates = {};
    if (Object.hasOwn(body, 'full_name')) {
      if (typeof body.full_name !== 'string' || !body.full_name.trim() || body.full_name.trim().length > 150) {
        return res.status(400).json({ error: 'Customer name is required and must be 150 characters or fewer.' });
      }
      updates.full_name = body.full_name.trim();
    }
    if (Object.hasOwn(body, 'contact_no')) {
      if (typeof body.contact_no !== 'string' || !body.contact_no.trim() || body.contact_no.trim().length > 50) {
        return res.status(400).json({ error: 'Contact number is required and must be 50 characters or fewer.' });
      }
      updates.contact_no = body.contact_no.trim();
    }
    if (Object.hasOwn(body, 'email')) {
      if (body.email != null && typeof body.email !== 'string') {
        return res.status(400).json({ error: 'Email address must be text.' });
      }
      const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
      if (email.length > 254 || (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
        return res.status(400).json({ error: 'Enter a valid email address.' });
      }
      if (email) {
        const duplicate = await customers.findOne({
          email: { $regex: `^${escapeRegex(email)}$`, $options: 'i' },
          _id: { $ne: customerId }
        });
        if (duplicate) return res.status(409).json({ error: 'Email address is already used by another customer.' });
      }
      updates.email = email || null;
    }
    if (Object.hasOwn(body, 'address')) {
      if (body.address != null && typeof body.address !== 'string') {
        return res.status(400).json({ error: 'Address must be text.' });
      }
      const address = typeof body.address === 'string' ? body.address.trim() : '';
      if (address.length > 1000) {
        return res.status(400).json({ error: 'Address must be 1000 characters or fewer.' });
      }
      updates.address = address || null;
    }

    const changedProfileFields = Object.fromEntries(
      Object.entries(updates).filter(([field, value]) => (existing[field] ?? null) !== value)
    );

    const originalVehicles = Array.isArray(existing.vehicles) ? existing.vehicles : [];
    const updatedVehicles = originalVehicles.map((vehicle) => ({ ...vehicle }));
    const vehicleChanges = [];
    const modifiedExistingPlates = new Set();
    const inputVehicles = body.vehicles;
    if (inputVehicles !== undefined) {
      if (!Array.isArray(inputVehicles) || inputVehicles.length > originalVehicles.length + 100) {
        return res.status(400).json({ error: 'Vehicle information contains too many entries.' });
      }

      for (const input of inputVehicles) {
        const vehicleFields = new Set(['original_plate_no', 'plate_no', 'make', 'model', 'year_model', 'color']);
        if (!isPlainObject(input) || Object.keys(input).some((field) => !vehicleFields.has(field)) ||
            ![input.plate_no, input.make, input.model].every((value) =>
              typeof value === 'string' && value.trim())) {
          return res.status(400).json({ error: 'Each vehicle needs a plate number, make, and model.' });
        }
        const plateNo = input.plate_no.trim().toUpperCase();
        const make = input.make.trim();
        const model = input.model.trim();
        const parsedYear = input.year_model == null || input.year_model === ''
          ? null
          : parseQuantity(input.year_model);
        const color = input.color == null ? '' : input.color;
        if (plateNo.length > 30 || make.length > 100 || model.length > 100 ||
            typeof color !== 'string' || color.trim().length > 100 ||
            (input.year_model != null && input.year_model !== '' &&
              (parsedYear === null || parsedYear < 1886 || parsedYear > new Date().getFullYear() + 2))) {
          return res.status(400).json({ error: 'Vehicle plate, make, model, year, or color is invalid.' });
        }
        const updatedVehicle = {
          plate_no: plateNo,
          make,
          model,
          year_model: parsedYear,
          color: color.trim() || null
        };
        const originalPlate = typeof input.original_plate_no === 'string'
          ? input.original_plate_no.trim().toUpperCase()
          : '';

        if (originalPlate) {
          if (modifiedExistingPlates.has(originalPlate)) {
            return res.status(400).json({ error: 'A vehicle was submitted more than once.' });
          }
          const index = originalVehicles.findIndex((vehicle) =>
            String(vehicle.plate_no || '').trim().toUpperCase() === originalPlate);
          if (index < 0) return res.status(409).json({ error: 'A vehicle in this profile has changed. Refresh and try again.' });
          modifiedExistingPlates.add(originalPlate);
          updatedVehicles[index] = { ...originalVehicles[index], ...updatedVehicle };
          if (plateNo !== originalPlate) {
            vehicleChanges.push({
              before: originalVehicles[index],
              after: updatedVehicles[index],
              plate_no: plateNo
            });
          } else if (['make', 'model', 'year_model', 'color'].some((field) =>
            (originalVehicles[index][field] ?? null) !== (updatedVehicle[field] ?? null))) {
            vehicleChanges.push({
              before: originalVehicles[index],
              after: updatedVehicles[index],
              plate_no: plateNo
            });
          }
        } else {
          updatedVehicles.push(updatedVehicle);
          vehicleChanges.push({ before: null, after: updatedVehicle, plate_no: plateNo });
        }
      }
    }

    const seenPlates = new Set();
    for (const vehicle of updatedVehicles) {
      const plate = String(vehicle.plate_no || '').trim().toUpperCase();
      if (plate && seenPlates.has(plate)) {
        return res.status(409).json({ error: 'Plate number is duplicated within this customer profile.' });
      }
      if (plate) seenPlates.add(plate);
    }
    const changedPlates = new Set(vehicleChanges
      .filter((change) => !change.before || change.before.plate_no !== change.after.plate_no)
      .map((change) => change.plate_no));
    for (const plate of changedPlates) {
      const duplicate = await customers.findOne({
        'vehicles.plate_no': { $regex: `^${escapeRegex(plate)}$`, $options: 'i' },
        _id: { $ne: customerId }
      });
      if (duplicate) return res.status(409).json({ error: `Plate number ${plate} is already registered to another customer.` });
    }

    const vehiclesChanged = vehicleChanges.length > 0;
    if (Object.keys(changedProfileFields).length || vehiclesChanged) {
      const fieldsToSet = { ...changedProfileFields };
      if (vehiclesChanged) fieldsToSet.vehicles = updatedVehicles;
      const updateFilter = { _id: customerId };
      for (const field of Object.keys(changedProfileFields)) {
        updateFilter[field] = existing[field] ?? null;
      }
      if (vehiclesChanged) {
        updateFilter.vehicles = Object.hasOwn(existing, 'vehicles')
          ? existing.vehicles
          : { $exists: false };
      }
      const result = await customers.updateOne(updateFilter, { $set: fieldsToSet });
      if (!result.matchedCount) {
        return res.status(409).json({ error: 'Customer information changed while you were editing. Refresh and try again.' });
      }
      req.auditActivity = 'Customer and vehicle information updated';
      req.auditRecordId = customerId.toString();
      req.auditBefore = {
        ...Object.fromEntries(
          Object.keys(changedProfileFields).map((field) => [field, existing[field] ?? null])
        ),
        ...(vehiclesChanged ? { vehicles: vehicleChanges.map((change) => ({
          before: change.before ? {
            plate_no: change.before.plate_no,
            make: change.before.make,
            model: change.before.model,
            year_model: change.before.year_model ?? null,
            color: change.before.color ?? null
          } : null,
          after_plate_no: change.plate_no
        })) } : {})
      };
      req.auditAfter = {
        ...changedProfileFields,
        ...(vehiclesChanged ? { vehicles: vehicleChanges.map((change) => ({
          before_plate_no: change.before?.plate_no || null,
          plate_no: change.after.plate_no,
          make: change.after.make,
          model: change.after.model,
          year_model: change.after.year_model ?? null,
          color: change.after.color
        })) } : {})
      };
    }

    const updatedCustomer = {
      ...existing,
      ...changedProfileFields,
      ...(vehiclesChanged ? { vehicles: updatedVehicles } : {})
    };
    res.json({
      message: 'Customer and vehicle information successfully updated!',
      customer: {
        customer_id: customerId.toString(),
        cust_display: fmtCust(customerId),
        full_name: updatedCustomer.full_name,
        contact_no: updatedCustomer.contact_no || '',
        email: updatedCustomer.email || '',
        address: updatedCustomer.address || '',
        vehicles: updatedCustomer.vehicles || []
      }
    });
  } catch (err) {
    console.error('PATCH /api/customers/:id failed:', err);
    res.status(500).json({ error: 'Unable to update customer profile.' });
  }
});

app.post('/api/customers/:id/vehicles', requireStaff, async (req, res) => {
  try {
    const database = await connectDB();
    const customerId = toObjectId(req.params.id);
    const { plate_no, make, model, year_model, color } = req.body || {};
    if (!customerId || ![plate_no, make, model].every((value) =>
      typeof value === 'string' && value.trim())) {
      return res.status(400).json({ error: 'Select a customer and provide a plate number, make, and model.' });
    }
    const parsedYear = year_model == null || year_model === '' ? null : parseQuantity(year_model);
    if (!optionalString(color) || (year_model != null && year_model !== '' &&
        (parsedYear === null || parsedYear < 1886 || parsedYear > new Date().getFullYear() + 2))) {
      return res.status(400).json({ error: 'Vehicle year or color is invalid.' });
    }
    const cleanPlate = plate_no.trim().toUpperCase();
    const duplicatePlate = await database.collection('customers')
      .findOne({ 'vehicles.plate_no': cleanPlate });
    if (duplicatePlate) return res.status(409).json({ error: 'Plate number already exists.' });
    const vehicle = {
      plate_no: cleanPlate,
      make: make.trim(),
      model: model.trim(),
      year_model: parsedYear,
      color: typeof color === 'string' && color.trim() ? color.trim() : null
    };
    const result = await database.collection('customers').updateOne(
      { _id: customerId },
      { $push: { vehicles: vehicle } }
    );
    if (!result.matchedCount) return res.status(404).json({ error: 'Customer not found.' });
    req.auditRecordId = customerId.toString();
    req.auditAfter = { vehicle };
    res.status(201).json({
      message: `Added plate ${cleanPlate} to the customer.`,
      plate_no: cleanPlate,
      customer_id: customerId.toString()
    });
  } catch (err) {
    console.error('POST /api/customers/:id/vehicles failed:', err);
    res.status(err.code === 11000 ? 409 : 500).json({
      error: err.code === 11000 ? 'Plate number already exists.' : 'Unable to add vehicle to customer.'
    });
  }
});

app.put('/api/customers/:id/vehicles/:plateNo', requireAdmin, async (req, res) => {
  try {
    const database = await connectDB();
    const customerId = toObjectId(req.params.id);
    const oldPlate = req.params.plateNo.trim().toUpperCase();
    const { plate_no, make, model, year_model, color } = req.body || {};
    if (!customerId || ![plate_no, make, model].every((value) =>
      typeof value === 'string' && value.trim())) {
      return res.status(400).json({ error: 'Provide a valid customer, plate number, make, and model.' });
    }
    const parsedYear = year_model == null || year_model === '' ? null : parseQuantity(year_model);
    if (!optionalString(color) || (year_model != null && year_model !== '' &&
        (parsedYear === null || parsedYear < 1886 || parsedYear > new Date().getFullYear() + 2))) {
      return res.status(400).json({ error: 'Vehicle year or color is invalid.' });
    }
    const cleanPlate = plate_no.trim().toUpperCase();
    const duplicatePlate = await database.collection('customers')
      .findOne({ 'vehicles.plate_no': cleanPlate });
    if (duplicatePlate && (
      !duplicatePlate._id.equals(customerId) || cleanPlate !== oldPlate
    )) {
      return res.status(409).json({ error: 'Plate number already exists.' });
    }
    const vehicle = {
      plate_no: cleanPlate,
      make: make.trim(),
      model: model.trim(),
      year_model: parsedYear,
      color: typeof color === 'string' && color.trim() ? color.trim() : null
    };
    const result = await database.collection('customers').updateOne(
      { _id: customerId, 'vehicles.plate_no': oldPlate },
      { $set: {
        'vehicles.$.plate_no': vehicle.plate_no,
        'vehicles.$.make': vehicle.make,
        'vehicles.$.model': vehicle.model,
        'vehicles.$.year_model': vehicle.year_model,
        'vehicles.$.color': vehicle.color
      } }
    );
    if (!result.matchedCount) return res.status(404).json({ error: 'Customer vehicle not found.' });
    req.auditRecordId = customerId.toString();
    req.auditAfter = { vehicle };
    res.json({ message: `Vehicle ${cleanPlate} updated.` });
  } catch (err) {
    console.error('PUT /api/customers/:id/vehicles/:plateNo failed:', err);
    res.status(500).json({ error: 'Unable to update customer vehicle.' });
  }
});

app.post('/api/employees', requireAdmin, async (req, res) => {
  try {
    const database = await connectDB();
    const { full_name, role, specialty, contact_no, username, password } = req.body || {};
    if (typeof full_name !== 'string' || !full_name.trim() || !EMPLOYEE_ROLES.includes(role)) {
      return res.status(400).json({ error: 'Valid employee name and position are required.' });
    }
    if (!optionalString(specialty) || !optionalString(contact_no)) {
      return res.status(400).json({ error: 'Specialty and contact must be text.' });
    }
    const cleanUsername = typeof username === 'string' ? username.trim().toLowerCase() : '';
    if (!/^[a-z0-9._-]{3,40}$/.test(cleanUsername) || typeof password !== 'string' || password.length < 12) {
      return res.status(400).json({ error: 'Set a 3–40 character username and an initial password of at least 12 characters.' });
    }
    const result = await database.collection('employees').insertOne({
      full_name: full_name.trim(),
      role,
      specialty: specialty?.trim() || null,
      contact_no: contact_no?.trim() || null,
      status: 'Active',
      username: cleanUsername,
      password_hash: await hashSecret(password),
      created_at: new Date()
    });
    res.status(201).json({ message: 'Employee account created.', employee_id: result.insertedId.toString() });
  } catch (err) {
    console.error('POST /api/employees failed:', err);
    res.status(err.code === 11000 ? 409 : 500).json({
      error: err.code === 11000 ? 'That employee username is already in use.' : 'Unable to add employee.'
    });
  }
});

app.put('/api/employees/:id', requireAdmin, async (req, res) => {
  try {
    const database = await connectDB();
    const employeeId = toObjectId(req.params.id);
    if (!employeeId) return res.status(400).json({ error: 'Invalid employee ID.' });
    const body = req.body || {};
    const { full_name, role, specialty, contact_no, status } = body;
    if (typeof full_name !== 'string' || !full_name.trim() ||
        !EMPLOYEE_ROLES.includes(role) || !EMPLOYEE_STATUSES.includes(status) ||
        !optionalString(specialty) || !optionalString(contact_no)) {
      return res.status(400).json({ error: 'Invalid employee details or status.' });
    }
    const before = await database.collection('employees').findOne({ _id: employeeId });
    if (!before) return res.status(404).json({ error: 'Employee not found.' });
    await database.collection('employees').updateOne({ _id: employeeId }, {
      $set: {
        full_name: full_name.trim(),
        role,
        specialty: specialty?.trim() || null,
        contact_no: contact_no?.trim() || null,
        profile_email: typeof body.email === 'string' ? body.email.trim() : before.profile_email || '',
        address: typeof body.address === 'string' ? body.address.trim() : before.address || '',
        emergency_contact: typeof body.emergency_contact === 'string'
          ? body.emergency_contact.trim()
          : before.emergency_contact || '',
        bio: typeof body.bio === 'string' ? body.bio.trim().slice(0, 1000) : before.bio || '',
        status,
        updated_at: new Date()
      }
    });
    req.auditRecordId = employeeId.toString();
    req.auditBefore = {
      full_name: before.full_name,
      role: before.role,
      status: before.status,
      specialty: before.specialty || '',
      contact_no: before.contact_no || '',
      email: before.profile_email || '',
      address: before.address || ''
    };
    req.auditAfter = {
      full_name: full_name.trim(),
      role,
      status,
      specialty: specialty?.trim() || '',
      contact_no: contact_no?.trim() || '',
      email: typeof body.email === 'string' ? body.email.trim() : before.profile_email || '',
      address: typeof body.address === 'string' ? body.address.trim() : before.address || ''
    };
    res.json({ message: 'Employee profile updated.' });
  } catch (err) {
    console.error('PUT /api/employees/:id failed:', err);
    res.status(500).json({ error: 'Unable to update employee.' });
  }
});

app.put('/api/employees/:id/account', requireAdmin, async (req, res) => {
  try {
    const database = await connectDB();
    const employeeId = toObjectId(req.params.id);
    const username = typeof req.body?.username === 'string' ? req.body.username.trim().toLowerCase() : '';
    const password = req.body?.password;
    if (!employeeId || !/^[a-z0-9._-]{3,40}$/.test(username)) {
      return res.status(400).json({ error: 'Invalid employee ID or username.' });
    }
    const employee = await database.collection('employees').findOne({ _id: employeeId });
    if (!employee) return res.status(404).json({ error: 'Employee not found.' });
    if (!employee.password_hash && (typeof password !== 'string' || password.length < 12)) {
      return res.status(400).json({ error: 'An initial password of at least 12 characters is required.' });
    }
    const change = { username, updated_at: new Date() };
    if (typeof password === 'string' && password.length) {
      if (password.length < 12) return res.status(400).json({ error: 'Password must be at least 12 characters.' });
      change.password_hash = await hashSecret(password);
    }
    const result = await database.collection('employees').updateOne({ _id: employeeId }, { $set: change });
    if (!result.matchedCount) return res.status(404).json({ error: 'Employee not found.' });
    req.auditRecordId = employeeId.toString();
    req.auditBefore = { username: employee.username || '', has_account: Boolean(employee.password_hash) };
    req.auditAfter = { username, has_account: true };
    if (change.password_hash) {
      await database.collection('auth_sessions').deleteMany({ actor_id: employeeId.toString() });
    }
    res.json({ message: 'Employee account updated.' });
  } catch (err) {
    console.error('PUT /api/employees/:id/account failed:', err);
    res.status(err.code === 11000 ? 409 : 500).json({
      error: err.code === 11000 ? 'That employee username is already in use.' : 'Unable to update employee account.'
    });
  }
});

app.delete('/api/employees/:id', requireAdmin, async (req, res) => {
  try {
    const database = await connectDB();
    const employeeId = toObjectId(req.params.id);
    if (!employeeId) return res.status(400).json({ error: 'Invalid employee ID.' });
    const employee = await database.collection('employees').findOne({ _id: employeeId });
    if (!employee) return res.status(404).json({ error: 'Employee not found.' });
    const result = await database.collection('employees').deleteOne({ _id: employeeId });
    if (!result.deletedCount) return res.status(404).json({ error: 'Employee not found.' });
    await database.collection('auth_sessions').deleteMany({ actor_id: employeeId.toString() });
    req.auditRecordId = employeeId.toString();
    req.auditBefore = {
      full_name: employee.full_name,
      role: employee.role,
      status: employee.status
    };
    res.json({ message: 'Employee removed.' });
  } catch (err) {
    console.error('DELETE /api/employees/:id failed:', err);
    res.status(500).json({ error: 'Unable to delete employee.' });
  }
});

app.put('/api/profile', requireEmployee, async (req, res) => {
  try {
    const database = await connectDB();
    const { contact_no, email, address, emergency_contact, bio } = req.body || {};
    const employeeId = new ObjectId(req.auth.id);
    const before = await database.collection('employees').findOne({ _id: employeeId });
    if (!before) return res.status(404).json({ error: 'Employee profile not found.' });
    const result = await database.collection('employees').updateOne(
      { _id: employeeId },
      { $set: {
        contact_no: typeof contact_no === 'string' ? contact_no.trim() : '',
        profile_email: typeof email === 'string' ? email.trim() : '',
        address: typeof address === 'string' ? address.trim() : '',
        emergency_contact: typeof emergency_contact === 'string' ? emergency_contact.trim() : '',
        bio: typeof bio === 'string' ? bio.trim().slice(0, 1000) : '',
        updated_at: new Date()
      } }
    );
    if (!result.matchedCount) return res.status(404).json({ error: 'Employee profile not found.' });
    req.auditRecordId = req.auth.id;
    req.auditBefore = {
      contact_no: before.contact_no || '',
      email: before.profile_email || '',
      address: before.address || '',
      emergency_contact: before.emergency_contact || '',
      bio: before.bio || ''
    };
    req.auditAfter = { contact_no, email, address, emergency_contact, bio };
    res.json({ message: 'Profile updated.' });
  } catch (err) {
    console.error('PUT /api/profile failed:', err);
    res.status(500).json({ error: 'Unable to update profile.' });
  }
});

app.put('/api/profile/password', requireEmployee, async (req, res) => {
  try {
    const database = await connectDB();
    const { current_password, new_password } = req.body || {};
    if (typeof new_password !== 'string' || new_password.length < 12) {
      return res.status(400).json({ error: 'New password must be at least 12 characters.' });
    }
    const employeeId = new ObjectId(req.auth.id);
    const employee = await database.collection('employees').findOne({ _id: employeeId });
    if (!employee || !await verifySecret(current_password || '', employee.password_hash)) {
      return res.status(401).json({ error: 'Current password is incorrect.' });
    }
    await database.collection('employees').updateOne(
      { _id: employeeId },
      { $set: { password_hash: await hashSecret(new_password), updated_at: new Date() } }
    );
    await database.collection('auth_sessions').deleteMany({ actor_id: req.auth.id });
    clearAuthCookie(res);
    res.json({ message: 'Password changed. Sign in again to continue.' });
  } catch (err) {
    console.error('PUT /api/profile/password failed:', err);
    res.status(500).json({ error: 'Unable to change password.' });
  }
});

app.get('/api/profile', async (req, res) => {
  if (req.auth.role === 'Admin') return res.json({ ...req.auth, employee: null });
  try {
    const database = await connectDB();
    const employee = await database.collection('employees').findOne({ _id: new ObjectId(req.auth.id) });
    if (!employee) return res.status(404).json({ error: 'Employee profile not found.' });
    res.json({
      ...req.auth,
      employee: {
        employee_id: employee._id.toString(),
        emp_display: fmtEmp(employee._id),
        full_name: employee.full_name,
        role: employee.role,
        status: employee.status,
        specialty: employee.specialty || '',
        contact_no: employee.contact_no || '',
        email: employee.profile_email || '',
        address: employee.address || '',
        emergency_contact: employee.emergency_contact || '',
        bio: employee.bio || ''
      }
    });
  } catch (err) {
    console.error('GET /api/profile failed:', err);
    res.status(500).json({ error: 'Unable to load profile.' });
  }
});

app.post('/api/admin/access-code', requireAdmin, async (req, res) => {
  try {
    const code = req.body?.access_code;
    if (typeof code !== 'string' || code.length < 8 || code.length > 128) {
      return res.status(400).json({ error: 'Access code must be 8–128 characters.' });
    }
    const database = await connectDB();
    await database.collection('system_config').updateOne(
      { _id: 'employee_quoted_job_access_code' },
      { $set: { password_hash: await hashSecret(code), updated_at: new Date(), updated_by: 'admin' } },
      { upsert: true }
    );
    req.auditActivity = 'Admin access code changed';
    res.json({ message: 'Employee access code updated.' });
  } catch (err) {
    console.error('POST /api/admin/access-code failed:', err);
    res.status(500).json({ error: 'Unable to update access code.' });
  }
});

async function accessCodeLocked(database, key) {
  const attempt = await database.collection('access_code_attempts').findOne({ _id: key });
  return attempt?.locked_until && attempt.locked_until > new Date() ? attempt : null;
}

app.post('/api/job-orders/:joId/authorize-edit', requireEmployee, async (req, res) => {
  const database = await connectDB();
  const joId = toObjectId(req.params.joId);
  req.auditActivity = 'Access-code verification attempted';
  if (!joId) return res.status(400).json({ error: 'Invalid Job Order ID.' });
  req.auditRecordId = joId.toString();
  const employeeId = new ObjectId(req.auth.id);
  const ipKey = crypto.createHash('sha256')
    .update(`${employeeId}:${req.ip || 'unknown'}`).digest('hex');
  try {
    const lock = await accessCodeLocked(database, ipKey);
    if (lock) {
      req.auditActivity = 'Access-code verification blocked';
      return res.status(429).json({ error: 'Too many incorrect attempts. Try again after the temporary lockout.' });
    }
    const [jobOrder, config, priorEdit] = await Promise.all([
      database.collection('job_orders').findOne({ _id: joId }),
      database.collection('system_config').findOne({ _id: 'employee_quoted_job_access_code' }),
      database.collection('jo_employee_edit_history').findOne({ employee_id: employeeId, job_order_id: joId })
    ]);
    if (!jobOrder || jobOrder.status !== 'Quoted' || priorEdit) {
      req.auditActivity = 'Restricted edit denied';
      return res.status(403).json({ error: 'This Job Order is not eligible for employee editing.' });
    }
    if (!config?.password_hash || typeof req.body?.access_code !== 'string' ||
        !await verifySecret(req.body.access_code, config.password_hash)) {
      await database.collection('access_code_attempts').updateOne(
        { _id: ipKey },
        {
          $inc: { failed_attempts: 1 },
          $set: {
            employee_id: employeeId,
            last_attempt_at: new Date(),
            expires_at: new Date(Date.now() + 24 * 60 * 60 * 1000)
          },
          $setOnInsert: { locked_until: null }
        },
        { upsert: true }
      );
      const attempts = await database.collection('access_code_attempts').findOne({ _id: ipKey });
      if (attempts.failed_attempts >= 5) {
        await database.collection('access_code_attempts').updateOne(
          { _id: ipKey },
          { $set: { locked_until: new Date(Date.now() + 15 * 60 * 1000) } }
        );
      }
      req.auditActivity = 'Access-code verification failed';
      return res.status(401).json({ error: 'Access code is incorrect or has not been configured.' });
    }
    await database.collection('access_code_attempts').deleteOne({ _id: ipKey });
    const token = crypto.randomBytes(32).toString('base64url');
    await database.collection('jo_edit_authorizations').insertOne({
      token_hash: crypto.createHash('sha256').update(token).digest('hex'),
      employee_id: employeeId,
      job_order_id: joId,
      created_at: new Date(),
      expires_at: new Date(Date.now() + 10 * 60 * 1000),
      consumed_at: null
    });
    req.auditActivity = 'Job Order edit authorized';
    res.json({ authorization: token, expires_in_seconds: 600 });
  } catch (err) {
    console.error('POST /api/job-orders/:joId/authorize-edit failed:', err);
    res.status(500).json({ error: 'Unable to verify edit authorization.' });
  }
});

app.post('/api/parts', requireAdmin, async (req, res) => {
  try {
    const database = await connectDB();
    const { part_code, part_name, unit_price, stock_qty } = req.body || {};
    const priceCents = parseMoneyCents(unit_price);
    const stockQuantity = parseQuantity(stock_qty);
    if (typeof part_code !== 'string' || !part_code.trim() ||
        typeof part_name !== 'string' || !part_name.trim() ||
        priceCents === null || priceCents < 0 || priceCents > 10000000000 ||
        stockQuantity === null || stockQuantity < 0) {
      return res.status(400).json({ error: 'Provide a part code, name, non-negative price, and whole-number stock.' });
    }
    const result = await database.collection('part_inventory').insertOne({
      part_code: part_code.trim().toUpperCase(),
      part_name: part_name.trim(),
      unit_price: decimalFromCents(priceCents),
      stock_qty: stockQuantity
    });
    res.status(201).json({ message: 'Part added to inventory.', part_id: result.insertedId.toString() });
  } catch (err) {
    console.error('POST /api/parts failed:', err);
    res.status(err.code === 11000 ? 409 : 500).json({
      error: err.code === 11000 ? 'Part code already exists.' : 'Unable to add part to inventory.'
    });
  }
});

app.put('/api/parts/:id', requireAdmin, async (req, res) => {
  try {
    const database = await connectDB();
    const partId = toObjectId(req.params.id);
    const { part_name, unit_price, stock_qty } = req.body || {};
    const priceCents = parseMoneyCents(unit_price);
    const stockQuantity = parseQuantity(stock_qty);
    if (!partId || typeof part_name !== 'string' || !part_name.trim() ||
        priceCents === null || priceCents < 0 || priceCents > 10000000000 ||
        stockQuantity === null || stockQuantity < 0) {
      return res.status(400).json({ error: 'Invalid part ID, name, price, or stock quantity.' });
    }
    const before = await database.collection('part_inventory').findOne({ _id: partId });
    if (!before) return res.status(404).json({ error: 'Part not found.' });
    const result = await database.collection('part_inventory').updateOne({ _id: partId }, {
      $set: {
        part_name: part_name.trim(),
        unit_price: decimalFromCents(priceCents),
        stock_qty: stockQuantity,
        updated_at: new Date()
      }
    });
    if (!result.matchedCount) return res.status(404).json({ error: 'Part not found.' });
    req.auditRecordId = partId.toString();
    req.auditBefore = {
      part_name: before.part_name,
      unit_price: num(before.unit_price),
      stock_qty: before.stock_qty
    };
    req.auditAfter = {
      part_name: part_name.trim(),
      unit_price: priceCents / 100,
      stock_qty: stockQuantity
    };
    res.json({ message: 'Part updated.' });
  } catch (err) {
    console.error('PUT /api/parts/:id failed:', err);
    res.status(500).json({ error: 'Unable to update part.' });
  }
});

app.delete('/api/parts/:id', requireAdmin, async (req, res) => {
  try {
    const database = await connectDB();
    const partId = toObjectId(req.params.id);
    if (!partId) return res.status(400).json({ error: 'Invalid part ID.' });
    const part = await database.collection('part_inventory').findOne({ _id: partId });
    if (!part) return res.status(404).json({ error: 'Part not found.' });
    const result = await database.collection('part_inventory').deleteOne({ _id: partId });
    if (!result.deletedCount) return res.status(404).json({ error: 'Part not found.' });
    req.auditRecordId = partId.toString();
    req.auditBefore = {
      part_code: part.part_code,
      part_name: part.part_name,
      unit_price: num(part.unit_price),
      stock_qty: part.stock_qty
    };
    res.json({ message: 'Part deleted from inventory.' });
  } catch (err) {
    console.error('DELETE /api/parts/:id failed:', err);
    res.status(500).json({ error: 'Unable to delete part.' });
  }
});

app.post('/api/services', requireAdmin, async (req, res) => {
  try {
    const database = await connectDB();
    const { service_name, category } = req.body || {};
    if (typeof service_name !== 'string' || !service_name.trim() || !SERVICE_CATEGORIES.includes(category)) {
      return res.status(400).json({ error: 'Provide a service name and valid category.' });
    }
    const result = await database.collection('service_types').insertOne({
      service_name: service_name.trim(),
      category,
      created_at: new Date()
    });
    res.status(201).json({ service_id: result.insertedId.toString(), message: 'Service type added.' });
  } catch (err) {
    console.error('POST /api/services failed:', err);
    res.status(err.code === 11000 ? 409 : 500).json({
      error: err.code === 11000 ? 'Service name already exists.' : 'Unable to add service type.'
    });
  }
});

app.put('/api/services/:id', requireAdmin, async (req, res) => {
  try {
    const database = await connectDB();
    const serviceId = toObjectId(req.params.id);
    const { service_name, category } = req.body || {};
    if (!serviceId || typeof service_name !== 'string' || !service_name.trim() ||
        !SERVICE_CATEGORIES.includes(category)) {
      return res.status(400).json({ error: 'Invalid service ID, name, or category.' });
    }
    const before = await database.collection('service_types').findOne({ _id: serviceId });
    if (!before) return res.status(404).json({ error: 'Service type not found.' });
    const result = await database.collection('service_types').updateOne({ _id: serviceId }, {
      $set: { service_name: service_name.trim(), category, updated_at: new Date() }
    });
    if (!result.matchedCount) return res.status(404).json({ error: 'Service type not found.' });
    req.auditRecordId = serviceId.toString();
    req.auditBefore = { service_name: before.service_name, category: before.category };
    req.auditAfter = { service_name: service_name.trim(), category };
    res.json({ message: 'Service type updated.' });
  } catch (err) {
    console.error('PUT /api/services/:id failed:', err);
    res.status(err.code === 11000 ? 409 : 500).json({
      error: err.code === 11000 ? 'Service name already exists.' : 'Unable to update service type.'
    });
  }
});

app.delete('/api/services/:id', requireAdmin, async (req, res) => {
  try {
    const database = await connectDB();
    const serviceId = toObjectId(req.params.id);
    if (!serviceId) return res.status(400).json({ error: 'Invalid service ID.' });
    const result = await database.collection('service_types').deleteOne({ _id: serviceId });
    if (!result.deletedCount) return res.status(404).json({ error: 'Service type not found.' });
    res.json({ message: 'Service type deleted.' });
  } catch (err) {
    console.error('DELETE /api/services/:id failed:', err);
    res.status(500).json({ error: 'Unable to delete service type.' });
  }
});

app.get('/api/job-orders/:joId', async (req, res) => {
  try {
    const database = await connectDB();
    const joId = toObjectId(req.params.joId);
    const jo = await database.collection('job_orders').findOne(
      joId ? { _id: joId } : { jo_number: req.params.joId }
    );
    if (!jo) return res.status(404).json({ error: 'Job Order not found.' });
    const customerId = toObjectId(jo.customer_id);
    const customer = customerId
      ? await database.collection('customers').findOne({ _id: customerId })
      : null;
    const employeeEditUsed = req.auth.role === 'Employee'
      ? Boolean(await database.collection('jo_employee_edit_history').findOne({
        employee_id: new ObjectId(req.auth.id),
        job_order_id: jo._id
      }))
      : false;
    const vehicle = jo.vehicle || customer?.vehicles?.find((item) => item.plate_no === jo.plate_no) || {};
    const lineItems = (jo.line_items || []).map((item, index) => ({
      line_item_id: index + 1,
      item_type: item.item_type,
      part_id: item.part_id?.toString?.() || null,
      part_code: item.part_code || null,
      assigned_employee_id: item.assigned_employee?.employee_id?.toString?.() || null,
      worker_name: item.assigned_employee?.full_name || null,
      description: item.description,
      quantity: item.quantity,
      unit_price: fmtMoney(item.unit_price),
      line_total: fmtMoney(item.line_total)
    }));
    const total = num(jo.grand_total);
    const downpayment = num(jo.downpayment_amount);
    const payments = await database.collection('job_order_payments')
      .find({ job_order_id: jo._id }).sort({ paid_at: 1 }).toArray();
    const grandTotalCents = storedMoneyCents(jo.grand_total);
    const downpaymentCents = storedMoneyCents(jo.downpayment_amount ?? 0);
    if (grandTotalCents === null || downpaymentCents === null) {
      throw new Error('Job Order totals are invalid.');
    }
    const totalAmountPaidCents = payments.reduce((sum, payment) => {
      const cents = storedMoneyCents(payment.amount);
      if (cents === null || !Number.isSafeInteger(sum + cents)) {
        throw new Error('Payment history contains an invalid amount.');
      }
      return sum + cents;
    }, downpaymentCents);
    const remainingBalanceCents = jo.remaining_balance == null
      ? Math.max(0, grandTotalCents - totalAmountPaidCents)
      : storedMoneyCents(jo.remaining_balance);
    if (remainingBalanceCents === null) throw new Error('Job Order remaining balance is invalid.');
    const status = normalizedJobStatus(jo.status);
    const canPay = canAcceptPayment({
      role: req.auth.role,
      status,
      remainingBalanceCents
    });
    res.json({
      jo_id: jo._id.toString(),
      jo_display: jo.jo_number || fmtJo(jo.jo_seq || 1),
      jo_date: fmtDate(jo.jo_date),
      created_at: recordCreatedAt(jo)?.toISOString() || null,
      status,
      general_description: jo.general_description || '',
      plate_no: vehicle.plate_no || '',
      make: vehicle.make || '',
      model: vehicle.model || '',
      year_model: vehicle.year_model || null,
      color: vehicle.color || '',
      customer_id: customer?._id.toString() || jo.customer_id?.toString?.() || '',
      cust_display: fmtCust(customer?._id || jo.customer_id || jo._id),
      full_name: jo.customer_name || customer?.full_name || '',
      contact_no: customer?.contact_no || '',
      email: customer?.email || '',
      address: customer?.address || '',
      advisor_name: jo.prepared_by?.full_name || '',
      prepared_by_emp_id: jo.prepared_by?.employee_id?.toString?.() || '',
      grand_total: fmtMoney(total),
      downpayment_amount: fmtMoney(downpayment),
      total_amount_paid: fmtMoney(totalAmountPaidCents / 100),
      remaining_balance: fmtMoney(remainingBalanceCents / 100),
      approved_with_downpayment: Boolean(jo.approved_with_downpayment),
      conforme_signed: Boolean(jo.conforme_signed),
      payments: payments.map((payment) => ({
        payment_id: payment._id.toString(),
        job_order_id: payment.job_order_id.toString(),
        job_order_number: payment.job_order_number,
        amount: fmtMoney(payment.amount),
        paid_at: payment.paid_at.toISOString(),
        processed_by: payment.processed_by,
        remaining_balance_after: fmtMoney(payment.remaining_balance_after)
      })),
      can_pay: canPay,
      items: lineItems,
      can_edit: status !== 'Paid' && (
        req.auth.role === 'Admin' ||
        (req.auth.role === 'Employee' && status === 'Quoted' && !employeeEditUsed)
      ),
      employee_edit_used: employeeEditUsed,
      can_delete: req.auth.role === 'Admin',
      can_change_status: req.auth.role === 'Admin' && status === 'Completed'
    });
  } catch (err) {
    console.error('GET /api/job-orders/:joId failed:', err);
    res.status(500).json({ error: 'Unable to load this Job Order.' });
  }
});

async function prepareJobOrder(database, body, actor, current, session) {
  const plate = typeof body.plate_no === 'string'
    ? body.plate_no.trim().toUpperCase()
    : current?.vehicle?.plate_no || '';
  const customer = await database.collection('customers')
    .findOne({ 'vehicles.plate_no': plate }, { session });
  if (!customer) throw new Error('Select a registered vehicle before saving.');
  if (actor.role === 'Employee' && current?.vehicle?.plate_no !== plate) {
    throw new Error('Employees cannot change the customer or vehicle on a Job Order.');
  }
  const vehicle = customer.vehicles.find((item) => item.plate_no === plate);
  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 100) {
    throw new Error('Add between 1 and 100 line items.');
  }

  const oldDeducted = current
    ? (current.inventory_deducted ?? current.status !== 'Quoted')
    : false;
  let nextStatus = current
    ? normalizedJobStatus(current.status)
    : 'Quoted';
  if (nextStatus === 'Quoted' && body.approved_with_downpayment === true) {
    nextStatus = 'In Progress';
  }
  const nextDeducted = nextStatus !== 'Quoted';
  const previousQty = new Map();
  for (const line of current?.line_items || []) {
    if (line.item_type === 'Part' && line.part_id) {
      const key = line.part_id.toString();
      previousQty.set(key, (previousQty.get(key) || 0) + Number(line.quantity || 0));
    }
  }

  let totalCents = 0;
  const newQty = new Map();
  const lineItems = [];
  for (const item of body.items) {
    if (!isPlainObject(item) || !['Part', 'Service'].includes(item.item_type)) {
      throw new Error('Each line item must be a Part or Service.');
    }
    const quantity = parseQuantity(item.quantity);
    const submittedPriceCents = parseMoneyCents(item.unit_price);
    const submittedPrice = submittedPriceCents === null ? NaN : submittedPriceCents / 100;
    if (quantity === null || quantity < 1 || quantity > 10000 ||
        submittedPriceCents === null || submittedPrice < 0 || submittedPrice > 100000000) {
      throw new Error('Line item quantity or price is invalid.');
    }
    let unitPrice = submittedPrice;
    let partId = null;
    let partCode = null;
    let description = typeof item.description === 'string' ? item.description.trim().slice(0, 150) : '';
    let assignedEmployee = null;
    if (item.item_type === 'Part') {
      partId = toObjectId(item.part_id);
      if (!partId) throw new Error('Choose a valid inventory part.');
      const part = await database.collection('part_inventory').findOne({ _id: partId }, { session });
      if (!part) throw new Error('Selected inventory part no longer exists.');
      unitPrice = num(part.unit_price);
      description = part.part_name;
      partCode = part.part_code;
      newQty.set(partId.toString(), (newQty.get(partId.toString()) || 0) + quantity);
    } else {
      const employeeId = toObjectId(item.assigned_employee_id);
      if (!description || !employeeId || submittedPrice <= 0) {
        throw new Error('Service description, assigned employee, and a positive price are required.');
      }
      const employee = await database.collection('employees').findOne(
        { _id: employeeId, status: 'Active' },
        { session }
      );
      if (!employee) throw new Error('Assigned employee is unavailable.');
      assignedEmployee = { employee_id: employee._id, full_name: employee.full_name };
    }
    const priceCents = moneyCents(unitPrice);
    const lineCents = priceCents * quantity;
    totalCents += lineCents;
    if (!Number.isSafeInteger(totalCents)) throw new Error('Job Order total is too large.');
    lineItems.push({
      item_type: item.item_type,
      ...(partId ? { part_id: partId, part_code: partCode } : {}),
      ...(assignedEmployee ? { assigned_employee: assignedEmployee } : {}),
      description,
      quantity,
      unit_price: decimalFromCents(priceCents),
      line_total: decimalFromCents(lineCents)
    });
  }

  if (body.approved_with_downpayment !== undefined &&
      typeof body.approved_with_downpayment !== 'boolean') {
    throw new Error('Approval selection must be true or false.');
  }
  const requestedApproval = body.approved_with_downpayment === true;
  const parsedDownpayment = requestedApproval ? parseMoneyCents(body.downpayment_amount) : 0;
  if (requestedApproval && (parsedDownpayment === null || parsedDownpayment <= 0)) {
    throw new Error('Enter a positive downpayment amount when approving with downpayment.');
  }
  const priorPayments = current
    ? await database.collection('job_order_payments')
      .find({ job_order_id: current._id }, { session }).toArray()
    : [];
  const existingDownpaymentCents = current
    ? storedMoneyCents(current.downpayment_amount ?? 0)
    : null;
  const preserveDownpayment = Boolean(current &&
    (priorPayments.length || (existingDownpaymentCents || 0) > 0));
  const preservedDownpaymentCents = preserveDownpayment ? existingDownpaymentCents : null;
  const originalApproval = Boolean(current?.approved_with_downpayment ||
    (preservedDownpaymentCents || 0) > 0);
  if (preserveDownpayment &&
      (requestedApproval !== originalApproval ||
        (parsedDownpayment ?? 0) !== (preservedDownpaymentCents ?? 0))) {
    throw new Error('The original downpayment cannot be changed after it has been recorded.');
  }
  const isApproved = preserveDownpayment
    ? originalApproval
    : requestedApproval;
  const downpaymentCents = preserveDownpayment
    ? preservedDownpaymentCents
    : parsedDownpayment;
  if (downpaymentCents === null || downpaymentCents < 0 || downpaymentCents > totalCents) {
    throw new Error('Downpayment cannot be negative or exceed the Grand Total.');
  }
  const previousPaymentCents = priorPayments.reduce((sum, payment) => {
    const cents = storedMoneyCents(payment.amount);
    if (cents === null || !Number.isSafeInteger(sum + cents)) {
      throw new Error('Existing payment history contains an invalid amount.');
    }
    return sum + cents;
  }, 0);
  const totalPaidCents = downpaymentCents + previousPaymentCents;
  if (!Number.isSafeInteger(totalPaidCents) || totalPaidCents > totalCents) {
    throw new Error('Grand Total cannot be lower than the amount already paid.');
  }
  const remainingBalanceCents = totalCents - totalPaidCents;
  if (nextStatus !== 'Quoted') {
    nextStatus = remainingBalanceCents === 0 ? 'Completed' : 'In Progress';
  }

  const partIds = new Set([...newQty.keys(), ...(oldDeducted ? previousQty.keys() : [])]);
  for (const id of partIds) {
    const oldCount = oldDeducted ? (previousQty.get(id) || 0) : 0;
    const newCount = newQty.get(id) || 0;
    const part = await database.collection('part_inventory').findOne(
      { _id: new ObjectId(id) },
      { session }
    );
    if (!part || newCount > part.stock_qty + (oldDeducted ? oldCount : 0)) {
      throw new Error('Insufficient part stock for this Job Order.');
    }
    if (nextDeducted) {
      const delta = newCount - oldCount;
      if (delta > 0) {
        const update = await database.collection('part_inventory').updateOne(
          { _id: new ObjectId(id), stock_qty: { $gte: delta } },
          { $inc: { stock_qty: -delta } },
          { session }
        );
        if (!update.modifiedCount) throw new Error('Insufficient part stock for this Job Order.');
      } else if (delta < 0) {
        await database.collection('part_inventory').updateOne(
          { _id: new ObjectId(id) },
          { $inc: { stock_qty: -delta } },
          { session }
        );
      }
    }
  }
  if (!nextDeducted && oldDeducted) {
    for (const [id, quantity] of previousQty) {
      await database.collection('part_inventory').updateOne(
        { _id: new ObjectId(id) },
        { $inc: { stock_qty: quantity } },
        { session }
      );
    }
  }

  let advisor = current?.prepared_by || null;
  if (actor.role === 'Admin' && (body.prepared_by_emp_id || !current)) {
    const advisorId = toObjectId(body.prepared_by_emp_id);
    advisor = advisorId
      ? await database.collection('employees').findOne({ _id: advisorId, status: 'Active' }, { session })
      : await database.collection('employees').findOne({ status: 'Active' }, { session });
    if (!advisor) throw new Error('Choose an active service advisor.');
    advisor = { employee_id: advisor._id, full_name: advisor.full_name };
  } else if (actor.role === 'Employee' && !current) {
    const employee = await database.collection('employees').findOne(
      { _id: toObjectId(actor.id), status: 'Active' },
      { session }
    );
    if (!employee) throw new Error('The current employee account is unavailable.');
    advisor = { employee_id: employee._id, full_name: employee.full_name };
  }
  return {
    customer,
    vehicle,
    status: nextStatus,
    inventory_deducted: nextDeducted,
    line_items: lineItems,
    totalCents,
    downpaymentCents,
    totalPaidCents,
    remainingBalanceCents,
    approved_with_downpayment: isApproved,
    prepared_by: advisor,
    general_description: typeof body.general_description === 'string'
      ? body.general_description.trim().slice(0, 500)
      : current?.general_description || null
  };
}

async function ensureSequence(database) {
  const exists = await database.collection('sequences').findOne({ _id: 'job_orders' });
  if (exists) return;
  const last = await database.collection('job_orders')
    .find({}, { projection: { jo_seq: 1, jo_number: 1 } })
    .sort({ jo_seq: -1, _id: -1 }).limit(1).next();
  const fallback = last?.jo_seq || Number(String(last?.jo_number || '').match(/(\d+)$/)?.[1]) || 0;
  await database.collection('sequences').updateOne(
    { _id: 'job_orders' },
    { $setOnInsert: { value: fallback } },
    { upsert: true }
  );
}

async function saveJobOrder(req, res, isEdit) {
  const database = await connectDB();
  const jobOrderId = isEdit ? toObjectId(req.params.joId) : null;
  if (isEdit && !jobOrderId) return res.status(400).json({ error: 'Invalid Job Order ID.' });
  const authorizationToken = req.get('x-edit-authorization');
  if (isEdit && req.auth.role === 'Employee' && !authorizationToken) {
    return res.status(403).json({ error: 'Admin access-code authorization is required.' });
  }
  const session = client.startSession();
  try {
    if (!isEdit) await ensureSequence(database);
    let savedDisplay = '';
    await session.withTransaction(async () => {
      const current = isEdit
        ? await database.collection('job_orders').findOne({ _id: jobOrderId }, { session })
        : null;
      if (isEdit && !current) throw new Error('Job Order not found.');
      if (current?.status === 'Paid') throw new Error('Paid Job Orders are locked against editing.');
      if (req.auth.role === 'Employee' && current?.status !== 'Quoted') {
        throw new Error('Employees may only edit Quoted Job Orders.');
      }

      let authorization = null;
      if (isEdit && req.auth.role === 'Employee') {
        const tokenHash = crypto.createHash('sha256').update(authorizationToken).digest('hex');
        authorization = await database.collection('jo_edit_authorizations').findOne({
          token_hash: tokenHash,
          employee_id: new ObjectId(req.auth.id),
          job_order_id: jobOrderId,
          consumed_at: null,
          expires_at: { $gt: new Date() }
        }, { session });
        if (!authorization) throw new Error('Edit authorization is invalid, expired, or already used.');
        const priorEdit = await database.collection('jo_employee_edit_history').findOne({
          employee_id: new ObjectId(req.auth.id),
          job_order_id: jobOrderId
        }, { session });
        if (priorEdit) throw new Error('You have already used the one-time authorization for this Job Order.');
      }

      const prepared = await prepareJobOrder(database, req.body || {}, req.auth, current, session);
      const now = new Date();
      let joId = jobOrderId;
      if (isEdit) {
        savedDisplay = current.jo_number || fmtJo(current.jo_seq || 1);
        req.auditBefore = {
          status: current.status,
          grand_total: num(current.grand_total),
          downpayment_amount: num(current.downpayment_amount),
          remaining_balance: num(current.remaining_balance),
          line_items: (current.line_items || []).map((item) => ({
            item_type: item.item_type,
            description: item.description,
            quantity: item.quantity,
            unit_price: num(item.unit_price)
          }))
        };
        req.auditRecordId = jobOrderId.toString();
        await database.collection('job_orders').updateOne({ _id: jobOrderId }, {
          $set: {
            customer_id: prepared.customer._id,
            customer_name: prepared.customer.full_name,
            vehicle: {
              plate_no: prepared.vehicle.plate_no,
              make: prepared.vehicle.make,
              model: prepared.vehicle.model,
              year_model: prepared.vehicle.year_model || null,
              color: prepared.vehicle.color || null
            },
            prepared_by: prepared.prepared_by,
            general_description: prepared.general_description,
            status: prepared.status,
            inventory_deducted: prepared.inventory_deducted,
            line_items: prepared.line_items,
            grand_total: decimalFromCents(prepared.totalCents),
            downpayment_amount: decimalFromCents(prepared.downpaymentCents),
            total_amount_paid: decimalFromCents(prepared.totalPaidCents),
            remaining_balance: decimalFromCents(prepared.remainingBalanceCents),
            approved_with_downpayment: prepared.approved_with_downpayment,
            conforme_signed: Boolean(prepared.approved_with_downpayment || current.conforme_signed),
            conforme_date: current.conforme_date || (prepared.approved_with_downpayment ? now : null),
            updated_at: now
          }
        }, { session });
        req.auditAfter = {
          status: prepared.status,
          grand_total: prepared.totalCents / 100,
          downpayment_amount: prepared.downpaymentCents / 100,
          total_amount_paid: prepared.totalPaidCents / 100,
          remaining_balance: prepared.remainingBalanceCents / 100,
          approved_with_downpayment: prepared.approved_with_downpayment,
          line_items: prepared.line_items.map((item) => ({
            item_type: item.item_type,
            description: item.description,
            quantity: item.quantity,
            unit_price: num(item.unit_price)
          }))
        };
      } else {
        const sequence = await database.collection('sequences').findOneAndUpdate(
          { _id: 'job_orders' },
          { $inc: { value: 1 } },
          { returnDocument: 'after', session }
        );
        const seq = typeof sequence?.value === 'number' ? sequence.value : sequence?.value?.value;
        if (!Number.isInteger(seq)) throw new Error('Unable to allocate a Job Order number.');
        savedDisplay = fmtJo(seq);
        const inserted = await database.collection('job_orders').insertOne({
          jo_seq: seq,
          jo_number: savedDisplay,
          customer_id: prepared.customer._id,
          customer_name: prepared.customer.full_name,
          vehicle: {
            plate_no: prepared.vehicle.plate_no,
            make: prepared.vehicle.make,
            model: prepared.vehicle.model,
            year_model: prepared.vehicle.year_model || null,
            color: prepared.vehicle.color || null
          },
          prepared_by: prepared.prepared_by,
          jo_date: now,
          general_description: prepared.general_description,
          status: prepared.status,
          inventory_deducted: prepared.inventory_deducted,
          conforme_signed: prepared.approved_with_downpayment,
          conforme_date: prepared.approved_with_downpayment ? now : null,
          approved_with_downpayment: prepared.approved_with_downpayment,
          downpayment_amount: decimalFromCents(prepared.downpaymentCents),
          total_amount_paid: decimalFromCents(prepared.totalPaidCents),
          remaining_balance: decimalFromCents(prepared.remainingBalanceCents),
          line_items: prepared.line_items,
          grand_total: decimalFromCents(prepared.totalCents),
          created_at: now
        }, { session });
        joId = inserted.insertedId;
        req.auditRecordId = joId.toString();
        req.auditAfter = {
          status: prepared.status,
          grand_total: prepared.totalCents / 100,
          downpayment_amount: prepared.downpaymentCents / 100,
          total_amount_paid: prepared.totalPaidCents / 100,
          remaining_balance: prepared.remainingBalanceCents / 100,
          approved_with_downpayment: prepared.approved_with_downpayment
        };
      }

      if (authorization) {
        await database.collection('jo_edit_authorizations').updateOne(
          { _id: authorization._id, consumed_at: null },
          { $set: { consumed_at: now } },
          { session }
        );
        await database.collection('jo_employee_edit_history').insertOne({
          employee_id: new ObjectId(req.auth.id),
          job_order_id: jobOrderId,
          edited_at: now,
          authorization_id: authorization._id
        }, { session });
      }
      req.auditRecordId = joId.toString();
    });
    res.status(isEdit ? 200 : 201).json({
      message: isEdit ? `Updated ${savedDisplay}.` : `Saved ${savedDisplay}.`,
      jo_id: req.auditRecordId,
      jo_display: savedDisplay
    });
  } catch (err) {
    console.error(`${req.method} ${req.path} failed:`, err);
    const status = /not found/i.test(err.message) ? 404
      : /locked|only edit|authorization|already used/i.test(err.message) ? 403
        : /insufficient/i.test(err.message) ? 409 : 400;
    res.status(status).json({ error: err.message || 'Unable to save Job Order.' });
  } finally {
    await session.endSession();
  }
}

app.post('/api/job-orders', requireStaff, (req, res) => saveJobOrder(req, res, false));
app.put('/api/job-orders/:joId', (req, res, next) => {
  if (req.auth.role === 'Admin') return saveJobOrder(req, res, true);
  if (req.auth.role === 'Employee') return saveJobOrder(req, res, true);
  next();
});

app.post('/api/job-orders/:joId/payments', requireStaff, async (req, res) => {
  const database = await connectDB();
  const jobOrderId = toObjectId(req.params.joId);
  const requestId = req.get('Idempotency-Key');
  const amountCents = parseMoneyCents(req.body?.amount);
  if (!jobOrderId || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId || '')) {
    return res.status(400).json({ error: 'A valid Job Order ID and payment request ID are required.' });
  }
  if (amountCents === null || amountCents <= 0) {
    return res.status(400).json({ error: 'Payment amount must be a positive monetary amount with up to two decimals.' });
  }

  const session = client.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const previousSubmission = await database.collection('job_order_payments').findOne(
        { job_order_id: jobOrderId, request_id: requestId },
        { session }
      );
      if (previousSubmission) {
        result = {
          payment_id: previousSubmission._id.toString(),
          amount_received: fmtMoney(previousSubmission.amount),
          total_amount_paid: fmtMoney(previousSubmission.total_amount_paid_after),
          remaining_balance: fmtMoney(previousSubmission.remaining_balance_after),
          status: previousSubmission.status_after,
          idempotent_replay: true
        };
        return;
      }

      const jobOrder = await database.collection('job_orders').findOne(
        { _id: jobOrderId },
        { session }
      );
      if (!jobOrder) throw new Error('Job Order not found.');
      const grandTotalCents = storedMoneyCents(jobOrder.grand_total);
      const downpaymentCents = storedMoneyCents(jobOrder.downpayment_amount ?? 0);
      if (grandTotalCents === null || downpaymentCents === null) {
        throw new Error('Job Order totals are invalid; payment cannot be processed.');
      }

      const priorPayments = await database.collection('job_order_payments')
        .find({ job_order_id: jobOrderId }, { session }).toArray();
      const previousPaymentCents = priorPayments.reduce((sum, payment) => {
        const cents = storedMoneyCents(payment.amount);
        if (cents === null || !Number.isSafeInteger(sum + cents)) {
          throw new Error('Existing payment history contains an invalid amount.');
        }
        return sum + cents;
      }, 0);
      const remainingBalanceCents = jobOrder.remaining_balance == null
        ? Math.max(0, grandTotalCents - downpaymentCents - previousPaymentCents)
        : storedMoneyCents(jobOrder.remaining_balance);
      if (remainingBalanceCents === null) {
        throw new Error('Job Order remaining balance is invalid; payment cannot be processed.');
      }
      const paymentSummary = calculatePayment({
        amountCents,
        grandTotalCents,
        downpaymentCents,
        previousPaymentCents,
        remainingBalanceCents,
        status: jobOrder.status
      });

      const deductInventory = jobOrder.status === 'Quoted' && !jobOrder.inventory_deducted;
      if (deductInventory) {
        const quantities = new Map();
        for (const item of jobOrder.line_items || []) {
          if (item.item_type !== 'Part' || !item.part_id) continue;
          const partId = item.part_id.toString();
          quantities.set(partId, (quantities.get(partId) || 0) + Number(item.quantity || 0));
        }
        for (const [partId, quantity] of quantities) {
          if (!Number.isSafeInteger(quantity) || quantity <= 0) {
            throw new Error('Job Order inventory quantities are invalid.');
          }
          const deducted = await database.collection('part_inventory').updateOne(
            { _id: toObjectId(partId), stock_qty: { $gte: quantity } },
            { $inc: { stock_qty: -quantity } },
            { session }
          );
          if (!deducted.modifiedCount) {
            throw new Error('Insufficient part stock to start this Job Order.');
          }
        }
      }

      const paidAt = new Date();
      const paymentId = new ObjectId();
      const paymentDocument = {
        _id: paymentId,
        payment_id: paymentId.toString(),
        job_order_id: jobOrderId,
        job_order_number: jobOrder.jo_number || fmtJo(jobOrder.jo_seq || 1),
        amount: decimalFromCents(amountCents),
        paid_at: paidAt,
        processed_by: {
          user_id: req.auth.id,
          name: req.auth.name,
          role: req.auth.role
        },
        remaining_balance_after: decimalFromCents(paymentSummary.remainingBalanceCents),
        total_amount_paid_after: decimalFromCents(paymentSummary.totalAmountPaidCents),
        status_after: paymentSummary.status,
        request_id: requestId
      };
      await database.collection('job_order_payments').insertOne(paymentDocument, { session });

      const balanceGuard = jobOrder.remaining_balance == null
        ? { remaining_balance: { $exists: false } }
        : { remaining_balance: jobOrder.remaining_balance };
      const updated = await database.collection('job_orders').updateOne(
        { _id: jobOrderId, status: jobOrder.status, ...balanceGuard },
        { $set: {
          status: paymentSummary.status,
          total_amount_paid: decimalFromCents(paymentSummary.totalAmountPaidCents),
          remaining_balance: decimalFromCents(paymentSummary.remainingBalanceCents),
          ...(deductInventory ? { inventory_deducted: true } : {}),
          updated_at: paidAt
        } },
        { session }
      );
      if (!updated.modifiedCount) throw new Error('Job Order changed while payment was processing. Please retry.');

      req.auditRecordId = jobOrderId.toString();
      req.auditActivity = 'Payment recorded';
      req.auditBefore = {
        status: normalizedJobStatus(jobOrder.status),
        total_amount_paid: (downpaymentCents + previousPaymentCents) / 100,
        remaining_balance: remainingBalanceCents / 100
      };
      req.auditAfter = {
        payment_id: paymentId.toString(),
        job_order_id: jobOrderId.toString(),
        job_order_number: paymentDocument.job_order_number,
        payment_amount: amountCents / 100,
        paid_at: paidAt.toISOString(),
        processed_by: paymentDocument.processed_by,
        status: paymentSummary.status,
        total_amount_paid: paymentSummary.totalAmountPaidCents / 100,
        remaining_balance: paymentSummary.remainingBalanceCents / 100
      };
      result = {
        payment_id: paymentId.toString(),
        amount_received: amountCents / 100,
        total_amount_paid: paymentSummary.totalAmountPaidCents / 100,
        remaining_balance: paymentSummary.remainingBalanceCents / 100,
        status: paymentSummary.status,
        idempotent_replay: false
      };
    });

    if (result?.idempotent_replay) {
      req.auditRecordId = jobOrderId.toString();
      req.auditActivity = 'Duplicate payment submission ignored';
      req.auditAfter = { payment_id: result.payment_id };
    }
    res.json({
      message: 'Payment successfully recorded!',
      ...result
    });
  } catch (err) {
    console.error('POST /api/job-orders/:joId/payments failed:', err);
    const statusCode = /not found/i.test(err.message) ? 404
      : /changed while|insufficient part stock/i.test(err.message) ? 409 : 400;
    res.status(statusCode).json({ error: err.message || 'Unable to record payment.' });
  } finally {
    await session.endSession();
  }
});

app.patch('/api/job-orders/:joId/status', requireAdmin, async (req, res) => {
  const database = await connectDB();
  const joId = toObjectId(req.params.joId);
  const { status } = req.body || {};
  if (!joId || !JOB_STATUSES.includes(status)) {
    return res.status(400).json({ error: 'Provide a valid Job Order ID and status.' });
  }
  const session = client.startSession();
  try {
    await session.withTransaction(async () => {
      const jobOrder = await database.collection('job_orders').findOne({ _id: joId }, { session });
      if (!jobOrder) throw new Error('Job Order not found.');
      const currentStatus = normalizedJobStatus(jobOrder.status);
      if (currentStatus === 'Paid' && status !== 'Paid') throw new Error('Paid Job Orders are permanently locked.');
      const allowedNext = {
        Quoted: ['Quoted'],
        'In Progress': ['In Progress'],
        Completed: ['Completed', 'Paid'],
        Paid: ['Paid']
      };
      if (!allowedNext[currentStatus]?.includes(status)) {
        throw new Error(`Invalid status transition from ${currentStatus} to ${status}.`);
      }
      if (status !== currentStatus) {
        req.auditRecordId = joId.toString();
        req.auditBefore = { status: currentStatus };
        req.auditAfter = { status };
        await database.collection('job_orders').updateOne({ _id: joId }, {
          $set: {
            status,
            updated_at: new Date(),
            conforme_signed: Boolean(jobOrder.conforme_signed || status !== 'Quoted')
          }
        }, { session });
      }
    });
    res.json({ message: `Status updated to ${status}.` });
  } catch (err) {
    console.error('PATCH /api/job-orders/:joId/status failed:', err);
    res.status(/not found/i.test(err.message) ? 404 : 400).json({ error: err.message });
  } finally {
    await session.endSession();
  }
});

app.delete('/api/job-orders/:joId', requireAdmin, async (req, res) => {
  const database = await connectDB();
  const joId = toObjectId(req.params.joId);
  if (!joId) return res.status(400).json({ error: 'Invalid Job Order ID.' });
  const session = client.startSession();
  try {
    await session.withTransaction(async () => {
      const jo = await database.collection('job_orders').findOne({ _id: joId }, { session });
      if (!jo) throw new Error('Job Order not found.');
      if (jo.inventory_deducted && ['Approved', 'In Progress'].includes(jo.status)) {
        for (const item of jo.line_items || []) {
          if (item.item_type === 'Part' && item.part_id) {
            await database.collection('part_inventory').updateOne(
              { _id: toObjectId(item.part_id) },
              { $inc: { stock_qty: item.quantity } },
              { session }
            );
          }
        }
      }
      await database.collection('job_orders').deleteOne({ _id: joId }, { session });
    });
    res.json({ message: 'Job Order deleted.' });
  } catch (err) {
    console.error('DELETE /api/job-orders/:joId failed:', err);
    res.status(/not found/i.test(err.message) ? 404 : 500).json({ error: err.message });
  } finally {
    await session.endSession();
  }
});

app.get('/api/reports', requireAdmin, async (req, res) => {
  try {
    const database = await connectDB();
    const [jobOrders, parts] = await Promise.all([
      database.collection('job_orders').find({}).toArray(),
      database.collection('part_inventory').find({}).toArray()
    ]);
    res.json({
      total_job_orders: jobOrders.length,
      quotations: jobOrders.filter((jo) => jo.status === 'Quoted').length,
      active_jobs: jobOrders.filter((jo) =>
        ['Approved', 'In Progress'].includes(jo.status)).length,
      paid_revenue: fmtMoney(jobOrders
        .filter((jo) => jo.status === 'Paid' ||
          (jo.status === 'Completed' && num(jo.remaining_balance ?? Math.max(0, num(jo.grand_total) - num(jo.downpayment_amount))) === 0))
        .reduce((sum, jo) => sum + num(jo.grand_total), 0)),
      low_stock_parts: parts.filter((part) => part.stock_qty <= 10).length
    });
  } catch (err) {
    console.error('GET /api/reports failed:', err);
    res.status(500).json({ error: 'Unable to generate reports.' });
  }
});

app.get('/api/activity-logs', requireAdmin, async (req, res) => {
  try {
    const database = await connectDB();
    const filter = {};
    for (const field of ['user', 'role', 'module', 'activity']) {
      if (typeof req.query[field] === 'string' && req.query[field].trim()) {
        filter[field] = {
          $regex: escapeRegex(req.query[field].trim().slice(0, 100)),
          $options: 'i'
        };
      }
    }
    if (req.query.from || req.query.to) {
      filter.created_at = {};
      if (req.query.from) filter.created_at.$gte = new Date(`${req.query.from}T00:00:00.000Z`);
      if (req.query.to) filter.created_at.$lte = new Date(`${req.query.to}T23:59:59.999Z`);
      if (Object.values(filter.created_at).some((date) => Number.isNaN(date.getTime()))) {
        return res.status(400).json({ error: 'Invalid date filter.' });
      }
    }
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    const logs = await database.collection('activity_logs')
      .find(filter).sort({ created_at: -1 }).limit(limit).toArray();
    res.json(logs.map((log) => ({
      ...log,
      log_id: log._id.toString(),
      created_at: log.created_at.toISOString()
    })));
  } catch (err) {
    console.error('GET /api/activity-logs failed:', err);
    res.status(500).json({ error: 'Unable to load activity logs.' });
  }
});

app.get('/health', (req, res) => res.status(200).json({ status: 'ok' }));
app.get('/health/db', async (req, res) => {
  try {
    const database = await connectDB();
    await database.command({ ping: 1 });
    res.status(200).json({ status: 'ok', database: 'connected' });
  } catch (err) {
    console.error('[database] Health check failed:', err);
    res.status(503).json({ status: 'error', database: 'unavailable' });
  }
});

app.use((err, req, res, next) => {
  console.error('Unhandled request error:', err);
  if (res.headersSent) return next(err);
  const status = err.status === 400 ? 400 : 500;
  res.status(status).json({
    error: status === 400 ? 'Invalid request payload.' : 'Unexpected server error.'
  });
});

if (process.env.VERCEL !== '1') {
  connectDB().then(() => {
    app.listen(PORT, '0.0.0.0', () => console.log(`SAMS AutoWorx server running on port ${PORT}`));
  }).catch((err) => {
    console.error('Failed to connect to MongoDB:', err);
    process.exit(1);
  });
}

module.exports = app;
