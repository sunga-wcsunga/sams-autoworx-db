'use strict';

const PAYMENT_ELIGIBLE_STATUSES = new Set(['Quoted', 'In Progress']);

function canAcceptPayment({ role, status, remainingBalanceCents }) {
  return ['Admin', 'Employee'].includes(role) &&
    PAYMENT_ELIGIBLE_STATUSES.has(status) &&
    Number.isSafeInteger(remainingBalanceCents) &&
    remainingBalanceCents > 0;
}

function calculatePayment({
  amountCents,
  grandTotalCents,
  downpaymentCents,
  previousPaymentCents,
  remainingBalanceCents,
  status
}) {
  for (const [name, value] of Object.entries({
    amountCents,
    grandTotalCents,
    downpaymentCents,
    previousPaymentCents,
    remainingBalanceCents
  })) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${name} must be a non-negative whole number of cents.`);
    }
  }
  if (!PAYMENT_ELIGIBLE_STATUSES.has(status)) {
    throw new Error('Payments are only allowed for Quoted or In Progress Job Orders.');
  }
  if (amountCents <= 0) throw new Error('Payment amount must be greater than zero.');
  if (remainingBalanceCents <= 0) throw new Error('This Job Order has no remaining balance.');
  if (amountCents > remainingBalanceCents) {
    throw new Error('Payment cannot exceed the current remaining balance.');
  }

  const totalAmountPaidCents = downpaymentCents + previousPaymentCents + amountCents;
  if (!Number.isSafeInteger(totalAmountPaidCents) || totalAmountPaidCents > grandTotalCents) {
    throw new Error('Payment would exceed the Job Order Grand Total.');
  }

  const newRemainingBalanceCents = remainingBalanceCents - amountCents;
  return {
    totalAmountPaidCents,
    remainingBalanceCents: newRemainingBalanceCents,
    status: newRemainingBalanceCents === 0 ? 'Completed' : 'In Progress'
  };
}

module.exports = { calculatePayment, canAcceptPayment };
