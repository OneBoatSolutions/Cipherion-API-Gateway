import type {
  BillingPeriod,
  BillingProvider,
  SubscriptionStatus,
} from '../generated/cipseq/enums.js';

// What the billing code needs from a payment provider. Razorpay
// (src/billing/razorpay.ts) is the only one; a provider for customers outside
// India would be a second implementation. Nothing outside src/billing/ talks
// to a provider.

export interface ProviderSubscriptionState {
  providerSubscriptionId: string;
  status: SubscriptionStatus;
  currentPeriodStart: Date | null;
  currentPeriodEnd: Date | null;
  endedAt: Date | null;
  // How many charges the provider has collected on it. A subscription that
  // ends without ever being active here, yet has one, took money it didn't
  // serve.
  paidCount: number;
}

// A payment as the provider reports it. Never the card, UPI, email or phone
// details the provider also holds.
export interface ProviderPayment {
  providerPaymentId: string;
  // Razorpay: created, authorized, captured, refunded or failed.
  status: string;
  captured: boolean;
  amountMinor: bigint;
  refundedMinor: bigint;
  currency: string;
  // card, upi, netbanking, wallet…
  method: string | null;
  providerOrderId: string | null;
  providerInvoiceId: string | null;
  createdAt: Date | null;
}

export interface ProviderRefund {
  providerRefundId: string;
  providerPaymentId: string;
  amountMinor: bigint;
  currency: string;
  // Razorpay: pending, processed or failed.
  status: string;
  // What the gateway sent: its own refund row's id.
  receipt: string | null;
  createdAt: Date | null;
}

export interface ProviderDispute {
  providerDisputeId: string;
  providerPaymentId: string;
  amountMinor: bigint;
  currency: string;
  // Razorpay: open, under_review, won, lost or closed.
  status: string;
  reasonCode: string | null;
  respondBy: Date | null;
}

export interface ProviderInvoice {
  providerInvoiceId: string;
  providerSubscriptionId: string | null;
  providerPaymentId: string | null;
  amountMinor: bigint;
  taxMinor: bigint | null;
  currency: string;
  status: string;
  periodStart: Date | null;
  periodEnd: Date | null;
  invoiceUrl: string | null;
  paidAt: Date | null;
  // The order behind the invoice, which Checkout opens (Razorpay: order_…).
  providerOrderId: string | null;
}

// One line of an invoice the gateway issues: `quantity` × `unitAmountMinor`,
// tax included.
export interface InvoiceLine {
  name: string;
  description: string;
  unitAmountMinor: bigint;
  quantity: number;
}

// A webhook event, checked and reduced to what the gateway uses.
export interface ProviderEvent {
  eventId: string;
  type: string;
  // The provider's time for the state the event carries.
  createdAt: Date;
  subscription?: ProviderSubscriptionState;
  invoice?: ProviderInvoice;
  // On a charge: the invoice that payment paid. The subscription's current
  // period in the same event is the period it paid for, which Razorpay leaves
  // out of the invoice itself.
  chargedInvoiceId?: string | null;
  // payment.failed, and the payment behind a refund or dispute.
  payment?: ProviderPayment;
  refund?: ProviderRefund;
  dispute?: ProviderDispute;
}

export interface CheckoutProof {
  paymentId: string;
  subscriptionId: string;
  signature: string;
}

// What Checkout hands the browser after paying an order (an invoice).
export interface OrderPaymentProof {
  paymentId: string;
  orderId: string;
  signature: string;
}

export interface BillingProviderClient {
  readonly provider: BillingProvider;
  // Public: the browser's checkout needs it.
  readonly publicKey: string;
  createPlan(input: {
    name: string;
    description: string | null;
    period: BillingPeriod;
    amountMinor: bigint;
    currency: string;
  }): Promise<{ providerPlanId: string }>;
  // contact: the phone number, in E.164.
  createCustomer(input: {
    name: string;
    email: string;
    contact: string;
    gstin: string | null;
    userId: string;
  }): Promise<{ providerCustomerId: string }>;
  updateCustomer(
    providerCustomerId: string,
    input: {
      name: string;
      email: string;
      contact: string;
      gstin: string | null;
    },
  ): Promise<void>;
  // The customer is linked here, never in the browser's checkout: Razorpay
  // refuses customer_id in Checkout for a card subscription.
  createSubscription(input: {
    providerPlanId: string;
    providerCustomerId: string;
    period: BillingPeriod;
    userId: string;
    priceId: string;
  }): Promise<ProviderSubscriptionState>;
  fetchSubscription(
    providerSubscriptionId: string,
  ): Promise<ProviderSubscriptionState>;
  cancelSubscription(
    providerSubscriptionId: string,
    atPeriodEnd: boolean,
  ): Promise<ProviderSubscriptionState>;
  // The signature the checkout hands the browser after a payment.
  verifyCheckout(proof: CheckoutProof): boolean;
  verifyOrderPayment(proof: OrderPaymentProof): boolean;
  // An invoice the customer pays once, through Checkout (its order) or its
  // link. Never retried: a retry could issue it twice.
  createInvoice(input: {
    providerCustomerId: string;
    line: InvoiceLine;
    currency: string;
    expireBy: Date;
    notes: Record<string, string>;
  }): Promise<ProviderInvoice>;
  fetchInvoice(providerInvoiceId: string): Promise<ProviderInvoice>;
  cancelInvoice(providerInvoiceId: string): Promise<ProviderInvoice>;
  // The charges of an autopay subscription, newest first (up to 100).
  listSubscriptionInvoices(
    providerSubscriptionId: string,
  ): Promise<ProviderInvoice[]>;
  fetchPayment(providerPaymentId: string): Promise<ProviderPayment>;
  // Returns the money to the card or account that paid. Never retried: after a
  // lost answer, find it with listPaymentRefunds() by its receipt.
  createRefund(input: {
    providerPaymentId: string;
    amountMinor: bigint;
    receipt: string;
    notes: Record<string, string>;
  }): Promise<ProviderRefund>;
  listPaymentRefunds(providerPaymentId: string): Promise<ProviderRefund[]>;
  // Throws BadRequestException when the signature doesn't match. Returns null
  // for an event the gateway doesn't use.
  parseWebhook(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): ProviderEvent | null;
}
