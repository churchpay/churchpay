import { randomUUID } from "node:crypto";
import type { PaymentReference } from "./config";
import { formatPayPalAmount } from "./money";
import type { Payment, PaymentSession, PaymentStore } from "./payment-store";
import type { PayPalCapture, PayPalGateway, PayPalOrder } from "./paypal";
import type { PaymentInfo, PaymentResult, PaymentStatus, Quote } from "./types";

export interface PaymentDependencies {
  store: PaymentStore;
  paypal: PayPalGateway;
  quote(reference: PaymentReference): Promise<Quote>;
  setPaid(
    reference: PaymentReference,
    fieldId: number,
    paid: boolean,
  ): Promise<void>;
  merchantId: string;
  clientId: string;
  now?: () => number;
  log?: (event: string, paymentId: string) => void;
}

export class PaymentService {
  private now: () => number;
  constructor(private deps: PaymentDependencies) {
    this.now = deps.now ?? Date.now;
  }

  private result(payment: Payment): PaymentResult {
    return { type: "status", status: payment.status, synced: payment.synced };
  }

  private neverCaptured(payment: Payment) {
    return (
      !payment.captureRequested && !payment.captureId && payment.paidAt === null
    );
  }

  private async review(
    payment: Payment,
    session: PaymentSession,
    reason: string,
  ) {
    payment.status = "review";
    payment.reviewReason = reason;
    payment.checkedAt = this.now();
    await session.save(payment);
    this.deps.log?.("payment_requires_review", payment.id);
    return this.result(payment);
  }

  async info(reference: PaymentReference): Promise<PaymentInfo> {
    return this.deps.store.withLock(reference, async (session) => {
      const payment = await session.get();
      if (payment && !this.neverCaptured(payment))
        return (await this.refresh(payment, session))!;
      const quote = await this.deps.quote(reference);
      if (payment) {
        const result = await this.refresh(payment, session, { quote });
        if (result && !["creating", "created"].includes(result.status))
          return result;
      }
      if (quote.paid)
        return { type: "status", status: "completed", synced: true };
      return {
        type: "data",
        groupName: quote.groupName,
        amountCents: quote.amountCents,
        clientId: this.deps.clientId,
      };
    });
  }

  async create(
    reference: PaymentReference,
  ): Promise<{ type: "order"; orderId: string } | PaymentResult> {
    return this.deps.store.withLock(reference, async (session) => {
      let payment = await session.get();
      if (payment && !this.neverCaptured(payment))
        return (await this.refresh(payment, session))!;
      const quote = await this.deps.quote(reference);
      if (payment) {
        const result = await this.refresh(payment, session, { quote });
        if (!result) payment = null;
        else if (!["creating", "created"].includes(result.status))
          return result;
      }
      if (quote.paid)
        return { type: "status", status: "completed", synced: true };
      if (!payment) {
        payment = {
          ...reference,
          id: randomUUID(),
          amountCents: quote.amountCents,
          paidFieldId: quote.paidFieldId,
          status: "creating",
          orderId: null,
          captureId: null,
          captureRequested: false,
          synced: false,
          createdAt: this.now(),
          paidAt: null,
          checkedAt: null,
          reviewReason: null,
        };
        await session.save(payment);
      }
      if (payment.orderId) return { type: "order", orderId: payment.orderId };
      payment.orderId = await this.deps.paypal.create(payment, quote);
      payment.status = "created";
      await session.save(payment);
      return { type: "order", orderId: payment.orderId };
    });
  }

  async capture(
    reference: PaymentReference,
    orderId: string,
  ): Promise<PaymentResult> {
    return this.deps.store.withLock(reference, async (session) => {
      const payment = await session.get();
      if (!payment || payment.orderId !== orderId)
        throw new Error("Order does not belong to this registration");
      if (payment.status === "review") return this.result(payment);
      const result = await this.refresh(payment, session, {
        requestCapture: true,
      });
      if (!result)
        throw new Error("Checkout expired or changed; start a new attempt");
      return result;
    });
  }

  async reconcile(reference: PaymentReference): Promise<PaymentResult | null> {
    return this.deps.store.withLock(reference, async (session) => {
      const payment = await session.get();
      if (!payment) return null;
      return this.refresh(payment, session);
    });
  }

  async cancel(reference: PaymentReference, orderId: string) {
    return this.deps.store.withLock(reference, async (session) => {
      const payment = await session.get();
      if (!payment || payment.orderId !== orderId) return null;
      if (!this.neverCaptured(payment)) return this.result(payment);
      return this.refresh(payment, session, { cancel: true });
    });
  }

  async recheckReview(reference: PaymentReference, paymentId: string) {
    return this.deps.store.withLock(reference, async (session) => {
      const payment = await session.get();
      if (!payment || payment.id !== paymentId || payment.status !== "review")
        throw new Error("This payment is no longer awaiting review");
      // Passive provider read: a manual recheck must never request a capture.
      return this.refresh(payment, session, { recheck: true });
    });
  }

  async releaseReview(
    reference: PaymentReference,
    paymentId: string,
    reason: string,
  ) {
    if (reason.trim().length < 3 || reason.length > 500)
      throw new Error("A release reason of 3 to 500 characters is required");
    return this.deps.store.withLock(reference, async (session) => {
      const payment = await session.get();
      if (
        !payment ||
        payment.id !== paymentId ||
        !["review", "refunded", "reversed"].includes(payment.status)
      )
        throw new Error("This payment cannot be released");
      const order = payment.orderId
        ? await this.deps.paypal.read(payment.orderId)
        : null;
      if (!order) {
        if (!this.neverCaptured(payment))
          throw new Error(
            "Cannot release an unknown capture result; verify the payment with PayPal first",
          );
      } else {
        this.verifyOrder(payment, order);
        const captures = order.purchaseUnits[0].payments?.captures ?? [];
        if (captures.length) {
          if (
            captures.length !== 1 ||
            (payment.captureId && payment.captureId !== captures[0].id)
          )
            throw new Error("Unexpected capture; release refused");
          const capture = await this.deps.paypal.readCapture(captures[0].id);
          this.verifyCapture(payment, capture, captures[0].id);
          if (
            !["REFUNDED", "REVERSED", "DECLINED", "FAILED"].includes(
              capture.status,
            )
          )
            throw new Error(
              "Payment is completed, pending, partially refunded or unclear; release refused",
            );
          if (["REFUNDED", "REVERSED"].includes(capture.status))
            await this.deps.setPaid(payment, payment.paidFieldId, false);
        } else if (
          !this.neverCaptured(payment) &&
          (order.status !== "VOIDED" ||
            payment.captureId ||
            payment.paidAt !== null)
        ) {
          throw new Error(
            "A capture was requested and its result is not final; release refused",
          );
        } else if (
          ![
            "CREATED",
            "APPROVED",
            "VOIDED",
            "SAVED",
            "PAYER_ACTION_REQUIRED",
          ].includes(order.status)
        ) {
          throw new Error("Unexpected order state; release refused");
        }
      }
      if ((await this.deps.quote(payment)).paid)
        throw new Error(
          "ChurchTools still marks this registration paid; release refused",
        );
      await session.archive(payment, `operator_release: ${reason.trim()}`);
      this.deps.log?.("payment_review_released", payment.id);
      return { released: true, paymentId: payment.id };
    });
  }

  // Called only after PayPal has verified the webhook signature. A reversal
  // notification can arrive before the capture-details API reflects it.
  async recordReversal(reference: PaymentReference, captureId: string) {
    return this.deps.store.withLock(reference, async (session) => {
      const payment = await session.get();
      if (!payment?.orderId) throw new Error("Unknown reversal");
      const order = await this.deps.paypal.read(payment.orderId);
      if (!order) throw new Error("Unknown reversal order");
      this.verifyOrder(payment, order);
      const captures = order.purchaseUnits[0].payments?.captures ?? [];
      if (
        captures.length !== 1 ||
        captures[0].id !== captureId ||
        (payment.captureId && payment.captureId !== captureId)
      )
        throw new Error("Reversal capture mismatch");
      const capture = await this.deps.paypal.readCapture(captureId);
      this.verifyCapture(payment, capture, captureId);
      if (payment.status !== "reversed") payment.synced = false;
      payment.status = "reversed";
      payment.captureId = captureId;
      payment.paidAt ??= capture.createTime
        ? Date.parse(capture.createTime)
        : this.now();
      payment.checkedAt = this.now();
      await session.save(payment);
      return this.synchronize(payment, session);
    });
  }

  private verifyOrder(payment: Payment, order: PayPalOrder) {
    const unit = order.purchaseUnits[0];
    if (
      order.id !== payment.orderId ||
      order.intent !== "CAPTURE" ||
      order.purchaseUnits.length !== 1 ||
      unit.customId !== payment.id ||
      unit.invoiceId !== `churchpay-${payment.id}` ||
      unit.payee.merchantId !== this.deps.merchantId ||
      unit.amount.currencyCode !== "EUR" ||
      unit.amount.value !== formatPayPalAmount(payment.amountCents)
    )
      throw new Error("PayPal order verification failed");
  }

  private verifyCapture(
    payment: Payment,
    capture: PayPalCapture,
    captureId: string,
  ) {
    if (
      capture.id !== captureId ||
      capture.amount.currencyCode !== "EUR" ||
      capture.amount.value !== formatPayPalAmount(payment.amountCents) ||
      !capture.finalCapture
    )
      throw new Error("PayPal capture verification failed");
  }

  private async refresh(
    payment: Payment,
    session: PaymentSession,
    options: {
      requestCapture?: boolean;
      quote?: Quote;
      cancel?: boolean;
      recheck?: boolean;
    } = {},
  ): Promise<PaymentResult | null> {
    if (
      payment.status === "review" &&
      !options.recheck &&
      (!this.neverCaptured(payment) || payment.reviewReason)
    )
      return this.result(payment);
    if (!payment.orderId) {
      if (
        this.neverCaptured(payment) &&
        (this.now() - payment.createdAt > 5 * 60 * 60 * 1000 ||
          (options.quote &&
            (payment.amountCents !== options.quote.amountCents ||
              payment.paidFieldId !== options.quote.paidFieldId ||
              options.quote.paid)))
      ) {
        await session.archive(payment, "uncaptured_create_expired_or_changed");
        return null;
      }
      if (!this.neverCaptured(payment))
        return this.review(payment, session, "capture_order_unknown");
      payment.checkedAt = this.now();
      await session.save(payment);
      return this.result(payment);
    }
    let order = await this.deps.paypal.read(payment.orderId);
    if (!order) {
      if (!this.neverCaptured(payment))
        return this.review(payment, session, "capture_order_not_found");
      await session.archive(payment, "uncaptured_order_not_found");
      return null;
    }
    try {
      this.verifyOrder(payment, order);
    } catch {
      return this.review(payment, session, "order_verification_failed");
    }
    let captures = order.purchaseUnits[0].payments?.captures ?? [];
    if (!captures.length && this.neverCaptured(payment)) {
      if (
        ![
          "CREATED",
          "APPROVED",
          "VOIDED",
          "SAVED",
          "PAYER_ACTION_REQUIRED",
        ].includes(order.status)
      )
        return this.review(
          payment,
          session,
          "unexpected_uncaptured_order_state",
        );
      if (
        options.cancel ||
        order.status === "VOIDED" ||
        this.now() - payment.createdAt > 6 * 60 * 60 * 1000
      ) {
        await session.archive(
          payment,
          options.cancel
            ? "checkout_cancelled"
            : "uncaptured_order_expired_or_changed",
        );
        return null;
      }
      const quote = options.quote ?? (await this.deps.quote(payment));
      if (
        quote.amountCents !== payment.amountCents ||
        quote.paidFieldId !== payment.paidFieldId ||
        quote.paid
      ) {
        await session.archive(payment, "uncaptured_order_expired_or_changed");
        return null;
      }
      payment.status = "created";
      payment.reviewReason = null;
    }
    if (
      !captures.length &&
      order.status === "APPROVED" &&
      (options.requestCapture || payment.captureRequested) &&
      payment.status !== "review"
    ) {
      const quote = await this.deps.quote(payment);
      if (
        quote.paid ||
        quote.amountCents !== payment.amountCents ||
        quote.paidFieldId !== payment.paidFieldId
      ) {
        if (this.neverCaptured(payment)) {
          await session.archive(
            payment,
            "uncaptured_quote_changed_before_capture",
          );
          return null;
        }
        return this.review(
          payment,
          session,
          "quote_changed_after_capture_request",
        );
      }
      if (
        payment.captureRequested &&
        this.now() - payment.createdAt > 6 * 60 * 60 * 1000
      )
        return this.review(payment, session, "capture_result_unknown");
      payment.captureRequested = true;
      payment.status = "capturing";
      await session.save(payment);
      await this.deps.paypal.capture(payment.orderId, `${payment.id}-capture`);
      order = await this.deps.paypal.read(payment.orderId);
      if (!order)
        return this.review(payment, session, "capture_order_not_found");
      try {
        this.verifyOrder(payment, order);
      } catch {
        return this.review(payment, session, "order_verification_failed");
      }
      captures = order.purchaseUnits[0].payments?.captures ?? [];
    }
    if (!captures.length) {
      if (
        order.status === "VOIDED" ||
        (!this.neverCaptured(payment) &&
          this.now() - payment.createdAt > 6 * 60 * 60 * 1000)
      )
        return this.review(payment, session, "capture_result_unknown");
      payment.checkedAt = this.now();
      await session.save(payment);
      return this.result(payment);
    }
    if (
      captures.length !== 1 ||
      (payment.captureId && payment.captureId !== captures[0].id)
    )
      return this.review(payment, session, "unexpected_capture_count_or_id");
    const capture = await this.deps.paypal.readCapture(captures[0].id);
    try {
      this.verifyCapture(payment, capture, captures[0].id);
    } catch {
      return this.review(payment, session, "capture_verification_failed");
    }
    const statuses: Record<string, PaymentStatus> = {
      COMPLETED: "completed",
      PENDING: "pending",
      REFUNDED: "refunded",
      REVERSED: "reversed",
    };
    const status = ["refunded", "reversed"].includes(payment.status)
      ? payment.status
      : (statuses[capture.status] ?? "review");
    if (status !== payment.status) payment.synced = false;
    payment.status = status;
    payment.captureId = capture.id;
    payment.paidAt ??= capture.createTime
      ? Date.parse(capture.createTime)
      : this.now();
    payment.checkedAt = this.now();
    payment.reviewReason =
      status === "review" ? `capture_status_${capture.status}` : null;
    await session.save(payment);
    return this.synchronize(payment, session);
  }

  private async synchronize(payment: Payment, session: PaymentSession) {
    const status = payment.status;
    if (
      ["completed", "refunded", "reversed"].includes(status) &&
      !payment.synced
    ) {
      try {
        await this.deps.setPaid(
          payment,
          payment.paidFieldId,
          status === "completed",
        );
        payment.synced = true;
        await session.save(payment);
      } catch {
        this.deps.log?.("churchtools_sync_failed", payment.id);
      }
    }
    if (status === "review")
      this.deps.log?.("payment_requires_review", payment.id);
    return this.result(payment);
  }
}
