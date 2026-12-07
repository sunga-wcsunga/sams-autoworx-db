'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { calculatePayment, canAcceptPayment } = require('../payment-calculations');

const base = {
  grandTotalCents: 4225000,
  downpaymentCents: 0,
  previousPaymentCents: 0,
  remainingBalanceCents: 4225000,
  status: 'Quoted'
};

test('records partial payments and advances a quotation to In Progress', () => {
  const first = calculatePayment({ ...base, amountCents: 1000000 });
  assert.deepEqual(first, {
    totalAmountPaidCents: 1000000,
    remainingBalanceCents: 3225000,
    status: 'In Progress'
  });
  for (const role of ['Admin', 'Employee']) {
    assert.equal(canAcceptPayment({
      role,
      status: first.status,
      remainingBalanceCents: first.remainingBalanceCents
    }), true);
  }

  const second = calculatePayment({
    ...base,
    status: first.status,
    previousPaymentCents: first.totalAmountPaidCents,
    remainingBalanceCents: first.remainingBalanceCents,
    amountCents: 1500000
  });
  assert.deepEqual(second, {
    totalAmountPaidCents: 2500000,
    remainingBalanceCents: 1725000,
    status: 'In Progress'
  });
});

test('counts the downpayment once and completes only when the balance is cleared', () => {
  const partial = calculatePayment({
    ...base,
    downpaymentCents: 500000,
    remainingBalanceCents: 3725000,
    amountCents: 1000000
  });
  assert.deepEqual(partial, {
    totalAmountPaidCents: 1500000,
    remainingBalanceCents: 2725000,
    status: 'In Progress'
  });

  const full = calculatePayment({
    ...base,
    downpaymentCents: 500000,
    previousPaymentCents: 1000000,
    remainingBalanceCents: 2725000,
    status: 'In Progress',
    amountCents: 2725000
  });
  assert.deepEqual(full, {
    totalAmountPaidCents: 4225000,
    remainingBalanceCents: 0,
    status: 'Completed'
  });
  assert.equal(canAcceptPayment({
    role: 'Admin',
    status: full.status,
    remainingBalanceCents: full.remainingBalanceCents
  }), false);
});

test('shows Pay to Admins and Employees for payable jobs only', () => {
  for (const role of ['Admin', 'Employee']) {
    for (const status of ['Quoted', 'In Progress']) {
      assert.equal(canAcceptPayment({
        role,
        status,
        remainingBalanceCents: 1
      }), true);
    }
  }
  for (const role of ['Admin', 'Employee', 'Other']) {
    for (const status of ['Paid', 'Completed', 'Approved']) {
      assert.equal(canAcceptPayment({
        role,
        status,
        remainingBalanceCents: 1
      }), false);
    }
  }
  for (const role of ['Admin', 'Employee']) {
    assert.equal(canAcceptPayment({
      role,
      status: 'In Progress',
      remainingBalanceCents: 0
    }), false);
  }
});

test('rejects zero, excessive, malformed, completed, and paid payments', () => {
  for (const amountCents of [0, -1, 4225001, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => calculatePayment({ ...base, amountCents }));
  }
  assert.throws(() => calculatePayment({
    ...base,
    downpaymentCents: 3000000,
    previousPaymentCents: 1300000,
    amountCents: 1
  }));
  assert.throws(() => calculatePayment({ ...base, remainingBalanceCents: 0, amountCents: 1 }));
  for (const status of ['Completed', 'Paid']) {
    assert.throws(() => calculatePayment({ ...base, status, amountCents: 100 }));
  }
});
