# SAM'S AUTOWORX Workshop Portal

Node.js / Express serves the single-page HTML, CSS, and vanilla JavaScript UI in `public/`. The backend uses the MongoDB native driver and preserves the existing collections: `customers`, `employees`, `part_inventory`, `service_types`, and `job_orders`.

## Required configuration

Set these in the local environment or hosting provider's secret settings:

- `MONGODB_URI` (or `DATABASE_URL`): MongoDB Atlas connection URI. There is no local-database fallback.
- `DB_NAME` (optional): defaults to `sams-autoworks`.
- `ADMIN_USERNAME`
- `ADMIN_PASSWORD`: use a unique, strong password.
- `AUTH_SECRET`: at least 32 characters of high-entropy secret material.
- `PORT` (optional): defaults to `3000`.

The application fails at startup if the database URI, admin credentials, or signing secret are missing. `.env` is ignored by Git. Never commit actual credentials or access codes.

## Start

```sh
npm install
npm start
```

Sign in with the configured Admin credentials. Existing employee documents are preserved; an Admin must provision each employee account with a unique username and initial password from **Employees** before that employee can sign in. The employee password is stored as a salted scrypt hash. The Admin configures the employee quotation-edit access code under **Account / Profile**; only its salted hash is stored.

MongoDB transactions are used for inventory, Job Order, and payment changes, so local MongoDB must run as a replica set. MongoDB Atlas clusters support transactions. The application adds indexes for employee usernames, activity-log chronology, expiring sessions and edit authorizations, one-time employee edit history, and payment idempotency/history. Existing business documents are not dropped or replaced. On startup, legacy `Approved` Job Orders are normalized to `In Progress` without changing their other fields.

## Roles and records

- Admin account credentials are supplied through environment variables.
- Employee accounts live on employee documents; role and employment status are checked by the API on every request.
- Employees can view and print quotations, create quotations, and register customers with vehicles. Editing an existing Quoted Job Order requires the configured access code; the backend grants a short-lived, one-time authorization and rejects direct edits without it. Admin edits do not require the employee access code.
- Admins and Employees can update customer names, contact numbers, email addresses, and home addresses from the Customer Profile. The same form updates existing embedded vehicles by their original plate number or appends new vehicles; omitted vehicles are preserved. Profile and vehicle changes preserve the customer ID and are recorded with before/after values in the Admin-only activity log.
- The application currently supports Admin and Employee account roles; it does not define a separate SuperAdmin role.
- Activity events are appended to `activity_logs`. Employees cannot query this collection through the application API.
- Employee edit grants, session records, access-code attempts, configuration, and sequence state use `jo_edit_authorizations`, `jo_employee_edit_history`, `auth_sessions`, `access_code_attempts`, `system_config`, and `sequences`.
- Payments are stored as immutable records in `job_order_payments`; initial downpayments remain on the Job Order, and the API calculates the balance and total paid. Admins and Employees can process payments for Quoted or In Progress Job Orders with a positive balance; payment submissions are idempotent and recorded in the Admin-only activity log.
- Quoted Job Orders remain documents in `job_orders`; the UI separates them from non-Quoted Job Orders by status.
- Job Order totals and balances are recalculated by the server from the submitted line items and catalog prices.

## Legacy SQL artifact

[`sams_autoworx.sql`](./sams_autoworx.sql) is a legacy MySQL schema and is not used by this application. **Do not run it as part of setup**: it contains `DROP DATABASE IF EXISTS` and would delete the named MySQL database.

## Checks

Run the focused payment calculation tests and syntax checks with:

```sh
npm test
node --check server.js
node --check public/app.js
```

For end-to-end verification, configure a non-production MongoDB database and test with separate Admin and Employee accounts.
