(() => {
  const state = {
    user: null,
    data: {
      employees: [], preparedByOptions: [], parts: [], services: [],
      customers: [], vehicles: [], jobOrders: []
    },
    items: [],
    editingId: null,
    originalPreparedById: null,
    editAuthorization: null,
    viewedOrder: null,
    viewedCustomerId: null,
    customerProfileVehicleDrafts: [],
    editingVehicle: null,
    paymentRequestId: null,
    activePage: 'dashboard',
    toastTimer: null
  };

  const $ = (id) => document.getElementById(id);
  const escapeHTML = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
  const money = (value) => `₱${Number(value || 0).toLocaleString('en-PH', {
    minimumFractionDigits: 2, maximumFractionDigits: 2
  })}`;
  const displayDate = (value) => {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? '—'
      : date.toLocaleDateString('en-US', { month: 'short', day: '2-digit', year: 'numeric' });
  };
  const idValue = (value) => /^[a-f\d]{24}$/i.test(String(value || '')) ? String(value) : '';
  const preparedByMarkup = (name, accountId) => {
    const label = escapeHTML(name || '—');
    const id = accountId === 'admin' ? 'admin' : idValue(accountId);
    return id
      ? `<button type="button" class="prepared-by-link" data-view-prepared-person="${id}">${label}</button>`
      : label;
  };
  const roles = [
    'Office Secretary', 'Service Advisor', 'Senior Mechanic', 'Auto Detailer',
    'Painter', 'Auto Electrician', 'Body & Paint Specialist'
  ];
  const categories = ['Detailing', 'Mechanical', 'Body & Paint', 'Electrical'];
  const statusSequence = {
    Quoted: ['Quoted'],
    'In Progress': ['In Progress'],
    Completed: ['Completed', 'Paid'],
    Paid: ['Paid']
  };
  const adminNavigation = [
    ['dashboard', 'Dashboard'], ['customers', 'Customers'],
    ['quotations', 'Quotations'], ['jobs', 'Job Orders'], ['employees', 'Employees'],
    ['parts', 'Parts Inventory'], ['services', 'Service Types'], ['reports', 'Reports'],
    ['activity', 'Activity Logs'], ['profile', 'Account / Profile']
  ];
  const employeeNavigation = [
    ['dashboard', 'Dashboard'], ['customers', 'Customers'],
    ['quotations', 'Quotations'], ['jobs', 'Job Orders'], ['employees', 'Employees'],
    ['profile', 'Account / Profile']
  ];

  function toast(message, error = false) {
    if (!error && state.auditWarning) {
      message = `${message} — ${state.auditWarning}`;
      state.auditWarning = '';
    }
    const box = $('toast');
    box.textContent = message;
    box.classList.toggle('error', error);
    box.classList.remove('hidden');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => box.classList.add('hidden'), 4200);
  }

  async function api(url, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (options.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const response = await fetch(url, {
      credentials: 'same-origin',
      ...options,
      headers
    });
    let data = {};
    try { data = await response.json(); } catch { data = {}; }
    if (data.audit_warning) {
      state.auditWarning = data.audit_warning;
    }
    if (response.status === 401 && !url.startsWith('/api/auth/')) {
      showLogin();
      throw new Error(data.error || 'Your session has expired.');
    }
    if (!response.ok) throw new Error(data.error || `Request failed (${response.status}).`);
    return data;
  }

  function showLogin() {
    state.user = null;
    $('appContainer').classList.add('hidden');
    $('loginScreen').classList.remove('hidden');
  }

  function showApplication() {
    $('loginScreen').classList.add('hidden');
    $('appContainer').classList.remove('hidden');
  }

  function switchPage(page) {
    const allowed = (state.user?.role === 'Admin' ? adminNavigation : employeeNavigation)
      .some(([id]) => id === page);
    if (!allowed) return toast('You do not have access to that section.', true);
    state.activePage = page;
    document.querySelectorAll('.page').forEach((section) => {
      section.classList.toggle('hidden', section.id !== `page-${page}`);
    });
    document.querySelectorAll('#navigation button').forEach((button) => {
      button.classList.toggle('active', button.dataset.page === page);
    });
    if (page === 'reports') loadReports();
    if (page === 'activity') loadActivityLogs();
    if (page === 'profile') loadProfile();
  }

  function buildNavigation() {
    const links = state.user.role === 'Admin' ? adminNavigation : employeeNavigation;
    $('navigation').innerHTML = links.map(([page, label]) =>
      `<button type="button" data-page="${escapeHTML(page)}">${escapeHTML(label)}</button>`
    ).join('');
    document.querySelectorAll('[data-admin]').forEach((element) => {
      element.classList.toggle('hidden', state.user.role !== 'Admin');
    });
    document.querySelectorAll('[data-staff]').forEach((element) => {
      element.classList.toggle('hidden', !['Admin', 'Employee'].includes(state.user.role));
    });
    $('userBadge').textContent = `${state.user.name} · ${state.user.role}`;
    $('dashboardMessage').textContent = state.user.role === 'Admin'
      ? 'Administrative access: manage workshop operations, accounts, and reports.'
      : 'Employee access: view workshop records and manage your own permitted profile information.';
    $('quoteEditor').classList.toggle('hidden', !['Admin', 'Employee'].includes(state.user.role));
    switchPage('dashboard');
  }

  async function boot() {
    try {
      const session = await api('/api/auth/me');
      if (!session.authenticated) return showLogin();
      state.user = session;
      showApplication();
      buildNavigation();
      await refreshData();
    } catch (error) {
      if (error.message !== 'Failed to fetch') toast(error.message, true);
      showLogin();
    }
  }

  async function login(event) {
    event.preventDefault();
    const button = $('loginBtn');
    const errorBox = $('loginError');
    errorBox.textContent = '';
    button.disabled = true;
    try {
      const session = await api('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          username: $('loginUser').value.trim(),
          password: $('loginPass').value
        })
      });
      $('loginPass').value = '';
      state.user = session;
      showApplication();
      buildNavigation();
      await refreshData();
    } catch (error) {
      errorBox.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  }

  async function logout() {
    try {
      await api('/api/auth/logout', { method: 'POST' });
    } catch (error) {
      toast(error.message, true);
    }
    showLogin();
  }

  async function refreshData() {
    const data = await api('/api/init');
    state.data = data;
    renderDashboard();
    renderCustomers();
    renderQuotations();
    renderJobs();
    renderEmployees();
    renderParts();
    renderServices();
    populateEditorOptions();
  }

  function renderDashboard() {
    const orders = state.data.jobOrders;
    const paid = orders.filter((order) =>
      order.status === 'Paid' ||
      (order.status === 'Completed' && Number(order.remaining_balance) === 0))
      .reduce((sum, order) => sum + Number(order.grand_total || 0), 0);
    $('kpiPaidRev').textContent = money(paid);
    $('kpiActiveJobs').textContent = orders.filter((order) =>
      order.status === 'In Progress').length;
    $('kpiQuotedJobs').textContent = orders.filter((order) => order.status === 'Quoted').length;
    $('kpiLowStock').textContent = state.data.parts.filter((part) => Number(part.stock_qty) <= 10).length;
  }

  function renderCustomers() {
    const query = $('customerSearch').value.trim().toLowerCase();
    const customers = state.data.customers.filter((customer) =>
      [customer.full_name, customer.contact_no, customer.email, customer.address,
        ...(customer.vehicles || []).flatMap((vehicle) =>
          [vehicle.plate_no, vehicle.make, vehicle.model, vehicle.year_model])]
        .join(' ').toLowerCase().includes(query));
    $('customerTable').innerHTML = customers.map((customer) => {
      const vehicles = (customer.vehicles || []).map((vehicle) =>
        `<div>${escapeHTML(vehicle.make)} ${escapeHTML(vehicle.model)}${vehicle.year_model ? ` (${escapeHTML(vehicle.year_model)})` : ''}<br>
          <span class="muted">Plate: ${escapeHTML(vehicle.plate_no)}</span>
          ${state.user.role === 'Admin'
            ? `<button type="button" class="btn-dark btn-sm" data-edit-customer-vehicle="${idValue(customer.customer_id)}" data-vehicle-plate="${escapeHTML(vehicle.plate_no)}">Edit</button>`
            : ''}</div>`
      ).join('<hr>');
      return `<tr><td>${escapeHTML(customer.full_name)} <span class="muted">${escapeHTML(customer.cust_display)}</span></td>
        <td>${escapeHTML(customer.contact_no)}</td><td>${escapeHTML(customer.email)}</td>
        <td>${escapeHTML(customer.address)}</td><td>${vehicles || '—'}</td>
        <td data-staff>${['Admin', 'Employee'].includes(state.user.role)
          ? `<div class="row-actions"><button type="button" class="btn-dark btn-sm" data-view-customer-profile="${idValue(customer.customer_id)}">Profile</button>
            <button type="button" class="btn-dark btn-sm" data-add-customer-vehicle="${idValue(customer.customer_id)}">Add Vehicle</button></div>`
          : ''}</td></tr>`;
    }).join('') || `<tr><td colspan="${['Admin', 'Employee'].includes(state.user.role) ? 6 : 5}">No customers found.</td></tr>`;
    $('regExistingCustomer').innerHTML = `<option value="">Register a new customer</option>${state.data.customers.map((customer) =>
      `<option value="${idValue(customer.customer_id)}">${escapeHTML(customer.full_name)} (${escapeHTML(customer.cust_display)})</option>`
    ).join('')}`;
  }

  function showCustomerProfile(customer) {
    state.viewedCustomerId = customer.customer_id;
    state.customerProfileVehicleDrafts = [];
    $('customerProfileDisplay').textContent = customer.cust_display;
    $('customerProfileName').textContent = customer.full_name || '—';
    $('customerProfileContact').textContent = customer.contact_no || '—';
    $('customerProfileEmail').textContent = customer.email || '—';
    $('customerProfileAddress').textContent = customer.address || '—';
    $('customerProfileVehicles').innerHTML = (customer.vehicles || []).map((vehicle) =>
      `<div class="card"><b>${escapeHTML([vehicle.make, vehicle.model, vehicle.year_model].filter(Boolean).join(' ')) || 'Vehicle'}</b>
        <div>Plate Number: ${escapeHTML(vehicle.plate_no || '—')}</div>
        <div>Color: ${escapeHTML(vehicle.color || '—')}</div></div>`
    ).join('') || '<p class="muted">No vehicles registered.</p>';
    $('customerProfileDetails').classList.remove('hidden');
    $('customerProfileForm').classList.add('hidden');
    $('customerProfileError').textContent = '';
    $('editCustomerProfileBtn').classList.remove('hidden');
    $('saveCustomerProfileBtn').classList.add('hidden');
    $('cancelCustomerProfileEditBtn').classList.add('hidden');
  }

  function openCustomerProfile(customerId) {
    const customer = state.data.customers.find((item) => item.customer_id === customerId);
    if (!customer) return toast('Customer profile not found. Refresh the list and try again.', true);
    showCustomerProfile(customer);
    $('customerProfileModal').style.display = 'flex';
  }

  function editCustomerProfile() {
    const customer = state.data.customers.find((item) => item.customer_id === state.viewedCustomerId);
    if (!customer) return toast('Customer profile not found. Refresh the list and try again.', true);
    $('customerProfileNameInput').value = customer.full_name || '';
    $('customerProfileContactInput').value = customer.contact_no || '';
    $('customerProfileEmailInput').value = customer.email || '';
    $('customerProfileAddressInput').value = customer.address || '';
    state.customerProfileVehicleDrafts = (customer.vehicles || []).map((vehicle) => ({
      original_plate_no: vehicle.plate_no || '',
      plate_no: vehicle.plate_no || '',
      make: vehicle.make || '',
      model: vehicle.model || '',
      year_model: vehicle.year_model ?? '',
      color: vehicle.color || ''
    }));
    renderCustomerProfileVehicleEditor();
    $('customerProfileDetails').classList.add('hidden');
    $('customerProfileForm').classList.remove('hidden');
    $('customerProfileError').textContent = '';
    $('editCustomerProfileBtn').classList.add('hidden');
    $('saveCustomerProfileBtn').classList.remove('hidden');
    $('cancelCustomerProfileEditBtn').classList.remove('hidden');
    $('customerProfileNameInput').focus();
  }

  function renderCustomerProfileVehicleEditor() {
    $('customerProfileVehicleEditor').innerHTML = state.customerProfileVehicleDrafts.map((vehicle, index) =>
      `<div class="card" data-customer-profile-vehicle data-original-plate-no="${escapeHTML(vehicle.original_plate_no || '')}">
        <h4>Vehicle ${index + 1}</h4>
        <div class="grid-2">
          <div class="field"><label>Vehicle Make *</label><input data-vehicle-field="make" maxlength="100" value="${escapeHTML(vehicle.make)}" required></div>
          <div class="field"><label>Vehicle Model *</label><input data-vehicle-field="model" maxlength="100" value="${escapeHTML(vehicle.model)}" required></div>
          <div class="field"><label>Year Model</label><input data-vehicle-field="year_model" type="number" min="1886" max="${new Date().getFullYear() + 2}" step="1" value="${escapeHTML(vehicle.year_model)}"></div>
          <div class="field"><label>Plate Number *</label><input data-vehicle-field="plate_no" maxlength="30" value="${escapeHTML(vehicle.plate_no)}" required></div>
          <div class="field"><label>Color</label><input data-vehicle-field="color" maxlength="100" value="${escapeHTML(vehicle.color)}"></div>
        </div>
      </div>`
    ).join('') || '<p class="muted">No vehicles registered. Add one to associate a vehicle with this customer.</p>';
  }

  function addCustomerProfileVehicle() {
    state.customerProfileVehicleDrafts.push({
      original_plate_no: '',
      plate_no: '',
      make: '',
      model: '',
      year_model: '',
      color: ''
    });
    renderCustomerProfileVehicleEditor();
    const cards = $('customerProfileVehicleEditor').querySelectorAll('[data-customer-profile-vehicle]');
    cards[cards.length - 1]?.querySelector('[data-vehicle-field="make"]')?.focus();
  }

  function cancelCustomerProfileEdit() {
    const customer = state.data.customers.find((item) => item.customer_id === state.viewedCustomerId);
    if (customer) showCustomerProfile(customer);
  }

  async function saveCustomerProfile() {
    const customerId = state.viewedCustomerId;
    const emailInput = $('customerProfileEmailInput');
    const vehicleCards = [...$('customerProfileVehicleEditor').querySelectorAll('[data-customer-profile-vehicle]')];
    const vehicles = vehicleCards.map((card) => ({
      original_plate_no: card.dataset.originalPlateNo || null,
      plate_no: card.querySelector('[data-vehicle-field="plate_no"]').value.trim(),
      make: card.querySelector('[data-vehicle-field="make"]').value.trim(),
      model: card.querySelector('[data-vehicle-field="model"]').value.trim(),
      year_model: card.querySelector('[data-vehicle-field="year_model"]').value,
      color: card.querySelector('[data-vehicle-field="color"]').value.trim()
    }));
    const payload = {
      full_name: $('customerProfileNameInput').value.trim(),
      contact_no: $('customerProfileContactInput').value.trim(),
      email: emailInput.value.trim(),
      address: $('customerProfileAddressInput').value.trim(),
      vehicles
    };
    const button = $('saveCustomerProfileBtn');
    $('customerProfileError').textContent = '';
    if (!payload.full_name || !payload.contact_no) {
      $('customerProfileError').textContent = 'Customer name and contact number are required.';
      return;
    }
    if (!emailInput.checkValidity()) {
      $('customerProfileError').textContent = 'Enter a valid email address.';
      return;
    }
    const vehiclePlates = new Set();
    for (const vehicle of vehicles) {
      if (!vehicle.plate_no || !vehicle.make || !vehicle.model) {
        $('customerProfileError').textContent = 'Each vehicle needs a make, model, and plate number.';
        return;
      }
      if (vehicle.year_model && (!/^\d+$/.test(vehicle.year_model) ||
          Number(vehicle.year_model) < 1886 || Number(vehicle.year_model) > new Date().getFullYear() + 2)) {
        $('customerProfileError').textContent = 'Enter a valid year model for each vehicle.';
        return;
      }
      const plate = vehicle.plate_no.toUpperCase();
      if (vehiclePlates.has(plate)) {
        $('customerProfileError').textContent = 'Each vehicle must have a unique plate number.';
        return;
      }
      vehiclePlates.add(plate);
    }
    button.disabled = true;
    try {
      const result = await api(`/api/customers/${encodeURIComponent(customerId)}`, {
        method: 'PATCH',
        body: JSON.stringify(payload)
      });
      const updatedCustomer = result.customer;
      state.data.customers = state.data.customers.map((customer) =>
        customer.customer_id === customerId ? updatedCustomer : customer
      );
      state.data.vehicles = [
        ...state.data.vehicles.filter((vehicle) => vehicle.customer_id !== customerId),
        ...updatedCustomer.vehicles.map((vehicle) => ({
          ...vehicle,
          customer_id: customerId,
          cust_display: updatedCustomer.cust_display,
          full_name: updatedCustomer.full_name,
          contact_no: updatedCustomer.contact_no
        }))
      ];
      renderCustomers();
      populateEditorOptions();
      showCustomerProfile(updatedCustomer);
      toast(result.message);
    } catch (error) {
      $('customerProfileError').textContent = error.message;
    } finally {
      button.disabled = false;
    }
  }

  function matchesOrder(order, query) {
    return [order.jo_display, order.full_name, order.plate_no, order.make, order.model]
      .join(' ').toLowerCase().includes(query);
  }

  function renderQuotations() {
    const query = $('quotationSearch').value.trim().toLowerCase();
    const status = $('quotationStatus').value;
    const records = state.data.jobOrders.filter((order) =>
      order.status === 'Quoted' && matchesOrder(order, query) && (!status || order.status === status));
    $('quotationTable').innerHTML = records.map((order) =>
      `<tr><td>${escapeHTML(order.jo_display)}</td><td>${displayDate(order.created_at)}</td>
      <td>${escapeHTML(order.full_name)}</td>
      <td>${escapeHTML(order.make)} ${escapeHTML(order.model)}</td><td>${escapeHTML(order.plate_no)}</td>
      <td>${preparedByMarkup(order.prepared_by_name, order.prepared_by_id)}</td>
      <td>${money(order.grand_total)}</td><td>${escapeHTML(order.status)}</td>
      <td><button class="btn-dark btn-sm" data-view-order="${idValue(order.jo_id)}">VIEW</button></td></tr>`
    ).join('') || '<tr><td colspan="9">No quotations found.</td></tr>';
  }

  function renderJobs() {
    const query = $('jobSearch').value.trim().toLowerCase();
    const status = $('jobStatus').value;
    const records = state.data.jobOrders.filter((order) =>
      order.status !== 'Quoted' && matchesOrder(order, query) && (!status || order.status === status));
    $('jobTable').innerHTML = records.map((order) =>
      `<tr><td>${escapeHTML(order.jo_display)}</td><td>${escapeHTML(order.full_name)}</td>
      <td>${escapeHTML(order.make)} ${escapeHTML(order.model)}</td><td>${escapeHTML(order.plate_no)}</td>
      <td>${escapeHTML(order.assigned_workers || '—')}</td><td>${displayDate(order.created_at)}</td>
      <td>${money(order.grand_total)}</td><td>${money(order.downpayment_amount)}</td>
      <td>${money(order.remaining_balance)}</td><td>${escapeHTML(order.status)}</td>
      <td><button class="btn-dark btn-sm" data-view-order="${idValue(order.jo_id)}">VIEW</button></td></tr>`
    ).join('') || '<tr><td colspan="11">No job orders found.</td></tr>';
  }

  function renderEmployees() {
    const query = $('employeeSearch').value.trim().toLowerCase();
    const records = state.data.employees.filter((employee) =>
      [employee.full_name, employee.role, employee.specialty, employee.contact_no]
        .join(' ').toLowerCase().includes(query));
    $('employeeTable').innerHTML = records.map((employee) => {
      const id = idValue(employee.employee_id);
      if (state.user.role !== 'Admin') {
        return `<tr><td>${escapeHTML(employee.emp_display)}</td><td>${escapeHTML(employee.full_name)}</td>
          <td>${escapeHTML(employee.role)}</td><td>${escapeHTML(employee.specialty || '')}</td>
          <td>${escapeHTML(employee.contact_no || '')}</td><td>Not shared</td>
          <td>${escapeHTML(employee.status)}</td>
          <td>${employee.has_account ? 'Enabled' : 'Not provisioned'}</td></tr>`;
      }
      const selectedRole = (role) => roles.map((item) =>
        `<option value="${escapeHTML(item)}" ${item === role ? 'selected' : ''}>${escapeHTML(item)}</option>`
      ).join('');
      return `<tr data-employee-row="${id}">
        <td>${escapeHTML(employee.emp_display)}</td>
        <td><input data-field="full_name" value="${escapeHTML(employee.full_name)}"></td>
        <td><select data-field="role">${selectedRole(employee.role)}</select></td>
        <td><input data-field="specialty" value="${escapeHTML(employee.specialty || '')}"></td>
        <td><input data-field="contact_no" value="${escapeHTML(employee.contact_no || '')}"></td>
        <td><input data-field="email" placeholder="Email" value="${escapeHTML(employee.profile_email || '')}">
          <input data-field="address" placeholder="Address" value="${escapeHTML(employee.address || '')}">
          <input data-field="emergency_contact" placeholder="Emergency contact" value="${escapeHTML(employee.emergency_contact || '')}">
          <textarea data-field="bio" placeholder="Additional info">${escapeHTML(employee.bio || '')}</textarea></td>
        <td><select data-field="status">${['Active', 'Inactive', 'On Leave'].map((status) =>
          `<option ${status === employee.status ? 'selected' : ''}>${status}</option>`).join('')}</select></td>
        <td>${employee.has_account ? 'Enabled' : 'No account'}<br><input data-field="username" placeholder="Username" value="${escapeHTML(employee.username || '')}">
          <input data-field="password" type="password" placeholder="New password (optional)" autocomplete="new-password"></td>
        <td><div class="row-actions"><button class="btn-sm" data-update-employee="${id}">Save</button>
          <button class="btn-sm btn-danger" data-delete-employee="${id}">Delete</button></div></td></tr>`;
    }).join('') || `<tr><td colspan="${state.user.role === 'Admin' ? 9 : 8}">No employees found.</td></tr>`;
  }

  function renderParts() {
    const query = $('partSearch').value.trim().toLowerCase();
    const records = state.data.parts.filter((part) =>
      `${part.part_code} ${part.part_name}`.toLowerCase().includes(query));
    $('partTable').innerHTML = records.map((part) => {
      const id = idValue(part.part_id);
      if (state.user.role !== 'Admin') {
        return `<tr><td>${escapeHTML(part.part_name)}</td>
          <td>${money(part.unit_price)}</td><td>${escapeHTML(part.stock_qty)}</td></tr>`;
      }
      return `<tr data-part-row="${id}">
        <td><input data-field="part_name" value="${escapeHTML(part.part_name)}"></td>
        <td><input data-field="unit_price" type="number" min="0" step="0.01" value="${Number(part.unit_price)}"></td>
        <td><input data-field="stock_qty" type="number" min="0" step="1" value="${Number(part.stock_qty)}"></td>
        <td><div class="row-actions"><button class="btn-sm" data-update-part="${id}">Save</button>
        <button class="btn-sm btn-danger" data-delete-part="${id}">Delete</button></div></td></tr>`;
    }).join('') || `<tr><td colspan="${state.user.role === 'Admin' ? 4 : 3}">No parts found.</td></tr>`;
  }

  function renderServices() {
    $('serviceTable').innerHTML = state.data.services.map((service) => {
      const id = idValue(service.service_id);
      if (state.user.role !== 'Admin') {
        return `<tr><td>${escapeHTML(service.service_name)}</td><td>${escapeHTML(service.category)}</td></tr>`;
      }
      return `<tr data-service-row="${id}"><td><input data-field="service_name" value="${escapeHTML(service.service_name)}"></td>
        <td><select data-field="category">${categories.map((category) =>
          `<option ${category === service.category ? 'selected' : ''}>${escapeHTML(category)}</option>`).join('')}</select></td>
        <td><div class="row-actions"><button class="btn-sm" data-update-service="${id}">Save</button>
        <button class="btn-sm btn-danger" data-delete-service="${id}">Delete</button></div></td></tr>`;
    }).join('') || `<tr><td colspan="${state.user.role === 'Admin' ? 3 : 2}">No service types found.</td></tr>`;
  }

  function populatePreparedByOptions() {
    const select = $('preparedBySelect');
    const selectedId = select.value;
    const selectedOption = [...select.options].find((option) => option.value === selectedId);
    const availableIds = new Set(state.data.preparedByOptions.map((person) => person.account_id));
    const retainedSelection = selectedId && selectedOption && !availableIds.has(selectedId)
      ? `<option value="${escapeHTML(selectedId)}" selected${selectedOption.disabled ? ' disabled' : ''}${selectedOption.dataset.historical ? ' data-historical="true"' : ''}>${escapeHTML(selectedOption.textContent)}${selectedOption.dataset.historical ? '' : ' (selected)'}</option>`
      : '';
    select.innerHTML = `<option value="">Select a person</option>${retainedSelection}${state.data.preparedByOptions.map((person) =>
      `<option value="${escapeHTML(person.account_id)}">${escapeHTML(person.full_name)} (${escapeHTML(person.role)}${person.position ? ` — ${escapeHTML(person.position)}` : ''})</option>`
    ).join('')}`;
    select.value = selectedId;
  }

  function populateEditorOptions() {
    const vehicleOptions = state.data.vehicles.map((vehicle) =>
      `<option value="${escapeHTML(vehicle.plate_no)}">${escapeHTML(vehicle.plate_no)} — ${escapeHTML(vehicle.full_name)} — ${escapeHTML(vehicle.make)} ${escapeHTML(vehicle.model)}</option>`
    ).join('');
    $('plateSelect').innerHTML = `<option value="">Select registered vehicle</option>${vehicleOptions}`;
    populatePreparedByOptions();
    const activeEmployees = state.data.employees.filter((employee) => employee.status === 'Active');
    $('workerSelect').innerHTML = activeEmployees.map((employee) =>
      `<option value="${idValue(employee.employee_id)}">${escapeHTML(employee.full_name)} — ${escapeHTML(employee.role)}</option>`
    ).join('');
    $('partSelect').innerHTML = state.data.parts.map((part) =>
      `<option value="${idValue(part.part_id)}">${escapeHTML(part.part_name)} (${escapeHTML(part.stock_qty)} in stock)</option>`
    ).join('');
    $('serviceSelect').innerHTML = `<option value="">Custom service description</option>${state.data.services.map((service) =>
      `<option value="${escapeHTML(service.service_name)}">${escapeHTML(service.service_name)} (${escapeHTML(service.category)})</option>`
    ).join('')}`;
    $('newEmpRole').innerHTML = roles.map((role) => `<option>${escapeHTML(role)}</option>`).join('');
    $('newServiceCategory').innerHTML = categories.map((category) => `<option>${escapeHTML(category)}</option>`).join('');
  }

  function updateVehicleCustomer() {
    const vehicle = state.data.vehicles.find((item) => item.plate_no === $('plateSelect').value);
    $('editorCustomer').value = vehicle ? `${vehicle.full_name} (${vehicle.cust_display})` : '';
  }

  function renderItems() {
    let total = 0;
    $('itemsBody').innerHTML = state.items.map((item, index) => {
      const lineTotal = Number(item.quantity) * Number(item.unit_price);
      total += lineTotal;
      return `<tr><td>${escapeHTML(item.item_type)}</td><td>${escapeHTML(item.quantity)}</td>
        <td>${escapeHTML(item.description)}</td><td>${escapeHTML(item.worker_name || '—')}</td>
        <td>${money(item.unit_price)}</td><td>${money(lineTotal)}</td>
        <td class="no-print"><button type="button" class="btn-danger btn-sm" data-remove-item="${index}">Remove</button></td></tr>`;
    }).join('') || '<tr><td colspan="7">No line items added.</td></tr>';
    $('grandTotal').textContent = money(total);
    updateBalance();
  }

  function updateBalance() {
    const checked = $('approvedWithDownpayment').checked;
    $('downpaymentFields').classList.toggle('hidden', !checked);
    if (!checked) $('downpaymentAmount').value = '';
    const total = state.items.reduce((sum, item) =>
      sum + Number(item.quantity) * Number(item.unit_price), 0);
    const downpayment = checked ? Number($('downpaymentAmount').value || 0) : 0;
    $('remainingBalance').textContent = money(Math.max(0, total - downpayment));
    if (downpayment > total) $('downpaymentAmount').setCustomValidity('Downpayment cannot exceed the Grand Total.');
    else $('downpaymentAmount').setCustomValidity('');
  }

  function clearEditor() {
    state.editingId = null;
    state.originalPreparedById = null;
    state.editAuthorization = null;
    state.items = [];
    $('editorTitle').textContent = 'Create Quotation';
    $('preparedBySelect').value = '';
    populatePreparedByOptions();
    $('genDesc').value = '';
    $('plateSelect').disabled = false;
    $('plateSelect').value = '';
    $('editorCustomer').value = '';
    $('approvedWithDownpayment').checked = false;
    $('approvedWithDownpayment').disabled = false;
    $('downpaymentAmount').value = '';
    $('downpaymentAmount').disabled = false;
    $('saveJobOrderBtn').textContent = 'Save Quotation';
    $('cancelEditBtn').classList.add('hidden');
    renderItems();
  }

  async function beginEdit(orderId, authorization = null) {
    const order = await api(`/api/job-orders/${encodeURIComponent(orderId)}`);
    state.editingId = order.jo_id;
    state.editAuthorization = authorization;
    state.items = order.items.map((item) => ({
      item_type: item.item_type,
      part_id: item.part_id,
      assigned_employee_id: item.assigned_employee_id,
      worker_name: item.worker_name || '',
      description: item.description,
      quantity: item.quantity,
      unit_price: item.unit_price
    }));
    $('editorTitle').textContent = `Edit ${order.jo_display}`;
    $('plateSelect').value = order.plate_no;
    $('plateSelect').disabled = true;
    $('editorCustomer').value = `${order.full_name} (${order.cust_display})`;
    $('genDesc').value = order.general_description || '';
    const preparedById = order.prepared_by_id ||
      (order.prepared_by_name ? '__historical_without_id__' : '');
    if (preparedById && ![...$('preparedBySelect').options].some((option) => option.value === preparedById)) {
      const historicalOption = document.createElement('option');
      historicalOption.value = preparedById;
      historicalOption.textContent = `${order.prepared_by_name || 'Historical person'} (unavailable)`;
      historicalOption.dataset.historical = 'true';
      historicalOption.disabled = true;
      $('preparedBySelect').append(historicalOption);
    }
    state.originalPreparedById = preparedById;
    if (preparedById) $('preparedBySelect').value = preparedById;
    const hasDownpayment = Number(order.downpayment_amount) > 0;
    $('approvedWithDownpayment').checked = Boolean(order.approved_with_downpayment || hasDownpayment);
    $('downpaymentAmount').value = hasDownpayment ? Number(order.downpayment_amount).toFixed(2) : '';
    $('approvedWithDownpayment').disabled = hasDownpayment || order.payments.length > 0;
    $('downpaymentAmount').disabled = hasDownpayment || order.payments.length > 0;
    $('saveJobOrderBtn').textContent = 'Save Changes';
    $('cancelEditBtn').classList.remove('hidden');
    $('quoteEditor').classList.remove('hidden');
    renderItems();
    switchPage('quotations');
    $('quoteEditor').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  async function viewOrder(orderId) {
    const order = await api(`/api/job-orders/${encodeURIComponent(orderId)}`);
    state.viewedOrder = order;
    $('mJoDisplay').textContent = order.jo_display;
    $('mJoDateStatus').textContent = `Status: ${order.status}`;
    $('mJoCreatedAt').textContent = displayDate(order.created_at);
    $('mCustName').textContent = `${order.full_name} (${order.cust_display})`;
    $('mCustContact').textContent = [order.contact_no, order.email].filter(Boolean).join(' · ') || '—';
    $('mAddress').textContent = order.address || '—';
    $('mPreparedBy').innerHTML = preparedByMarkup(
      order.prepared_by_name || order.advisor_name,
      order.prepared_by_id
    );
    $('mPlate').textContent = order.plate_no || '—';
    $('mVehicle').textContent = [order.make, order.model, order.year_model, order.color].filter(Boolean).join(' · ') || '—';
    $('mNotes').textContent = order.general_description || '—';
    $('mGrandTotal').textContent = money(order.grand_total);
    $('mDownpayment').textContent = money(order.downpayment_amount);
    $('mTotalPaid').textContent = money(order.total_amount_paid);
    $('mRemaining').textContent = money(order.remaining_balance);
    $('mApproval').textContent = order.approved_with_downpayment ? 'Yes' : 'No';
    $('paymentHistoryTable').innerHTML = order.payments.length
      ? order.payments.map((payment) =>
        `<tr><td>${escapeHTML(new Date(payment.paid_at).toLocaleString())}</td>
          <td>${money(payment.amount)}</td>
          <td>${escapeHTML(payment.processed_by?.name || 'Unknown')} (${escapeHTML(payment.processed_by?.role || 'Unknown')})</td>
          <td>${money(payment.remaining_balance_after)}</td></tr>`
      ).join('')
      : '<tr><td colspan="4">No additional payments recorded. The initial downpayment is included in Total Amount Paid.</td></tr>';
    $('mItemsBody').innerHTML = order.items.map((item) =>
      `<tr><td>${escapeHTML(item.item_type)}</td><td>${escapeHTML(item.description)}${item.part_code ? ` <span class="muted">[${escapeHTML(item.part_code)}]</span>` : ''}</td>
      <td>${escapeHTML(item.worker_name || '—')}</td><td>${escapeHTML(item.quantity)}</td>
      <td>${money(item.unit_price)}</td><td>${money(item.line_total)}</td></tr>`
    ).join('');
    const canEdit = Boolean(order.can_edit);
    $('modalEditBtn').classList.toggle('hidden', !canEdit);
    $('modalPayBtn').classList.toggle('hidden', !order.can_pay);
    $('modalDeleteBtn').classList.toggle('hidden', state.user.role !== 'Admin');
    $('modalStatusWrap').classList.toggle('hidden', !order.can_change_status);
    const nextOptions = statusSequence[order.status] || [order.status];
    $('modalStatus').innerHTML = nextOptions.map((status) =>
      `<option ${status === order.status ? 'selected' : ''}>${escapeHTML(status)}</option>`
    ).join('');
    $('joModal').style.display = 'flex';
  }

  function openPaymentModal() {
    const order = state.viewedOrder;
    if (!order?.can_pay) return toast('This Job Order cannot accept payments.', true);
    state.paymentRequestId = crypto.randomUUID();
    $('paymentJoDisplay').textContent = order.jo_display;
    $('paymentCurrentBalance').textContent = money(order.remaining_balance);
    $('paymentAmount').value = '';
    $('paymentAmount').max = Number(order.remaining_balance).toFixed(2);
    $('paymentError').textContent = '';
    $('paymentModal').style.display = 'flex';
    $('paymentAmount').focus();
  }

  async function confirmPayment() {
    const order = state.viewedOrder;
    const rawAmount = $('paymentAmount').value.trim();
    const amount = Number(rawAmount);
    const button = $('confirmPaymentBtn');
    $('paymentError').textContent = '';
    if (!/^\d+(?:\.\d{1,2})?$/.test(rawAmount) ||
        !Number.isFinite(amount) || amount <= 0 ||
        amount > Number(order?.remaining_balance || 0)) {
      $('paymentError').textContent = 'Enter a positive amount up to the current remaining balance.';
      return;
    }

    button.disabled = true;
    try {
      const result = await api(`/api/job-orders/${encodeURIComponent(order.jo_id)}/payments`, {
        method: 'POST',
        headers: { 'Idempotency-Key': state.paymentRequestId },
        body: JSON.stringify({ amount })
      });
      $('paymentModal').style.display = 'none';
      state.paymentRequestId = null;
      toast(`${result.message} Amount received: ${money(result.amount_received)}. Total amount paid: ${money(result.total_amount_paid)}. New remaining balance: ${money(result.remaining_balance)}. New Job Order status: ${result.status}.`);
      await refreshData();
      await viewOrder(order.jo_id);
    } catch (error) {
      $('paymentError').textContent = error.message;
    } finally {
      button.disabled = false;
    }
  }

  async function requestEdit() {
    const order = state.viewedOrder;
    if (!order) return;
    $('joModal').style.display = 'none';
    if (state.user.role === 'Admin') return beginEdit(order.jo_id);
    $('accessCodeInput').value = '';
    $('authorizationError').textContent = '';
    $('authorizationModal').style.display = 'flex';
    $('accessCodeInput').focus();
  }

  async function verifyAccessCode() {
    const order = state.viewedOrder;
    const button = $('verifyCodeBtn');
    button.disabled = true;
    $('authorizationError').textContent = '';
    try {
      const data = await api(`/api/job-orders/${encodeURIComponent(order.jo_id)}/authorize-edit`, {
        method: 'POST',
        body: JSON.stringify({ access_code: $('accessCodeInput').value })
      });
      $('authorizationModal').style.display = 'none';
      await beginEdit(order.jo_id, data.authorization);
    } catch (error) {
      $('authorizationError').textContent = error.message;
    } finally {
      $('accessCodeInput').value = '';
      button.disabled = false;
    }
  }

  async function addPart() {
    const partId = $('partSelect').value;
    const part = state.data.parts.find((item) => item.part_id === partId);
    const quantity = Number($('partQty').value);
    if (!part || !Number.isInteger(quantity) || quantity < 1) return toast('Choose a part and valid quantity.', true);
    state.items.push({
      item_type: 'Part', part_id: part.part_id, assigned_employee_id: null,
      worker_name: '—', description: part.part_name, quantity, unit_price: Number(part.unit_price)
    });
    renderItems();
  }

  function addService() {
    const description = $('serviceSpecInput').value.trim();
    const quantity = Number($('serviceQty').value);
    const unitPrice = Number($('servicePrice').value);
    const employeeId = $('workerSelect').value;
    const worker = state.data.employees.find((employee) => employee.employee_id === employeeId);
    if (!description || !worker || !Number.isInteger(quantity) || quantity < 1 ||
        !Number.isFinite(unitPrice) || unitPrice < 0) {
      return toast('Enter a service description, valid quantity, assigned employee, and non-negative price.', true);
    }
    state.items.push({
      item_type: 'Service', part_id: null, assigned_employee_id: employeeId,
      worker_name: worker.full_name, description, quantity, unit_price: unitPrice
    });
    $('serviceSpecInput').value = '';
    $('servicePrice').value = '';
    renderItems();
  }

  async function saveJobOrder() {
    if (!state.editingId && !['Admin', 'Employee'].includes(state.user.role)) {
      return toast('You do not have permission to create quotations.', true);
    }
    if (!state.items.length) return toast('Add at least one Part or Service.', true);
    const total = state.items.reduce((sum, item) => sum + Number(item.quantity) * Number(item.unit_price), 0);
    const checked = $('approvedWithDownpayment').checked;
    const downpayment = checked ? Number($('downpaymentAmount').value) : 0;
    if (checked && (!Number.isFinite(downpayment) || downpayment <= 0 || downpayment > total)) {
      return toast('Enter a positive downpayment no greater than the Grand Total.', true);
    }
    const editingId = state.editingId;
    const payload = {
      plate_no: $('plateSelect').value,
      general_description: $('genDesc').value.trim(),
      approved_with_downpayment: checked,
      downpayment_amount: checked ? downpayment : 0,
      items: state.items.map((item) => ({
        item_type: item.item_type,
        part_id: item.part_id,
        assigned_employee_id: item.assigned_employee_id,
        description: item.description,
        quantity: item.quantity,
        unit_price: item.unit_price
      }))
    };
    const preparedById = $('preparedBySelect').value;
    if (!editingId && !preparedById) {
      return toast('Select a person for Prepared By.', true);
    }
    if (!editingId || preparedById !== state.originalPreparedById) {
      payload.prepared_by_id = preparedById;
    }
    if (!payload.plate_no) return toast('Select a registered vehicle.', true);
    const headers = {};
    if (state.editAuthorization) headers['x-edit-authorization'] = state.editAuthorization;
    try {
      const data = await api(editingId ? `/api/job-orders/${encodeURIComponent(editingId)}` : '/api/job-orders', {
        method: editingId ? 'PUT' : 'POST',
        headers,
        body: JSON.stringify(payload)
      });
      toast(data.message);
      clearEditor();
      $('quoteEditor').classList.toggle('hidden', !['Admin', 'Employee'].includes(state.user.role));
      await refreshData();
      if (editingId) await viewOrder(editingId);
    } catch (error) {
      toast(error.message, true);
    }
  }

  async function registerCustomer() {
    const existingCustomerId = $('regExistingCustomer').value;
    const payload = {
      full_name: $('regName').value.trim(),
      contact_no: $('regContact').value.trim(),
      email: $('regEmail').value.trim(),
      address: $('regAddress').value.trim(),
      plate_no: $('regPlate').value.trim(),
      make: $('regMake').value.trim(),
      model: $('regModel').value.trim(),
      year_model: $('regYear').value,
      color: $('regColor').value.trim()
    };
    try {
      const editingVehicle = state.editingVehicle;
      const url = editingVehicle
        ? `/api/customers/${encodeURIComponent(editingVehicle.customerId)}/vehicles/${encodeURIComponent(editingVehicle.plateNo)}`
        : existingCustomerId
          ? `/api/customers/${encodeURIComponent(existingCustomerId)}/vehicles`
          : '/api/customers';
      const result = await api(url, {
        method: editingVehicle ? 'PUT' : 'POST',
        body: JSON.stringify(existingCustomerId || editingVehicle ? {
          plate_no: payload.plate_no,
          make: payload.make,
          model: payload.model,
          year_model: payload.year_model,
          color: payload.color
        } : payload)
      });
      toast(result.message);
      $('customerForm').classList.add('hidden');
      state.editingVehicle = null;
      $('regExistingCustomer').value = '';
      $('regExistingCustomer').disabled = false;
      $('customerIdentityFields').classList.remove('hidden');
      $('customerFormTitle').textContent = 'New Customer and Vehicle';
      ['regName', 'regContact', 'regEmail', 'regAddress', 'regPlate', 'regMake', 'regModel', 'regYear', 'regColor']
        .forEach((id) => { $(id).value = ''; });
      await refreshData();
    } catch (error) { toast(error.message, true); }
  }

  async function createEmployee() {
    const payload = {
      full_name: $('newEmpName').value.trim(),
      role: $('newEmpRole').value,
      specialty: $('newEmpSpec').value.trim(),
      contact_no: $('newEmpContact').value.trim(),
      username: $('newEmpUsername').value.trim(),
      password: $('newEmpPassword').value
    };
    try {
      const result = await api('/api/employees', { method: 'POST', body: JSON.stringify(payload) });
      toast(result.message);
      ['newEmpName', 'newEmpSpec', 'newEmpContact', 'newEmpUsername', 'newEmpPassword']
        .forEach((id) => { $(id).value = ''; });
      await refreshData();
    } catch (error) { toast(error.message, true); }
  }

  async function updateEmployee(id) {
    const row = document.querySelector(`[data-employee-row="${id}"]`);
    const value = (field) => row.querySelector(`[data-field="${field}"]`).value;
    try {
      const result = await api(`/api/employees/${id}`, {
        method: 'PUT',
        body: JSON.stringify({
          full_name: value('full_name'),
          role: value('role'),
          specialty: value('specialty'),
          contact_no: value('contact_no'),
          email: value('email'),
          address: value('address'),
          emergency_contact: value('emergency_contact'),
          bio: value('bio'),
          status: value('status')
        })
      });
      const password = value('password');
      const username = value('username');
      if (username || password) {
        await api(`/api/employees/${id}/account`, {
          method: 'PUT',
          body: JSON.stringify({ username, password })
        });
      }
      toast(result.message);
      await refreshData();
    } catch (error) { toast(error.message, true); }
  }

  async function deleteEmployee(id) {
    if (!window.confirm('Delete this employee account?')) return;
    try {
      const result = await api(`/api/employees/${id}`, { method: 'DELETE' });
      toast(result.message);
      await refreshData();
    } catch (error) { toast(error.message, true); }
  }

  async function createPart() {
    try {
      const result = await api('/api/parts', {
        method: 'POST',
        body: JSON.stringify({
          part_code: $('newPartCode').value.trim(),
          part_name: $('newPartName').value.trim(),
          unit_price: Number($('newPartPrice').value),
          stock_qty: Number($('newPartStock').value)
        })
      });
      toast(result.message);
      ['newPartCode', 'newPartName', 'newPartPrice'].forEach((id) => { $(id).value = ''; });
      await refreshData();
    } catch (error) { toast(error.message, true); }
  }

  async function updatePart(id) {
    const row = document.querySelector(`[data-part-row="${id}"]`);
    const value = (field) => row.querySelector(`[data-field="${field}"]`).value;
    try {
      const result = await api(`/api/parts/${id}`, {
        method: 'PUT',
        body: JSON.stringify({
          part_name: value('part_name'),
          unit_price: Number(value('unit_price')),
          stock_qty: Number(value('stock_qty'))
        })
      });
      toast(result.message);
      await refreshData();
    } catch (error) { toast(error.message, true); }
  }

  async function deletePart(id) {
    if (!window.confirm('Delete this part from inventory?')) return;
    try {
      const result = await api(`/api/parts/${id}`, { method: 'DELETE' });
      toast(result.message);
      await refreshData();
    } catch (error) { toast(error.message, true); }
  }

  async function createService() {
    try {
      const result = await api('/api/services', {
        method: 'POST',
        body: JSON.stringify({
          service_name: $('newServiceName').value.trim(),
          category: $('newServiceCategory').value
        })
      });
      $('newServiceName').value = '';
      toast(result.message);
      await refreshData();
    } catch (error) { toast(error.message, true); }
  }

  async function updateService(id) {
    const row = document.querySelector(`[data-service-row="${id}"]`);
    try {
      const result = await api(`/api/services/${id}`, {
        method: 'PUT',
        body: JSON.stringify({
          service_name: row.querySelector('[data-field="service_name"]').value.trim(),
          category: row.querySelector('[data-field="category"]').value
        })
      });
      toast(result.message);
      await refreshData();
    } catch (error) { toast(error.message, true); }
  }

  async function deleteService(id) {
    if (!window.confirm('Delete this service type?')) return;
    try {
      const result = await api(`/api/services/${id}`, { method: 'DELETE' });
      toast(result.message);
      await refreshData();
    } catch (error) { toast(error.message, true); }
  }

  async function saveStatus() {
    const order = state.viewedOrder;
    try {
      const result = await api(`/api/job-orders/${encodeURIComponent(order.jo_id)}/status`, {
        method: 'PATCH',
        body: JSON.stringify({ status: $('modalStatus').value })
      });
      toast(result.message);
      await refreshData();
      await viewOrder(order.jo_id);
    } catch (error) { toast(error.message, true); }
  }

  async function deleteOrder() {
    const order = state.viewedOrder;
    if (!window.confirm(`Delete ${order.jo_display}? This cannot be undone.`)) return;
    try {
      const result = await api(`/api/job-orders/${encodeURIComponent(order.jo_id)}`, { method: 'DELETE' });
      $('joModal').style.display = 'none';
      toast(result.message);
      await refreshData();
    } catch (error) { toast(error.message, true); }
  }

  async function loadProfile() {
    try {
      const data = await api('/api/profile');
      $('profileIdentity').textContent = `${data.name} · ${data.role}${data.employee?.status ? ` · ${data.employee.status}` : ''}`;
      const employeeFields = $('employeeProfileFields');
      employeeFields.classList.toggle('hidden', data.role !== 'Employee');
      if (data.employee) {
        $('profileContact').value = data.employee.contact_no;
        $('profileEmail').value = data.employee.email;
        $('profileAddress').value = data.employee.address;
        $('profileEmergency').value = data.employee.emergency_contact;
        $('profileBio').value = data.employee.bio;
      }
      if (data.role === 'Admin') await loadAccessCodeStatus();
    } catch (error) { toast(error.message, true); }
  }

  async function saveProfile() {
    try {
      const result = await api('/api/profile', {
        method: 'PUT',
        body: JSON.stringify({
          contact_no: $('profileContact').value,
          email: $('profileEmail').value,
          address: $('profileAddress').value,
          emergency_contact: $('profileEmergency').value,
          bio: $('profileBio').value
        })
      });
      toast(result.message);
      await refreshData();
      await loadProfile();
    } catch (error) { toast(error.message, true); }
  }

  async function changePassword() {
    try {
      const result = await api('/api/profile/password', {
        method: 'PUT',
        body: JSON.stringify({
          current_password: $('currentPassword').value,
          new_password: $('newPassword').value
        })
      });
      toast(result.message);
      $('currentPassword').value = '';
      $('newPassword').value = '';
      showLogin();
    } catch (error) { toast(error.message, true); }
  }

  async function loadAccessCodeStatus() {
    const result = await api('/api/admin/access-code');
    $('accessCodeStatus').textContent = result.configured
      ? 'An access code is currently configured.'
      : 'No access code is currently configured.';
    $('maskedCurrentAccessCode').classList.toggle('hidden', !result.configured);
  }

  function cancelAccessCodeChange() {
    $('newAccessCode').value = '';
    $('confirmAccessCode').value = '';
    $('newAccessCode').type = 'password';
    $('confirmAccessCode').type = 'password';
    $('toggleAccessCodeVisibility').textContent = 'Show New Code';
    $('toggleAccessCodeVisibility').setAttribute('aria-pressed', 'false');
  }

  async function setAccessCode() {
    const code = $('newAccessCode').value;
    if (code !== $('confirmAccessCode').value) {
      return toast('The new access code and confirmation do not match.', true);
    }
    if (code.length < 8 || code.length > 128) {
      return toast('Access code must be 8–128 characters.', true);
    }
    const button = $('saveAccessCodeBtn');
    button.disabled = true;
    try {
      const result = await api('/api/admin/access-code', {
        method: 'POST',
        body: JSON.stringify({ access_code: code })
      });
      cancelAccessCodeChange();
      $('accessCodeStatus').textContent = 'An access code is currently configured.';
      $('maskedCurrentAccessCode').classList.remove('hidden');
      toast(result.message);
    } catch (error) { toast(error.message, true); }
    finally { button.disabled = false; }
  }

  async function openPreparedByDetails(accountId) {
    if (accountId !== 'admin' && !idValue(accountId)) {
      return toast('Prepared By profile is unavailable.', true);
    }
    try {
      const employee = await api(`/api/prepared-by/${encodeURIComponent(accountId)}`);
      $('employeeDetailsName').textContent = employee.full_name || '—';
      $('employeeDetailsId').textContent = employee.emp_display || employee.employee_id || '';
      $('employeeDetailsRole').textContent = employee.role || '—';
      $('employeeDetailsContact').textContent = employee.contact_no || '—';
      $('employeeDetailsStatus').textContent = employee.status || '—';
      $('employeeDetailsModal').style.display = 'flex';
    } catch (error) {
      toast(error.message || 'Prepared By profile is unavailable.', true);
    }
  }

  async function loadReports() {
    try {
      const report = await api('/api/reports');
      const cards = [
        ['All Job Orders', report.total_job_orders],
        ['Quotations', report.quotations],
        ['Active Jobs', report.active_jobs],
        ['Paid Revenue', money(report.paid_revenue)],
        ['Low-Stock Parts', report.low_stock_parts]
      ];
      $('reportCards').innerHTML = cards.map(([label, value]) =>
        `<div class="kpi-card"><div class="kpi-label">${escapeHTML(label)}</div><div class="kpi-val">${escapeHTML(value)}</div></div>`
      ).join('');
    } catch (error) { toast(error.message, true); }
  }

  async function loadActivityLogs() {
    if (state.user.role !== 'Admin') return;
    const params = new URLSearchParams({ limit: '300' });
    for (const [field, id] of [
      ['user', 'logUser'], ['role', 'logRole'], ['module', 'logModule'],
      ['activity', 'logActivity'], ['from', 'logFrom'], ['to', 'logTo']
    ]) {
      if ($(id).value) params.set(field, $(id).value);
    }
    try {
      const rows = await api(`/api/activity-logs?${params}`);
      $('activityTable').innerHTML = rows.map((log) =>
        `<tr><td>${escapeHTML(new Date(log.created_at).toLocaleString())}</td>
        <td>${escapeHTML(log.user)}</td><td>${escapeHTML(log.role)}</td>
        <td>${escapeHTML(log.activity)}</td><td>${escapeHTML(log.module)}</td>
        <td>${escapeHTML(log.record_id || '—')}</td><td>${escapeHTML(log.description)}
        ${log.before || log.after ? `<details><summary>Before / after</summary>
          <pre>Before: ${escapeHTML(JSON.stringify(log.before || null, null, 2))}
After: ${escapeHTML(JSON.stringify(log.after || null, null, 2))}</pre></details>` : ''}</td></tr>`
      ).join('') || '<tr><td colspan="7">No activity records found.</td></tr>';
    } catch (error) { toast(error.message, true); }
  }

  function bindEvents() {
    $('loginForm').addEventListener('submit', login);
    $('logoutBtn').addEventListener('click', logout);
    $('refreshBtn').addEventListener('click', () => refreshData().catch((error) => toast(error.message, true)));
    $('navigation').addEventListener('click', (event) => {
      const button = event.target.closest('[data-page]');
      if (button) switchPage(button.dataset.page);
    });
    document.addEventListener('click', (event) => {
      const preparedBy = event.target.closest('[data-view-prepared-person]');
      if (preparedBy) {
        openPreparedByDetails(preparedBy.dataset.viewPreparedPerson);
        return;
      }
      const go = event.target.closest('[data-go]');
      if (go) switchPage(go.dataset.go);
      const view = event.target.closest('[data-view-order]');
      if (view && view.dataset.viewOrder) viewOrder(view.dataset.viewOrder).catch((error) => toast(error.message, true));
      const remove = event.target.closest('[data-remove-item]');
      if (remove) {
        state.items.splice(Number(remove.dataset.removeItem), 1);
        renderItems();
      }
      const updateEmployeeButton = event.target.closest('[data-update-employee]');
      if (updateEmployeeButton) updateEmployee(updateEmployeeButton.dataset.updateEmployee);
      const deleteEmployeeButton = event.target.closest('[data-delete-employee]');
      if (deleteEmployeeButton) deleteEmployee(deleteEmployeeButton.dataset.deleteEmployee);
      const updatePartButton = event.target.closest('[data-update-part]');
      if (updatePartButton) updatePart(updatePartButton.dataset.updatePart);
      const deletePartButton = event.target.closest('[data-delete-part]');
      if (deletePartButton) deletePart(deletePartButton.dataset.deletePart);
      const updateServiceButton = event.target.closest('[data-update-service]');
      if (updateServiceButton) updateService(updateServiceButton.dataset.updateService);
      const deleteServiceButton = event.target.closest('[data-delete-service]');
      if (deleteServiceButton) deleteService(deleteServiceButton.dataset.deleteService);
    });
    $('customerSearch').addEventListener('input', renderCustomers);
    $('quotationSearch').addEventListener('input', renderQuotations);
    $('quotationStatus').addEventListener('change', renderQuotations);
    $('jobSearch').addEventListener('input', renderJobs);
    $('jobStatus').addEventListener('change', renderJobs);
    $('employeeSearch').addEventListener('input', renderEmployees);
    $('partSearch').addEventListener('input', renderParts);
    $('showCustomerForm').addEventListener('click', () => {
      state.editingVehicle = null;
      $('regExistingCustomer').value = '';
      $('regExistingCustomer').disabled = false;
      $('customerIdentityFields').classList.remove('hidden');
      $('customerFormTitle').textContent = 'New Customer and Vehicle';
      $('registerCustomerBtn').textContent = 'Save Customer & Vehicle';
      $('customerForm').classList.toggle('hidden');
    });
    $('regExistingCustomer').addEventListener('change', () => {
      state.editingVehicle = null;
      const existing = Boolean($('regExistingCustomer').value);
      $('customerIdentityFields').classList.toggle('hidden', existing);
      $('customerFormTitle').textContent = existing ? 'Add Vehicle to Customer' : 'New Customer and Vehicle';
      $('registerCustomerBtn').textContent = existing ? 'Add Vehicle' : 'Save Customer & Vehicle';
    });
    $('customerTable').addEventListener('click', (event) => {
      const profileButton = event.target.closest('[data-view-customer-profile]');
      if (profileButton) {
        openCustomerProfile(profileButton.dataset.viewCustomerProfile);
        return;
      }
      const addButton = event.target.closest('[data-add-customer-vehicle]');
      const editButton = event.target.closest('[data-edit-customer-vehicle]');
      if (!addButton && !editButton) return;
      const customerId = (addButton || editButton).dataset.addCustomerVehicle ||
        (addButton || editButton).dataset.editCustomerVehicle;
      state.editingVehicle = editButton ? {
        customerId,
        plateNo: editButton.dataset.vehiclePlate
      } : null;
      const customer = state.data.customers.find((item) => item.customer_id === customerId);
      const vehicle = state.editingVehicle
        ? customer?.vehicles.find((item) => item.plate_no === state.editingVehicle.plateNo)
        : null;
      $('regExistingCustomer').value = customerId;
      $('regExistingCustomer').disabled = Boolean(editButton);
      $('customerIdentityFields').classList.add('hidden');
      $('customerFormTitle').textContent = editButton ? 'Edit Customer Vehicle' : 'Add Vehicle to Customer';
      $('registerCustomerBtn').textContent = editButton ? 'Save Vehicle Changes' : 'Add Vehicle';
      if (vehicle) {
        $('regPlate').value = vehicle.plate_no || '';
        $('regMake').value = vehicle.make || '';
        $('regModel').value = vehicle.model || '';
        $('regYear').value = vehicle.year_model || '';
        $('regColor').value = vehicle.color || '';
      } else {
        ['regPlate', 'regMake', 'regModel', 'regYear', 'regColor']
          .forEach((id) => { $(id).value = ''; });
      }
      $('customerForm').classList.remove('hidden');
      $('regPlate').focus();
    });
    $('registerCustomerBtn').addEventListener('click', registerCustomer);
    $('editCustomerProfileBtn').addEventListener('click', editCustomerProfile);
    $('saveCustomerProfileBtn').addEventListener('click', saveCustomerProfile);
    $('cancelCustomerProfileEditBtn').addEventListener('click', cancelCustomerProfileEdit);
    $('addCustomerProfileVehicleBtn').addEventListener('click', addCustomerProfileVehicle);
    $('closeCustomerProfileBtn').addEventListener('click', () => {
      $('customerProfileModal').style.display = 'none';
      state.viewedCustomerId = null;
    });
    $('closeEmployeeDetailsBtn').addEventListener('click', () => {
      $('employeeDetailsModal').style.display = 'none';
    });
    $('createEmployeeBtn').addEventListener('click', createEmployee);
    $('createPartBtn').addEventListener('click', createPart);
    $('createServiceBtn').addEventListener('click', createService);
    $('plateSelect').addEventListener('change', updateVehicleCustomer);
    $('addPartBtn').addEventListener('click', addPart);
    $('addServiceBtn').addEventListener('click', addService);
    $('serviceSelect').addEventListener('change', () => {
      if ($('serviceSelect').value) $('serviceSpecInput').value = $('serviceSelect').value;
    });
    $('approvedWithDownpayment').addEventListener('change', updateBalance);
    $('downpaymentAmount').addEventListener('input', updateBalance);
    $('saveJobOrderBtn').addEventListener('click', saveJobOrder);
    $('cancelEditBtn').addEventListener('click', () => {
      clearEditor();
      $('quoteEditor').classList.toggle('hidden', !['Admin', 'Employee'].includes(state.user.role));
    });
    $('modalEditBtn').addEventListener('click', requestEdit);
    $('modalPayBtn').addEventListener('click', openPaymentModal);
    $('modalDeleteBtn').addEventListener('click', deleteOrder);
    $('saveStatusBtn').addEventListener('click', saveStatus);
    $('confirmPaymentBtn').addEventListener('click', confirmPayment);
    $('cancelPaymentBtn').addEventListener('click', () => {
      $('paymentModal').style.display = 'none';
      state.paymentRequestId = null;
    });
    $('closeModalBtn').addEventListener('click', () => { $('joModal').style.display = 'none'; });
    $('printBtn').addEventListener('click', () => window.print());
    $('verifyCodeBtn').addEventListener('click', verifyAccessCode);
    $('accessCodeInput').addEventListener('keydown', (event) => {
      if (event.key === 'Enter') verifyAccessCode();
    });
    $('cancelCodeBtn').addEventListener('click', () => { $('authorizationModal').style.display = 'none'; });
    $('filterLogsBtn').addEventListener('click', loadActivityLogs);
    $('saveProfileBtn').addEventListener('click', saveProfile);
    $('changePasswordBtn').addEventListener('click', changePassword);
    $('saveAccessCodeBtn').addEventListener('click', setAccessCode);
    $('cancelAccessCodeBtn').addEventListener('click', cancelAccessCodeChange);
    $('toggleAccessCodeVisibility').addEventListener('click', () => {
      const show = $('newAccessCode').type === 'password';
      $('newAccessCode').type = show ? 'text' : 'password';
      $('confirmAccessCode').type = show ? 'text' : 'password';
      $('toggleAccessCodeVisibility').textContent = show ? 'Hide New Code' : 'Show New Code';
      $('toggleAccessCodeVisibility').setAttribute('aria-pressed', String(show));
    });
  }

  bindEvents();
  boot();
})();
